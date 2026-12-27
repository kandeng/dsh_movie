/**
 * Leg B executor node registry (Phase-3 P3-M4 §6, Phase-5 D1/D4).
 *
 * Builds the ComfyUI `/object_info` catalog the executor validates and schedules
 * prompts against: the six deprecated movie step nodes plus the twelve
 * functional nodes from the shared protocol registry (via {@link buildObjectInfo}),
 * merged over the small canned demo nodes from `fixtures.ts`
 * (`MovieTextToImage`, `MovieImageToVideo`, `MovieSaveOutput`) so the existing
 * bridge demo graph and `verify-comfy-bridge` stay green. Protocol entries win
 * on any class_type collision.
 *
 * Also exposes the D1 **handler-registry service contract**: adapters register
 * `classType → handler` at activation, so a future plugin (a GPU-backed media
 * provider, a community node pack) can contribute execution handlers without
 * modifying the gateway.
 *
 * @module dsh-movie-gateway/movie-executor/registry
 */

import {
  FUNCTIONAL_NODES,
  MOVIE_NODES,
  buildObjectInfo,
  type MovieNodeSchema,
  type NodeFamily,
  type NodeModality,
  type NodeSlotSchema,
  type ObjectInfoEntry,
} from '@dsh-movie/protocol'
import { CANNED_OBJECT_INFO } from '../fixtures.ts'
import type { CacheArrival } from '../workspace-store.ts'
import type { CacheCard, TokenPiece } from '@dsh-movie/protocol'
import type { MediaProvider } from './media-provider.ts'
import type { ModelAvailability } from './model-catalog.ts'

/** One `/object_info` entry, loosely typed for the merged canned + movie map. */
type ObjectInfoMap = Record<string, unknown>

/**
 * Build the merged `/object_info` map: the six legacy step nodes + the twelve
 * functional nodes plus the canned bridge demo nodes. Protocol nodes win on any
 * class_type collision.
 * @returns a `class_type -> object_info entry` record.
 */
export function objectInfoFromMovieNodes(): ObjectInfoMap {
  const movieInfo: ObjectInfoMap = buildObjectInfo([...MOVIE_NODES, ...FUNCTIONAL_NODES]) as ObjectInfoMap
  return { ...CANNED_OBJECT_INFO, ...movieInfo }
}

/** The merged catalog, computed once (it is static for the process lifetime). */
const OBJECT_INFO: ObjectInfoMap = objectInfoFromMovieNodes()

/** The merged protocol schema catalog, keyed by class_type. */
const SCHEMA_BY_TYPE: ReadonlyMap<string, MovieNodeSchema> = new Map(
  [...MOVIE_NODES, ...FUNCTIONAL_NODES].map((node): [string, MovieNodeSchema] => [node.classType, node]),
)

/**
 * Whether a `class_type` is known to the executor catalog.
 * @param classType - the node class to check.
 * @returns true when the catalog advertises it.
 */
export function isKnownClassType(classType: string): boolean {
  return Object.prototype.hasOwnProperty.call(OBJECT_INFO, classType)
}

/**
 * The output slot type names a `class_type` produces, used to validate that a
 * link's source slot index is in range.
 * @param classType - the node class to look up.
 * @returns the ordered output slot types, or `undefined` for an unknown class.
 */
export function classTypeOutputs(classType: string): readonly string[] | undefined {
  const entry = OBJECT_INFO[classType] as ObjectInfoEntry | undefined
  if (entry === undefined) return undefined
  return Array.isArray(entry.output) ? entry.output : undefined
}

/**
 * The required input key names a `class_type` declares (widgets + link inputs,
 * required AND optional), used to reject unknown input keys on a prompt node.
 * @param classType - the node class to look up.
 * @returns the declared input keys, or `undefined` for an unknown class.
 */
