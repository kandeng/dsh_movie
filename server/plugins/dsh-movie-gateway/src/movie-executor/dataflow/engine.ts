/**
 * Token dataflow runtime — per-run scheduler/engine (Phase 3 §7.2–§7.4).
 *
 * Instantiates one {@link DataflowNode} actor per prompt-graph node, wires the
 * link set as the subscription list (notify-all-links + pointer pull), and
 * drives firings until the run settles. Semantics encoded here:
 *
 * - **Actor serialization**: at most ONE firing per node at a time; different
 *   nodes fire concurrently up to the pool cap (`concurrency`, default 4;
 *   `1` = fully deterministic serial mode for the parity suite).
 * - **Zip-wave firing rule**: per linked input slot, one "wave" consumes one
 *   token per feeding link (variadic slots with N links consume N). A node is
 *   READY when every linked slot's queue holds at least one full wave. A
 *   single-link slot therefore fires per token (bundle streaming), a
 *   multi-link join fires per complete wave (batch parity).
 * - **Source ignition**: nodes with no linked inputs receive one seed token
 *   on the {@link SEED_SLOT} pseudo-queue and fire exactly once.
 * - **Fan-out**: every emission is materialized into one {@link ExecToken}
 *   per link leaving the output slot, appended to the producer's outbound
 *   cache (the pull backlog), and delivered with dedup by
 *   `(tokenId, dstNode, dstSlot)`; drops are accounted in the ledger so idle
 *   detection stays exact.
 * - **Termination (§7.4)**: the run settles `completed` when every queue is
 *   empty and zero firings are in flight; a budget breach (max tokens, max
 *   model calls per node, wall-clock watchdog) settles `budget` — never a
 *   hang; unbalanced residual queues settle `deadlock` with diagnostics; the
 *   first core rejection drains in-flight firings then settles `failed`.
 *
 * The engine emits {@link DataflowEventSink} callbacks per token; mapping
 * those onto the Leg B envelope (with server-side badge aggregation) is the
 * df07 adapter — the engine itself never touches WebSockets.
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/engine
 */

import { tokenDeliveryKey, type ExecToken, type PromptGraph, type TokenPiece } from '@dsh-movie/protocol'
import { outputSlotSchema } from '../registry.ts'
import type { MediaProvider } from '../media-provider.ts'
import { createDropLedger } from './drops.ts'
import { createOutboundCache } from './outbound.ts'
import { createTokenPriorityQueue } from './queue.ts'
import {
  SEED_SLOT,
  type CoreBinding,
  type CoreResult,
  type CoreSeams,
  type DataflowNode,
  type DropLedger,
  type NodeCore,
  type OutboundCache,
  type RunBudgets,
  type RunCounters,
  type TokenEmission,
  type TokenPointer,
  type TokenPriorityQueue,
} from './types.ts'

/* -------------------------------------------------------------------------- */
/* Public contracts                                                            */
/* -------------------------------------------------------------------------- */

/** Per-token observer callbacks (df07 maps these onto the Leg B envelope). */
export interface DataflowEventSink {
  /** A firing started for this token. */
  tokenExecuting(nodeId: string, token: ExecToken): void
  /** Sampling progress (0..100) for the in-flight token. */
  tokenProgress(nodeId: string, token: ExecToken, percent: number): void
  /** A firing completed; the emissions were already fanned out. */
  tokenExecuted(nodeId: string, token: ExecToken, result: CoreResult): void
  /** A firing rejected. */
  tokenFailed(nodeId: string, token: ExecToken, error: Error): void
  /** A notified delivery was dropped (dedup/predicate/backpressure). */
  tokenDropped(nodeId: string, drop: { pointer: TokenPointer; reason: string }): void
}

/** Builds the core for one graph node (df06 wires the real adapters). */
export interface CoreFactory {
  (classType: string, nodeId: string): NodeCore
}

