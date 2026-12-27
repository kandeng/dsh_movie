/**
 * Token dataflow runtime — movie node cores (Phase 3 §7.2-3, df05/df06).
 *
 * Wraps the EXISTING D4 handler registry (`adapters/`) as dataflow cores so
 * both runtimes share one implementation of every node class:
 *
 * - **Deterministic classes** (source / combiner families, incl. Cache) run
 *   their registered {@link NodeHandler} unchanged — the handler's
 *   `ctx.resolve(sourceId, slotIndex)` pulls from THIS firing's popped tokens
 *   instead of the batch output table (a multi-piece token resolves to an
 *   ordered artifact array, exactly reproducing the Cache replay splice).
 * - **Generator classes** run the same handler; steps 3 (remote model) ride
 *   the wrapped `CoreSeams.text` / `CoreSeams.media` so the engine counts
 *   every model call against the per-node budget. Step 4 (local tool) stays
 *   the disabled stub until the df16 sandbox ships.
 * - **Legacy six-step classes** (no registered handler) keep the batch
 *   fallbacks: `MovieScript`/`MovieShotPlan` via the text seam, everything
 *   else via the media seam.
 *
 * Per-firing this core reproduces the batch runner's node body verbatim:
 * skill resolve/execute fold (Phase-7 D7/D9b, step-2 prompt assembly), P8-M3
 * real-media room posting (`echoMediaFile` → artifact becomes the posted uri
 * + `contentRef`), D8 artifact echo, and the D15 model-unavailable notice.
 *
 * Cache persistence (df05): the Cache handler's `ctx.cache` binds to the
 * room's card store exactly like the batch runner — cards accumulate across
 * runs, replay in card order, and the Leg C `cache/*` surface is unchanged.
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/cores
 */

import { isStoryboardBundleToken, PIECE_ROLE, stampBundleRoles, validateI2vBundle, type CacheCard, type CachePiece, type ExecToken, type PromptGraph, type PromptGraphNode, type TokenPiece } from '@dsh-movie/protocol'
import type { CacheArrival } from '../../workspace-store.ts'
import { isModelUnavailable } from '../errors.ts'
import {
  displayNameOf,
  familyOf,
  handlerFor,
  mergesOutputs,
  modalityOf,
  outputSlotSchema,
  type NodeHandlerContext,
  type NodeHandlerOutput,
} from '../registry.ts'
import { assembleMontage } from '../media-concat.ts'
import type { EchoKind, RoomNotifier } from '../room-notifier.ts'
import type { CacheCardStore, ControlVerdictResolver, SkillExecutor, SkillResolver } from '../runner.ts'
import type { SubroutineResolver, SubroutineRunner } from '../subroutine.ts'
import { tokenizeCommand } from '../tool-step.ts'
import type { CoreBinding, CoreInput, CoreResult, CoreSeams, NodeCore, TokenEmission } from './types.ts'

/** The two legacy pipeline steps that produce real text rather than media. */
const TEXT_STEPS: ReadonlySet<string> = new Set(['MovieScript', 'MovieShotPlan'])

/** Everything the core factory needs beyond the engine's seams. */
export interface MovieCoreDeps {
  /** The validated prompt graph (link tuples, `_meta.title`, class lookup). */
  graph: PromptGraph
  /** Phase-7 D7 mode-2 skill resolver (folded into `inputs.skills`). */
  resolveSkills?: SkillResolver | undefined
  /** Phase-7 D9b executable-skill runner (folded after the resolver). */
  executeSkills?: SkillExecutor | undefined
  /**
   * df14: run a control node's imported boolean condition skill (Switch/Loop)
   * and reduce it to a verdict. Absent without a market + room, so a control
   * node applies its documented default (Switch → pass-through `true`).
   */
  controlVerdict?: ControlVerdictResolver | undefined
  /**
   * df17b: resolve a compiled subroutine by name (Import node). Absent without
   * a room workspace / catalog bridge, so an Import fails loudly rather than
   * silently no-op'ing.
   */
  resolveSubroutine?: SubroutineResolver | undefined
  /** df17b: run a compiled subroutine on a nested token engine (Import node). */
  runSubroutine?: SubroutineRunner | undefined
  /** The Cache node's persistent card store; absent → ephemeral cards. */
  cacheStore?: CacheCardStore | undefined
  /** The room this run belongs to; empty/absent → no room notices/echoes. */
  roomId?: string | undefined
  /** The `customer_service` room notifier (D15 notice + D8/P8-M3 echoes). */
  notifier?: RoomNotifier | undefined
  /**
   * Interrupted-run resume: a REUSED run. When set (with a bound cache store),
   * the VideoGenerator core memoizes each clip against its downstream Clips
   * cache by shot text and replays the cached card instead of a billable
   * re-generation; `appendCacheCards` dedup keeps the reused card from
   * duplicating. Absent/false → every clip regenerates (fresh-run semantics).
   */
  reuseCache?: boolean | undefined
  /** Job-log sink for skill lifecycle notes. */
  log?: ((line: string) => void) | undefined
}

/** The core factory signature the engine's `coreFactory` expects. */
export interface MovieCoreFactory {
  (classType: string, nodeId: string): NodeCore
}

/** Stringify one artifact for display/pieces (batch `display()` parity). */
function display(artifact: unknown): string {
  return typeof artifact === 'string' ? artifact : String(artifact ?? '')
}

/**
 * Resolve an upstream `(sourceId, slotIndex)` from this firing's popped
 * tokens: the token emitted by that source's matching output slot wins; a
 * multi-piece token (a Cache replay / a bundle) resolves to the ORDERED
 * artifact array so the adapters' splice semantics are preserved exactly.
 * @param tokens - the popped wave.
 * @param sourceId - the producer node id.
 * @param slotIndex - the producer's output slot index.
 * @returns the artifact(s), or `undefined` when the source sent nothing.
 */
function resolveFromTokens(tokens: readonly ExecToken[], sourceId: string, slotIndex: number): unknown {
  const match =
    tokens.find((token): boolean => token.srcNode === sourceId && (token.srcSlot === slotIndex || token.srcSlot === undefined)) ??
    tokens.find((token): boolean => token.srcNode === sourceId)
  if (match === undefined) return undefined
  const artifacts = match.pieces.map((piece): string => piece.artifact)
  return artifacts.length === 1 ? (artifacts[0] as string) : artifacts
}

/**
 * df13 bundle-as-token: resolve an upstream `(sourceId, slotIndex)` to the
 * TYPED pieces of this firing's matching token (same match rule as
 * {@link resolveFromTokens}), so the unified REF adapter can route a MIXED
 * bundle (the storyboard fan-out's [shot text, frame image] emission) per
 * piece type instead of guessing from the link-level source output type.
 * @param tokens - the popped wave.
 * @param sourceId - the producer node id.
 * @param slotIndex - the producer's output slot index.
 * @returns the token's pieces, or `undefined` when the source sent nothing.
 */