export function classTypeRequiredInputs(classType: string): readonly string[] | undefined {
  const entry = OBJECT_INFO[classType] as ObjectInfoEntry | undefined
  if (entry === undefined) return undefined
  return [...Object.keys(entry.input?.required ?? {}), ...Object.keys(entry.input?.optional ?? {})]
}

/** The functional family (role) a `class_type` plays, when it is a protocol node. */
export function familyOf(classType: string): NodeFamily | undefined {
  return SCHEMA_BY_TYPE.get(classType)?.family
}

/** The modality a `class_type` consumes/produces, when it is a protocol node. */
export function modalityOf(classType: string): NodeModality | undefined {
  return SCHEMA_BY_TYPE.get(classType)?.modality
}

/**
 * df14a N-way Switch: true when a `class_type` presents its several OUTPUT slots
 * as ONE visible source handle while each fan-out edge keeps a distinct internal
 * slot index (schema `mergeOutputs`). The real fan-out width is then derived
 * from the wired edges, NOT the nominal `outputs` array (which is only a type
 * template), so link validation must skip the static slot-range check for such
 * a source and the executor learns the branch set from the graph.
 * @param classType - the node class to check.
 * @returns true when the class merges its output slots on the canvas.
 */
export function mergesOutputs(classType: string): boolean {
  return SCHEMA_BY_TYPE.get(classType)?.mergeOutputs === true
}

/**
 * The catalog display name of a `class_type` (the Cache node's card naming
 * falls back to it when a source node carries no custom canvas title).
 * @param classType - the node class to look up.
 * @returns the display name, or `undefined` for an unknown class.
 */
export function displayNameOf(classType: string): string | undefined {
  return SCHEMA_BY_TYPE.get(classType)?.displayName
}

/**
 * The declared input slot schema for one input key of a protocol node.
 * @param classType - the consumer node class.
 * @param inputKey - the input slot name (e.g. `image`).
 * @returns the slot schema, or `undefined` when the class or key is unknown.
 */
export function inputSlotSchema(classType: string, inputKey: string): NodeSlotSchema | undefined {
  return SCHEMA_BY_TYPE.get(classType)?.inputs.find((slot): boolean => slot.name === inputKey)
}

/**
 * The declared output slot schema for one slot index of a protocol node.
 * @param classType - the producer node class.
 * @param slotIndex - the 0-based output slot index.
 * @returns the slot schema, or `undefined` when the class or index is unknown.
 */
export function outputSlotSchema(classType: string, slotIndex: number): NodeSlotSchema | undefined {
  return SCHEMA_BY_TYPE.get(classType)?.outputs[slotIndex]
}

/* -------------------------------------------------------------------------- */
/* Handler-registry service contract (Phase-5 D1/D4).                          */
/* -------------------------------------------------------------------------- */

/** Resolves an upstream link `[sourceId, slotIndex]` to its produced artifact. */
export interface UpstreamResolver {
  /**
   * @param sourceId - the producer node id.
   * @param slotIndex - the producer's 0-based output slot index.
   * @returns the artifact the upstream node produced, or `undefined`.
   */
  (sourceId: string, slotIndex: number): unknown
}

