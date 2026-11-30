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

import { isStoryboardBundleToken, stampBundleRoles, validateI2vBundle, type CacheCard, type CachePiece, type ExecToken, type PromptGraph, type TokenPiece } from '@dsh-movie/protocol'
import type { CacheArrival } from '../../workspace-store.ts'
import { isModelUnavailable } from '../errors.ts'
import {
  displayNameOf,
  familyOf,
  handlerFor,
  modalityOf,
  outputSlotSchema,
  type NodeHandlerContext,
  type NodeHandlerOutput,
} from '../registry.ts'
import type { EchoKind, RoomNotifier } from '../room-notifier.ts'
import type { CacheCardStore, SkillExecutor, SkillResolver } from '../runner.ts'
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
  /** The Cache node's persistent card store; absent → ephemeral cards. */
  cacheStore?: CacheCardStore | undefined
  /** The room this run belongs to; empty/absent → no room notices/echoes. */
  roomId?: string | undefined
  /** The `customer_service` room notifier (D15 notice + D8/P8-M3 echoes). */
  notifier?: RoomNotifier | undefined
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
 * df18: the tagged pieces behind one link's token — the dataflow side of the
 * `resolvePieces` seam the Cache `assemble` policy zips by. Same match rule as
 * {@link resolveFromTokens}; `undefined` when the source sent nothing.
 */
function resolvePiecesFromTokens(tokens: readonly ExecToken[], sourceId: string, slotIndex: number): readonly TokenPiece[] | undefined {
  const match =
    tokens.find((token): boolean => token.srcNode === sourceId && (token.srcSlot === slotIndex || token.srcSlot === undefined)) ??
    tokens.find((token): boolean => token.srcNode === sourceId)
  return match?.pieces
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
 * list when the cards hold nothing replayable, so the caller falls back to
 * the handler-output path (ephemeral offline mode).
 * @param cards - the node's persisted cards, in replay order.
 * @returns the variadic-slot emissions, or an empty list.
 */
function cacheReplayEmissions(cards: readonly CacheCard[]): TokenEmission[] {
  const toPiece = (piece: CachePiece): TokenPiece => ({
    artifact: piece.artifact,
    ...(piece.sourceType === undefined ? {} : { type: piece.sourceType }),
    ...(piece.bundle === undefined ? {} : { bundle: piece.bundle }),
    ...(piece.role === undefined ? {} : { role: piece.role }),
  })
  const assembled = cards.some((card): boolean => card.pieces.some((piece): boolean => piece.bundle !== undefined || piece.role !== undefined))
  if (assembled) {
    const emissions: TokenEmission[] = []
    cards.forEach((card, index): void => {
      const pieces = card.pieces.filter((piece): boolean => piece.artifact !== '').map(toPiece)
      if (pieces.length === 0) return
      emissions.push({ slot: 0, pieces, priority: -index })
    })
    return emissions
  }
  const pieces: TokenPiece[] = cards
    .flatMap((card): CachePiece[] => card.pieces)
    .filter((piece): boolean => piece.artifact !== '')
    .map(toPiece)
  if (pieces.length === 0) return []
  const stamped = pieces.length > 1 ? stampBundleRoles(pieces, 0) : pieces
  return [{ slot: 0, pieces: stamped, ...(pieces.length > 1 ? { priority: 0 } : {}) }]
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

  return (classType: string, nodeId: string): NodeCore => {
    const spec = deps.graph[nodeId]
    const family = familyOf(classType)
    const hasHandler = handlerFor(classType) !== undefined
    const usesModel = family === 'generator' || !hasHandler
    const modality = modalityOf(classType)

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
          availability: seams.availability,
          ...(seams.text === undefined ? {} : { text: seams.text }),
          ...(seams.media === undefined ? {} : { media: seams.media }),
          ...(cacheEnabled
            ? {
                cache: {
                  read: (): CacheCard[] => (cacheStore as CacheCardStore).getCacheCards(roomId as string, nodeId),
                  append: (arrivals: CacheArrival[]): CacheCard[] =>
                    (cacheStore as CacheCardStore).appendCacheCards(roomId as string, nodeId, arrivals),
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

        /* -- P8-M3: real media bytes → room post; artifact becomes the uri -- */
        let outputs: unknown[] = [...result.outputs]
        let artifact = result.artifact ?? ''
        let mediaPosted = false
        let contentRef: Record<string, unknown> | undefined
        if (result.bytes !== undefined && roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== '') {
          const posted = await notifier.echoMediaFile(roomId, classType, nodeId, result.bytes, result.filename ?? 'artifact.bin', result.mime ?? 'application/octet-stream')
          if (posted !== undefined) {
            mediaPosted = true
            const uri = posted.uri ?? posted.path ?? artifact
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
        }

        /* -- D8: artifact echo (skipped when real bytes were already posted) */
        if (!mediaPosted && roomEchoes && notifier !== undefined && roomId !== undefined && roomId !== '') {
          const kind: EchoKind = modality === 'text' || legacyText || result.media === 'llm' ? 'text' : 'media'
          await notifier.echoArtifact(roomId, classType, String(artifact), kind)
        }

        /* -- step 5: assemble emissions + the executed-frame payload -------- */
        // df13: a Cache replay keeps each card piece's persisted `sourceType`
        // as the token piece `type` (the wildcard output slot cannot), so the
        // bundle stamping derives FIRST/LAST/PROMPT roles and the i2v guard
        // downstream sees real per-piece types. Artifacts/order are untouched
        // — batch parity holds (T12).
        const cached = classType === 'Cache' && cacheEnabled
          ? cacheReplayEmissions((cacheStore as CacheCardStore).getCacheCards(roomId as string, nodeId))
          : []
        // df18: a storyboard loop returns bundle-tagged `pieces` (one FIRST/LAST
        // frame per prompt, each carrying its own bundle index). Emit them
        // VERBATIM as ONE token — never through emissionsOf, which would flatten
        // the multi-bundle set into a single bundle 0 and lose the tags the
        // downstream Cache `assemble` zips by. One token (not one per bundle) so
        // the Cache's variadic `in` slot still fires on a single wave and pulls
        // every tagged piece via resolvePieces.
        const emissions: TokenEmission[] =
          cached.length > 0
            ? cached
            : result.pieces !== undefined && result.pieces.length > 0
              ? [{ slot: 0, pieces: [...result.pieces] }]
              : emissionsOf(classType, outputs)
        return {
          emissions,
          artifact,
          ...(legacyText ? { media: false as const } : result.media === undefined ? {} : { media: result.media }),
          outputs,
          ...(modality === undefined ? {} : { modality }),
          ...(contentRef === undefined ? {} : { contentRef }),
          ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
          ...(result.filename === undefined ? {} : { filename: result.filename }),
          ...(result.mime === undefined ? {} : { mime: result.mime }),
        }
      },
    }
  }
}
