/**
 * Per-item regeneration core (df19): regenerate ONE storyboard frame or ONE
 * video clip while every other item stays byte-identical.
 *
 * The two Cache checkpoints shipped in `materializeMoviePipeline` (Frames
 * between Storyboard and VideoGenerator; Clips between VideoGenerator and
 * MediaConcat) are the per-item ADDRESS layer: each card is one frame/clip in
 * render order. "Change item k" is therefore a pure store operation over that
 * card list — regenerate item k with a ONE-SHOT sub-graph admitted through the
 * existing `admitRun` seam, capture its persisted artifact URI from the
 * terminal executed frame's `contentRef`, then swap card k in place
 * (append + delete + reorder). No fan-out semantics change: a FULL run still
 * regenerates everything (and stays duplicate-free via `onRerun: replace`).
 *
 * This module is PURE: it builds prompt graphs and card pieces and performs the
 * store swap, but never touches the room, the notifier or the run registry — the
 * {@link PlanExecutor} `regen` step orchestrates those around these helpers.
 *
 * @module dsh-movie-gateway/movie-executor/regen
 */

import {
  FUNCTIONAL_NODES,
  MOVIE_NODES,
  PIECE_ROLE,
  stampBundleRoles,
  type CacheCard,
  type CachePiece,
  type MovieNodeSchema,
  type PromptGraph,
  type TokenPiece,
  type WorkflowGraph,
} from '@dsh-movie/protocol'
import type { CacheArrival, WorkspaceStore } from '../workspace-store.ts'

/** `class_type` → schema, merged from both catalogs (disjoint class types). */
const SCHEMA_BY_TYPE = new Map<string, MovieNodeSchema>(
  [...MOVIE_NODES, ...FUNCTIONAL_NODES].map((node): [string, MovieNodeSchema] => [node.classType, node]),
)

/** Which per-item target a `revise` intent points at. */
export type RegenTargetKind = 'frame' | 'clip'

/** A parsed per-item regeneration request (the `regen` plan step's param). */
export interface RegenRequest {
  /** Whether a storyboard frame or a rendered clip is regenerated. */
  target: RegenTargetKind
  /** The 1-based item number as the user counts it (card position + 1). */
  index: number
  /** The free-text revision instruction merged into the item's prompt. */
  instruction: string
}

/**
 * Parse a `regen` plan step's JSON param into a {@link RegenRequest}.
 * Degrade-safe: a malformed payload, an unknown target or a non-positive index
 * yields `null` so the step fails loudly instead of regenerating the wrong item.
 * @param param - the raw step param (JSON `{target,index,instruction}`).
 * @returns the request, or `null` when it cannot be trusted.
 */
export function parseRegenParam(param: string): RegenRequest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(param)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as { target?: unknown; index?: unknown; instruction?: unknown }
  const target = record.target
  if (target !== 'frame' && target !== 'clip') return null
  const index = typeof record.index === 'number' ? record.index : Number(record.index)
  if (!Number.isInteger(index) || index < 1) return null
  const instruction = typeof record.instruction === 'string' ? record.instruction : ''
  return { target, index, instruction }
}

/**
 * Locate the Cache node that records a given upstream class's deliveries in the
 * room HEAD graph (the Frames cache sits downstream of `Storyboard`; the Clips
 * cache downstream of `VideoGenerator`).
 * @param graph - the committed HEAD workflow graph.
 * @param upstreamClass - the class whose output the Cache records.
 * @returns the Cache node's prompt id (`String(node.id)`), or `undefined`.
 */
export function findCacheNode(graph: WorkflowGraph, upstreamClass: string): string | undefined {
  const typeById = new Map<number, string>(graph.nodes.map((node): [number, string] => [node.id, node.type]))
  for (const tuple of graph.links ?? []) {
    const [, fromNode, , toNode] = tuple
    const fromId = Number(fromNode)
    const toId = Number(toNode)
    if (typeById.get(fromId) === upstreamClass && typeById.get(toId) === 'Cache') {
      return String(toId)
    }
  }
  return undefined
}

/**
 * The shot line a Frames card carries: its `PROMPT`-role piece, else its first
 * TEXT piece. This is the prose the regenerated frame is prompted with (merged
 * with the user's revision instruction).
 * @param card - the Frames cache card.
 * @returns the shot text (empty when the card carries none).
 */