/** The execution context handed to a node handler. */
export interface NodeHandlerContext {
  /** The node's raw prompt inputs (literal widget values + link tuples). */
  inputs: Record<string, unknown>
  /** Resolves link tuples to upstream artifacts (topo order guarantees presence). */
  resolve: UpstreamResolver
  /**
   * df13 bundle-as-token: resolves a link to the TYPED pieces of the token
   * this firing's wave carries from that source (artifact + piece type +
   * bundle role), or `undefined` when the source sent nothing. The unified
   * `REF` slot adapter routes a MIXED bundle (e.g. the storyboard fan-out's
   * [shot text, frame image] emission) per piece type through this seam,
   * which {@link resolve} cannot do — it flattens pieces to bare artifacts
   * and the link-level source output type cannot tell the two apart.
   */
  resolvePieces?: ((sourceId: string, slotIndex: number) => readonly TokenPiece[] | undefined) | undefined
  /**
   * Declared output-slot type of a link's source (e.g. `TEXT`, `STORYBOARD`),
   * or `undefined` when the source class or slot is not protocol-declared.
   * The unified `REF` slot adapter routes each incoming link by modality
   * through this seam (text elements → prompt, image elements → references).
   */
  linkSourceType?: ((sourceId: string, slotIndex: number) => string | undefined) | undefined
  /**
   * Phase-9 style lexicon: one raw widget value of a link's SOURCE node (e.g.
   * the Text Input's `axis` tag), or `undefined` when the source or widget is
   * absent. The unified `REF` adapter reads the source's `axis` through this
   * seam so custom prose keeps its direction-axis provenance into the
   * consuming generator's Layer-0 supersedence rule.
   */
  linkSourceWidget?: ((sourceId: string, widget: string) => string | undefined) | undefined
  /** The D15 model-availability gate consulted before any model call. */
  availability: ModelAvailability
  /** Real LLM text seam (generalizes the legacy `StepTextGenerator`). */
  text?: ((classType: string, inputs: Record<string, unknown>) => Promise<string>) | undefined
  /** Media-artifact seam for generator modality adapters (Phase 8: full provider contract). */
  media?: MediaProvider | undefined
  /** Phase 8 P8-M4: sampling progress (0..100) forwarded to the Leg B lifecycle. */
  progress?: ((percent: number) => void) | undefined
  /** Phase 8 P8-M4: aborts when the run is interrupted/cancelled. */
  signal?: AbortSignal | undefined
  /**
   * Cache-node card persistence, bound by the runner to this run's room AND
   * this node's id (absent when the run has no room or no store — offline
   * verification). `append` records this run's arrivals and returns the full
   * card list (including cards stored by previous runs) in card order.
   */
  cache?: {
    /** The node's stored cards, in card order (empty when none). */
    read(): CacheCard[]
    /** Append this run's arrivals; returns the full card list after the append. */
    append(arrivals: CacheArrival[]): CacheCard[]
    /**
     * df19 replace mode: drop the stored cards of ONE source, append the
     * arrivals with fresh seqs (one atomic write); returns the full card list.
     * Absent when the bound store does not persist replacements (offline test
     * stores) — the handler then degrades to plain `append`.
     */
    replaceBySource?(sourceName: string, arrivals: CacheArrival[]): CacheCard[]
  } | undefined
  /**
   * Resolves a prompt-graph node id to its human name for card labels: the
   * node's custom canvas title (`_meta.title`), else its class display name,
   * else the raw id.
   */
  nodeTitle?: ((sourceId: string) => string) | undefined
  /**
   * df14: run THIS control node's imported boolean condition skill and reduce it
   * to a verdict (out-of-process; §7.7 — never in-graph eval). The `args` carry
   * the resolved incoming token text (`input`) plus, for the df14a N-way Switch,
   * the polled edge sequence number (`branch`) and wired fan-out width
   * (`branches`) so the skill makes one boolean decision per edge. Absent when
   * the run has no market/room skill runner (offline verification), in which
   * case a control node applies its documented default (Switch → branch 0). The
   * binding closure logs any lifecycle note; the handler reads only the bool.
   */
  controlVerdict?: ((args: Readonly<Record<string, unknown>>) => Promise<boolean>) | undefined
  /**
   * df14a N-way Switch: the distinct OUTPUT slot indices of THIS node that have
   * at least one wired fan-out edge, ascending — the edge "sequence numbers" the
   * exclusive router polls and emits on. Populated by a runtime that knows the
   * graph edges (the dataflow core); absent on the deprecated batch walk, where
   * the Switch falls back to its nominal 2-way `true`/`false` slots. A
   * merged-output node's real width comes from this list, never the schema.
   */
  outputBranches?: readonly number[] | undefined
  /**
   * Progressive fan-out echo: room-post ONE generated fan-out item the moment
   * it is produced, so the chatroom watches frames land one by one instead of
   * waiting for the whole batch to finish. The runner binds this to the room
   * notifier (absent when the run has no room/notifier — offline verification).
   * A handler that uses it marks the item `echoed` and swaps in the posted uri
   * so the dataflow core does NOT post the same frame a second time.
   * @param item - the produced bytes plus naming for one fan-out item.
   * @param index - the 0-based fan-out position (drives the frame anchor stamp).
   * @returns the posted uri/path, or undefined when persistence failed.
   */
  echoFanoutItem?:
    | ((item: { bytes: Uint8Array; filename: string; mime: string; text?: string | undefined }, index: number) => Promise<{ uri?: string | undefined; path?: string | undefined } | undefined>)
    | undefined
  /**
   * Real montage assembly: resolve a media artifact reference (the
   * workspace-relative `artifacts/<file>` path a persisted clip echo returns)
   * to an ABSOLUTE local file path ffmpeg can read, or `null` when the
   * reference is not a workspace artifact (a remote URL / mxc the assembler
   * handles on its own). Bound by the runner to the room store's
   * {@link WorkspaceStore#artifactPath}; absent without a room/store (offline
   * verification), so `MediaConcat` degrades to its placeholder.
   */
  resolveLocalFile?: ((artifact: string) => string | null) | undefined
  /**
   * Interrupted-run resume: persist the ordered shot-plan line list this
   * Storyboard firing derived, so a later interrupted run can be resumed from
   * the exact missing frame. Bound by the dataflow core to the room store's
   * shot-plan sidecar; absent without a room/store (offline verification).
   * @param lines - the marker-stripped shot lines, in fan-out order.
   */
  noteShotPlan?: ((lines: readonly string[]) => void) | undefined
  /**
   * Interrupted-run resume (REUSED run only): the already-cached storyboard
   * frame uri for one shot line, or `undefined` when that shot has no cached
   * frame yet. The Storyboard fan-out consults this PER ITEM before calling the
   * media seam so a partial Frames cache tops up instead of regenerating.
   * @param shotText - one marker-stripped shot line.
   * @returns the cached frame artifact ref, or undefined to generate.
   */
  reuseFrame?: ((shotText: string) => string | undefined) | undefined
}

