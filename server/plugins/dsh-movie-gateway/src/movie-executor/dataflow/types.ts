/**
 * Token dataflow runtime — core type contract (Phase 3 §7.2).
 *
 * Every graph node becomes a {@link DataflowNode} actor with three components:
 *  1. an inbound priority queue ({@link TokenPriorityQueue}) — pops highest
 *     priority first, FIFO within equal priority (storyboard bundles order by
 *     `-bundle`);
 *  2. an outbound pub-sub cache ({@link OutboundCache}) — the payload LIVES in
 *     the cache; fan-out events carry only a {@link TokenPointer}, and every
 *     linked consumer pulls (notify-all-links, no topic subscriptions);
 *  3. an agent core ({@link NodeCore}) — the 5-step bind → assemble → model →
 *     tool → emit cycle. Deterministic classes wrap their existing D4
 *     {@link NodeHandler}; step 4 (tool) stays a disabled stub until the
 *     sandbox workstream ships.
 *
 * Types only — implementations live in the sibling modules (scheduler,
 * cache store, cores). Termination math (§7.4) relies on the drop ledger:
 * every predicate/duplicate/backpressure drop is accounted, so "all queues
 * empty ∧ zero in-flight ∧ zero pending" is exact.
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/types
 */

import type { ExecToken, TokenPiece } from '@dsh-movie/protocol'
import type { MediaProvider } from '../media-provider.ts'
import type { ModelAvailability } from '../model-catalog.ts'

/* -------------------------------------------------------------------------- */
/* (1) Inbound priority queue                                                  */
/* -------------------------------------------------------------------------- */

/** One queued delivery: the token plus its arrival sequence for FIFO ties. */
export interface QueuedToken {
  /** The delivered token (one per `(emission, link)` pair). */
  token: ExecToken
  /** Per-queue monotonic arrival number; breaks priority ties FIFO. */
  seq: number
}

/**
 * A node's inbound priority queue (§7.2-1). Higher {@link ExecToken.priority}
 * pops first; equal priorities pop in arrival order.
 */
export interface TokenPriorityQueue {
  /** Enqueue a delivery; assigns the next arrival `seq`. */
  push(token: ExecToken): void
  /** Remove and return the highest-priority entry, or `undefined` when empty. */
  pop(): QueuedToken | undefined
  /** The highest-priority entry without removing it. */
  peek(): QueuedToken | undefined
  /** Current queue depth (termination math reads this). */
  readonly size: number
}

/* -------------------------------------------------------------------------- */
/* (2) Outbound pub-sub cache                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The pointer carried by a fan-out notification — the payload itself stays in
 * the producer's {@link OutboundCache} and is PULled by the consumer
 * (notify-all-links + pointer-pull semantics, §7.2-2).
 */
export interface TokenPointer {
  /** Producer node id. */
  srcNode: string
  /** The emission's token id (shared by all deliveries of one emission). */
  tokenId: string
  /** 0-based index of the payload in the producer's outbound cache. */
  index: number
  /** Consumer node id this notification targets. */
  dstNode: string
  /** Consumer input slot this notification lands on. */
  dstSlot: string
}

/**
 * A node's outbound cache (§7.2-2): the append-only per-run payload store that
 * doubles as the pull backlog. Every node has one (generalizing the Cache
 * node's card list); only the `Cache` class additionally persists it through
 * the Leg C `cache/*` surface.
 */
export interface OutboundCache {
  /** Append one emission payload; returns its backlog index. */
  append(token: ExecToken): number
  /** Pull a payload by index; `undefined` when out of range. */
  at(index: number): ExecToken | undefined
  /** The full backlog in append order (replay / late pull). */
  list(): readonly ExecToken[]
  /** Backlog length. */
  readonly length: number
}

/* -------------------------------------------------------------------------- */
/* Drop accounting (termination exactness, §7.4)                               */
/* -------------------------------------------------------------------------- */

/** Why a notified delivery never entered the consumer's queue. */
export type DropReason =
  /** The consumer's inbound predicate rejected the payload (slot-type/sanity guard). */
  | 'predicate'
  /** `(tokenId, dstNode, dstSlot)` was already delivered/queued (dedup). */
  | 'duplicate'
  /** Bounded-queue backpressure shed the delivery (§7.10 policy). */
  | 'backpressure'

/** One accounted drop — a dropped token must never look "missing" to idle detection. */
export interface DropRecord {
  /** The notification that was dropped. */
  pointer: TokenPointer
  /** Why. */
  reason: DropReason
  /** Epoch ms. */
  at: number
}

/** The per-run drop ledger; the scheduler consults it in the idle check. */
export interface DropLedger {
  /** Account one drop. */
  record(drop: DropRecord): void
  /** Total drops, optionally filtered by reason. */
  count(reason?: DropReason | undefined): number
  /** All records in drop order (diagnostics / journal seed for df15). */
  list(): readonly DropRecord[]
}