function resolvePiecesFromTokens(tokens: readonly ExecToken[], sourceId: string, slotIndex: number): readonly TokenPiece[] | undefined {
  const match =
    tokens.find((token): boolean => token.srcNode === sourceId && (token.srcSlot === slotIndex || token.srcSlot === undefined)) ??
    tokens.find((token): boolean => token.srcNode === sourceId)
  return match?.pieces
}

/** Narrow an input value to a ComfyUI link tuple (same rule as validate.ts). */
function isLink(value: unknown): value is [string | number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (typeof value[0] === 'string' || typeof value[0] === 'number') &&
    typeof value[1] === 'number'
  )
}

/**
 * df14a N-way Switch: the distinct OUTPUT slot indices of `nodeId` that carry at
 * least one outbound link, ascending — the fan-out edge "sequence numbers". A
 * merged-output node's real width is derived from these wired edges, never from
 * its nominal schema `outputs` (only a type template), so the exclusive router
 * polls exactly one boolean decision per wired branch and emits on the selected
 * slot. Scans every consumer's link tuples (the graph IS the link set).
 * @param graph - the validated prompt graph.
 * @param nodeId - the producer node whose fan-out edges to collect.
 * @returns the wired output slot indices, ascending and de-duplicated.
 */
function wiredOutputSlots(graph: PromptGraph, nodeId: string): number[] {
  const slots = new Set<number>()
  for (const node of Object.values(graph)) {
    for (const value of Object.values((node.inputs ?? {}) as Record<string, unknown>)) {
      const tuples: ReadonlyArray<[string | number, number]> = isLink(value)
        ? [value]
        : Array.isArray(value) && value.length > 0 && value.every(isLink)
          ? (value as Array<[string | number, number]>)
          : []
      for (const tuple of tuples) {
        if (String(tuple[0]) === nodeId) slots.add(tuple[1])
      }
    }
  }
  return [...slots].sort((a, b): number => a - b)
}

/**
 * The chat caption for one fan-out frame: its shot/view paragraph (the line of
 * the shot plan the frame illustrates), trimmed; `undefined` when the item
 * carries no prose, so the room echo keeps the filename body.
 * @param text - the fan-out item's own source text.
 * @returns the caption, or undefined for text-less items.
 */
function fanoutCaption(text: string | undefined): string | undefined {
  const trimmed = (text ?? '').trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * The chat caption for a per-shot clip: the shot-plan paragraph riding the
 * storyboard bundle's PROMPT piece — the same prose that captions the frame the
 * clip animates, so a clip's room title matches its frame's. `undefined` for
 * non-VideoGenerator nodes and text-less bundles, so those echoes keep their
 * filename body.
 * @param classType - the firing node's class.
 * @param tokens - this firing's popped input tokens.
 * @returns the bundle's shot paragraph, or undefined when there is none.
 */
function bundleCaption(classType: string, tokens: readonly ExecToken[]): string | undefined {
  if (classType !== 'VideoGenerator') return undefined
  for (const token of tokens) {
    if (!isStoryboardBundleToken(token)) continue
    const shape = validateI2vBundle(token.pieces)
    if (!shape.ok) continue
    const text = shape.bundle.prompts.map((line): string => line.trim()).filter((line): boolean => line !== '').join(' ')
    if (text !== '') return text
  }
  return undefined
}

/** Turn handler outputs into per-slot emissions (one token piece per artifact).
 *
 *  df13 bundle-as-token: a multi-piece emission (a Cache replay / storyboard
 *  bundle) gets its pieces stamped with the bundle index + canonical roles
 *  (`FIRST`/`LAST` images, `PROMPT` texts) and a `-bundle` priority so bundle
 *  order survives the inbound queue. Single-piece emissions stay untagged
 *  scalar deliveries (batch parity). */
function emissionsOf(classType: string, outputs: readonly unknown[]): TokenEmission[] {
  const emissions: TokenEmission[] = []
  let bundle = 0
  outputs.forEach((value, slot): void => {
    const elements = Array.isArray(value) ? value : [value]
    let pieces: TokenPiece[] = elements
      .map((entry): string => display(entry))
      .filter((text): boolean => text !== '')
      .map((artifact): TokenPiece => {
        const type = outputSlotSchema(classType, slot)?.type
        return type === undefined ? { artifact } : { artifact, type }
      })
    if (pieces.length === 0) return
    let priority: number | undefined
    if (pieces.length > 1) {
      pieces = stampBundleRoles(pieces, bundle)
      priority = -bundle
      bundle++
    }
    emissions.push({ slot, pieces, ...(priority === undefined ? {} : { priority }) })
  })
  return emissions
}

/**
 * Rebuild the Cache node's replay emissions from the persisted cards (df13/
 * df18). ASSEMBLED cards (any piece carries a bundle/role tag) emit ONE
 * emission per card — one bundle = one token, priority `-index` so bundle
 * order survives the inbound queue and a downstream i2v core fires per
 * bundle. Untagged cards keep the df13 flat replay (all pieces in one
 * token, positions stamped) preserving T12 batch parity. Returns an empty
 * list when the given cards hold nothing replayable, so that firing simply
 * emits nothing (df19: the store-bound Cache NEVER falls back to the
 * handler-output path — that would duplicate the whole replay per firing).
 * @param cards - the cards to replay, in replay order.
 * @param indices - optional GLOBAL card position per entry (df19 per-run replay
 *   dedup hands over a filtered subset); priorities derive from these so bundle
 *   order survives even when earlier cards were replayed by a previous firing.
 *   Defaults to the position within `cards` (historical behavior).
 * @returns the variadic-slot emissions, or an empty list.
 */
function cacheReplayEmissions(cards: readonly CacheCard[], indices?: readonly number[]): TokenEmission[] {
  const indexAt = (position: number): number => indices?.[position] ?? position
  const toPiece = (piece: CachePiece): TokenPiece => ({
    artifact: piece.artifact,
    ...(piece.sourceType === undefined ? {} : { type: piece.sourceType }),
    ...(piece.bundle === undefined ? {} : { bundle: piece.bundle }),
    ...(piece.role === undefined ? {} : { role: piece.role }),
  })
  const assembled = cards.some((card): boolean => card.pieces.some((piece): boolean => piece.bundle !== undefined || piece.role !== undefined))
  if (assembled) {
    const emissions: TokenEmission[] = []
    cards.forEach((card, position): void => {
      const pieces = card.pieces.filter((piece): boolean => piece.artifact !== '').map(toPiece)
      if (pieces.length === 0) return
      emissions.push({ slot: 0, pieces, priority: -indexAt(position) })
    })
    return emissions
  }
  const pieces: TokenPiece[] = cards
    .flatMap((card): CachePiece[] => card.pieces)
    .filter((piece): boolean => piece.artifact !== '')
    .map(toPiece)
  if (pieces.length === 0) return []
  const stamped = pieces.length > 1 ? stampBundleRoles(pieces, 0) : pieces
  return [{ slot: 0, pieces: stamped, ...(pieces.length > 1 ? { priority: -indexAt(0) } : {}) }]
}

/**
 * Normalize one prompt-graph input value into the link tuples it carries: a
 * single `[sourceId, slot]` link, a variadic LIST of such links, or nothing
 * (a widget literal). Mirrors the adapters' `asLink`/`asLinkList` shape gate.
 * @param value - the raw prompt input value.
 * @returns the link tuples (empty when the value is not a link / link list).
 */
function inputLinks(value: unknown): Array<[string, number]> {
  const isLink = (entry: unknown): boolean => Array.isArray(entry) && entry.length === 2 && typeof entry[1] === 'number'
  if (isLink(value)) {
    const tuple = value as [unknown, number]
    return [[String(tuple[0]), tuple[1]]]
  }
  if (Array.isArray(value) && value.length > 0 && value.every(isLink)) {
    return (value as Array<[unknown, number]>).map((entry): [string, number] => [String(entry[0]), entry[1]])
  }
  return []
}

/**
 * The Cache node fed BY `nodeId` (a downstream consumer whose `in` link points
 * at this node) — the Clips cache sits downstream of its VideoGenerator.
 * @param graph - the flattened prompt graph.
 * @param nodeId - the producer node id.
 * @returns the downstream Cache node's id, or `undefined` when there is none.
 */
function downstreamCacheOf(graph: PromptGraph, nodeId: string): string | undefined {
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type !== 'Cache') continue
    for (const value of Object.values(node.inputs)) {
      if (inputLinks(value).some((link): boolean => link[0] === nodeId)) return id
    }
  }
  return undefined
}