/** One node execution result: the ordered output slot artifacts. */
export interface NodeHandlerOutput {
  /**
   * Artifact per output slot index. For a fixed-width node this matches the
   * schema's `outputs` length; a merged-output node (df14a N-way Switch) returns
   * one entry per WIRED fan-out edge (its `outputBranches` width), emitting the
   * token on exactly the selected slot and an empty artifact — filtered out by
   * the emission builder — on every other slot.
   */
  outputs: unknown[]
  /** A short display artifact for the lifecycle log / `executed` payload. */
  artifact?: string | undefined
  /** The media kind/tag produced (`canned` for placeholder paths). */
  media?: string | undefined
  /**
   * The modality tag for the `executed` frame. Passthrough nodes (SaveOutput)
   * INHERIT it from the upstream artifact so the Studio editor renders the
   * matching player; absent = the runner stamps the node's schema modality.
   */
  modality?: string | undefined
  /** Phase 8 P8-M3: raw output bytes from a real GPU backend. */
  bytes?: Uint8Array | undefined
  /** Phase 8 P8-M3: suggested file name for the produced bytes. */
  filename?: string | undefined
  /** Phase 8 P8-M3: MIME type of the produced bytes. */
  mime?: string | undefined
  /**
   * Phase-9 style lexicon: option ids whose axis was superseded by custom
   * axis-bound prose this run (Layer-0, non-destructive). Propagated into the
   * `executed` frame so the Studio editor strikes the preset chip through.
   */
  styleSuperseded?: readonly string[] | undefined
  /**
   * Phase-9 style lexicon: `axis:optionId` pairs whose antonyms collided with
   * custom prose this run (Layer-1, warn-only). Propagated into the `executed`
   * frame so the Studio editor shows a non-blocking warning.
   */
  styleWarnings?: readonly string[] | undefined
  /**
   * Model-B fan-out (Storyboard / Character Sheet): one generated item per
   * entry, in shot/view order. When present, the dataflow core emits ONE
   * single-piece token per item (so every downstream node fires per frame)
   * and posts each item's bytes to the room separately; `outputs`/`artifact`
   * degrade to a summary for the executed frame and the legacy batch walk.
   */
  fanout?: ReadonlyArray<NodeFanoutItem> | undefined
  /**
   * Human progress echo (Phase-10): override the default `[classType] artifact`
   * room echo for this node's executed output.
   *  - `false` → post NOTHING (internal plumbing whose content is already
   *    announced elsewhere — e.g. a `Cache` checkpoint replaying cards, or the
   *    terminal `SaveOutput` whose film already posted as a playable gadget).
   *    This is what silences the incomprehensible `[Cache] [cache 3 card(s)…]`
   *    and `[SaveOutput] [concat …]` machine-tag chatter.
   *  - `{ key, args }` → post the localized human line `t(locale, key, …args)`
   *    (via the notifier's `echoHuman`) instead of the machine framing.
   *  - absent → keep the historical `echoArtifact` behavior.
   */
  echo?: { key: string; args?: readonly (string | number)[] } | false | undefined
}