/* -------------------------------------------------------------------------- */
/* (3) Agent core — the 5-step cycle                                           */
/* -------------------------------------------------------------------------- */

/** Step-1 binding: who/where this core invocation acts as (§7.2-3). */
export interface CoreBinding {
  /** The execution run (= Leg B `prompt_id`). */
  runId: string
  /** This node's prompt-graph id. */
  nodeId: string
  /** This node's class type. */
  classType: string
  /** The room this run belongs to; absent for room-less offline runs. */
  roomId?: string | undefined
  /** The room's workspace directory (session/tool-step root). */
  workspaceDir?: string | undefined
  /** Aborts on run cancel/interrupt (P8-M4 discipline). */
  signal: AbortSignal
}

/** One unit a core wants emitted; the scheduler materializes per-link tokens. */
export interface TokenEmission {
  /** The producer output slot index this emission exits (routing primitive
   * for the future Switch node; 0 for single-output classes). */
  slot: number
  /** The payload pieces — one storyboard bundle = one emission's pieces. */
  pieces: TokenPiece[]
  /** Scheduling priority for the delivered tokens (default 0). */
  priority?: number | undefined
  /** Skill prose to inline for the consumer's step 2. */
  skillProse?: string | undefined
  /** Determinism seed riding with the token (§7.8). */
  seed?: number | undefined
}

/** What the core receives per firing: the popped tokens + static widgets. */
export interface CoreInput {
  /** The popped deliveries — exactly one token per inbound slot of this
   * firing (zip rule); the bundle invariant keeps one bundle per token. */
  tokens: readonly ExecToken[]
  /** The node's literal widget values from the prompt graph. */
  widgets: Record<string, unknown>
}

/**
 * Step-4 local-tool seam (§7.7). ALWAYS the disabled stub until the sandbox
 * workstream (df16) ships: out-of-process, capped, journaled, host-seat
 * gated. No in-process eval anywhere.
 */
export interface ToolStep {
  /** Run one sandboxed tool invocation. */
  invoke(command: string, args: readonly string[]): Promise<{ stdout: string; exitCode: number }>
}

/** Steps 3–4 seams handed to the core (reusing the existing provider contract). */
export interface CoreSeams {
  /** The D15 model-availability gate consulted before any model call. */
  availability: ModelAvailability
  /** Step 3 (text): the real LLM seam (generalizes `StepTextGenerator`). */
  text?: ((classType: string, inputs: Record<string, unknown>) => Promise<string>) | undefined
  /** Step 3 (media): the generator seam (Phase 8 provider contract). */
  media?: MediaProvider | undefined
  /** Step 4: local tool — `undefined` (disabled) until df16. */
  tool?: ToolStep | undefined
  /** Sampling progress (0..100) folded into the per-token `progress` frame. */
  progress?: ((percent: number) => void) | undefined
}

/** One core invocation result. */
export interface CoreResult {
  /** The emissions to fan out (empty = a pure sink, e.g. SaveOutput). */
  emissions: TokenEmission[]
  /** Short display artifact for the `executed` frame / job log. */
  artifact?: string | undefined
  /** The media kind/tag produced (`canned` for placeholder paths, `false`
   * for legacy text steps — mirrors the batch runner's `executed` payload). */
  media?: string | false | undefined
  /** Per-output-slot artifacts, batch-runner style, for the `executed` frame. */
  outputs?: unknown[] | undefined
  /**
   * Model-B fan-out: one source text per emitted bundle, aligned with the
   * `outputs[0]` artifact list. Rides the `executed` frame as `bundleTexts` so
   * the Studio Preview can caption each browsed bundle; absent/empty entry =
   * an image-only bundle (the degenerate text-less case).
   */
  bundleTexts?: readonly string[] | undefined
  /** Node modality tag for the `executed` frame (`text`/`image`/…). */
  modality?: string | undefined
  /** P8-M3 room-post reference (`{origin, uri, mime?, name?}`) when real media
   * bytes were echoed into the room and the artifact became the posted URI. */
  contentRef?: Record<string, unknown> | undefined
  /** P8-M3: raw output bytes from a real GPU backend (room echo path). */
  bytes?: Uint8Array | undefined
  /** P8-M3: suggested file name for the produced bytes. */
  filename?: string | undefined
  /** P8-M3: MIME type of the produced bytes. */
  mime?: string | undefined
  /** Phase-9: preset option ids superseded this run by custom axis prose
   * (Layer-0 arbitration, non-destructive — reported, never persisted). */
  styleSuperseded?: readonly string[] | undefined
  /** Phase-9: warn-only lexical collisions as `axis:optionId` (Layer-1). */
  styleWarnings?: readonly string[] | undefined
}