/**
 * The Cache node feeding `nodeId` (a link in this node's inputs points at a
 * Cache) — the Frames cache sits upstream of the VideoGenerator it conditions.
 * @param graph - the flattened prompt graph.
 * @param nodeId - the consumer node id.
 * @returns the upstream Cache node's id, or `undefined` when there is none.
 */
function upstreamCacheOf(graph: PromptGraph, nodeId: string): string | undefined {
  const node = graph[nodeId]
  if (node === undefined) return undefined
  for (const value of Object.values(node.inputs)) {
    for (const link of inputLinks(value)) {
      if (graph[link[0]]?.class_type === 'Cache') return link[0]
    }
  }
  return undefined
}

/**
 * The shot line a cache card carries: its `PROMPT`-role piece, else its first
 * TEXT piece (trimmed). A Frames card stores the storyboard bundle's shot text
 * as the PROMPT piece, so this is the identity the clip memo matches on.
 * @param card - the cache card.
 * @returns the shot text (empty when the card carries none).
 */
function cardPromptText(card: CacheCard): string {
  const prompt = card.pieces.find((piece): boolean => piece.role === PIECE_ROLE.PROMPT)
  if (prompt !== undefined) return prompt.artifact.trim()
  const text = card.pieces.find((piece): boolean => (piece.sourceType ?? '').toUpperCase() === 'TEXT')
  return (text?.artifact ?? '').trim()
}

/**
 * The shot line a storyboard bundle token carries: its `PROMPT`-role piece,
 * else its first TEXT piece (trimmed).
 * @param token - the incoming bundle token.
 * @returns the shot text (empty when the token carries none).
 */
function bundleShotText(token: ExecToken): string {
  const prompt = token.pieces.find((piece): boolean => piece.role === PIECE_ROLE.PROMPT)
  if (prompt !== undefined) return prompt.artifact.trim()
  const text = token.pieces.find((piece): boolean => (piece.type ?? '').toUpperCase() === 'TEXT')
  return (text?.artifact ?? '').trim()
}

/**
 * The clip uri a Clips cache card carries: its VIDEO/CLIP/MOVIE piece, else its
 * first non-empty artifact.
 * @param card - the Clips cache card.
 * @returns the clip artifact ref (empty when the card carries none).
 */
function cardClipUri(card: CacheCard): string {
  const clip = card.pieces.find((piece): boolean => ['VIDEO', 'CLIP', 'MOVIE'].includes((piece.sourceType ?? '').toUpperCase()))
  if (clip !== undefined) return clip.artifact
  return card.pieces.find((piece): boolean => piece.artifact !== '')?.artifact ?? ''
}

/**
 * The storyboard frame uri a Frames cache card carries: its `FIRST`-role piece,
 * else its first IMAGE piece (empty when the card carries neither). The frame
 * memo reuses this artifact verbatim for a matched shot line.
 * @param card - the Frames cache card.
 * @returns the frame artifact ref (empty when the card carries none).
 */
function cardFrameUri(card: CacheCard): string {
  const first = card.pieces.find((piece): boolean => piece.role === PIECE_ROLE.FIRST)
  if (first !== undefined && first.artifact !== '') return first.artifact
  const image = card.pieces.find((piece): boolean => (piece.sourceType ?? '').toUpperCase() === 'IMAGE')
  return image?.artifact ?? ''
}

/**
 * Interrupted-run resume: the per-shot clip memo for a REUSED VideoGenerator
 * firing. The reused run replays the Frames cache, so this generator fires once
 * per shot bundle in frame order; each bundle's shot text is looked up in the
 * upstream Frames cache to recover the shot's index, which is also its position
 * in the downstream Clips cache (clips are generated in frame order and, after
 * an interruption, form a PREFIX of the shots). When every bundle token in the
 * firing maps to an already-cached clip, the matched cards are replayed verbatim
 * (their exact pieces) with NO model call; any shot without a cached clip yields
 * `undefined` so the firing regenerates normally (a partial clip cache tops up
 * rather than truncates).
 * @param graph - the flattened prompt graph.
 * @param nodeId - this VideoGenerator node's id.
 * @param store - the room's cache card store.
 * @param roomId - the room the run belongs to.
 * @param tokens - this firing's popped tokens.
 * @returns the replay emissions + matched cards, or `undefined` when not every
 *   bundle token has a cached clip (fall through to generation).
 */
function reuseClipEmissions(
  graph: PromptGraph,
  nodeId: string,
  store: CacheCardStore,
  roomId: string,
  tokens: readonly ExecToken[],
): { emissions: TokenEmission[]; cards: CacheCard[] } | undefined {
  const bundles = tokens.filter((token): boolean => isStoryboardBundleToken(token))
  if (bundles.length === 0) return undefined
  const clipCacheId = downstreamCacheOf(graph, nodeId)
  if (clipCacheId === undefined) return undefined
  const clipCards = store.getCacheCards(roomId, clipCacheId)
  if (clipCards.length === 0) return undefined
  const frameCacheId = upstreamCacheOf(graph, nodeId)
  if (frameCacheId === undefined) return undefined
  const frameCards = store.getCacheCards(roomId, frameCacheId)
  const frameIndexByText = new Map<string, number>()
  frameCards.forEach((card, index): void => {
    const text = cardPromptText(card)
    if (text !== '' && !frameIndexByText.has(text)) frameIndexByText.set(text, index)
  })
  const matched: CacheCard[] = []
  const matchedIndices: number[] = []
  for (const token of bundles) {
    const shotText = bundleShotText(token)
    if (shotText === '') return undefined
    const frameIndex = frameIndexByText.get(shotText)
    if (frameIndex === undefined) return undefined
    const card = clipCards[frameIndex]
    if (card === undefined) return undefined
    matched.push(card)
    matchedIndices.push(frameIndex)
  }
  return { emissions: cacheReplayEmissions(matched, matchedIndices), cards: matched }
}

