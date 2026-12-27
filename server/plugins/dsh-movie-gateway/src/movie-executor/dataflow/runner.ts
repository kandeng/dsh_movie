/**
 * Token dataflow runtime — Leg B job runner (Phase 3 §7.6, df07).
 *
 * The dataflow twin of {@link startPromptJob}: same `movie-exec` job kind, same
 * pre-loop lifecycle frames, same terminal frames — but the per-node walk is
 * the token engine (`runDataflow`) and the per-node frames become PER-TOKEN
 * frames carrying the additive `token` field (Leg B stays backward compatible:
 * the batch runner omits it and `useExecStatus` ignores unknown fields).
 *
 * Frame mapping (batch → dataflow):
 * - `executing {node}`        → one per firing, plus the ComfyUI-quirk
 *                               `progress {value:1,max:1}` that batch emits.
 * - `progress {value,max}`    → per-token sampling progress (max 100).
 * - `executed {node,output}`  → per firing; `output` keeps the batch shape
 *                               (`artifact`/`media`/`outputs`/`modality?`/
 *                               `contentRef?`) straight off the CoreResult.
 * - `execution_error`         → ONCE per run (first rejection), with the same
 *                               payload incl. `executed` / `current_inputs`;
 *                               later in-flight failures only hit the job log.
 * - `execution_interrupted`   → on kill, naming the last executing node.
 * - budget / watchdog / deadlock outcomes have no batch precedent: they map to
 *   an honest `execution_error` (`DataflowBudgetError` / `DataflowDeadlockError`)
 *   and a `failed` job — a dataflow run never hangs and never fakes success.
 *
 * Badge aggregation (`badges.ts`) folds the same per-token events into
 * per-node {@link NodeBadge} state for the job summary; sources get the one
 * statically-known expectation (seed = exactly 1 firing).
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/runner
 */

import type { ExecMessage, PromptGraph, RunCostSummary } from '@dsh-movie/protocol'
import type { JobId, JobOutcome } from '@deepseek-ai/dsh-jobs'
import { isModelUnavailable } from '../errors.ts'
import type { RunPromptDeps } from '../runner.ts'
import { createBadgeTracker } from './badges.ts'
import { createMovieCoreFactory } from './cores.ts'
import { runDataflow, type DataflowEventSink, type DataflowOutcome } from './engine.ts'
import { createSubroutineRunner } from './subroutine-runner.ts'
import type { SubroutineResolver } from '../subroutine.ts'
import type { RunBudgets, ToolStep } from './types.ts'

/** The job-surface subset the pure driver needs (the real `Job` satisfies it). */
export interface DataflowJobHooks {
  /** Append a line to the job log. */
  append(text: string, options?: { channel?: string }): void
  /** Update the job's one-line progress label. */
  updateProgress(line: string): void
}

/** Batch runner deps + dataflow tuning knobs. */
export interface RunDataflowPromptDeps extends RunPromptDeps {
  /** Per-run budgets; generous defaults when absent. */
  budgets?: RunBudgets | undefined
  /** Cross-node firing pool cap (1 = deterministic serial order). */
  concurrency?: number | undefined
  /**
   * df17b: resolve an Import node's named subroutine (room workspace/catalog).
   * Absent → an Import fails loudly (no silent pass-through).
   */
  resolveSubroutine?: SubroutineResolver | undefined
  /**
   * df16: the env-scrubbed local-tool seam the Tool node's core invokes.
   * Absent → a Tool node fails loudly (like Import), so an untrusted run can
   * never spawn a child process.
   */
  tool?: ToolStep | undefined
  /**
   * Interrupted-run resume: a REUSED run. When set (and a room cache store is
   * bound), the VideoGenerator core memoizes each clip against the Clips cache
   * by shot text and reuses the cached uri instead of a billable re-generation.
   */
  reuseCache?: boolean | undefined
}

/** Defaults: enough headroom for real runs, tight enough to never hang a room. */
export const DEFAULT_DATAFLOW_BUDGETS: RunBudgets = {
  maxTokens: 10_000,
  maxModelCallsPerNode: 64,
  wallClockMs: 30 * 60 * 1000,
}

/** Which executor walks a submitted prompt graph (df08 routing flag). */
export type ExecRuntime = 'batch' | 'dataflow'

/** The resolved EXEC_RUNTIME configuration. */
export interface ExecRuntimeConfig {
  /** The executor to route `POST /prompt` through. */
  runtime: ExecRuntime
  /** Optional cross-node firing pool cap (dataflow only; 1 = serial). */
  concurrency?: number | undefined
}