/**
 * The 5-step agent core (§7.2-3): bind (via {@link CoreBinding}) → assemble
 * prompt (from `tokens.pieces` + `widgets` + inlined `skillProse`) → remote
 * model (step 3, via {@link CoreSeams}) → local tool (step 4, stubbed) →
 * assemble emissions + append to the outbound cache (the scheduler performs
 * the append/notify; the core just returns {@link CoreResult}).
 */
export interface NodeCore {
  /** True when this core calls a remote model (per-node model-call budget). */
  readonly usesModel: boolean
  /** True when this core may call a local tool (host-seat gate; df16). */
  readonly usesTool: boolean
  /**
   * df14b Loop — OR-readiness. When true the engine fires this node as soon as
   * ANY linked input slot holds a token (popping one token per non-empty slot,
   * best-effort) instead of the default zip-wave rule (every linked slot ready,
   * one full wave per firing). This is what lets a control node re-fire on its
   * own feedback wave: the Loop's `feedback` back-edge arrives alone after the
   * group exit, with no matching `in` token, and must still trigger a firing.
   * Absent/false keeps the existing zip-wave semantics for every other class.
   */
  readonly fireOnAny?: boolean | undefined
  /** Run one firing. Must reject (never hang) on malformed token shape. */
  invoke(input: CoreInput, binding: CoreBinding, seams: CoreSeams): Promise<CoreResult>
  /**
   * Real montage assembly: a FINAL pass invoked ONCE per node at engine
   * quiescence (every queue drained, nothing in flight, no failure/budget/
   * abort). A stateful core (MediaConcat) accumulates its per-firing inputs
   * during `invoke` — which emits nothing — then assembles + emits the result
   * here so the downstream SaveOutput still fires on the re-entered loop.
   * Absent for stateless cores; returning `undefined` emits nothing (no-op).
   * Must resolve (never hang) — the engine awaits it inline at the idle point.
   */
  flush?(binding: CoreBinding, seams: CoreSeams): Promise<CoreResult | undefined>
}

/* -------------------------------------------------------------------------- */
/* Node aggregate + run-level contracts                                        */
/* -------------------------------------------------------------------------- */

/**
 * The pseudo-slot carrying a source node's ignition seed (a node with no
 * linked inputs fires exactly once on its seed token).
 */
export const SEED_SLOT = '*'

/**
 * One instantiated graph node in the dataflow runtime (the §7.2 triple).
 *
 * Inbound queues are keyed by INPUT SLOT NAME so the engine can apply the
 * zip-firing rule: a node is READY when every slot queue that has ever
 * received a delivery is non-empty, and one firing consumes exactly one
 * token per slot (highest priority first). A single-slot consumer therefore
 * fires per token (bundle streaming); a multi-slot join fires per complete
 * wave (batch parity). Source nodes hold only the {@link SEED_SLOT} queue.
 */
export interface DataflowNode {
  /** Prompt-graph node id. */
  readonly id: string
  /** The node's class type. */
  readonly classType: string
  /** (1) inbound priority queues, keyed by input slot name. */
  readonly inboundBySlot: ReadonlyMap<string, TokenPriorityQueue>
  /** (2) outbound pub-sub cache. */
  readonly outbound: OutboundCache
  /** (3) agent core. */
  readonly core: NodeCore
}

/** Per-run cost ceilings (§7.4) — a breach settles the job `failed`, never a hang. */
export interface RunBudgets {
  /** Max tokens materialized across the run. */
  maxTokens: number
  /** Max remote-model calls per node per run. */
  maxModelCallsPerNode: number
  /** Wall-clock watchdog (ms) for the whole run. */
  wallClockMs: number
}

/** Live run counters feeding termination + `expectedTokens` progress (§7.6). */
export interface RunCounters {
  /** Emissions materialized into delivery tokens. */
  emitted: number
  /** Deliveries enqueued into consumer queues. */
  delivered: number
  /** Deliveries accounted by the {@link DropLedger}. */
  dropped: number
  /** Core invocations that completed. */
  executed: number
  /** Core invocations that rejected. */
  failed: number
  /** Remote-model calls made (budget enforcement). */
  modelCalls: number
  /** Tokens currently popped-but-not-settled (zero at idle). */
  inFlight: number
}

/** Server-side per-node badge state aggregated from token statuses (§7.6). */
export interface NodeBadge {
  /** `error` if any token errored; `running` while any token is in flight;
   * `success` when every expected token executed; else `idle`. */
  status: 'idle' | 'running' | 'success' | 'error'
  /** Tokens executed (or errored) so far — the `progress.value`. */
  doneTokens: number
  /** Admission-time estimate, revised as tokens materialize — `progress.max`. */
  expectedTokens: number
}
