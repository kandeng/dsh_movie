/**
 * Subroutine execution (Phase 3 §7.5, df17b).
 *
 * The runtime half of the Import node: given a compiled {@link Subroutine}
 * (pure compilation lives in `../subroutine.ts`) and the call site's argument
 * tokens, this runs the closed sub-graph on a NESTED token dataflow engine —
 * binding one argument per synthetic `SubroutineInput` source, executing every
 * member through its registered adapter (never inline code, §7.7), and
 * collecting the exit members' emissions. The nested run has its own budgets
 * and abort signal (threaded from the calling node's binding), so a runaway
 * subroutine is bounded exactly like a top-level run.
 *
 * Lives beside the engine (not in `../subroutine.ts`) because it imports
 * `runDataflow` + `createMovieCoreFactory`; those never import this module, so
 * there is no cycle.
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/subroutine-runner
 */

import type { ExecToken } from '@dsh-movie/protocol'
import {
  SUBROUTINE_INPUT_CLASS,
  checkSubroutineArity,
  type Subroutine,
  type SubroutineRunner,
} from '../subroutine.ts'
import { createMovieCoreFactory, type MovieCoreDeps, type MovieCoreFactory } from './cores.ts'
import { runDataflow, type DataflowEventSink } from './engine.ts'
import type { CoreBinding, CoreResult, CoreSeams, NodeCore, RunBudgets, TokenEmission } from './types.ts'

/** Everything the nested run needs beyond the compiled sub-graph. */
export interface SubroutineRunnerDeps extends Omit<MovieCoreDeps, 'graph'> {
  /** Per-run cost ceilings for the nested run (§7.4). */
  budgets: RunBudgets
  /** Cross-node firing pool cap for the nested run (1 = deterministic). */
  concurrency?: number | undefined
  /**
   * Optional override for the member-node core factory (tests inject
   * deterministic cores). Absent → the real movie core factory over the
   * compiled sub-graph. The synthetic `SubroutineInput` sources are always
   * handled here, never by this factory.
   */
  memberCoreFactory?: MovieCoreFactory | undefined
}

/**
 * Build a {@link SubroutineRunner} bound to a set of core/room seams.
 * @param opts - nested-run budgets + the movie core deps (cache, room, skills).
 * @returns a runner the Import core calls once per firing.
 */
export function createSubroutineRunner(opts: SubroutineRunnerDeps): SubroutineRunner {
  const { budgets, concurrency, memberCoreFactory, ...coreDeps } = opts
  return async (sub: Subroutine, inputs: readonly ExecToken[], binding: CoreBinding, seams: CoreSeams): Promise<{ emissions: TokenEmission[]; artifact: string }> => {
    // Admission (§7.5): the call site must supply exactly the input arity.
    const arity = checkSubroutineArity(sub, inputs.length)
    if (!arity.ok) throw new Error(`Import arity mismatch: ${arity.problem}`)

    // Bind each argument token to its synthetic injection source.
    const injected = new Map<string, ExecToken>()
    for (const b of sub.bindings) {
      const token = inputs[b.index]
      if (token !== undefined) injected.set(b.inputNodeId, token)
    }

    const movieFactory = memberCoreFactory ?? createMovieCoreFactory({ graph: sub.runGraph, ...coreDeps })
    const coreFactory = (classType: string, nodeId: string): NodeCore =>
      classType === SUBROUTINE_INPUT_CLASS ? makeInjectCore(injected.get(nodeId)) : movieFactory(classType, nodeId)

    // Collect the exit members' final emissions via the observer sink (the
    // nested engine does not expose outbound caches after it settles).
    const exitSet = new Set(sub.exitNodes)
    const captured = new Map<string, TokenEmission[]>()
    const sink: DataflowEventSink = {
      tokenExecuting(): void {},
      tokenProgress(): void {},
      tokenExecuted(nodeId: string, _token: ExecToken, result: CoreResult): void {
        if (exitSet.has(nodeId)) captured.set(nodeId, result.emissions)
      },
      tokenFailed(): void {},
      tokenDropped(): void {},
    }

    const outcome = await runDataflow({
      graph: sub.runGraph,
      runId: `${binding.runId}:sub:${sub.name}`,
      coreFactory,
      seams,
      budgets,
      signal: binding.signal,
      sink,
      ...(concurrency === undefined ? {} : { concurrency }),
      ...(coreDeps.roomId === undefined ? {} : { roomId: coreDeps.roomId }),
    })
    if (outcome.status !== 'completed') {
      throw new Error(`subroutine '${sub.name}' did not complete (status: ${outcome.status})`)
    }

    // Fold every exit member's emissions onto the Import's single `out` slot,
    // preserving exit order and per-emission priority (bundle ordering).
    const emissions: TokenEmission[] = []
    for (const exitId of sub.exitNodes) {
      for (const emission of captured.get(exitId) ?? []) {
        emissions.push({
          slot: 0,
          pieces: [...emission.pieces],
          ...(emission.priority === undefined ? {} : { priority: emission.priority }),
        })
      }
    }
    return { emissions, artifact: `[subroutine ${sub.name} → ${String(emissions.length)} output(s)]` }
  }
}

/**
 * The synthetic argument source's core: emits the bound call-site token's
 * pieces verbatim on slot 0, exactly once (it is an input-less source).
 * @param token - the argument token bound to this injection point.
 * @returns a deterministic, model-free core.
 */
function makeInjectCore(token: ExecToken | undefined): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(): Promise<CoreResult> {
      const pieces = token?.pieces ?? []
      return {
        emissions: pieces.length === 0 ? [] : [{ slot: 0, pieces: [...pieces] }],
        artifact: '[subroutine input]',
      }
    },
  }
}