/**
 * Read the executor routing flag from the environment (df08, flipped at the
 * df12 cutover).
 *
 * The token dataflow runtime is now the DEFAULT for every acyclic graph (the
 * df09 parity gate + df11 stress suite passed identically against the batch
 * walk). `DSH_EXEC_RUNTIME=batch` opts a host back onto the legacy walk — the
 * escape hatch lives for exactly one release, then the batch walk and this
 * flag's batch branch are deleted. `DSH_EXEC_CONCURRENCY` optionally pins the
 * firing pool (parity runs use 1; unset = the engine default of 4).
 * @param env - the process environment (injectable for tests).
 * @returns the resolved runtime + concurrency.
 */
export function execRuntimeFromEnv(env: NodeJS.ProcessEnv = process.env): ExecRuntimeConfig {
  const raw = (env['DSH_EXEC_RUNTIME'] ?? '').trim().toLowerCase()
  const runtime: ExecRuntime = raw === 'batch' ? 'batch' : 'dataflow'
  const parsed = Number.parseInt((env['DSH_EXEC_CONCURRENCY'] ?? '').trim(), 10)
  return Number.isFinite(parsed) && parsed >= 1 ? { runtime, concurrency: parsed } : { runtime }
}

/**
 * Drive one dataflow run and emit the full Leg B envelope. Pure of the job
 * registry (the caller owns scheduling/cancel) so offline verifiers can assert
 * the exact frame sequence.
 * @param deps - the batch-compatible run deps (+ budgets/concurrency).
 * @param graph - the validated prompt graph.
 * @param order - topological order (progress denominator + badge seeding).
 * @param job - the job log/progress surface.
 * @param signal - abort signal wired to the job's cancel hook.
 * @returns the settled job outcome (batch-compatible statuses).
 */