export function cardShotText(card: CacheCard): string {
  const prompt = card.pieces.find((piece): boolean => piece.role === PIECE_ROLE.PROMPT)
  if (prompt !== undefined) return prompt.artifact
  const text = card.pieces.find((piece): boolean => (piece.sourceType ?? '').toUpperCase() === 'TEXT')
  return text?.artifact ?? ''
}

/**
 * The conditioning image a Frames card carries: its `FIRST`-role piece, else its
 * first IMAGE piece. Clip regeneration reuses the UNCHANGED frame as the i2v
 * first frame so only the motion is re-rendered.
 * @param card - the Frames cache card.
 * @returns the image artifact ref (empty when the card carries none).
 */
export function cardImageRef(card: CacheCard): string {
  const first = card.pieces.find((piece): boolean => piece.role === PIECE_ROLE.FIRST)
  if (first !== undefined) return first.artifact
  const image = card.pieces.find((piece): boolean => (piece.sourceType ?? '').toUpperCase() === 'IMAGE')
  return image?.artifact ?? ''
}

/**
 * Merge a card's original shot line with the user's revision instruction. An
 * empty instruction regenerates the item as-is (a fresh take on the same prompt).
 * @param shotText - the original shot line.
 * @param instruction - the user's revision note.
 * @returns the prompt text for the one-shot regeneration graph.
 */
export function mergeInstruction(shotText: string, instruction: string): string {
  const trimmed = instruction.trim()
  if (trimmed === '') return shotText
  if (shotText.trim() === '') return trimmed
  return `${shotText}\n\nRevision: ${trimmed}`
}

/** The widget values a node type ships by default (schema-driven). */
function defaultWidgetInputs(classType: string): Record<string, unknown> {
  const schema = SCHEMA_BY_TYPE.get(classType)
  const inputs: Record<string, unknown> = {}
  for (const widget of schema?.widgets ?? []) {
    inputs[widget.name] = widget.default ?? (widget.type === 'COMBO' ? widget.options?.[0] ?? '' : '')
  }
  return inputs
}

/**
 * Read one node's live widget values from the HEAD graph, zipped positionally
 * with its schema (defaults fill missing slots) — a local mirror of
 * `workflowToPrompt`'s widget pass, scoped to the style/format knobs a one-shot
 * regeneration copies so the new item matches its siblings.
 * @param graph - the committed HEAD workflow graph.
 * @param classType - the node class to read.
 * @returns the widget value map (empty when the node/schema is absent).
 */
function nodeWidgetValues(graph: WorkflowGraph, classType: string): Record<string, unknown> {
  const schema = SCHEMA_BY_TYPE.get(classType)
  const node = graph.nodes.find((candidate): boolean => candidate.type === classType)
  if (schema === undefined || node === undefined) return {}
  const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
  const out: Record<string, unknown> = {}
  schema.widgets.forEach((widget, index): void => {
    out[widget.name] = values[index] ?? widget.default ?? (widget.type === 'COMBO' ? widget.options?.[0] ?? '' : '')
  })
  return out
}

/**
 * The image style/format knobs to copy from HEAD's Storyboard node onto a
 * one-shot ImageGenerator, so a regenerated frame matches its siblings' look.
 * `mode` is deliberately excluded (a text-only regen is always `text_to_image`).
 * @param graph - the committed HEAD workflow graph.
 * @returns the widget subset (empty when there is no Storyboard node).
 */
export function copyImageWidgets(graph: WorkflowGraph): Record<string, unknown> {
  const values = nodeWidgetValues(graph, 'Storyboard')
  const pick: Record<string, unknown> = {}
  for (const key of ['variant', 'model', 'ratio', 'resolution', 'stylePick']) {
    if (values[key] !== undefined) pick[key] = values[key]
  }
  return pick
}

/**
 * The video style/format knobs to copy from HEAD's VideoGenerator node onto a
 * one-shot clip regeneration, so the new clip matches its siblings' look.
 * `mode` is excluded (a frame-conditioned regen is always `image_to_video`).
 * @param graph - the committed HEAD workflow graph.
 * @returns the widget subset (empty when there is no VideoGenerator node).
 */