/** Everything the engine needs to drive one run. */
export interface DataflowRunDeps {
  /** The validated, flattened prompt graph. */
  graph: PromptGraph
  /** The execution run id (= Leg B `prompt_id`). */
  runId: string
  /** Core construction seam. */
  coreFactory: CoreFactory
  /** Steps 3–4 provider seams (shared; the engine wraps them per node for
   * model-call accounting and per-token progress binding). */
  seams: CoreSeams
  /** Per-run cost ceilings (§7.4). */
  budgets: RunBudgets
  /** The room this run belongs to (step-1 binding). */
  roomId?: string | undefined
  /** The room's workspace directory (step-1 binding). */
  workspaceDir?: string | undefined
  /** Aborts the run (cancel-on-disconnect / user cancel). */
  signal: AbortSignal
  /** Per-token observer; defaults to a no-op sink. */
  sink?: DataflowEventSink | undefined
  /** Cross-node pool cap; at most one firing per node regardless. Default 4. */
  concurrency?: number | undefined
}

/** How the run settled (mirrors the batch job outcomes plus dataflow-only ends). */
export type DataflowOutcome =
  | { status: 'completed'; counters: RunCounters }
  | { status: 'failed'; nodeId: string; message: string; counters: RunCounters }
  | { status: 'killed'; detail: string; counters: RunCounters }
  | { status: 'budget'; limit: 'maxTokens' | 'maxModelCallsPerNode' | 'watchdog'; counters: RunCounters }
  | { status: 'deadlock'; residuals: Record<string, number>; counters: RunCounters }

/* -------------------------------------------------------------------------- */
/* Graph wiring helpers                                                        */
/* -------------------------------------------------------------------------- */

/** Narrow an input value to a ComfyUI link tuple (same rule as validate.ts). */
function isLink(value: unknown): value is [string | number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (typeof value[0] === 'string' || typeof value[0] === 'number') &&
    typeof value[1] === 'number'
  )
}

/** The ordered link tuples an input value carries (empty = widget literal). */
function linksOf(value: unknown): ReadonlyArray<[string | number, number]> {
  if (isLink(value)) return [value]
  if (Array.isArray(value) && value.length > 0 && value.every(isLink)) {
    return value as Array<[string | number, number]>
  }
  return []
}

/** One fan-out subscription: producer `(node, slotIndex)` → consumer `(node, slot)`. */
interface Edge {
  dstNode: string
  dstSlot: string
}

/** Per-node mutable runtime state held by the engine. */
interface NodeRuntime {
  node: DataflowNode
  queues: Map<string, TokenPriorityQueue>
  /** Linked input slot → number of feeding links (= tokens per wave). */
  expectedPerWave: Map<string, number>
  /** Literal widget values (inputs minus link tuples). */
  widgets: Record<string, unknown>
  binding: CoreBinding
  firing: boolean
  modelCalls: number
  emissionSeq: number
  /** df14b: OR-readiness control node (Loop) — fires when any slot holds a token. */
  fireOnAny: boolean
  /** Real montage: latched once the quiescence flush pass has run for this node. */
  flushed: boolean
}

/**
 * Build the fan-out edge table: `(srcNode, srcSlotIndex) → Edge[]`.
 * @param graph - the validated prompt graph.
 * @returns the subscription table — the link set IS the subscription list.
 */
function buildEdgeMap(graph: PromptGraph): Map<string, Map<number, Edge[]>> {
  const edges = new Map<string, Map<number, Edge[]>>()
  for (const [id, node] of Object.entries(graph)) {
    for (const [inputKey, value] of Object.entries((node.inputs ?? {}) as Record<string, unknown>)) {
      for (const tuple of linksOf(value)) {
        const srcNode = String(tuple[0])
        const srcSlot = tuple[1]
        let bySlot = edges.get(srcNode)
        if (bySlot === undefined) {
          bySlot = new Map<number, Edge[]>()
          edges.set(srcNode, bySlot)
        }
        const list = bySlot.get(srcSlot)
        if (list === undefined) bySlot.set(srcSlot, [{ dstNode: id, dstSlot: inputKey }])
        else list.push({ dstNode: id, dstSlot: inputKey })
      }
    }
  }
  return edges
}

/* -------------------------------------------------------------------------- */
/* Engine                                                                      */
/* -------------------------------------------------------------------------- */

