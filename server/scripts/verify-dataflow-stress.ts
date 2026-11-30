/**
 * Offline stress + fairness verifier for the token dataflow engine (df11).
 *
 * Complements `verify-dataflow-engine.ts` (semantics) with SCALE checks:
 *
 *  S1. a 200-node layered graph (20 sources → 160 two-slot joins → 20
 *      eight-slot sinks) completes on both the serial pool (concurrency 1,
 *      deterministic) and the default pool (concurrency 4), with exact
 *      counters and per-sink zip-wave integrity (one firing, 8 tokens);
 *  S2. two rooms multiplexed on one host loop: a light run is NOT starved by
 *      a slow concurrent run — it settles first and the heavy run keeps
 *      firing afterwards (no global lock, per-run pools);
 *  S3. a 500-token bundle stream through a single link preserves strict
 *      priority order across 500 firings of one consumer.
 *
 * Fully offline — no host, no providers, no Matrix. Run from `server/`:
 *   node --experimental-strip-types scripts/verify-dataflow-stress.ts
 */

import type { ExecToken, PromptGraph } from '@dsh-movie/protocol'
import { runDataflow, type DataflowEventSink } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/engine.ts'
import type {
  CoreInput,
  CoreResult,
  NodeCore,
  RunBudgets,
  TokenEmission,
} from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/types.ts'
import type { ModelAvailability } from '../plugins/dsh-movie-gateway/src/movie-executor/model-catalog.ts'

/* -------------------------------------------------------------------------- */
/* Harness                                                                      */
/* -------------------------------------------------------------------------- */

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

const sleep = async (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const AVAILABILITY: ModelAvailability = { for: (): 'available' => 'available' }

const STRESS_BUDGETS: RunBudgets = { maxTokens: 50_000, maxModelCallsPerNode: 10, wallClockMs: 60_000 }

/* -------------------------------------------------------------------------- */
/* Test cores                                                                   */
/* -------------------------------------------------------------------------- */

/** Emits `count` bundle tokens (priority -i so bundle 0 pops first). */
function sourceCore(count: number): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(): Promise<CoreResult> {
      const emissions: TokenEmission[] = [...Array(count).keys()].map((i): TokenEmission => ({
        slot: 0,
        pieces: [{ artifact: `b${i}`, bundle: i }],
        priority: -i,
      }))
      return { emissions, artifact: `source×${count}` }
    },
  }
}

/** Forwards every popped piece on output slot 0 (no delay). */
const echoCore: NodeCore = {
  usesModel: false,
  usesTool: false,
  async invoke(input: CoreInput): Promise<CoreResult> {
    return { emissions: [{ slot: 0, pieces: input.tokens.flatMap((t): typeof t.pieces => t.pieces) }], artifact: 'echo' }
  },
}

/** Forwards like echoCore but only after `ms` (the "heavy room" core). */
function slowEchoCore(ms: number): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(input: CoreInput): Promise<CoreResult> {
      await sleep(ms)
      return { emissions: [{ slot: 0, pieces: input.tokens.flatMap((t): typeof t.pieces => t.pieces) }], artifact: 'slow' }
    },
  }
}