export async function runDataflowPrompt(
  deps: RunDataflowPromptDeps,
  graph: PromptGraph,
  order: readonly string[],
  job: DataflowJobHooks,
  signal: AbortSignal,
): Promise<JobOutcome> {
  const { promptId, logger } = deps
  const classTypeOf = (nodeId: string): string => graph[nodeId]?.class_type ?? ''

  // Emit the pre-loop lifecycle synchronously (batch parity: a client already
  // on /ws observes the full envelope for this prompt id).
  deps.broadcast([
    { type: 'status', data: { status: { exec_info: { queue_remaining: deps.number } } } },
    { type: 'queued', data: { prompt_id: promptId, number: deps.number } },
    { type: 'execution_start', data: { prompt_id: promptId } },
  ] as ExecMessage[])

  const badges = createBadgeTracker()
  for (const id of order) {
    // Sources fire exactly once (one seed token); everything else is dynamic.
    const spec = graph[id]
    const hasLinkedInput = spec !== undefined && Object.values(spec.inputs ?? {}).some((value): boolean => {
      const tuple = value
      const list = Array.isArray(tuple) && tuple.length > 0 && Array.isArray(tuple[0]) ? tuple : [tuple]
      return list.some((entry): boolean => Array.isArray(entry) && entry.length === 2 && typeof entry[1] === 'number')
    })
    if (!hasLinkedInput) badges.expect(id, 1)
  }

  /** Node ids that completed at least one firing, in first-executed order. */
  const executed: string[] = []
  let lastExecutingId = ''
  let errorBroadcast = false

  /** Broadcast the run's single `execution_error` frame (first failure wins). */
  const broadcastError = (nodeId: string, exceptionType: string, exceptionMessage: string): void => {
    if (errorBroadcast) return
    errorBroadcast = true
    deps.broadcast([{
      type: 'execution_error',
      data: {
        prompt_id: promptId,
        node_id: nodeId,
        node_type: classTypeOf(nodeId),
        exception_type: exceptionType,
        exception_message: exceptionMessage,
        executed,
        current_inputs: (graph[nodeId]?.inputs ?? {}) as Record<string, unknown>,
        current_outputs: {},
      },
    }] as ExecMessage[])
  }

  const sink: DataflowEventSink = {
    tokenExecuting(nodeId, token): void {
      lastExecutingId = nodeId
      badges.executing(nodeId)
      deps.broadcast([
        { type: 'executing', data: { prompt_id: promptId, node: nodeId, token: token.tokenId } },
        { type: 'progress', data: { prompt_id: promptId, node: nodeId, value: 1, max: 1, token: token.tokenId } },
      ] as ExecMessage[])
      job.updateProgress(`${String(executed.length + 1)}/${String(order.length)} ${classTypeOf(nodeId)}`)
    },
    tokenProgress(nodeId, token, percent): void {
      deps.broadcast([{ type: 'progress', data: { prompt_id: promptId, node: nodeId, value: percent, max: 100, token: token.tokenId } }] as ExecMessage[])
    },
    tokenExecuted(nodeId, token, result): void {
      badges.executed(nodeId)
      if (!executed.includes(nodeId)) executed.push(nodeId)
      const output: Record<string, unknown> = {
        artifact: result.artifact ?? '',
        media: result.media ?? 'canned',
        outputs: result.outputs ?? [],
        ...(result.bundleTexts === undefined ? {} : { bundleTexts: result.bundleTexts }),
        ...(result.modality === undefined ? {} : { modality: result.modality }),
        ...(result.contentRef === undefined ? {} : { contentRef: result.contentRef }),
        // Phase-9 style lexicon: the run's Layer-0 supersedence + Layer-1
        // warnings ride the executed record so the Studio editor can strike
        // superseded preset chips through and show warn-only collisions.
        ...(result.styleSuperseded === undefined ? {} : { styleSuperseded: result.styleSuperseded }),
        ...(result.styleWarnings === undefined ? {} : { styleWarnings: result.styleWarnings }),
      }
      deps.broadcast([{ type: 'executed', data: { prompt_id: promptId, node: nodeId, output, token: token.tokenId } }] as ExecMessage[])
      job.append(`[${classTypeOf(nodeId)}] ${String(output['artifact'])}\n`, { channel: 'log' })
    },
    tokenFailed(nodeId, _token, error): void {
      badges.failed(nodeId)
      if (isModelUnavailable(error)) {
        logger.warn('[movie-executor:dataflow] prompt %s node %s: model unavailable (%s)', promptId, nodeId, error.modality)
        broadcastError(nodeId, 'ModelUnavailableError', `${error.message} (reason: ${error.reason}, modality: ${error.modality})`)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      logger.warn('[movie-executor:dataflow] prompt %s failed at node %s: %s', promptId, nodeId, message)
      broadcastError(nodeId, 'MovieExecutorError', message)
    },
    tokenDropped(nodeId, drop): void {
      job.append(`[drop] node ${nodeId}: ${drop.reason} token ${drop.pointer.tokenId} → ${drop.pointer.dstNode}.${drop.pointer.dstSlot}\n`, { channel: 'log' })
    },
  }

  const budgets = deps.budgets ?? DEFAULT_DATAFLOW_BUDGETS
  // df17b: wire the Import node's subroutine runner (a nested token engine over
  // the compiled sub-graph). The resolver (room workspace / catalog) stays
  // optional; absent it an Import fails loudly rather than passing tokens thru.
  const runSubroutine = createSubroutineRunner({
    budgets,
    ...(deps.concurrency === undefined ? {} : { concurrency: deps.concurrency }),
    ...(deps.resolveSkills === undefined ? {} : { resolveSkills: deps.resolveSkills }),
    ...(deps.executeSkills === undefined ? {} : { executeSkills: deps.executeSkills }),
    ...(deps.controlVerdict === undefined ? {} : { controlVerdict: deps.controlVerdict }),
    ...(deps.cache === undefined ? {} : { cacheStore: deps.cache }),
    ...(deps.roomId === undefined ? {} : { roomId: deps.roomId }),
    ...(deps.notifier === undefined ? {} : { notifier: deps.notifier }),
    ...(deps.resolveSubroutine === undefined ? {} : { resolveSubroutine: deps.resolveSubroutine }),
    log: (line): void => job.append(line, { channel: 'log' }),
  })

  const outcome: DataflowOutcome = await runDataflow({
    graph,
    runId: promptId,
    coreFactory: createMovieCoreFactory({
      graph,
      ...(deps.resolveSkills === undefined ? {} : { resolveSkills: deps.resolveSkills }),
      ...(deps.executeSkills === undefined ? {} : { executeSkills: deps.executeSkills }),
      ...(deps.controlVerdict === undefined ? {} : { controlVerdict: deps.controlVerdict }),
      ...(deps.cache === undefined ? {} : { cacheStore: deps.cache }),
      ...(deps.roomId === undefined ? {} : { roomId: deps.roomId }),
      ...(deps.notifier === undefined ? {} : { notifier: deps.notifier }),
      ...(deps.resolveSubroutine === undefined ? {} : { resolveSubroutine: deps.resolveSubroutine }),
      ...(deps.reuseCache === true ? { reuseCache: true } : {}),
      runSubroutine,
      log: (line): void => job.append(line, { channel: 'log' }),
    }),
    seams: {
      availability: deps.availability,
      ...(deps.stepText === undefined ? {} : { text: (classType: string, inputs: Record<string, unknown>): Promise<string> => deps.stepText!(classType, inputs, deps.roomId ?? '') }),
      media: deps.mediaProvider,
      ...(deps.tool === undefined ? {} : { tool: deps.tool }),
    },
    budgets,
    ...(deps.roomId === undefined ? {} : { roomId: deps.roomId }),
    signal,
    sink,
    ...(deps.concurrency === undefined ? {} : { concurrency: deps.concurrency }),
  })

  switch (outcome.status) {
    case 'completed': {
      // Phase 3 §7.8 — rough per-run consumption record. The engine already
      // aggregates everything in RunCounters, so surface a cost glance on the
      // completion frame, the job progress line, the result string, and one
      // job-log line (no journal, no replay/resume — df15 stays dropped).
      const c = outcome.counters
      const cost: RunCostSummary = {
        executed: c.executed,
        emitted: c.emitted,
        delivered: c.delivered,
        dropped: c.dropped,
        failed: c.failed,
        modelCalls: c.modelCalls,
      }
      const costLine = `cost: ${String(c.executed)} firing(s), ${String(c.emitted)} emitted, ${String(c.delivered)} delivered, ${String(c.dropped)} dropped, ${String(c.modelCalls)} model call(s)`
      deps.broadcast([
        { type: 'executing', data: { prompt_id: promptId, node: null } },
        { type: 'execution_success', data: { prompt_id: promptId, cost } },
      ] as ExecMessage[])
      job.append(`${costLine}\n`, { channel: 'log' })
      job.updateProgress(`done: ${String(c.executed)} firing(s), ${String(executed.length)} node(s), ${String(c.modelCalls)} model call(s)`)
      return { status: 'completed', result: `${String(c.executed)} token firing(s) across ${String(executed.length)} node(s); ${costLine}` }
    }
    case 'failed':
      // The sink already broadcast the single execution_error; this guard only
      // fires for engine-level failures that never reached a sink callback.
      broadcastError(outcome.nodeId, 'MovieExecutorError', outcome.message)
      return { status: 'failed', detail: outcome.message }
    case 'killed': {
      deps.broadcast([{ type: 'execution_interrupted', data: { prompt_id: promptId, node_id: lastExecutingId, node_type: classTypeOf(lastExecutingId) } }] as ExecMessage[])
      return { status: 'killed', detail: outcome.detail }
    }
    case 'budget': {
      const message = outcome.limit === 'watchdog'
        ? `run exceeded the ${String(Math.round((deps.budgets ?? DEFAULT_DATAFLOW_BUDGETS).wallClockMs / 1000))}s watchdog`
        : `run exceeded ${outcome.limit} after ${String(outcome.counters.emitted)} token(s)`
      logger.warn('[movie-executor:dataflow] prompt %s budget breach (%s)', promptId, outcome.limit)
      broadcastError(lastExecutingId, 'DataflowBudgetError', message)
      return { status: 'failed', detail: `budget: ${outcome.limit}` }
    }
    case 'deadlock': {
      const residuals = Object.entries(outcome.residuals).map(([nodeId, count]): string => `${nodeId}(${String(count)})`).join(', ')
      const message = `graph stalled with undeliverable tokens: ${residuals}`
      logger.warn('[movie-executor:dataflow] prompt %s deadlock: %s', promptId, residuals)
      broadcastError(Object.keys(outcome.residuals)[0] ?? lastExecutingId, 'DataflowDeadlockError', message)
      return { status: 'failed', detail: message }
    }
  }
}

/**
 * Schedule one prompt graph as a `movie-exec` job on the token dataflow
 * runtime. Drop-in twin of `startPromptJob` (df08 routes between the two via
 * the EXEC_RUNTIME flag); the graph MUST already be validated.
 * @param deps - the batch-compatible run deps (+ budgets/concurrency).
 * @param graph - the validated prompt graph.
 * @param order - node ids in topological order (progress + badges).
 * @returns the registry-issued job id.
 */
export function startDataflowPromptJob(deps: RunDataflowPromptDeps, graph: PromptGraph, order: readonly string[]): JobId {
  return deps.jobs.start({
    kind: 'movie-exec',
    label: deps.label,
    run(job): { cancel(reason?: string): void; done: Promise<JobOutcome> } {
      const controller = new AbortController()
      let cancelReason: string | undefined
      const done = runDataflowPrompt(deps, graph, order, job, controller.signal)
        .then((outcome): JobOutcome => (outcome.status === 'killed' && cancelReason !== undefined ? { ...outcome, detail: cancelReason } : outcome))
      return {
        cancel(reason?: string): void {
          cancelReason = reason
          controller.abort()
        },
        done,
      }
    },
  })
}