/**
 * Build the dataflow core factory for one run.
 * @param deps - graph + room/cache/skill seams (the batch `RunPromptDeps`
 * subset that lives BELOW the engine; model seams ride `CoreSeams`).
 * @returns a factory the engine calls once per graph node.
 */
export function createMovieCoreFactory(deps: MovieCoreDeps): MovieCoreFactory {
  const cacheStore = deps.cacheStore
  const roomId = deps.roomId
  const cacheEnabled = cacheStore !== undefined && roomId !== undefined && roomId !== ''
  const roomEchoes = deps.notifier !== undefined && roomId !== undefined && roomId !== ''
  const notifier = deps.notifier
  const controlVerdictDep = deps.controlVerdict
  // Interrupted-run resume: a REUSED run memoizes each VideoGenerator clip
  // against the downstream Clips cache (see `reuseClipEmissions`).
  const reuseCache = deps.reuseCache === true

  /**
   * df14b: the Loop node's STATEFUL dataflow core. The factory builds one per
   * Loop node per run, so the iteration state lives safely in this closure:
   * - `pending` — the request queue, accumulated from the `in` slot in pop order
   *   (the inbound priority queue already ordered them by priority);
   * - `lastFeedback` / `results` — the prior pass result threaded into the next
   *   request, and the full result history;
   * - `awaitingFeedback` — set after each `out` emission so the Loop holds the
   *   remaining requests until the group exit feeds back (one-at-a-time);
   * - `iteration` / `done` — the pass counter and the terminal latch.
   *
   * Firing is OR-readiness (`fireOnAny`): the engine pops one token per
   * non-empty slot, so a firing carries a new request and/or the prior feedback.
   * From the second pass on, the imported boolean guard (out-of-process, §7.7)
   * judges the prior result; the loop stops when the requests drain OR the guard
   * returns false, then emits the final accumulated result on `result` (slot 1).
   * With no guard seam wired the loop defaults to “continue” and processes every
   * request. A runaway recurrence is bounded by the run's maxTokens/watchdog.
   */
  function makeLoopCore(spec: PromptGraphNode | undefined): NodeCore {
    const feedbackInput = (spec?.inputs as Record<string, unknown> | undefined)?.['feedback']
    const hasFeedbackEdge = Array.isArray(feedbackInput) && feedbackInput.length === 2 && typeof feedbackInput[1] === 'number'
    const pending: string[] = []
    const results: string[] = []
    let lastFeedback = ''
    let iteration = 0
    let awaitingFeedback = false
    let done = false

    /** Latch the loop closed and emit the final accumulated result on slot 1. */
    const finalEmission = (): TokenEmission[] => {
      done = true
      const last = results[results.length - 1]
      const text = last !== undefined && last !== '' ? last : `[loop ${iteration} pass(es)]`
      return [{ slot: 1, pieces: [{ artifact: text }] }]
    }

    return {
      usesModel: false,
      usesTool: false,
      fireOnAny: true,
      async invoke(input: CoreInput): Promise<CoreResult> {
        // Partition this firing's popped tokens by the slot they landed on.
        for (const token of input.tokens) {
          if (token.dstSlot === 'feedback') {
            const text = token.pieces.map((piece): string => piece.artifact).filter((entry): boolean => entry !== '').join('\n\n')
            lastFeedback = text
            if (text !== '') results.push(text)
            awaitingFeedback = false
          } else {
            for (const piece of token.pieces) {
              if (piece.artifact !== '') pending.push(piece.artifact)
            }
          }
        }
        if (done) return { emissions: [], artifact: '[loop done]' }

        // Sequencer fallback (no feedback back-edge): emit every request now and
        // finish — there is no recurrence to wait on.
        if (!hasFeedbackEdge) {
          const emissions: TokenEmission[] = pending.map((request, index): TokenEmission => ({
            slot: 0,
            pieces: [{ artifact: request }],
            priority: -index,
          }))
          iteration += pending.length
          pending.length = 0
          emissions.push(...finalEmission())
          return { emissions, artifact: `[loop sequenced ${iteration} request(s)]`, media: 'canned' }
        }

        // Recurrence: hold the remaining requests until the prior pass feeds back.
        if (awaitingFeedback) {
          return { emissions: [], artifact: `[loop awaiting feedback — ${pending.length} pending]` }
        }
        if (pending.length > 0) {
          // From the second pass on, the imported boolean guard judges the prior
          // result; false exits early. No seam (offline) → continue.
          if (iteration > 0) {
            let proceed = true
            if (controlVerdictDep !== undefined && spec !== undefined) {
              const verdict = await controlVerdictDep(spec, { input: lastFeedback, iteration })
              if (verdict.note !== '') deps.log?.(`[control] ${verdict.note}\n`)
              proceed = verdict.value
            }
            if (!proceed) {
              return { emissions: finalEmission(), artifact: `[loop guard false after ${iteration} pass(es)]`, media: 'canned' }
            }
          }
          const request = pending.shift() ?? ''
          iteration++
          awaitingFeedback = true
          // Thread the prior pass result into the request the group will see.
          const artifact = lastFeedback === '' ? request : `${request}\n[prior ${iteration - 1}] ${lastFeedback}`
          return { emissions: [{ slot: 0, pieces: [{ artifact }] }], artifact: `[loop pass ${iteration}] ${request}`, media: 'canned' }
        }
        // Requests drained and not awaiting → terminate with the final result.
        return { emissions: finalEmission(), artifact: `[loop completed ${iteration} pass(es)]`, media: 'canned' }
      },
    }
  }

  /**
   * Real montage (MediaConcat): a STATEFUL core that accumulates every clip
   * reference it receives across its per-firing invokes, then assembles them
   * into ONE mp4 at the engine's quiescence flush.
   *
   * In the main pipeline the clip Cache replays one token per card, so
   * MediaConcat fires once per clip — each `invoke` collects a single reference
   * and emits NOTHING (no `[concat 1 part(s)]` spam); the `flush` then concats
   * the full ordered set, room-posts the assembled film (persisting
   * `<nodeId>-montage.mp4` plus the playable gadget) and emits its uri to
   * SaveOutput. The regen montage-refresh graph fires MediaConcat ONCE with all
   * clips, which the same accumulate-then-flush handles uniformly.
   */
  function makeConcatCore(nodeId: string): NodeCore {
    const collected: string[] = []
    const seen = new Set<string>()
    const resolveLocal =
      cacheEnabled && (cacheStore as CacheCardStore).artifactPath !== undefined
        ? (ref: string): string | null => (cacheStore as CacheCardStore).artifactPath!(roomId as string, ref)
        : undefined

    return {
      usesModel: false,
      usesTool: false,
      async invoke(input: CoreInput): Promise<CoreResult> {
        // Accumulate this firing's clip references (ordered, de-duplicated).
        for (const token of input.tokens) {
          for (const piece of token.pieces) {
            const ref = piece.artifact
            if (typeof ref !== 'string' || ref === '' || seen.has(ref)) continue
            seen.add(ref)
            collected.push(ref)
          }
        }
        // The assembled film is produced ONCE at flush, so a per-clip firing
        // emits nothing and the chatroom stays quiet until the montage is ready.
        return { emissions: [], artifact: `Collected ${collected.length} clip(s) for the montage`, media: false }
      },
      async flush(binding: CoreBinding): Promise<CoreResult | undefined> {
        if (collected.length === 0) return undefined
        const assembled = await assembleMontage(collected, resolveLocal, 'montage.mp4', binding.signal)
        if (assembled === undefined) {
          // No resolvable clip files / no ffmpeg: emit a human note so SaveOutput
          // still terminates (never hang, never expose a canned machine tag).
          const note = `Could not assemble the ${collected.length} clip(s) into a film (ffmpeg or the local clip files are unavailable)`
          deps.log?.(`[montage] ${note}\n`)
          return {
            emissions: [{ slot: 0, pieces: [{ artifact: note, type: 'VIDEO' }] }],
            artifact: note,
            media: 'canned',
            outputs: [note],
            modality: 'video',
          }
        }
        // Room-post the assembled film: persist `<nodeId>-montage.mp4` into the
        // room workspace and queue the playable video gadget (P8-M3 fail-closed).
        let artifact = assembled.filename
        let contentRef: Record<string, unknown> | undefined
        if (roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== '') {
          const posted = await notifier.echoMediaFile(roomId, 'MediaConcat', nodeId, assembled.bytes, assembled.filename, assembled.mime)
          if (posted === undefined || posted.path === undefined) {
            throw new Error('MediaConcat: the assembled film was not persisted into the room workspace (artifacts/ write failed); refusing to expose an unpersisted montage')
          }
          artifact = posted.uri ?? posted.path
          contentRef = { origin: 'generated', uri: artifact, mime: assembled.mime, name: assembled.filename }
        }
        return {
          emissions: [{ slot: 0, pieces: [{ artifact, type: 'VIDEO' }] }],
          artifact: `Assembled ${collected.length} clip(s) into the final film`,
          media: 'concat',
          outputs: [artifact],
          modality: 'video',
          ...(contentRef === undefined ? {} : { contentRef }),
        }
      },
    }
  }

  /**
   * df17b: the Import node's core. It resolves a compiled subroutine by name
   * (from the room workspace / catalog via the injected resolver), then runs it
   * on a NESTED token engine through the injected runner — binding this
   * firing's popped tokens as the subroutine's arguments (arity checked) and
   * re-emitting the collected exit results on `out` (slot 0). The subroutine
   * resolves to registered adapters only, never inline code execution (§7.7);
   * an unresolved name, a missing resolver/runner, or an arity mismatch fails
   * the run loudly rather than silently passing tokens through.
   */
  function makeImportCore(spec: PromptGraphNode | undefined): NodeCore {
    return {
      usesModel: false,
      usesTool: false,
      async invoke(input: CoreInput, binding: CoreBinding, seams: CoreSeams): Promise<CoreResult> {
        const raw = input.widgets['subroutine'] ?? (spec?.inputs as Record<string, unknown> | undefined)?.['subroutine']
        const name = String(raw ?? '').trim()
        if (name === '') throw new Error('Import: no subroutine name configured')
        const resolver = deps.resolveSubroutine
        const runner = deps.runSubroutine
        if (resolver === undefined || runner === undefined) {
          throw new Error(`Import '${name}': no subroutine resolver/runner wired (room workspace or catalog unavailable)`)
        }
        const sub = await resolver(name)
        if (sub === undefined) throw new Error(`Import: unresolved subroutine '${name}'`)
        const result = await runner(sub, input.tokens, binding, seams)
        return { emissions: result.emissions, artifact: result.artifact, media: 'canned' }
      },
    }
  }

  /**
   * df16: the Tool node's core (`usesTool: true`). It runs a LOCAL command
   * (bash or ffmpeg) through the env-scrubbed {@link ToolStep} seam and emits
   * the child's stdout on `stdout` (slot 0). The command line comes ONLY from
   * the STATIC `command` widget — the optional variadic `in` is a trigger/
   * ordering edge whose token content is NEVER read into the command, so graph
   * data flow can never reach a shell parser (no RCE-from-data-flow surface).
   *
   * Host-seat gate: the tool seam is wired only for a trusted run; when it is
   * absent the node FAILS LOUDLY (like Import) rather than silently no-op'ing.
   * A non-zero exit / spawn error rejects inside the seam, settling the run
   * `failed` AT this node (failure localization). No jail / rlimits / timeout
   * (the accepted df16 scope).
   */
  function makeToolCore(spec: PromptGraphNode | undefined): NodeCore {
    return {
      usesModel: false,
      usesTool: true,
      async invoke(input: CoreInput, _binding: CoreBinding, seams: CoreSeams): Promise<CoreResult> {
        const specInputs = spec?.inputs as Record<string, unknown> | undefined
        const executable = String(input.widgets['executable'] ?? specInputs?.['executable'] ?? 'bash').trim()
        // The static command line — read from the widget ONLY, never from tokens.
        const command = String(input.widgets['command'] ?? specInputs?.['command'] ?? '')
        if (seams.tool === undefined) {
          throw new Error(`Tool (${executable}): no local-tool seam wired (host seat required; df16 tool step disabled)`)
        }
        if (command.trim() === '') {
          throw new Error(`Tool (${executable}): the static 'command' widget is empty`)
        }
        let result: { stdout: string; exitCode: number }
        if (executable === 'bash') {
          // bash takes the whole static line verbatim via `-c` (one argv slot).
          result = await seams.tool.invoke('bash', ['-c', command])
        } else if (executable === 'ffmpeg') {
          // ffmpeg is spawned shell-free, so its static line is pre-tokenized.
          result = await seams.tool.invoke('ffmpeg', tokenizeCommand(command))
        } else {
          throw new Error(`Tool: unsupported executable '${executable}' (allowed: bash, ffmpeg)`)
        }
        const stdout = result.stdout
        // Empty stdout (e.g. ffmpeg writing to a file, progress on stderr) emits
        // no token — emissionsOf filters the empty piece, so the node is a sink
        // for that firing rather than forwarding a misleading placeholder.
        const emissions = emissionsOf('ToolRunner', [stdout])
        const shown = stdout.trim() === '' ? '[no stdout]' : stdout.trim().slice(0, 200)
        return {
          emissions,
          artifact: `[tool ${executable}] ${shown}`,
          outputs: [stdout],
          modality: 'text',
          media: false,
        }
      },
    }
  }

  return (classType: string, nodeId: string): NodeCore => {
    const spec = deps.graph[nodeId]
    // df14b: the Loop is a stateful orchestrator — bypass the shared stateless
    // adapter handler and build a per-node core holding its iteration state.
    if (classType === 'Loop') return makeLoopCore(spec)
    // Real montage: MediaConcat is a stateful accumulator — bypass the shared
    // stateless combiner handler and build a per-node core that collects clips
    // across firings and assembles them at the engine's quiescence flush.
    if (classType === 'MediaConcat') return makeConcatCore(nodeId)
    // df17b: the Import node calls a compiled subroutine on a nested engine —
    // no registered adapter, so build a dedicated core closing over the seams.
    if (classType === 'Import') return makeImportCore(spec)
    // df16: the Tool node runs a LOCAL command through the env-scrubbed tool
    // seam — the only core with `usesTool: true`; no registered adapter.
    if (classType === 'ToolRunner') return makeToolCore(spec)
    const family = familyOf(classType)
    const hasHandler = handlerFor(classType) !== undefined
    const usesModel = family === 'generator' || !hasHandler
    const modality = modalityOf(classType)
    // df14a N-way Switch: a merged-output node's real fan-out width comes from
    // the wired edges, not its nominal schema outputs. Compute the branch
    // sequence numbers once per core (the graph is static) so the exclusive
    // router knows how many boolean decisions to make and which slot to emit on.
    const outputBranches = mergesOutputs(classType) ? wiredOutputSlots(deps.graph, nodeId) : undefined
    // df19 Cache replay bookkeeping — per node per run (the factory builds one
    // core per node per run, so this state is run-scoped exactly like the Loop
    // core's iteration state):
    // - `replayedSeqs`: the cards already replayed downstream THIS run. A
    //   single-link Cache fed by a streaming fan-out fires once per item; without
    //   this dedup every firing would replay the WHOLE store and the consumer
    //   would see 1+2+…+N tokens (quadratic duplicate clips).
    // - `replacedSources`: the sources whose prior-run cards were already
    //   dropped this run, so `onRerun: 'replace'` supersedes history exactly
    //   once and the run's later arrivals accumulate normally.
    const replayedSeqs = new Set<number>()
    const replacedSources = new Set<string>()

    return {
      usesModel,
      usesTool: false, // step 4 stays disabled until the df16 sandbox ships
      async invoke(input: CoreInput, binding: CoreBinding, seams: CoreSeams): Promise<CoreResult> {
        /* -- step 2: assemble inputs (widgets + link tuples + skill prose) -- */
        let inputs: Record<string, unknown> = { ...((spec?.inputs ?? {}) as Record<string, unknown>) }
        if (deps.resolveSkills !== undefined && spec !== undefined) {
          const resolved = await deps.resolveSkills(spec)
          for (const note of resolved.notes) deps.log?.(`[skill] ${note}\n`)
          if (resolved.section !== '') inputs = { ...inputs, skills: resolved.section }
        }
        if (deps.executeSkills !== undefined && spec !== undefined) {
          const runSkills = await deps.executeSkills(spec)
          for (const note of runSkills.notes) deps.log?.(`[skill-run] ${note}\n`)
          if (runSkills.section !== '') {
            const prior = inputs['skills']
            const merged = typeof prior === 'string' && prior !== '' ? `${prior}\n\n${runSkills.section}` : runSkills.section
            inputs = { ...inputs, skills: merged }
          }
        }

        /* -- the batch-shaped handler context, fed by popped tokens --------- */
        const ctx: NodeHandlerContext = {
          inputs,
          resolve: (sourceId: string, slotIndex: number): unknown => resolveFromTokens(input.tokens, sourceId, slotIndex),
          resolvePieces: (sourceId: string, slotIndex: number): readonly TokenPiece[] | undefined => resolvePiecesFromTokens(input.tokens, sourceId, slotIndex),
          linkSourceType: (sourceId: string, slotIndex: number): string | undefined => {
            const sourceType = deps.graph[sourceId]?.class_type
            return sourceType === undefined ? undefined : outputSlotSchema(sourceType, slotIndex)?.type
          },
          // Phase-9 style lexicon: the source node's raw widget value (its
          // `axis` tag) so axis-bound prose keeps its provenance downstream.
          linkSourceWidget: (sourceId: string, widget: string): string | undefined => {
            const value = (deps.graph[sourceId]?.inputs ?? {})[widget]
            return typeof value === 'string' ? value : undefined
          },
          availability: seams.availability,
          ...(seams.text === undefined ? {} : { text: seams.text }),
          ...(seams.media === undefined ? {} : { media: seams.media }),
          ...(cacheEnabled
            ? {
                cache: {
                  read: (): CacheCard[] => (cacheStore as CacheCardStore).getCacheCards(roomId as string, nodeId),
                  append: (arrivals: CacheArrival[]): CacheCard[] =>
                    (cacheStore as CacheCardStore).appendCacheCards(roomId as string, nodeId, arrivals),
                  // df19 replace mode: the FIRST arrival from a source this run
                  // drops that source's stored cards; repeats (the streaming
                  // fan-out fires per item from the same source) append, and a
                  // store without the method degrades to append as well.
                  // Interrupted-run resume: a REUSED run must KEEP the cached
                  // frames/clips' sequence numbers (they form a numbered prefix
                  // whose slots are reserved) and only top up the missing items.
                  // `replaceCacheCardsBySource` drops the source's cards then
                  // re-appends every arrival with the NEXT monotonic seq — which
                  // would renumber the reused clips (1..6 → 7..12). So under
                  // `reuseCache` we route to append, whose (sourceName, pieces)
                  // dedup no-ops reused cards (seq preserved) and appends only
                  // genuinely new items after the reserved prefix.
                  replaceBySource: (sourceName: string, arrivals: CacheArrival[]): CacheCard[] => {
                    const store = cacheStore as CacheCardStore
                    if (reuseCache || store.replaceCacheCardsBySource === undefined || replacedSources.has(sourceName)) {
                      return store.appendCacheCards(roomId as string, nodeId, arrivals)
                    }
                    replacedSources.add(sourceName)
                    return store.replaceCacheCardsBySource(roomId as string, nodeId, sourceName, arrivals)
                  },
                },
              }
            : {}),
          // Real montage assembly: map a persisted clip's workspace-relative
          // artifact to its absolute file path for the ffmpeg concat seam.
          ...(cacheEnabled && (cacheStore as CacheCardStore).artifactPath !== undefined
            ? {
                resolveLocalFile: (artifact: string): string | null =>
                  (cacheStore as CacheCardStore).artifactPath!(roomId as string, artifact),
              }
            : {}),
          // Interrupted-run resume: persist the shot-plan lines a Storyboard
          // firing derives so a later resume can top-up the missing frames.
          ...(cacheEnabled
            ? {
                noteShotPlan: (lines: readonly string[]): void => {
                  ;(cacheStore as CacheCardStore).setShotPlan?.(roomId as string, lines)
                },
              }
            : {}),
          // Interrupted-run resume (REUSED run): the per-shot frame memo. The
          // Frames cache sits DOWNSTREAM of the Storyboard it conditions, so a
          // matched shot line replays its cached frame with no model call.
          ...(reuseCache && cacheEnabled
            ? {
                reuseFrame: (shotText: string): string | undefined => {
                  if (shotText === '') return undefined
                  const frameCacheId = downstreamCacheOf(deps.graph, nodeId)
                  if (frameCacheId === undefined) return undefined
                  const match = (cacheStore as CacheCardStore)
                    .getCacheCards(roomId as string, frameCacheId)
                    .find((card): boolean => cardPromptText(card) === shotText)
                  if (match === undefined) return undefined
                  const uri = cardFrameUri(match)
                  return uri === '' ? undefined : uri
                },
              }
            : {}),
          nodeTitle: (sourceId: string): string => {
            const sourceNode = deps.graph[sourceId]
            const title = sourceNode?._meta?.title
            if (title !== undefined && title !== '') return title
            const sourceClass = sourceNode?.class_type
            return (sourceClass === undefined ? undefined : displayNameOf(sourceClass)) ?? sourceId
          },
          ...(seams.progress === undefined ? {} : { progress: seams.progress }),
          signal: binding.signal,
          // Progressive fan-out echo: let a batch generator room-post each frame
          // the moment it is produced (one-by-one display) instead of the core
          // posting the whole batch after generation finishes.
          ...(roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== ''
            ? {
                echoFanoutItem: async (
                  item: { bytes: Uint8Array; filename: string; mime: string; text?: string | undefined },
                  index: number,
                ): Promise<{ uri?: string | undefined; path?: string | undefined } | undefined> => {
                  return await notifier.echoMediaFile(roomId, classType, nodeId, item.bytes, item.filename, item.mime, index + 1, fanoutCaption(item.text))
                },
              }
            : {}),
          // df14: the control node's boolean condition seam. Bound to THIS node's
          // spec so the Switch/Loop handler just supplies the incoming token text;
          // the lifecycle note (default/blocked/consent) goes to the job log.
          ...(controlVerdictDep === undefined || spec === undefined
            ? {}
            : {
                controlVerdict: async (args: Readonly<Record<string, unknown>>): Promise<boolean> => {
                  const verdict = await controlVerdictDep(spec, args)
                  if (verdict.note !== '') deps.log?.(`[control] ${verdict.note}\n`)
                  return verdict.value
                },
              }),
          // df14a N-way Switch: the wired fan-out edge sequence numbers, so the
          // exclusive router polls one boolean decision per branch and emits on
          // exactly the selected slot (absent for fixed-width nodes).
          ...(outputBranches === undefined ? {} : { outputBranches }),
        }

        /* -- df13 i2v bundle guard: one bundle token = one i2v invocation,
           shape-validated LOUDLY before any model call. Text-only bundles
           stay unvalidated (legitimate t2v prompt material). --------------- */
        if (classType === 'VideoGenerator') {
          for (const token of input.tokens) {
            if (!isStoryboardBundleToken(token)) continue
            const shape = validateI2vBundle(token.pieces)
            if (!shape.ok) {
              throw new Error(
                `i2v bundle from node ${token.srcNode} failed shape validation: ${shape.problems.join('; ')}`,
              )
            }
          }
        }

        /* -- Interrupted-run resume: per-shot clip memo (reuseCache only). A
           reused run replays the Frames cache, so this VideoGenerator fires once
           per shot bundle in frame order. When the shot already has a clip card
           in the downstream Clips cache, replay that card verbatim instead of a
           billable re-generation — the Clips cache's idempotent append no-ops
           the duplicate, and the clip is NOT re-posted to the room (it was
           already shown during the interrupted run). A shot without a cached
           clip falls through to normal generation, so a partial clip cache tops
           up rather than truncates. ------------------------------------- */
        if (classType === 'VideoGenerator' && reuseCache && cacheEnabled) {
          const reused = reuseClipEmissions(deps.graph, nodeId, cacheStore as CacheCardStore, roomId as string, input.tokens)
          if (reused !== undefined) {
            return {
              emissions: reused.emissions,
              artifact: `[VideoGenerator] reused ${String(reused.cards.length)} cached clip(s)`,
              media: false,
              outputs: [reused.cards.map((card): string => cardClipUri(card))],
            }
          }
        }

        /* -- steps 3/4: run the shared handler (or the legacy fallbacks) ---- */
        let result: NodeHandlerOutput
        let legacyText = false
        try {
          const handler = handlerFor(classType)
          if (handler !== undefined) {
            result = await handler.run(ctx)
          } else if (TEXT_STEPS.has(classType) && seams.text !== undefined) {
            const text = await seams.text(classType, inputs)
            result = { outputs: [text], artifact: text }
            legacyText = true
          } else {
            const generation = await seams.media?.generate(classType, inputs, {
              ...(seams.progress === undefined ? {} : { onProgress: seams.progress }),
              signal: binding.signal,
            })
            const artifact = generation?.artifact ?? `[canned ${classType}] placeholder media artifact — offline/dev fallback (no model configured for this modality)`
            result = {
              outputs: [artifact],
              artifact,
              media: generation?.media ?? 'canned',
              ...(generation?.bytes === undefined ? {} : { bytes: generation.bytes }),
              ...(generation?.filename === undefined ? {} : { filename: generation.filename }),
              ...(generation?.mime === undefined ? {} : { mime: generation.mime }),
            }
          }
        } catch (error) {
          // D15 parity: an unbacked modality posts the customer_service notice
          // before the failure propagates (the engine settles the run failed).
          if (isModelUnavailable(error) && notifier !== undefined && roomId !== undefined && roomId !== '') {
            await notifier.notifyModelUnavailable(roomId, classType, error.modality)
          }
          throw error
        }

        /* -- Model-B fan-out (Storyboard / Character Sheet / Text Split): ONE
           single-piece emission per generated item, in shot/view/piece order,
           priority `-index` so frame order survives the inbound queues. Each
           item with real bytes is room-posted individually (P8-M3 fail-closed
           persistence), so the chatroom reviews the frames one by one as they
           land; `silent` items (pure-text Text Split pieces) post NOTHING.
           The executed frame carries the summary + the FIRST frame's contentRef
           for the Studio preview. Downstream nodes (SaveOutput, VideoGenerator,
           Cache) fire once per token — per-shot clips need no new semantics. -- */
        if (result.fanout !== undefined && result.fanout.length > 0) {
          const fanEmissions: TokenEmission[] = []
          const fanArtifacts: string[] = []
          const fanTexts: string[] = []
          let fanRef: Record<string, unknown> | undefined
          for (let index = 0; index < result.fanout.length; index++) {
            const item = result.fanout[index]!
            let piece = item.artifact
            if (piece === '') continue
            if (item.echoed === true) {
              // df21: the handler already room-posted this frame the moment it
              // was generated (progressive one-by-one display); `piece` is the
              // posted uri, so the core must NOT echo it a second time.
            } else if (item.silent !== true && item.bytes !== undefined && roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== '') {
              // df20: pass the 1-based fanout index so the notifier can anchor the
              // posted frame's Matrix event_id -> render index (quote resolution).
              const posted = await notifier.echoMediaFile(roomId, classType, nodeId, item.bytes, item.filename ?? `frame-${index + 1}.bin`, item.mime ?? 'application/octet-stream', index + 1, fanoutCaption(item.text))
              if (posted === undefined || posted.path === undefined) {
                throw new Error(`${classType}: frame ${index + 1} was not persisted into the room workspace (artifacts/ write failed); refusing to expose an unpersisted artifact`)
              }
              piece = posted.uri ?? posted.path
              fanRef ??= {
                origin: 'generated',
                uri: piece,
                ...(item.mime === undefined ? {} : { mime: item.mime }),
                ...(item.filename === undefined ? {} : { name: item.filename }),
              }
            } else if (item.silent !== true && roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== '') {
              // Canned/offline item: keep the D8 artifact echo parity (one per frame).
              await notifier.echoArtifact(roomId, classType, piece, 'media')
            }
            fanArtifacts.push(piece)
            fanTexts.push(item.text ?? '')
            // df13 bundle-as-token: an image fan-out item WITH its shot/view
            // text rides downstream as ONE stamped bundle — the text becomes
            // the PROMPT piece and the frame the FIRST piece — so a downstream
            // VideoGenerator receives the shot-plan line alongside the frame
            // it must animate (without this, the per-clip prompt resolves
            // empty and the provider falls back to a generic clip). Text
            // fan-out (df18 Text Split) and text-less items stay single-piece.
            const pieceType = item.pieceType ?? 'IMAGE'
            const shotText = pieceType === 'IMAGE' ? (item.text ?? '').trim() : ''
            let pieces: TokenPiece[] = [{ artifact: piece, type: pieceType }]
            if (shotText !== '') pieces = stampBundleRoles([{ artifact: shotText, type: 'TEXT' }, { artifact: piece, type: pieceType }], index)
            fanEmissions.push({ slot: 0, pieces, priority: -index })
          }
          if (fanEmissions.length === 0) {
            throw new Error(`${classType}: every generated frame came back empty — nothing to emit`)
          }
          return {
            emissions: fanEmissions,
            artifact: `[${classType}] ${fanArtifacts.length} ${modality === 'text' ? 'piece(s)' : 'frame(s)'}`,
            ...(result.media === undefined ? {} : { media: result.media }),
            outputs: [fanArtifacts],
            bundleTexts: fanTexts,
            ...(modality === undefined ? {} : { modality }),
            ...(fanRef === undefined ? {} : { contentRef: fanRef }),
            ...(result.styleSuperseded === undefined ? {} : { styleSuperseded: result.styleSuperseded }),
            ...(result.styleWarnings === undefined ? {} : { styleWarnings: result.styleWarnings }),
          }
        }

        /* -- P8-M3: real media bytes → room post; artifact becomes the uri -- */
        let outputs: unknown[] = [...result.outputs]
        let artifact = result.artifact ?? ''
        let mediaPosted = false
        let contentRef: Record<string, unknown> | undefined
        if (result.bytes !== undefined && roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== '') {
          // Per-shot clips carry their shot-plan paragraph as the room caption
          // (the bundle PROMPT piece), mirroring the frame it animates.
          const posted = await notifier.echoMediaFile(roomId, classType, nodeId, result.bytes, result.filename ?? 'artifact.bin', result.mime ?? 'application/octet-stream', undefined, bundleCaption(classType, input.tokens))
          // Fail-closed: generated media MUST land in the room workspace;
          // without a local artifacts/ copy the node fails instead of
          // exposing an unpersisted (expiring) backend URL.
          if (posted === undefined || posted.path === undefined) {
            throw new Error(`${classType}: generated media was not persisted into the room workspace (artifacts/ write failed); refusing to expose an unpersisted artifact`)
          }
          mediaPosted = true
          const uri = posted.uri ?? posted.path
          contentRef = {
            origin: 'generated',
            uri,
            ...(result.mime === undefined ? {} : { mime: result.mime }),
            ...(result.filename === undefined ? {} : { name: result.filename }),
          }
          artifact = uri
          const produced = outputs[0]
          const fetchable = typeof produced === 'string' && /^(https?:|data:)/i.test(produced)
          outputs = fetchable ? outputs : [uri, ...outputs.slice(1)]
        }

        /* -- D8: artifact echo (skipped when real bytes were already posted) */
        // SaveOutput passthrough: the executed frame INHERITS the upstream
        // artifact's modality (the handler stamps it); every other node keeps
        // its own schema modality.
        const frameModality = result.modality ?? modality
        if (!mediaPosted && result.echo !== false && roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== '') {
          if (result.echo !== undefined) {
            // Human progress echo: a localized line, no machine framing.
            await notifier.echoHuman(roomId, result.echo.key, ...(result.echo.args ?? []))
          } else {
            const kind: EchoKind = frameModality === 'text' || legacyText || result.media === 'llm' ? 'text' : 'media'
            await notifier.echoArtifact(roomId, classType, String(artifact), kind)
          }
        }

        /* -- step 5: assemble emissions + the executed-frame payload -------- */
        // df13: a Cache replay keeps each card piece's persisted `sourceType`
        // as the token piece `type` (the wildcard output slot cannot), so the
        // bundle stamping derives FIRST/LAST/PROMPT roles and the i2v guard
        // downstream sees real per-piece types. Artifacts/order are untouched
        // — batch parity holds (T12).
        // df19: with a store bound the Cache's emissions are ALWAYS the card
        // replay, restricted to the cards not yet replayed THIS run (each keeps
        // its global card index as priority). Falling back to `emissionsOf`
        // would re-emit the handler's whole replay list on every firing of a
        // streaming fan-out — quadratic duplicate deliveries downstream.
        let emissions: TokenEmission[]
        if (classType === 'Cache' && cacheEnabled) {
          const cards = (cacheStore as CacheCardStore).getCacheCards(roomId as string, nodeId)
          const fresh: CacheCard[] = []
          const freshIndices: number[] = []
          cards.forEach((card, index): void => {
            if (replayedSeqs.has(card.seq)) return
            replayedSeqs.add(card.seq)
            fresh.push(card)
            freshIndices.push(index)
          })
          emissions = cacheReplayEmissions(fresh, freshIndices)
        } else {
          emissions = emissionsOf(classType, outputs)
        }
        return {
          emissions,
          artifact,
          ...(legacyText ? { media: false as const } : result.media === undefined ? {} : { media: result.media }),
          outputs,
          ...(frameModality === undefined ? {} : { modality: frameModality }),
          ...(contentRef === undefined ? {} : { contentRef }),
          ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
          ...(result.filename === undefined ? {} : { filename: result.filename }),
          ...(result.mime === undefined ? {} : { mime: result.mime }),
          // Phase-9 style lexicon: carry Layer-0/1 arbitration results to the
          // engine so the executed frame can surface superseded presets.
          ...(result.styleSuperseded === undefined ? {} : { styleSuperseded: result.styleSuperseded }),
          ...(result.styleWarnings === undefined ? {} : { styleWarnings: result.styleWarnings }),
        }
      },
    }
  }
}