/** Records every firing's popped tokens; emits nothing (a pure sink). */
function recorderCore(log: ExecToken[][]): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(input: CoreInput): Promise<CoreResult> {
      log.push([...input.tokens])
      return { emissions: [], artifact: 'recorded' }
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Graph helpers                                                                */
/* -------------------------------------------------------------------------- */

function graphOf(specs: Record<string, { classType: string; inputs?: Record<string, unknown> }>): PromptGraph {
  const graph: PromptGraph = {}
  for (const [id, spec] of Object.entries(specs)) {
    graph[id] = { class_type: spec.classType, inputs: spec.inputs ?? {} }
  }
  return graph
}

/** A serial chain `prefix0 → prefix1 → … → prefix(n-1)` of `classType` nodes. */
function chainGraph(prefix: string, n: number, classType: string): Record<string, { classType: string; inputs?: Record<string, unknown> }> {
  const specs: Record<string, { classType: string; inputs?: Record<string, unknown> }> = {}
  for (let i = 0; i < n; i += 1) {
    specs[`${prefix}${i}`] = i === 0 ? { classType } : { classType, inputs: { in: [`${prefix}${i - 1}`, 0] } }
  }
  return specs
}

/* -------------------------------------------------------------------------- */
/* Checks                                                                       */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  // S1 — 200-node layered graph: 20 sources, 160 two-slot joins, 20 sinks.
  //    Middle Mi zips slots a=S(i%20) and b=S((7i+3)%20) — the two sources
  //    are provably distinct (6i ≡ 17 mod 20 has no solution: even ≠ odd).
  {
    const specs: Record<string, { classType: string; inputs?: Record<string, unknown> }> = {}
    for (let s = 0; s < 20; s += 1) specs[`S${s}`] = { classType: 'Src' }
    for (let m = 0; m < 160; m += 1) {
      specs[`M${m}`] = { classType: 'Mid', inputs: { a: [`S${m % 20}`, 0], b: [`S${(7 * m + 3) % 20}`, 0] } }
    }
    for (let k = 0; k < 20; k += 1) {
      const inputs: Record<string, unknown> = {}
      for (let p = 0; p < 8; p += 1) inputs[`p${p}`] = [`M${k * 8 + p}`, 0]
      specs[`K${k}`] = { classType: 'Sink', inputs }
    }
    const graph = graphOf(specs)
    const nodeCount = Object.keys(graph).length
    check('S1 graph has exactly 200 nodes', nodeCount === 200, `${nodeCount}`)

    for (const concurrency of [1, 4] as const) {
      const sinkLog: ExecToken[][] = []
      const recorder = recorderCore(sinkLog)
      const startedAt = Date.now()
      const outcome = await runDataflow({
        graph,
        runId: `stress-s1-c${concurrency}`,
        coreFactory: (classType: string): NodeCore =>
          classType === 'Src' ? sourceCore(1) : classType === 'Mid' ? echoCore : recorder,
        seams: { availability: AVAILABILITY },
        budgets: STRESS_BUDGETS,
        signal: new AbortController().signal,
        concurrency,
      })
      const elapsed = Date.now() - startedAt
      const ok = outcome.status === 'completed'
      check(`S1 (concurrency ${concurrency}) completes`, ok, `${JSON.stringify(outcome).slice(0, 160)} in ${elapsed}ms`)
      if (outcome.status === 'completed') {
        // 20 sources × 16 edges + 160 middles × 1 edge = 480 deliveries.
        check(
          `S1 (concurrency ${concurrency}) counters exact`,
          outcome.counters.executed === 200 && outcome.counters.emitted === 480 && outcome.counters.delivered === 480
            && outcome.counters.dropped === 0 && outcome.counters.failed === 0,
          JSON.stringify(outcome.counters),
        )
      }
      check(
        `S1 (concurrency ${concurrency}) every sink zipped exactly one 8-token wave`,
        sinkLog.length === 20 && sinkLog.every((wave): boolean => wave.length === 8),
        `firings=${sinkLog.length} tokens=${sinkLog.map((wave): number => wave.length).join('/')}`,
      )
    }
  }

  // S2 — two rooms on one host loop: the light run must not be starved by the
  //      heavy run (independent pools, no global lock).
  {
    const events: Array<{ room: string; node: string; at: number }> = []
    const makeSink = (room: string): DataflowEventSink => ({
      tokenExecuting(nodeId: string): void {
        events.push({ room, node: nodeId, at: Date.now() })
      },
      tokenProgress(): void {},
      tokenExecuted(): void {},
      tokenFailed(): void {},
      tokenDropped(): void {},
    })
    const heavyGraph = graphOf(chainGraph('H', 10, 'Slow'))
    const lightGraph = graphOf(chainGraph('L', 10, 'Fast'))
    const runRoom = async (room: string, graph: PromptGraph, core: NodeCore): Promise<string> => {
      const outcome = await runDataflow({
        graph,
        runId: `stress-s2-${room}`,
        coreFactory: (): NodeCore => core,
        seams: { availability: AVAILABILITY },
        budgets: STRESS_BUDGETS,
        roomId: `!${room}:test`,
        signal: new AbortController().signal,
        sink: makeSink(room),
        concurrency: 2,
      })
      return outcome.status
    }
    const startedAt = Date.now()
    const [heavy, light] = await Promise.all([
      runRoom('heavy', heavyGraph, slowEchoCore(25)),
      runRoom('light', lightGraph, echoCore),
    ])
    check('S2 both rooms settle completed', heavy === 'completed' && light === 'completed', `heavy=${heavy} light=${light}`)
    const lightEvents = events.filter((event): boolean => event.room === 'light')
    const heavyEvents = events.filter((event): boolean => event.room === 'heavy')
    check('S2 both rooms fired all 10 nodes', lightEvents.length === 10 && heavyEvents.length === 10, `light=${lightEvents.length} heavy=${heavyEvents.length}`)
    const lightDoneAt = Math.max(...lightEvents.map((event): number => event.at))
    const heavyAfterLight = heavyEvents.filter((event): boolean => event.at >= lightDoneAt).length
    const heavyDoneAt = Math.max(...heavyEvents.map((event): number => event.at))
    check(
      'S2 light room finished first, heavy kept firing afterwards (no starvation)',
      lightDoneAt < heavyDoneAt && heavyAfterLight >= 3,
      `light finished +${lightDoneAt - startedAt}ms, heavy +${heavyDoneAt - startedAt}ms, ${heavyAfterLight} heavy firings after light`,
    )
    const firstHeavy = Math.min(...heavyEvents.map((event): number => event.at))
    const interleaved = lightEvents.some((event): boolean => event.at >= firstHeavy)
    check('S2 rooms genuinely ran concurrently (light events after heavy start)', interleaved)
  }

  // S3 — a 500-token bundle stream through ONE link: strict priority order
  //      across 500 firings of a single consumer (queue depth stress).
  {
    const sinkLog: ExecToken[][] = []
    const graph = graphOf({
      ...chainGraph('B', 1, 'Src'),
      Z: { classType: 'Sink', inputs: { in: ['B0', 0] } },
    })
    const outcome = await runDataflow({
      graph,
      runId: 'stress-s3',
      coreFactory: (classType: string): NodeCore => (classType === 'Src' ? sourceCore(500) : recorderCore(sinkLog)),
      seams: { availability: AVAILABILITY },
      budgets: STRESS_BUDGETS,
      signal: new AbortController().signal,
      concurrency: 1,
    })
    check('S3 500-token stream completes', outcome.status === 'completed', JSON.stringify(outcome).slice(0, 160))
    const order = sinkLog.flatMap((wave): number[] => wave.map((token): number => Number(token.pieces[0]?.bundle ?? -1)))
    const sorted = order.every((bundle, index): boolean => bundle === index)
    check('S3 consumer saw bundles 0..499 in strict order (one token per firing)', sinkLog.length === 500 && sorted, `firings=${sinkLog.length} first=${order.slice(0, 5).join(',')} last=${order.slice(-5).join(',')}`)
  }

  process.stdout.write(failures === 0 ? '\nALL DATAFLOW-STRESS CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

void main()