export function copyVideoWidgets(graph: WorkflowGraph): Record<string, unknown> {
  const values = nodeWidgetValues(graph, 'VideoGenerator')
  const pick: Record<string, unknown> = {}
  for (const key of ['duration', 'model', 'stylePick', 'ratio', 'resolution', 'audio']) {
    if (values[key] !== undefined) pick[key] = values[key]
  }
  return pick
}

/**
 * Build the one-shot frame regeneration graph: `TextInput → ImageGenerator`.
 * The generated frame echoes into the room for free (P8-M3 media post), and its
 * persisted artifact URI rides the terminal executed frame's `contentRef`.
 * @param opts - the merged prompt text + copied style widgets.
 * @returns the flattened prompt graph ready for `admitRun`.
 */
export function buildFrameRegenGraph(opts: { text: string; widgets?: Record<string, unknown> }): PromptGraph {
  return {
    '1': {
      class_type: 'TextInput',
      inputs: { ...defaultWidgetInputs('TextInput'), text: opts.text, axis: '' },
      _meta: { title: 'Regen prompt' },
    },
    '2': {
      class_type: 'ImageGenerator',
      inputs: { ...defaultWidgetInputs('ImageGenerator'), ...(opts.widgets ?? {}), prompt: ['1', 0], mode: 'text_to_image' },
      _meta: { title: 'Regen frame' },
    },
  }
}

/**
 * Build the one-shot clip regeneration graph: `TextInput + ImageInput(frame ref)
 * → VideoGenerator`. Both the shot text and the UNCHANGED storyboard frame land
 * on the VideoGenerator's single variadic REF slot (mirroring the template's
 * `step-clip` wiring), so the existing per-piece REF routing and the mxc/VACE
 * media policy apply unchanged.
 * @param opts - the merged prompt text, the frame image ref, + copied widgets.
 * @returns the flattened prompt graph ready for `admitRun`.
 */
export function buildClipRegenGraph(opts: { text: string; imageRef: string; widgets?: Record<string, unknown> }): PromptGraph {
  return {
    '1': {
      class_type: 'TextInput',
      inputs: { ...defaultWidgetInputs('TextInput'), text: opts.text, axis: '' },
      _meta: { title: 'Regen prompt' },
    },
    '2': {
      class_type: 'ImageInput',
      inputs: { ...defaultWidgetInputs('ImageInput'), image: opts.imageRef },
      _meta: { title: 'Regen frame ref' },
    },
    '3': {
      class_type: 'VideoGenerator',
      inputs: { ...defaultWidgetInputs('VideoGenerator'), ...(opts.widgets ?? {}), in: [['1', 0], ['2', 0]], mode: 'image_to_video' },
      _meta: { title: 'Regen clip' },
    },
  }
}

/**
 * Build the montage-refresh graph that re-cuts the reel after a clip swap:
 * `Cache(clipNodeId, NO inbound links) → MediaConcat → SaveOutput`. With no
 * inbound link the Cache is a SOURCE node — it ignites once and replays ALL clip
 * cards as one flat token (df13/T12 parity), so MediaConcat concatenates every
 * clip in order and only the swapped clip differs.
 *
 * The Cache node MUST carry the SAME prompt id as the room's Clips cache node so
 * it reads the right card list (`cache.json` is keyed by `(roomId, nodeId)`).
 * @param opts - the Clips cache node's prompt id.
 * @returns the flattened prompt graph ready for `admitRun`.
 */
export function buildMontageRefreshGraph(opts: { cacheNodeId: string }): PromptGraph {
  const cacheId = opts.cacheNodeId
  // Two fresh ids that cannot collide with the (numeric-string) cache node id.
  const concatId = cacheId === '900001' ? '900003' : '900001'
  const saveId = cacheId === '900002' ? '900004' : '900002'
  return {
    [cacheId]: {
      class_type: 'Cache',
      // Pure replay: no inbound link means no arrivals, so `onRerun` is moot;
      // `append` with zero arrivals is a no-op read that never mutates the store.
      inputs: { ...defaultWidgetInputs('Cache'), onRerun: 'append' },
      _meta: { title: 'Clip cache replay' },
    },
    [concatId]: {
      class_type: 'MediaConcat',
      inputs: { ...defaultWidgetInputs('MediaConcat'), a: [cacheId, 0] },
      _meta: { title: 'Montage' },
    },
    [saveId]: {
      class_type: 'SaveOutput',
      inputs: { media: [concatId, 0] },
      _meta: { title: 'Save' },
    },
  }
}