/** One fan-out item produced by a batch generator (frame or character view). */
export interface NodeFanoutItem {
  /** The generated artifact (backend URL or, once room-posted, its uri). */
  artifact: string
  /** Raw bytes from a real backend (room echo path); absent for canned runs. */
  bytes?: Uint8Array | undefined
  /** Suggested file name for the bytes. */
  filename?: string | undefined
  /** MIME type of the bytes. */
  mime?: string | undefined
  /**
   * The token piece type of this item's emission (`IMAGE` for media fan-out;
   * `TEXT` for the df18 Text Split, whose pieces are prose, not media).
   */
  pieceType?: 'IMAGE' | 'TEXT' | undefined
  /**
   * Skip the per-item room echo entirely (df18 Text Split): pure-text pieces
   * ride their tokens downstream and post NOTHING to the chatroom.
   */
  silent?: boolean | undefined
  /**
   * This item's bytes were ALREADY room-posted by the handler through
   * `ctx.echoFanoutItem` (progressive one-by-one display); `artifact` is the
   * posted uri and the dataflow core must NOT echo it again.
   */
  echoed?: boolean | undefined
  /**
   * The item's own source text (the shot line / view prompt). Rides the
   * executed frame as `bundleTexts` so the Studio Preview can caption each
   * browsed bundle; absent = an image-only bundle.
   */
  text?: string | undefined
}

/** Executes one node class (D4: one adapter per family/modality). */
export interface NodeHandler {
  /**
   * Run one node.
   * @param ctx - raw inputs plus the upstream/model seams.
   * @returns the per-slot outputs and display artifact.
   */
  run(ctx: NodeHandlerContext): Promise<NodeHandlerOutput>
}

/** The process-wide `classType → handler` map (D1 extension point). */
const NODE_HANDLERS = new Map<string, NodeHandler>()

/**
 * Register execution handlers for class types (additive; last writer wins).
 * Called by the built-in adapters at activation and open to future plugins.
 * @param handlers - `classType → handler` entries to merge into the registry.
 */
export function registerNodeHandlers(handlers: Readonly<Record<string, NodeHandler>>): void {
  for (const [classType, handler] of Object.entries(handlers)) NODE_HANDLERS.set(classType, handler)
}

/**
 * Look up the registered handler for a class type.
 * @param classType - the node class to execute.
 * @returns the handler, or `undefined` when none is registered (the runner
 * then falls back to the legacy step path).
 */
export function handlerFor(classType: string): NodeHandler | undefined {
  return NODE_HANDLERS.get(classType)
}