const NOOP_SINK: DataflowEventSink = {
  tokenExecuting(): void {},
  tokenProgress(): void {},
  tokenExecuted(): void {},
  tokenFailed(): void {},
  tokenDropped(): void {},
}

/**
 * Drive one prompt graph on the token dataflow runtime.
 * @param deps - graph, cores, seams, budgets, abort signal, observer.
 * @returns how the run settled, with the final counters.
 */
export async function runDataflow(deps: DataflowRunDeps): Promise<DataflowOutcome> {
  const { graph, runId, budgets } = deps
  const sink = deps.sink ?? NOOP_SINK
  const poolCap = Math.max(1, deps.concurrency ?? 4)
  const edgeMap = buildEdgeMap(graph)
  const drops: DropLedger = createDropLedger()
  const deliveredKeys = new Set<string>()
  const counters: RunCounters = {
    emitted: 0,
    delivered: 0,
    dropped: 0,
    executed: 0,
    failed: 0,
    modelCalls: 0,
    inFlight: 0,
  }

  /* -- abort plumbing: outer signal ∨ watchdog ---------------------------- */
  const internal = new AbortController()
  let watchdogFired = false
  const forwardAbort = (): void => internal.abort()
  if (deps.signal.aborted) internal.abort()
  else deps.signal.addEventListener('abort', forwardAbort, { once: true })
  const watchdog = setTimeout((): void => {
    watchdogFired = true
    internal.abort()
  }, budgets.wallClockMs)

  /* -- instantiate one actor per node -------------------------------------- */
  const runtimes = new Map<string, NodeRuntime>()
  const nodeOrder: string[] = []
  for (const [id, spec] of Object.entries(graph)) {
    const classType = spec.class_type
    const queues = new Map<string, TokenPriorityQueue>()
    const expectedPerWave = new Map<string, number>()
    const widgets: Record<string, unknown> = {}
    for (const [inputKey, value] of Object.entries((spec.inputs ?? {}) as Record<string, unknown>)) {
      const links = linksOf(value)
      if (links.length === 0) {
        widgets[inputKey] = value
        continue
      }
      queues.set(inputKey, createTokenPriorityQueue())
      expectedPerWave.set(inputKey, links.length)
    }
    if (queues.size === 0) queues.set(SEED_SLOT, createTokenPriorityQueue())
    const core = deps.coreFactory(classType, id)
    const binding: CoreBinding = {
      runId,
      nodeId: id,
      classType,
      ...(deps.roomId === undefined ? {} : { roomId: deps.roomId }),
      ...(deps.workspaceDir === undefined ? {} : { workspaceDir: deps.workspaceDir }),
      signal: internal.signal,
    }
    const outbound: OutboundCache = createOutboundCache()
    const node: DataflowNode = { id, classType, inboundBySlot: queues, outbound, core }
    runtimes.set(id, {
      node,
      queues,
      expectedPerWave,
      widgets,
      binding,
      firing: false,
      modelCalls: 0,
      emissionSeq: 0,
      fireOnAny: core.fireOnAny === true,
      flushed: false,
    })
    nodeOrder.push(id)
  }

  /* -- seed the sources ----------------------------------------------------- */
  for (const id of nodeOrder) {
    const runtime = runtimes.get(id) as NodeRuntime
    if (runtime.expectedPerWave.size > 0) continue
    const seedQueue = runtime.queues.get(SEED_SLOT) as TokenPriorityQueue
    seedQueue.push({
      tokenId: `${runId}:seed:${id}`,
      runId,
      srcNode: id,
      dstNode: id,
      dstSlot: SEED_SLOT,
      priority: 0,
      pieces: [],
      attempt: 0,
    })
  }

  /* -- settle state ---------------------------------------------------------- */
  let failure: { nodeId: string; message: string } | undefined
  let budgetBreach: 'maxTokens' | 'maxModelCallsPerNode' | 'watchdog' | undefined

  /** Whether every expected slot holds a full wave (zip-firing readiness). */
  function isReady(runtime: NodeRuntime): boolean {
    if (runtime.firing) return false
    // df14b OR-readiness: a control node (Loop) fires as soon as ANY linked slot
    // holds a token, so it can re-fire on its own feedback wave without a zip.
    if (runtime.fireOnAny) {
      for (const queue of runtime.queues.values()) {
        if (queue.size > 0) return true
      }
      return false
    }
    for (const [slot, perWave] of runtime.expectedPerWave) {
      const queue = runtime.queues.get(slot)
      if (queue === undefined || queue.size < perWave) return false
    }
    // Source nodes: ready while their seed queue holds the ignition token.
    if (runtime.expectedPerWave.size === 0) {
      const seed = runtime.queues.get(SEED_SLOT)
      return seed !== undefined && seed.size > 0
    }
    return true
  }

  /** Pop one wave: `expectedPerWave(slot)` tokens per linked slot, or the seed. */
  function popWave(runtime: NodeRuntime): ExecToken[] {
    const tokens: ExecToken[] = []
    // df14b OR-readiness: drain EVERY queued token from each non-empty linked
    // slot (priority order preserved), so one firing carries the full set of
    // newly-arrived requests and/or the prior feedback. The control core holds
    // any surplus in its own state and re-emits one pass at a time.
    if (runtime.fireOnAny) {
      for (const queue of runtime.queues.values()) {
        let popped = queue.pop()
        while (popped !== undefined) {
          tokens.push(popped.token)
          popped = queue.pop()
        }
      }
      return tokens
    }
    if (runtime.expectedPerWave.size === 0) {
      const popped = (runtime.queues.get(SEED_SLOT) as TokenPriorityQueue).pop()
      if (popped !== undefined) tokens.push(popped.token)
      return tokens
    }
    for (const [slot, perWave] of runtime.expectedPerWave) {
      const queue = runtime.queues.get(slot) as TokenPriorityQueue
      for (let i = 0; i < perWave; i++) {
        const popped = queue.pop()
        if (popped !== undefined) tokens.push(popped.token)
      }
    }
    return tokens
  }

  /** Materialize + fan out one emission over its slot's link set. */
  function fanOut(runtime: NodeRuntime, emission: TokenEmission): void {
    const tokenId = `${runId}:${runtime.node.id}:e${runtime.emissionSeq++}`
    const edges = edgeMap.get(runtime.node.id)?.get(emission.slot) ?? []
    const slotType = outputSlotSchema(runtime.node.classType, emission.slot)?.type
    for (const edge of edges) {
      const pieces: TokenPiece[] = emission.pieces.map((piece): TokenPiece => ({
        ...piece,
        ...(piece.type === undefined && slotType !== undefined ? { type: slotType } : {}),
      }))
      const token: ExecToken = {
        tokenId,
        runId,
        srcNode: runtime.node.id,
        srcSlot: emission.slot,
        dstNode: edge.dstNode,
        dstSlot: edge.dstSlot,
        priority: emission.priority ?? 0,
        pieces,
        ...(emission.skillProse === undefined ? {} : { skillProse: emission.skillProse }),
        ...(emission.seed === undefined ? {} : { seed: emission.seed }),
        attempt: 0,
        idempotencyKey: `${tokenId}:${edge.dstNode}:${edge.dstSlot}`,
      }
      counters.emitted++
      if (counters.emitted > budgets.maxTokens) {
        budgetBreach ??= 'maxTokens'
        internal.abort()
        return
      }
      // Notify-all-links: the payload lands in the producer's outbound cache
      // (the pull backlog); the delivery is deduped by (tokenId, dst, slot).
      const index = runtime.node.outbound.append(token)
      const pointer: TokenPointer = {
        srcNode: runtime.node.id,
        tokenId,
        index,
        dstNode: edge.dstNode,
        dstSlot: edge.dstSlot,
      }
      const key = tokenDeliveryKey(token)
      const consumer = runtimes.get(edge.dstNode)
      const consumerQueue = consumer?.queues.get(edge.dstSlot)
      if (deliveredKeys.has(key)) {
        accountDrop(edge.dstNode, pointer, 'duplicate')
        continue
      }
      if (consumer === undefined || consumerQueue === undefined) {
        // Predicate drop: unknown consumer/slot (post-validation this means a
        // core emitted on a slot the graph does not wire — accounted, not lost).
        accountDrop(edge.dstNode, pointer, 'predicate')
        continue
      }
      deliveredKeys.add(key)
      consumerQueue.push(token)
      counters.delivered++
    }
  }

  /** Record one accounted drop (ledger + sink + counter). */
  function accountDrop(nodeId: string, pointer: TokenPointer, reason: 'predicate' | 'duplicate' | 'backpressure'): void {
    const drop = { pointer, reason, at: Date.now() }
    drops.record(drop)
    counters.dropped++
    sink.tokenDropped(nodeId, { pointer, reason })
  }

  /** One node firing: pop a wave, invoke the core, fan out its emissions. */
  async function fire(runtime: NodeRuntime): Promise<void> {
    const tokens = popWave(runtime)
    if (tokens.length === 0) return
    const primary = tokens[0] as ExecToken
    const nodeId = runtime.node.id
    runtime.firing = true
    counters.inFlight++
    sink.tokenExecuting(nodeId, primary)
    // Per-firing seam wrappers: model-call accounting + token-bound progress.
    const seams = wrapSeams(deps.seams, {
      onModelCall: (): void => {
        runtime.modelCalls++
        counters.modelCalls++
      },
      onProgress: (percent: number): void => {
        sink.tokenProgress(nodeId, primary, percent)
      },
    })
    try {
      if (runtime.node.core.usesModel && runtime.modelCalls >= budgets.maxModelCallsPerNode) {
        budgetBreach ??= 'maxModelCallsPerNode'
        internal.abort()
        throw new Error(`model-call budget exhausted on node ${nodeId}`)
      }
      const input = { tokens, widgets: runtime.widgets }
      const result = await runtime.node.core.invoke(input, runtime.binding, seams)
      for (const emission of result.emissions) fanOut(runtime, emission)
      counters.executed++
      sink.tokenExecuted(nodeId, primary, result)
    } catch (error) {
      counters.failed++
      const err = error instanceof Error ? error : new Error(String(error))
      sink.tokenFailed(nodeId, primary, err)
      if (budgetBreach === undefined && !internal.signal.aborted) {
        failure ??= { nodeId, message: err.message }
      }
    } finally {
      runtime.firing = false
      counters.inFlight--
    }
  }

  /**
   * Real montage: the quiescence flush pass for ONE stateful node. Invokes the
   * core's optional `flush` exactly once (latched via `runtime.flushed`), fans
   * out any emissions so a downstream node (SaveOutput) re-enters the loop and
   * fires, and reports the executed frame through the sink on a synthetic token.
   * @returns true when the flush emitted at least one token.
   */
  async function flushNode(runtime: NodeRuntime): Promise<boolean> {
    const core = runtime.node.core
    if (core.flush === undefined || runtime.flushed) return false
    runtime.flushed = true
    const nodeId = runtime.node.id
    const synth: ExecToken = {
      tokenId: `${runId}:${nodeId}:flush`,
      runId,
      srcNode: nodeId,
      srcSlot: 0,
      dstNode: nodeId,
      dstSlot: SEED_SLOT,
      priority: 0,
      pieces: [],
      attempt: 0,
      idempotencyKey: `${runId}:${nodeId}:flush`,
    }
    const seams = wrapSeams(deps.seams, {
      onModelCall: (): void => {
        runtime.modelCalls++
        counters.modelCalls++
      },
      onProgress: (): void => {
        /* a flush is a single assembly step; no sampling progress to report */
      },
    })
    try {
      const result = await core.flush(runtime.binding, seams)
      if (result === undefined) return false
      for (const emission of result.emissions) fanOut(runtime, emission)
      counters.executed++
      sink.tokenExecuted(nodeId, synth, result)
      return result.emissions.length > 0
    } catch (error) {
      counters.failed++
      const err = error instanceof Error ? error : new Error(String(error))
      sink.tokenFailed(nodeId, synth, err)
      if (budgetBreach === undefined && !internal.signal.aborted) {
        failure ??= { nodeId, message: err.message }
      }
      return false
    }
  }

  /** Snapshot the counters for an outcome payload. */
  const snapshot = (): RunCounters => ({ ...counters })

  /** Residual queued tokens per node (deadlock diagnostics). */
  function residuals(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [id, runtime] of runtimes) {
      let total = 0
      for (const queue of runtime.queues.values()) total += queue.size
      if (total > 0) out[id] = total
    }
    return out
  }

  /* -- main loop: launch ready firings, await progress, detect settle ------- */
  let rrCursor = 0
  const active = new Set<Promise<void>>()
  try {
    for (;;) {
      if (budgetBreach !== undefined) break
      if (failure !== undefined && active.size === 0) break
      if (internal.signal.aborted && active.size === 0) break

      // Launch phase: round-robin over ready nodes while the pool has room.
      for (let scanned = 0; scanned < nodeOrder.length && active.size < poolCap; scanned++) {
        const id = nodeOrder[(rrCursor + scanned) % nodeOrder.length] as string
        const runtime = runtimes.get(id) as NodeRuntime
        if (runtime.firing || !isReady(runtime)) continue
        if (failure !== undefined || budgetBreach !== undefined || internal.signal.aborted) break
        rrCursor = (rrCursor + scanned + 1) % nodeOrder.length
        const promise = fire(runtime).then((): void => {
          active.delete(promise)
        })
        active.add(promise)
      }

      if (active.size > 0) {
        await Promise.race(active)
        continue
      }

      // Idle point: no firing in flight and nothing launchable.
      const anyReady = nodeOrder.some((id): boolean => isReady(runtimes.get(id) as NodeRuntime))
      if (anyReady) continue // pool was full a moment ago; re-scan

      // Real montage: at true quiescence give every stateful core ONE final
      // flush pass (MediaConcat assembles its accumulated clips here). A flush
      // emission re-enters the loop so the downstream SaveOutput still fires;
      // the per-node `flushed` latch keeps this from repeating on the next idle.
      if (failure === undefined && budgetBreach === undefined && !internal.signal.aborted) {
        let emittedAny = false
        for (const id of nodeOrder) {
          const runtime = runtimes.get(id) as NodeRuntime
          if (runtime.node.core.flush === undefined || runtime.flushed) continue
          if (await flushNode(runtime)) emittedAny = true
        }
        if (emittedAny) continue
      }

      const left = residuals()
      if (Object.keys(left).length > 0 && failure === undefined && budgetBreach === undefined && !internal.signal.aborted) {
        return { status: 'deadlock', residuals: left, counters: snapshot() }
      }
      break
    }
  } finally {
    clearTimeout(watchdog)
    deps.signal.removeEventListener('abort', forwardAbort)
  }

  if (budgetBreach !== undefined) return { status: 'budget', limit: budgetBreach, counters: snapshot() }
  if (watchdogFired) return { status: 'budget', limit: 'watchdog', counters: snapshot() }
  if (internal.signal.aborted) return { status: 'killed', detail: 'cancelled', counters: snapshot() }
  if (failure !== undefined) return { status: 'failed', nodeId: failure.nodeId, message: failure.message, counters: snapshot() }
  return { status: 'completed', counters: snapshot() }
}

/** Wrap the shared seams with per-firing accounting hooks. */
function wrapSeams(
  seams: CoreSeams,
  hooks: { onModelCall(): void; onProgress(percent: number): void },
): CoreSeams {
  const textSeam = seams.text
  const mediaSeam = seams.media
  const wrappedMedia: MediaProvider | undefined =
    mediaSeam === undefined
      ? undefined
      : {
          generate(step, inputs, mediaHooks) {
            hooks.onModelCall()
            return mediaSeam.generate(step, inputs, mediaHooks)
          },
        }
  return {
    availability: seams.availability,
    ...(textSeam === undefined
      ? {}
      : {
          text: async (classType: string, inputs: Record<string, unknown>): Promise<string> => {
            hooks.onModelCall()
            return textSeam(classType, inputs)
          },
        }),
    ...(wrappedMedia === undefined ? {} : { media: wrappedMedia }),
    ...(seams.tool === undefined ? {} : { tool: seams.tool }),
    progress: (percent: number): void => {
      hooks.onProgress(percent)
    },
  }
}