/**
 * The card pieces for a regenerated FRAME: an assembled bundle of
 * `[TEXT shotline (PROMPT), IMAGE uri (FIRST)]` stamped with the card's global
 * position, matching exactly what the live Storyboard → Cache path records so
 * downstream i2v replay still pairs prompt+frame per bundle.
 * @param shotText - the merged shot line.
 * @param uri - the regenerated frame's persisted artifact URI.
 * @param position - the card's 0-based position in the Frames list.
 * @returns the cache pieces for the swapped card.
 */
export function framePieces(shotText: string, uri: string, position: number): CachePiece[] {
  const stamped: TokenPiece[] = stampBundleRoles(
    [
      { artifact: shotText, type: 'TEXT' },
      { artifact: uri, type: 'IMAGE' },
    ],
    position,
  )
  return stamped.map((piece): CachePiece => toCachePiece(piece))
}

/**
 * The card pieces for a regenerated CLIP: a single untagged VIDEO piece (scalar
 * delivery), matching the live VideoGenerator → Cache path so flat replay to
 * MediaConcat is the existing df13/T12 parity path.
 * @param uri - the regenerated clip's persisted artifact URI.
 * @returns the cache pieces for the swapped card.
 */
export function clipPieces(uri: string): CachePiece[] {
  return [{ artifact: uri, sourceType: 'VIDEO' }]
}

/** Map a runtime {@link TokenPiece} onto its persisted {@link CachePiece}. */
function toCachePiece(piece: TokenPiece): CachePiece {
  return {
    artifact: piece.artifact,
    ...(piece.type === undefined ? {} : { sourceType: piece.type }),
    ...(piece.bundle === undefined ? {} : { bundle: piece.bundle }),
    ...(piece.role === undefined ? {} : { role: piece.role }),
  }
}

/**
 * Extract the persisted artifact URI from a terminal executed frame's
 * `contentRef` (`{origin:'generated', uri, mime?, name?}`).
 * @param contentRef - the captured contentRef record, if any.
 * @returns the URI string, or `undefined` when nothing was persisted.
 */
export function contentRefUri(contentRef: Record<string, unknown> | undefined): string | undefined {
  const uri = contentRef?.['uri']
  return typeof uri === 'string' && uri !== '' ? uri : undefined
}

/**
 * Swap the card at `position` for a freshly regenerated one, keeping every other
 * card (and the swapped card's slot in render order) untouched:
 *  1. append the new card (fresh monotonic seq, reusing the old card's
 *     `sourceName` so a later `onRerun: replace` still supersedes it);
 *  2. delete the old card by seq;
 *  3. reorder so the new card sits back at `position`.
 * @param store - the host workspace store.
 * @param roomId - the room the film lives in.
 * @param nodeId - the Cache node's prompt id.
 * @param position - the 0-based card position to replace.
 * @param sourceName - the old card's source name (reused).
 * @param pieces - the regenerated card's pieces.
 * @returns the full card list after the swap, or `null` when `position` is empty.
 */
export function swapCacheCard(
  store: WorkspaceStore,
  roomId: string,
  nodeId: string,
  position: number,
  sourceName: string,
  pieces: CachePiece[],
): CacheCard[] | null {
  const before = store.getCacheCards(roomId, nodeId)
  const old = before[position]
  if (old === undefined) return null
  const arrival: CacheArrival = { sourceName, pieces }
  const afterAppend = store.appendCacheCards(roomId, nodeId, [arrival])
  const newCard = afterAppend[afterAppend.length - 1]
  if (newCard === undefined) return null
  const afterDelete = store.deleteCacheCard(roomId, nodeId, old.seq)
  // Surviving original cards (old gone), in stored order, minus the new card
  // (which append parked at the end); splice the new card back to `position`.
  const order: number[] = afterDelete
    .map((card): number => card.seq)
    .filter((seq): boolean => seq !== newCard.seq)
  order.splice(position, 0, newCard.seq)
  return store.reorderCacheCards(roomId, nodeId, order)
}
