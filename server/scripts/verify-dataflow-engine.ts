/**
 * Offline verifier for the token dataflow engine (Phase 3 §7.2–§7.4).
 *
 * Drives `runDataflow` with in-memory test cores over synthetic prompt graphs
 * and asserts the scheduler semantics: zip-wave firing, priority pop (bundle
 * ordering), fork/join fan-out, failure settling, the three budgets
 * (maxTokens / model-calls-per-node / wall-clock watchdog), deadlock
 * diagnostics, cancel-on-abort, and duplicate-delivery drop accounting.
 * Fully offline — no host, no providers, no Matrix.
 *
 * Run from the `server/` directory:
 *   node --experimental-strip-types scripts/verify-dataflow-engine.ts
 */

import { PIECE_ROLE, isStoryboardBundleToken, stampBundleRoles, validateI2vBundle, materializeMoviePipeline, type CacheCard, type ExecMessage, type ExecToken, type PromptGraph, type TokenPiece } from '@dsh-movie/protocol'
import {
  runDataflow,
  type DataflowEventSink,
  type DataflowOutcome,
} from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/engine.ts'
import { createMovieCoreFactory } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/cores.ts'
import { SpawnToolStep, TOOL_ALLOWED_ENV, scrubEnv, tokenizeCommand } from '../plugins/dsh-movie-gateway/src/movie-executor/tool-step.ts'
import { runDataflowPrompt, execRuntimeFromEnv, type DataflowJobHooks, type RunDataflowPromptDeps } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/runner.ts'
import { createBadgeTracker } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/badges.ts'
import { topoSort, topoSortGuarded } from '../plugins/dsh-movie-gateway/src/movie-executor/topo.ts'
import { validatePromptGraph } from '../plugins/dsh-movie-gateway/src/movie-executor/validate.ts'
import { compileSubroutine, checkSubroutineArity, type Subroutine } from '../plugins/dsh-movie-gateway/src/movie-executor/subroutine.ts'
import { createSubroutineRunner } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/subroutine-runner.ts'
// Side-effect import: registers the built-in D4 handlers (TextInput, Cache, …).
import '../plugins/dsh-movie-gateway/src/movie-executor/adapters/index.ts'
import type { CacheCardStore } from '../plugins/dsh-movie-gateway/src/movie-executor/runner.ts'
import type { RoomNotifier } from '../plugins/dsh-movie-gateway/src/movie-executor/room-notifier.ts'
import type {
  CoreInput,
  CoreResult,
  CoreSeams,
  NodeCore,
  RunBudgets,
  TokenEmission,
  ToolStep,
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

const BUDGETS: RunBudgets = { maxTokens: 1000, maxModelCallsPerNode: 10, wallClockMs: 5000 }

// Real montage assembly: the canned seams hand `MediaConcat` fake `https://…`
// clip refs with no local files and no ffmpeg, so the assembler degrades to its
// placeholder. Bound the per-clip download timeout so those dead refs fast-fail
// instead of hanging on the sandbox proxy and tripping the 5s watchdog.
process.env['DSH_CONCAT_DOWNLOAD_TIMEOUT_MS'] = '250'

/** Event recorder standing in for the df07 Leg B mapper. */
interface Recorder extends DataflowEventSink {
  executing: string[]
  executed: string[]
  failed: Array<{ node: string; message: string }>
  dropped: Array<{ node: string; reason: string }>
}

function makeRecorder(): Recorder {
  return {
    executing: [],
    executed: [],
    failed: [],
    dropped: [],
    tokenExecuting(nodeId: string): void {
      this.executing.push(nodeId)
    },
    tokenProgress(): void {},
    tokenExecuted(nodeId: string): void {
      this.executed.push(nodeId)
    },
    tokenFailed(nodeId: string, _token: ExecToken, error: Error): void {
      this.failed.push({ node: nodeId, message: error.message })
    },
    tokenDropped(nodeId: string, drop: { reason: string }): void {
      this.dropped.push({ node: nodeId, reason: drop.reason })
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Test cores                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Emits `count` single-piece bundle tokens. With `reverse`, the HIGHEST bundle
 * is emitted first at the LOWEST priority so a correct priority pop still
 * delivers bundle 0 first downstream.
 */
function sourceCore(count: number, reverse = false): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(): Promise<CoreResult> {
      const indices = [...Array(count).keys()]
      if (reverse) indices.reverse()
      const emissions: TokenEmission[] = indices.map((i): TokenEmission => ({
        slot: 0,
        pieces: [{ artifact: `b${i}`, bundle: i }],
        priority: -i,
      }))
      return { emissions, artifact: `source×${count}` }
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

/** Forwards every popped piece on output slot 0. */
const echoCore: NodeCore = {
  usesModel: false,
  usesTool: false,
  async invoke(input: CoreInput): Promise<CoreResult> {
    return { emissions: [{ slot: 0, pieces: input.tokens.flatMap((t): typeof t.pieces => t.pieces) }], artifact: 'echo' }
  },
}

/** A model-calling core (exercises the per-node model-call budget). */
const modelCore: NodeCore = {
  usesModel: true,
  usesTool: false,
  async invoke(_input: CoreInput, _binding, seams: CoreSeams): Promise<CoreResult> {
    const text = await seams.text?.('TestModel', {})
    return { emissions: [], artifact: text ?? '' }
  },
}

const failCore: NodeCore = {
  usesModel: false,
  usesTool: false,
  async invoke(): Promise<CoreResult> {
    throw new Error('boom')
  },
}

function slowCore(ms: number): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(): Promise<CoreResult> {
      await sleep(ms)
      return { emissions: [], artifact: 'slow' }
    },
  }
}

/* -------------------------------------------------------------------------- */
/* df14b Loop fixtures: a request source, a group body, and a capture sink.    */
/* The Loop itself runs as the REAL stateful core (createMovieCoreFactory);    */
/* these stand in for the graph the Loop drives, so a test can assert exactly  */
/* what the group received (order + threaded feedback) and what the Loop's     */
/* `result` output carried.                                                    */
/* -------------------------------------------------------------------------- */

/** Emits a fixed request set (each with its own priority) once, on slot 0. */
function requestSourceCore(requests: ReadonlyArray<{ artifact: string; priority: number }>): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(): Promise<CoreResult> {
      return {
        emissions: requests.map((request): TokenEmission => ({ slot: 0, pieces: [{ artifact: request.artifact }], priority: request.priority })),
        artifact: `requests×${requests.length}`,
      }
    },
  }
}

/** The "group body": logs each received request text, emits one result token
 *  (which the graph feeds back to the Loop). */
function groupBodyCore(received: string[]): NodeCore {
  let pass = 0
  return {
    usesModel: false,
    usesTool: false,
    async invoke(input: CoreInput): Promise<CoreResult> {
      const text = input.tokens.flatMap((token): string[] => token.pieces.map((piece): string => piece.artifact)).join('\n')
      received.push(text)
      pass++
      return { emissions: [{ slot: 0, pieces: [{ artifact: `result-${pass}` }] }], artifact: `pass-${pass}` }
    },
  }
}

/** A terminal sink that captures every artifact it receives. */
function captureSinkCore(captured: string[]): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(input: CoreInput): Promise<CoreResult> {
      captured.push(...input.tokens.flatMap((token): string[] => token.pieces.map((piece): string => piece.artifact)))
      return { emissions: [], artifact: 'captured' }
    },
  }
}

/** A deterministic subroutine body node: echoes its bound argument as
 *  `[echo] <text>` on slot 0 (df17b Import tests). */
function subEchoCore(): NodeCore {
  return {
    usesModel: false,
    usesTool: false,
    async invoke(input: CoreInput): Promise<CoreResult> {
      const text = input.tokens.flatMap((token): string[] => token.pieces.map((piece): string => piece.artifact)).join('\n')
      return { emissions: [{ slot: 0, pieces: [{ artifact: `[echo] ${text}` }] }], artifact: 'echoed' }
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

interface RunOptions {
  graph: PromptGraph
  cores: Record<string, NodeCore>
  budgets?: RunBudgets
  sink?: DataflowEventSink
  signal?: AbortSignal
  concurrency?: number
  seams?: Partial<CoreSeams>
}

function runOnce(options: RunOptions): Promise<DataflowOutcome> {
  return runDataflow({
    graph: options.graph,
    runId: `verify-${Math.random().toString(36).slice(2, 8)}`,
    coreFactory: (classType: string): NodeCore => {
      const core = options.cores[classType]
      if (core === undefined) throw new Error(`no test core for ${classType}`)
      return core
    },
    seams: { availability: AVAILABILITY, ...options.seams },
    budgets: options.budgets ?? BUDGETS,
    signal: options.signal ?? new AbortController().signal,
    ...(options.sink === undefined ? {} : { sink: options.sink }),
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
  })
}

/* -------------------------------------------------------------------------- */
/* Real-core fixtures (df05/df06): in-memory card store + fake seams           */
/* -------------------------------------------------------------------------- */

interface TestCardStore extends CacheCardStore {
  dump(roomId: string, nodeId: string): CacheCard[]
}

function makeCardStore(): TestCardStore {
  const byKey = new Map<string, CacheCard[]>()
  // Monotonic per-key seq counter (never reused after a replace/delete) — the
  // df19 per-run replay dedup keys on seq, so uniqueness matters.
  const seqByKey = new Map<string, number>()
  const nextSeq = (key: string): number => {
    const seq = (seqByKey.get(key) ?? 0) + 1
    seqByKey.set(key, seq)
    return seq
  }
  return {
    getCacheCards(roomId: string, nodeId: string): CacheCard[] {
      return [...(byKey.get(`${roomId}:${nodeId}`) ?? [])]
    },
    appendCacheCards(roomId: string, nodeId: string, arrivals: Array<{ sourceName: string; pieces: CacheCard['pieces'] }>): CacheCard[] {
      const key = `${roomId}:${nodeId}`
      const cards = byKey.get(key) ?? []
      for (const arrival of arrivals) {
        cards.push({ seq: nextSeq(key), sourceName: arrival.sourceName, arrivedAt: Date.now(), pieces: arrival.pieces })
      }
      byKey.set(key, cards)
      return [...cards]
    },
    replaceCacheCardsBySource(roomId: string, nodeId: string, sourceName: string, arrivals: Array<{ sourceName: string; pieces: CacheCard['pieces'] }>): CacheCard[] {
      const key = `${roomId}:${nodeId}`
      const cards = (byKey.get(key) ?? []).filter((card): boolean => card.sourceName !== sourceName)
      for (const arrival of arrivals) {
        cards.push({ seq: nextSeq(key), sourceName: arrival.sourceName, arrivedAt: Date.now(), pieces: arrival.pieces })
      }
      byKey.set(key, cards)
      return [...cards]
    },
    dump(roomId: string, nodeId: string): CacheCard[] {
      return byKey.get(`${roomId}:${nodeId}`) ?? []
    },
  }
}

/* -------------------------------------------------------------------------- */
/* df16 Tool-node fixtures: a MOCK ToolStep that records every invocation so a  */
/* test can assert the exact (command, argv) the core spawned — proving the     */
/* command comes ONLY from the static widget and never from token data flow.    */
/* -------------------------------------------------------------------------- */

/** One recorded tool invocation: the binary plus its verbatim argv. */
interface MockToolCall {
  command: string
  args: readonly string[]
}

/** Build a mock {@link ToolStep} returning a fixed stdout, recording each call. */
function makeMockTool(stdout: string): { tool: ToolStep; calls: MockToolCall[] } {
  const calls: MockToolCall[] = []
  return {
    calls,
    tool: {
      async invoke(command: string, args: readonly string[]): Promise<{ stdout: string; exitCode: number }> {
        calls.push({ command, args })
        return { stdout, exitCode: 0 }
      },
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Checks                                                                       */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  // T1 — linear chain A→B→C completes; the sink sees one token, executed order.
  {
    const log: ExecToken[][] = []
    const rec = makeRecorder()
    const outcome = await runOnce({
      graph: graphOf({
        A: { classType: 'TestSource' },
        B: { classType: 'TestEcho', inputs: { in: ['A', 0] } },
        C: { classType: 'TestSink', inputs: { in: ['B', 0] } },
      }),
      cores: { TestSource: sourceCore(1), TestEcho: echoCore, TestSink: recorderCore(log) },
      sink: rec,
      concurrency: 1,
    })
    check('T1 linear chain completes', outcome.status === 'completed', JSON.stringify(outcome))
    check('T1 sink received exactly one firing with b0', log.length === 1 && log[0]?.[0]?.pieces[0]?.artifact === 'b0')
    check('T1 executed order A,B,C', rec.executed.join(',') === 'A,B,C', rec.executed.join(','))
    if (outcome.status === 'completed') {
      check('T1 counters: 3 executed, 2 emitted, 2 delivered', outcome.counters.executed === 3 && outcome.counters.emitted === 2 && outcome.counters.delivered === 2, JSON.stringify(outcome.counters))
    }
  }

  // T2 — priority pop: reverse emission still delivers bundle 0,1,2 in order.
  {
    const log: ExecToken[][] = []
    const outcome = await runOnce({
      graph: graphOf({
        S: { classType: 'TestSourceRev' },
        V: { classType: 'TestSink', inputs: { in: ['S', 0] } },
      }),
      cores: { TestSourceRev: sourceCore(3, true), TestSink: recorderCore(log) },
      concurrency: 1,
    })
    const bundles = log.map((firing): number | undefined => firing[0]?.pieces[0]?.bundle)
    check('T2 priority pop delivers bundles 0,1,2', outcome.status === 'completed' && bundles.join(',') === '0,1,2', bundles.join(','))
  }

  // T3 — fork/join: D fires once with one token per slot (zip-wave rule).
  {
    const log: ExecToken[][] = []
    const outcome = await runOnce({
      graph: graphOf({
        A: { classType: 'TestSource' },
        B: { classType: 'TestEcho', inputs: { in: ['A', 0] } },
        C: { classType: 'TestEcho', inputs: { in: ['A', 0] } },
        D: { classType: 'TestSink', inputs: { left: ['B', 0], right: ['C', 0] } },
      }),
      cores: { TestSource: sourceCore(1), TestEcho: echoCore, TestSink: recorderCore(log) },
      concurrency: 1,
    })
    const join = log[0] ?? []
    check('T3 join fired once with two tokens (one per slot)', outcome.status === 'completed' && log.length === 1 && join.length === 2, `firings=${log.length} tokens=${join.length}`)
    check('T3 join tokens came from both branches', join.map((t): string => t.srcNode).sort().join(',') === 'B,C')
  }

  // T4 — a rejecting core settles the run failed and names the node.
  {
    const outcome = await runOnce({
      graph: graphOf({
        A: { classType: 'TestSource' },
        F: { classType: 'TestFail', inputs: { in: ['A', 0] } },
      }),
      cores: { TestSource: sourceCore(1), TestFail: failCore },
      concurrency: 1,
    })
    check('T4 core rejection settles failed at F', outcome.status === 'failed' && outcome.nodeId === 'F' && outcome.message === 'boom', JSON.stringify(outcome))
  }

  // T5 — maxTokens budget breach settles `budget`, never a hang.
  {
    const outcome = await runOnce({
      graph: graphOf({
        S: { classType: 'TestSource' },
        V: { classType: 'TestSink', inputs: { in: ['S', 0] } },
      }),
      cores: { TestSource: sourceCore(5), TestSink: recorderCore([]) },
      budgets: { ...BUDGETS, maxTokens: 2 },
      concurrency: 1,
    })
    check('T5 maxTokens breach settles budget', outcome.status === 'budget' && outcome.limit === 'maxTokens', JSON.stringify(outcome))
  }

  // T6 — per-node model-call budget: second firing of the model node breaches.
  {
    const outcome = await runOnce({
      graph: graphOf({
        S: { classType: 'TestSource' },
        M: { classType: 'TestModel', inputs: { in: ['S', 0] } },
      }),
      cores: { TestSource: sourceCore(2), TestModel: modelCore },
      budgets: { ...BUDGETS, maxModelCallsPerNode: 1 },
      seams: { text: async (): Promise<string> => 'llm-ok' },
      concurrency: 1,
    })
    check('T6 model-call budget breach settles budget', outcome.status === 'budget' && outcome.limit === 'maxModelCallsPerNode', JSON.stringify(outcome))
  }

  // T7 — wall-clock watchdog fires on a slow core.
  {
    const outcome = await runOnce({
      graph: graphOf({ S: { classType: 'TestSlow' } }),
      cores: { TestSlow: slowCore(300) },
      budgets: { ...BUDGETS, wallClockMs: 20 },
      concurrency: 1,
    })
    check('T7 watchdog settles budget/watchdog', outcome.status === 'budget' && outcome.limit === 'watchdog', JSON.stringify(outcome))
  }

  // T8 — unbalanced join arrivals settle `deadlock` with residuals, not a hang.
  {
    const outcome = await runOnce({
      graph: graphOf({
        A: { classType: 'TestSource' },
        B: { classType: 'TestSink' },
        D: { classType: 'TestSink2', inputs: { left: ['A', 0], right: ['B', 0] } },
      }),
      cores: { TestSource: sourceCore(1), TestSink: recorderCore([]), TestSink2: recorderCore([]) },
      concurrency: 1,
    })
    check('T8 unbalanced join settles deadlock at D', outcome.status === 'deadlock' && outcome.residuals['D'] === 1, JSON.stringify(outcome))
  }

  // T9 — external abort settles `killed` after the in-flight firing drains.
  {
    const controller = new AbortController()
    const sink = makeRecorder()
    const onExecuting = sink.tokenExecuting.bind(sink)
    sink.tokenExecuting = (nodeId: string, token: ExecToken): void => {
      onExecuting(nodeId, token)
      controller.abort()
    }
    const outcome = await runOnce({
      graph: graphOf({ S: { classType: 'TestSlow' } }),
      cores: { TestSlow: slowCore(30) },
      sink,
      signal: controller.signal,
      concurrency: 1,
    })
    check('T9 abort settles killed', outcome.status === 'killed', JSON.stringify(outcome))
  }

  // T10 — duplicate (src,slot)→(dst,slot) links: one delivery + one accounted
  // `duplicate` drop (the inflated wave expectation then deadlocks loudly —
  // real graphs never carry duplicate links because admission rejects them).
  {
    const log: ExecToken[][] = []
    const rec = makeRecorder()
    const outcome = await runOnce({
      graph: graphOf({
        A: { classType: 'TestSource' },
        D: { classType: 'TestSink', inputs: { in: [['A', 0], ['A', 0]] } },
      }),
      cores: { TestSource: sourceCore(1), TestSink: recorderCore(log) },
      sink: rec,
      concurrency: 1,
    })
    check('T10 duplicate delivery accounted as drop', rec.dropped.length === 1 && rec.dropped[0]?.reason === 'duplicate', JSON.stringify(rec.dropped))
    check('T10 dedup left exactly one queued token (deadlock)', outcome.status === 'deadlock' && outcome.counters.dropped === 1 && outcome.counters.delivered === 1, JSON.stringify(outcome))
  }

  // T11 — real movie cores: TextInput → TextGenerator → Cache → SaveOutput.
  // The Cache card store binds exactly like the batch runner (df05) and the
  // D4 handlers run unchanged on token-resolved inputs (df06).
  {
    const store = makeCardStore()
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: 'hello world' } },
      G: { classType: 'TextGenerator', inputs: { context: ['A', 0], prompt: 'write it' } },
      C: { classType: 'Cache', inputs: { in: ['G', 0] } },
      S: { classType: 'SaveOutput', inputs: { media: ['C', 0] } },
    })
    let textInputs: Record<string, unknown> = {}
    const realOutcome = await runDataflow({
      graph,
      runId: 'verify-t11',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: store, roomId: '!room:test' }),
      seams: {
        availability: AVAILABILITY,
        text: async (_classType: string, inputs: Record<string, unknown>): Promise<string> => {
          textInputs = inputs
          return 'GENERATED'
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      concurrency: 1,
    })
    check('T11 real-class pipeline completes', realOutcome.status === 'completed', JSON.stringify(realOutcome))
    // NOTE: TEXT is inside MEDIA_SLOT_TYPES, so resolvedInputsBySlot excludes
    // the `context` slot — the linked text reaches the seam under its own key
    // (batch parity), never via `resolved`.
    check('T11 text seam saw the linked context + prompt widget', textInputs['context'] === 'hello world' && textInputs['prompt'] === 'write it', JSON.stringify(textInputs))
    const cards = store.dump('!room:test', 'C')
    check('T11 cache store recorded one card with the generated piece', cards.length === 1 && cards[0]?.pieces[0]?.artifact === 'GENERATED' && cards[0]?.pieces[0]?.sourceType === 'TEXT', JSON.stringify(cards))
    if (realOutcome.status === 'completed') {
      check('T11 all four real nodes executed', realOutcome.counters.executed === 4, JSON.stringify(realOutcome.counters))
    }
  }

  // T12 — Cache cards accumulate across runs; the multi-piece replay token
  // resolves to the ordered artifact array (batch splice semantics).
  {
    const store = makeCardStore()
    const run1 = graphOf({
      A1: { classType: 'TextInput', inputs: { text: 'a1' } },
      C: { classType: 'Cache', inputs: { in: ['A1', 0] } },
    })
    const outcome1 = await runDataflow({
      graph: run1,
      runId: 'verify-t12a',
      coreFactory: createMovieCoreFactory({ graph: run1, cacheStore: store, roomId: '!room:test' }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      concurrency: 1,
    })
    const cardsAfterRun1 = store.dump('!room:test', 'C').length
    let seen: unknown = undefined
    const run2 = graphOf({
      A2: { classType: 'TextInput', inputs: { text: 'a2' } },
      C: { classType: 'Cache', inputs: { in: ['A2', 0] } },
      T: { classType: 'TextGenerator', inputs: { context: ['C', 0], prompt: 'p' } },
      S: { classType: 'SaveOutput', inputs: { media: ['T', 0] } },
    })
    const outcome2 = await runDataflow({
      graph: run2,
      runId: 'verify-t12b',
      coreFactory: createMovieCoreFactory({ graph: run2, cacheStore: store, roomId: '!room:test' }),
      seams: {
        availability: AVAILABILITY,
        text: async (_classType: string, inputs: Record<string, unknown>): Promise<string> => {
          seen = inputs['context']
          return 'T12'
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      concurrency: 1,
    })
    check('T12 run1 completed and stored card a1', outcome1.status === 'completed' && cardsAfterRun1 === 1, JSON.stringify(outcome1))
    check('T12 run2 completed', outcome2.status === 'completed', JSON.stringify(outcome2))
    // A single-tuple link to Cache's VARIADIC output resolves to the raw
    // ordered replay array (batch parity: resolveValue passes the array through).
    check('T12 replay reached the generator in card order', JSON.stringify(seen) === JSON.stringify(['a1', 'a2']), JSON.stringify(seen))
    check('T12 cards accumulated across runs', store.dump('!room:test', 'C').length === 2)
  }

  // T13 — D15 parity: an unbacked modality posts the customer_service notice
  // and the run settles failed (never a silent placeholder).
  {
    const notices: Array<{ classType: string; modality: string }> = []
    const notifier = {
      notifyModelUnavailable: async (_roomId: string, classType: string, modality: string): Promise<void> => {
        notices.push({ classType, modality })
      },
      echoArtifact: async (): Promise<void> => {},
      echoMediaFile: async (): Promise<undefined> => undefined,
    } as unknown as RoomNotifier
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: 'draw me' } },
      I: { classType: 'ImageGenerator', inputs: { prompt: ['A', 0] } },
    })
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t13',
      coreFactory: createMovieCoreFactory({ graph, notifier, roomId: '!room:test' }),
      seams: {
        availability: { for: (modality): 'available' | 'unavailable' => (modality === 'image' ? 'unavailable' : 'available') },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      concurrency: 1,
    })
    check('T13 unbacked modality settles failed at I', outcome.status === 'failed' && outcome.nodeId === 'I', JSON.stringify(outcome))
    check('T13 model-unavailable notice posted', notices.length === 1 && notices[0]?.modality === 'image', JSON.stringify(notices))
  }

  // T14 — df07 Leg B envelope: the dataflow runner emits the batch-compatible
  // frame sequence, per-token frames carry the additive `token` field.
  {
    const frames: ExecMessage[] = []
    const logLines: string[] = []
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: 'hi' } },
      S: { classType: 'SaveOutput', inputs: { media: ['A', 0] } },
    })
    const deps: RunDataflowPromptDeps = {
      jobs: {} as RunDataflowPromptDeps['jobs'],
      broadcast: (messages: ExecMessage[]): void => {
        frames.push(...messages)
      },
      mediaProvider: { generate: async (): Promise<{ artifact?: string; media?: string }> => ({ artifact: 'canned-media', media: 'canned' }) },
      availability: AVAILABILITY,
      logger: { warn: (): void => {} },
      promptId: 'p-t14',
      number: 1,
      label: 't14',
      concurrency: 1,
    }
    const job: DataflowJobHooks = {
      append: (text: string): void => {
        logLines.push(text)
      },
      updateProgress: (): void => {},
    }
    const outcome = await runDataflowPrompt(deps, graph, ['A', 'S'], job, new AbortController().signal)
    const types = frames.map((frame): string => `${frame.type}:${frame.type === 'executing' ? String((frame.data as { node?: unknown }).node) : ''}`)
    check('T14 job settles completed', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T14 frame sequence matches the batch envelope',
      JSON.stringify(types) === JSON.stringify(['status:', 'queued:', 'execution_start:', 'executing:A', 'progress:', 'executed:', 'executing:S', 'progress:', 'executed:', 'executing:null', 'execution_success:']),
      JSON.stringify(types),
    )
    const executingA = frames[3]?.data as { token?: string }
    check('T14 per-token frames carry the token id', typeof executingA?.token === 'string' && executingA.token !== '', JSON.stringify(executingA))
    const executedA = frames[5]?.data as { output?: Record<string, unknown> }
    check('T14 executed frame keeps the batch output shape', executedA?.output?.['artifact'] === 'hi' && executedA?.output?.['media'] === 'canned', JSON.stringify(executedA?.output))
    check('T14 job log recorded both node artifacts', logLines.length >= 2 && (logLines[0] ?? '').includes('[TextInput] hi'), JSON.stringify(logLines))
    // Phase 3 §7.8 — the completion frame, the job result, and the job log all
    // carry the rough per-run cost record (no journal, df15 stays dropped).
    const success = frames.find((frame): boolean => frame.type === 'execution_success')
    const cost = (success?.data as { cost?: { executed: number; emitted: number; delivered: number; dropped: number; failed: number; modelCalls: number } } | undefined)?.cost
    check(
      'T14 execution_success carries the rough cost summary',
      cost !== undefined && cost.executed === 2 && cost.modelCalls === 0 && cost.failed === 0 && Number.isFinite(cost.emitted) && Number.isFinite(cost.delivered) && Number.isFinite(cost.dropped),
      JSON.stringify(cost),
    )
    const resultText = (outcome as { result?: string }).result ?? ''
    check('T14 the job result string carries the cost line', resultText.includes('cost:') && resultText.includes('2 token firing(s)'), JSON.stringify(outcome))
    check('T14 the job log appended one cost summary line', (logLines[logLines.length - 1] ?? '').startsWith('cost:'), JSON.stringify(logLines[logLines.length - 1]))
  }

  // T15 — a D15 failure broadcasts exactly ONE execution_error with the batch
  // payload shape (exception_type, executed list, current_inputs).
  {
    const frames: ExecMessage[] = []
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: 'draw me' } },
      I: { classType: 'ImageGenerator', inputs: { prompt: ['A', 0] } },
    })
    const deps: RunDataflowPromptDeps = {
      jobs: {} as RunDataflowPromptDeps['jobs'],
      broadcast: (messages: ExecMessage[]): void => {
        frames.push(...messages)
      },
      mediaProvider: { generate: async (): Promise<{ artifact?: string; media?: string }> => ({ artifact: 'canned-media', media: 'canned' }) },
      availability: { for: (modality): 'available' | 'unavailable' => (modality === 'image' ? 'unavailable' : 'available') },
      logger: { warn: (): void => {} },
      promptId: 'p-t15',
      number: 1,
      label: 't15',
      concurrency: 1,
    }
    const job: DataflowJobHooks = { append: (): void => {}, updateProgress: (): void => {} }
    const outcome = await runDataflowPrompt(deps, graph, ['A', 'I'], job, new AbortController().signal)
    const errors = frames.filter((frame): boolean => frame.type === 'execution_error')
    check('T15 job settles failed', outcome.status === 'failed', JSON.stringify(outcome))
    check('T15 exactly one execution_error frame', errors.length === 1, JSON.stringify(errors.map((frame): string => frame.type)))
    const data = errors[0]?.data as { node_id?: string; exception_type?: string; executed?: string[]; current_inputs?: Record<string, unknown> }
    check(
      'T15 error frame keeps the batch payload shape',
      data?.node_id === 'I' && data?.exception_type === 'ModelUnavailableError' && JSON.stringify(data?.executed) === JSON.stringify(['A']) && data?.current_inputs?.['prompt'] !== undefined,
      JSON.stringify(data),
    )
    check('T15 no execution_success after failure', !frames.some((frame): boolean => frame.type === 'execution_success'))
  }

  // T16 — badge tracker folds token events into per-node badge state.
  {
    const badges = createBadgeTracker()
    badges.expect('A', 1)
    badges.executing('A')
    check('T16 running while in flight', badges.snapshot()['A']?.status === 'running', JSON.stringify(badges.snapshot()))
    badges.executed('A')
    badges.executing('B')
    badges.executed('B') // B fired once successfully …
    badges.executing('B')
    badges.failed('B') // … then a later firing was rejected (sticky error).
    const snap = badges.snapshot()
    check('T16 success badge counts firings', snap['A']?.status === 'success' && snap['A']?.doneTokens === 1 && snap['A']?.expectedTokens === 1, JSON.stringify(snap['A']))
    check('T16 error is sticky', snap['B']?.status === 'error' && snap['B']?.doneTokens === 1 && snap['B']?.expectedTokens === 0, JSON.stringify(snap['B']))
  }

  // T17 — df12 cutover: dataflow is the DEFAULT; batch is the one-release
  // opt-out; DSH_EXEC_CONCURRENCY pins the firing pool for parity runs.
  {
    const unset = execRuntimeFromEnv({})
    check('T17 unset env defaults to the dataflow runtime', unset.runtime === 'dataflow' && unset.concurrency === undefined, JSON.stringify(unset))
    const optOut = execRuntimeFromEnv({ DSH_EXEC_RUNTIME: 'Batch ' })
    check('T17 batch flag opts back onto the legacy walk', optOut.runtime === 'batch' && optOut.concurrency === undefined, JSON.stringify(optOut))
    const pinned = execRuntimeFromEnv({ DSH_EXEC_RUNTIME: 'dataflow', DSH_EXEC_CONCURRENCY: '1' })
    check('T17 concurrency flag pins the pool', pinned.runtime === 'dataflow' && pinned.concurrency === 1, JSON.stringify(pinned))
    const junk = execRuntimeFromEnv({ DSH_EXEC_RUNTIME: 'turbo', DSH_EXEC_CONCURRENCY: '0' })
    check('T17 junk values degrade to dataflow defaults', junk.runtime === 'dataflow' && junk.concurrency === undefined, JSON.stringify(junk))
  }

  // T18 — df13 bundle metadata helpers: positional FIRST/LAST/PROMPT stamping,
  // explicit producer tags win, extras stay untagged, loud multi-problem
  // validation, and the text-only bundle exemption.
  {
    const pieces: TokenPiece[] = [
      { artifact: 'frame-a', type: 'IMAGE' },
      { artifact: 'move gently', type: 'TEXT' },
      { artifact: 'frame-z', type: 'IMAGE' },
      { artifact: 'frame-x', type: 'IMAGE' },
    ]
    const stamped = stampBundleRoles(pieces, 0)
    check(
      'T18 stamping tags FIRST/PROMPT/LAST positionally; the extra image stays untagged',
      stamped[0]?.role === PIECE_ROLE.FIRST && stamped[1]?.role === PIECE_ROLE.PROMPT && stamped[2]?.role === PIECE_ROLE.LAST && stamped[3]?.role === undefined && stamped.every((piece): boolean => piece.bundle === 0),
      JSON.stringify(stamped.map((piece): string | undefined => piece.role)),
    )
    const preserved = stampBundleRoles([{ artifact: 'p', type: 'IMAGE', role: 'CUSTOM' }], 1)
    check('T18 explicit producer tags survive stamping', preserved[0]?.role === 'CUSTOM' && preserved[0]?.bundle === 1, JSON.stringify(preserved))
    const bad = validateI2vBundle(stamped)
    check(
      'T18 validation rejects an untagged extra image loudly',
      !bad.ok && bad.problems.length === 1 && bad.problems[0]?.includes('untagged image') === true,
      JSON.stringify(bad),
    )
    const noLast = validateI2vBundle(stamped.slice(0, 2))
    check(
      'T18 a FIRST+PROMPT bundle with no LAST frame validates (single-frame storyboard emission)',
      noLast.ok === true && noLast.bundle.first === 'frame-a' && noLast.bundle.last === undefined && JSON.stringify(noLast.bundle.prompts) === JSON.stringify(['move gently']),
      JSON.stringify(noLast),
    )
    const twoLast = validateI2vBundle(stampBundleRoles([{ artifact: 'p', type: 'TEXT' }, { artifact: 'f1', type: 'IMAGE' }, { artifact: 'f2', type: 'IMAGE' }, { artifact: 'f3', type: 'IMAGE' }], 0))
    check(
      'T18 more than one LAST frame is still rejected loudly',
      !twoLast.ok && twoLast.problems.some((problem): boolean => problem.includes('untagged image')),
      JSON.stringify(twoLast),
    )
    const good = validateI2vBundle(stamped.slice(0, 3))
    check(
      'T18 a FIRST+LAST+PROMPT bundle validates in order',
      good.ok === true && good.bundle.first === 'frame-a' && good.bundle.last === 'frame-z' && JSON.stringify(good.bundle.prompts) === JSON.stringify(['move gently']),
      JSON.stringify(good),
    )
    const textOnly = { pieces: stampBundleRoles([{ artifact: 'a', type: 'TEXT' }, { artifact: 'b', type: 'TEXT' }], 0) }
    check('T18 a text-only multi-piece token is not a storyboard bundle', isStoryboardBundleToken(textOnly) === false)
  }

  // T19 — df13 end-to-end: a Cache holding two image cards + one text card
  // feeds VideoGenerator as ONE bundle token; the core stamping derives
  // FIRST/PROMPT/LAST from the persisted piece types, the shape guard passes,
  // and the media seam sees the frame pair in role order (i2v mode).
  {
    const seamInputs: Array<Record<string, unknown>> = []
    const graph = graphOf({
      F: { classType: 'ImageInput', inputs: { image: 'https://img/first.png' } },
      L: { classType: 'ImageInput', inputs: { image: 'https://img/last.png' } },
      P: { classType: 'TextInput', inputs: { text: 'move gently' } },
      C: { classType: 'Cache', inputs: { in: [['F', 0], ['L', 0], ['P', 0]] } },
      V: { classType: 'VideoGenerator', inputs: { in: ['C', 0] } },
    })
    const bundleTokens: ExecToken[] = []
    const sink: DataflowEventSink = {
      ...makeRecorder(),
      tokenExecuting(nodeId: string, token: ExecToken): void {
        if (nodeId === 'V') bundleTokens.push(token)
      },
    }
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t19',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t19' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (_step: string, inputs: Record<string, unknown>): Promise<{ artifact: string; media: string }> => {
            seamInputs.push(inputs)
            return { artifact: 'https://v/clip.mp4', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink,
      concurrency: 1,
    })
    check('T19 storyboard bundle run completes', outcome.status === 'completed', JSON.stringify(outcome))
    const token = bundleTokens[0]
    check(
      'T19 VideoGenerator fired once on ONE bundle token (3 pieces, bundle 0)',
      bundleTokens.length === 1 && token !== undefined && token.pieces.length === 3 && token.pieces.every((piece): boolean => piece.bundle === 0),
      JSON.stringify(token?.pieces),
    )
    const roles = (token?.pieces ?? []).map((piece): string => `${String(piece.role)}:${String(piece.type)}`)
    check(
      'T19 cache pieces kept their source types and derived FIRST/PROMPT/LAST roles',
      JSON.stringify(roles) === JSON.stringify(['FIRST:IMAGE', 'LAST:IMAGE', 'PROMPT:TEXT']),
      JSON.stringify(roles),
    )
    check(
      'T19 the media seam saw the frame pair in role order and the prompt text as the prompt (i2v)',
      // df13 per-piece REF routing: a MIXED-type bundle token is routed by
      // each piece's OWN declared type — the two images keep FIRST/LAST order
      // in the `image` refs (which is what the i2v templates pin) and the
      // prompt text rides the `prompt` key instead of leaking into the refs.
      JSON.stringify(seamInputs[0]?.['image']) === JSON.stringify(['https://img/first.png', 'https://img/last.png']) &&
        String(seamInputs[0]?.['prompt']) === 'move gently',
      JSON.stringify(seamInputs[0]),
    )
  }

  // T20 — df13 loud failure: a malformed bundle (a THIRD image beyond the
  // FIRST/LAST frame pair stays untagged) rejects BEFORE any model call and
  // names the violation. (A FIRST frame with no LAST is VALID since the
  // single-frame storyboard emission relaxation — covered by T18.)
  {
    let seamCalls = 0
    const graph = graphOf({
      F: { classType: 'ImageInput', inputs: { image: 'https://img/first.png' } },
      L: { classType: 'ImageInput', inputs: { image: 'https://img/last.png' } },
      X: { classType: 'ImageInput', inputs: { image: 'https://img/extra.png' } },
      P: { classType: 'TextInput', inputs: { text: 'move gently' } },
      C: { classType: 'Cache', inputs: { in: [['F', 0], ['L', 0], ['X', 0], ['P', 0]] } },
      V: { classType: 'VideoGenerator', inputs: { in: ['C', 0] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t20',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t20' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string }> => {
            seamCalls++
            return { artifact: 'https://v/clip.mp4', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T20 malformed bundle settles failed at V', outcome.status === 'failed' && outcome.nodeId === 'V', JSON.stringify(outcome))
    const message = outcome.status === 'failed' ? outcome.message : ''
    check(
      'T20 failure names the shape violation',
      message.includes('shape validation') && message.includes('untagged image'),
      message,
    )
    check('T20 the model was never called', seamCalls === 0 && recorder.failed.length === 1, `seamCalls=${String(seamCalls)}`)
  }

  // Interrupted-run resume (Task 3) — the VideoGenerator per-shot clip memo. A
  // REUSED run replays the pre-seeded Frames cache as bundle tokens; a shot
  // whose frame index already has a clip card in the downstream Clips cache is
  // replayed verbatim with ZERO model calls, while a shot with no cached clip
  // falls through to generation (a partial clip cache tops up, never truncates).
  // NOTE: this local store mirrors the REAL workspace-store append dedup
  // (source-scoped piece-artifact multiset equality — verified separately in
  // verify-director). Without it the reused clip would re-land in the Clips
  // cache and falsely satisfy the missing shot's index lookup; with it the
  // reused clip-1 is skipped, so only the genuinely-missing shot 2 generates.
  {
    const room = '!room:reuse-memo'
    const base = makeCardStore()
    const multiset = (pieces: ReadonlyArray<{ artifact: string }>): string =>
      pieces.map((piece): string => piece.artifact).filter((artifact): boolean => artifact !== '').sort().join('\u0000')
    const store: TestCardStore = {
      ...base,
      appendCacheCards(roomId: string, nodeId: string, arrivals: Array<{ sourceName: string; pieces: CacheCard['pieces'] }>): CacheCard[] {
        const existing = base.getCacheCards(roomId, nodeId)
        const fresh = arrivals.filter((arrival): boolean => {
          const key = multiset(arrival.pieces)
          return key === '' || !existing.some((card): boolean => card.sourceName === arrival.sourceName && multiset(card.pieces) === key)
        })
        return base.appendCacheCards(roomId, nodeId, fresh)
      },
    }
    // Frames cache (a SOURCE cache: no inbound link) holds BOTH shots; the Clips
    // cache holds ONLY shot 1's clip (the run was interrupted mid shot 2).
    store.appendCacheCards(room, 'FC', [
      { sourceName: 'Storyboard', pieces: [{ artifact: 'shot 1', sourceType: 'TEXT', role: 'PROMPT', bundle: 0 }, { artifact: 'https://img/f1.png', sourceType: 'IMAGE', role: 'FIRST', bundle: 0 }] },
      { sourceName: 'Storyboard', pieces: [{ artifact: 'shot 2', sourceType: 'TEXT', role: 'PROMPT', bundle: 1 }, { artifact: 'https://img/f2.png', sourceType: 'IMAGE', role: 'FIRST', bundle: 1 }] },
    ])
    store.appendCacheCards(room, 'CC', [
      { sourceName: 'Video Generator', pieces: [{ artifact: 'https://v/clip-1.mp4', sourceType: 'VIDEO' }] },
    ])
    const graph = graphOf({
      FC: { classType: 'Cache', inputs: {} },
      V: { classType: 'VideoGenerator', inputs: { in: ['FC', 0] } },
      CC: { classType: 'Cache', inputs: { in: ['V', 0] } },
      S: { classType: 'SaveOutput', inputs: { media: ['CC', 0] } },
    })
    let seamCalls = 0
    const vResults: CoreResult[] = []
    const recorder = makeRecorder()
    const sink: DataflowEventSink = {
      ...recorder,
      tokenExecuted(nodeId: string, token: ExecToken, result: CoreResult): void {
        recorder.tokenExecuted(nodeId, token, result)
        if (nodeId === 'V') vResults.push(result)
      },
    }
    const outcome = await runDataflow({
      graph,
      runId: 'verify-reuse-memo',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: store, roomId: room, reuseCache: true }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string }> => {
            seamCalls++
            return { artifact: 'https://v/clip-2.mp4', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink,
      concurrency: 1,
    })
    check('reuse-memo run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check('reuse-memo: the VideoGenerator fired once per shot bundle', vResults.length === 2, `firings=${String(vResults.length)}`)
    check('reuse-memo: exactly ONE model call (the missing shot 2 only; shot 1 = ZERO)', seamCalls === 1, `seamCalls=${String(seamCalls)}`)
    const reused = vResults.find((r): boolean => (r.artifact ?? '').includes('reused'))
    check(
      'reuse-memo: shot 1 replayed its cached clip uri with no re-generation',
      reused !== undefined && reused.emissions[0]?.pieces.some((p): boolean => p.artifact === 'https://v/clip-1.mp4') === true,
      JSON.stringify(vResults.map((r): string => r.artifact ?? '')),
    )
  }

  // Clip-seq reservation on resume (interrupted-run resume, REUSED run): the
  // Clips cache ships in `onRerun: replace` mode, which normally DROPS the
  // source's cards and re-appends every arrival with the next monotonic seq.
  // During a reused run that renumbers the REUSED clips (their reserved 1..N
  // slots shift up — the reported bug). The fix routes replace→append under
  // reuseCache, so a reused clip keeps its original seq and only the
  // genuinely-missing clip appends after the reserved prefix.
  {
    const room = '!room:clip-seq-resume'
    const base = makeCardStore()
    const multiset = (pieces: ReadonlyArray<{ artifact: string }>): string =>
      pieces.map((piece): string => piece.artifact).filter((artifact): boolean => artifact !== '').sort().join('\u0000')
    const store: TestCardStore = {
      ...base,
      appendCacheCards(roomId: string, nodeId: string, arrivals: Array<{ sourceName: string; pieces: CacheCard['pieces'] }>): CacheCard[] {
        const existing = base.getCacheCards(roomId, nodeId)
        const fresh = arrivals.filter((arrival): boolean => {
          const key = multiset(arrival.pieces)
          return key === '' || !existing.some((card): boolean => card.sourceName === arrival.sourceName && multiset(card.pieces) === key)
        })
        return base.appendCacheCards(roomId, nodeId, fresh)
      },
    }
    // Two frames planned; only clip 1 was generated before the crash.
    store.appendCacheCards(room, 'FC', [
      { sourceName: 'Storyboard', pieces: [{ artifact: 'shot 1', sourceType: 'TEXT', role: 'PROMPT', bundle: 0 }, { artifact: 'https://img/f1.png', sourceType: 'IMAGE', role: 'FIRST', bundle: 0 }] },
      { sourceName: 'Storyboard', pieces: [{ artifact: 'shot 2', sourceType: 'TEXT', role: 'PROMPT', bundle: 1 }, { artifact: 'https://img/f2.png', sourceType: 'IMAGE', role: 'FIRST', bundle: 1 }] },
    ])
    store.appendCacheCards(room, 'CC', [
      { sourceName: 'Video Generator', pieces: [{ artifact: 'https://v/clip-1.mp4', sourceType: 'VIDEO' }] },
    ])
    const graph = graphOf({
      FC: { classType: 'Cache', inputs: {} },
      V: { classType: 'VideoGenerator', inputs: { in: ['FC', 0] } },
      CC: { classType: 'Cache', inputs: { in: ['V', 0], onRerun: 'replace' } },
      S: { classType: 'SaveOutput', inputs: { media: ['CC', 0] } },
    })
    let seamCalls = 0
    const outcome = await runDataflow({
      graph,
      runId: 'verify-clip-seq-resume',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: store, roomId: room, reuseCache: true }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string }> => {
            seamCalls++
            return { artifact: 'https://v/clip-2.mp4', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    const cc = store.getCacheCards(room, 'CC')
    const ccDump = cc.map((c): [number, string] => [c.seq, c.pieces[0]?.artifact ?? ''])
    check('clip-seq: run completes and generates only the missing clip once', outcome.status === 'completed' && seamCalls === 1, `status=${outcome.status} seamCalls=${String(seamCalls)}`)
    check('clip-seq: the Clips cache holds exactly both clips (no duplicate re-land)', cc.length === 2, JSON.stringify(ccDump))
    check('clip-seq: the REUSED clip KEEPS its reserved seq 1 (not renumbered up)', cc[0]?.seq === 1 && cc[0]?.pieces.some((p): boolean => p.artifact === 'https://v/clip-1.mp4') === true, JSON.stringify(ccDump))
    check('clip-seq: the NEW clip appends at seq 2 (continues the reserved prefix)', cc[1]?.seq === 2 && cc[1]?.pieces.some((p): boolean => p.artifact === 'https://v/clip-2.mp4') === true, JSON.stringify(ccDump))
  }

  // Clip room title = the shot-plan paragraph: the VideoGenerator's single-result
  // room echo carries the bundle's PROMPT piece (the shot line the clip animates)
  // as the notifier caption, mirroring the frame caption of the same shot.
  {
    const room = '!room:clip-caption'
    const store = makeCardStore()
    store.appendCacheCards(room, 'FC', [
      { sourceName: 'Storyboard', pieces: [{ artifact: '3. The gargoyle watches the rain', sourceType: 'TEXT', role: 'PROMPT', bundle: 0 }, { artifact: 'https://img/f3.png', sourceType: 'IMAGE', role: 'FIRST', bundle: 0 }] },
    ])
    const graph = graphOf({
      FC: { classType: 'Cache', inputs: {} },
      V: { classType: 'VideoGenerator', inputs: { in: ['FC', 0] } },
      CC: { classType: 'Cache', inputs: { in: ['V', 0] } },
      S: { classType: 'SaveOutput', inputs: { media: ['CC', 0] } },
    })
    const echoes: Array<{ classType: string; filename: string; caption: string | undefined }> = []
    const notifier = {
      echoMediaFile: async (_roomId: string, classType: string, _nodeId: string, _bytes: Uint8Array, filename: string, _mime: string, _frameIndex?: number, caption?: string): Promise<{ uri: string; path: string }> => {
        echoes.push({ classType, filename, caption })
        return { uri: 'https://room/clip.mp4', path: 'artifacts/clip.mp4' }
      },
      echoArtifact: async (): Promise<void> => {},
      echoHuman: async (): Promise<void> => {},
      notifyModelUnavailable: async (): Promise<void> => {},
    } as unknown as RoomNotifier
    const outcome = await runDataflow({
      graph,
      runId: 'verify-clip-caption',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: store, roomId: room, notifier }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string; bytes: Uint8Array; filename: string; mime: string }> => ({
            artifact: 'https://v/clip-3.mp4',
            media: 'canned',
            bytes: new Uint8Array([1, 2, 3]),
            filename: 'clip-3.mp4',
            mime: 'video/mp4',
          }),
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('clip-caption: run completes and echoes exactly one clip', outcome.status === 'completed' && echoes.length === 1, `status=${outcome.status} echoes=${String(echoes.length)}`)
    check(
      'clip-caption: the clip echo carries the shot-plan paragraph as its caption',
      echoes[0]?.classType === 'VideoGenerator' && echoes[0]?.caption === '3. The gargoyle watches the rain',
      JSON.stringify(echoes),
    )
  }

  // Frame-memo top-up (interrupted-run resume, REUSED run): a Storyboard whose
  // downstream Frames cache already holds frame 1 of 2 replays that frame
  // verbatim (ZERO model calls) and generates ONLY the missing frame 2 — a
  // partial Frames cache tops up instead of regenerating every storyboard frame.
  {
    const room = '!room:frame-memo'
    const store = makeCardStore()
    // The Frames cache holds ONLY shot A's frame (the run was interrupted mid
    // shot B). Its PROMPT piece is the shot line the memo matches on; its FIRST
    // image piece is the artifact reused verbatim.
    store.appendCacheCards(room, 'FC', [
      { sourceName: 'Storyboard', pieces: [{ artifact: 'shot A', sourceType: 'TEXT', role: 'PROMPT', bundle: 0 }, { artifact: 'https://img/fA.png', sourceType: 'IMAGE', role: 'FIRST', bundle: 0 }] },
    ])
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'shot A\nshot B' } },
      SB: { classType: 'Storyboard', inputs: { prompt: ['T', 0] } },
      FC: { classType: 'Cache', inputs: { in: ['SB', 0] } },
      S: { classType: 'SaveOutput', inputs: { media: ['FC', 0] } },
    })
    let seamCalls = 0
    const sbResults: CoreResult[] = []
    const recorder = makeRecorder()
    const sink: DataflowEventSink = {
      ...recorder,
      tokenExecuted(nodeId: string, token: ExecToken, result: CoreResult): void {
        recorder.tokenExecuted(nodeId, token, result)
        if (nodeId === 'SB') sbResults.push(result)
      },
    }
    const outcome = await runDataflow({
      graph,
      runId: 'verify-frame-memo',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: store, roomId: room, reuseCache: true }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string }> => {
            seamCalls++
            return { artifact: 'https://img/fB.png', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink,
      concurrency: 1,
    })
    check('frame-memo run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check('frame-memo: the Storyboard fired once and emitted both frames', sbResults.length === 1 && (sbResults[0]?.emissions.length ?? 0) === 2, `firings=${String(sbResults.length)} emissions=${String(sbResults[0]?.emissions.length ?? 0)}`)
    check('frame-memo: exactly ONE model call (the missing frame 2 only; frame 1 = ZERO)', seamCalls === 1, `seamCalls=${String(seamCalls)}`)
    const emissions = sbResults[0]?.emissions ?? []
    check(
      'frame-memo: shot A replayed its cached frame uri verbatim (frame order preserved)',
      emissions[0]?.pieces.some((p): boolean => p.artifact === 'https://img/fA.png') === true &&
        emissions[1]?.pieces.some((p): boolean => p.artifact === 'https://img/fB.png') === true,
      JSON.stringify(emissions.map((e): string[] => e.pieces.map((p): string => p.artifact))),
    )
  }

  // T25 — df14a N-way Switch (first-true-wins): with a constant-true condition
  // skill the router polls branch 0 first, selects it, and forwards the token
  // down ONLY output slot 0. Branch 1 never receives a token, so its sink stays
  // inactive and the run still settles `completed` — an un-fired branch is NOT a
  // deadlock residual (residuals count QUEUED tokens only). The skill is polled
  // once per branch in sequence order and short-circuits on the first true, so a
  // constant-true skill resolves in a single call (the legacy 2-way `true` case).
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'go' } },
      S: { classType: 'Switch', inputs: { in: ['T', 0] } },
      A: { classType: 'SaveOutput', inputs: { media: ['S', 0] } },
      B: { classType: 'SaveOutput', inputs: { media: ['S', 1] } },
    })
    const verdictArgs: Array<Record<string, unknown>> = []
    let switchArtifact = ''
    const recorder = makeRecorder()
    const sink: DataflowEventSink = {
      ...recorder,
      tokenExecuted(nodeId: string, token: ExecToken, result: CoreResult): void {
        recorder.tokenExecuted(nodeId, token, result)
        if (nodeId === 'S') switchArtifact = result.artifact ?? ''
      },
    }
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t25',
      coreFactory: createMovieCoreFactory({
        graph,
        cacheStore: makeCardStore(),
        roomId: '!room:t25',
        controlVerdict: async (_node, args): Promise<{ value: boolean; note: string }> => {
          verdictArgs.push({ ...args })
          return { value: true, note: '' }
        },
      }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink,
      concurrency: 1,
    })
    check('T25 Switch true-verdict run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T25 branch 0 fired and branch 1 stayed inactive',
      recorder.executed.includes('A') && !recorder.executed.includes('B'),
      JSON.stringify(recorder.executed),
    )
    check(
      'T25 the condition seam saw the routed token text plus the branch context',
      verdictArgs.length === 1 &&
        verdictArgs[0]?.['input'] === 'go' &&
        verdictArgs[0]?.['branch'] === 0 &&
        verdictArgs[0]?.['branches'] === 2,
      JSON.stringify(verdictArgs),
    )
    check('T25 the Switch artifact names the chosen branch', switchArtifact === '[switch → 0 of 2] go', switchArtifact)
  }

  // T26 — df14a N-way Switch (branch-aware verdict): the condition skill returns
  // true ONLY for branch 1, so the router skips branch 0 and forwards the token
  // down output slot 1; the selected branch's lifecycle note reaches the job log
  // (a verdict is never a hard failure — R3 fail-safe). This is the N-way form of
  // the legacy "false routes to slot 1" case: each fan-out edge gets its own
  // boolean decision and the first true wins (exclusive).
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'stop' } },
      S: { classType: 'Switch', inputs: { in: ['T', 0] } },
      A: { classType: 'SaveOutput', inputs: { media: ['S', 0] } },
      B: { classType: 'SaveOutput', inputs: { media: ['S', 1] } },
    })
    const logLines: string[] = []
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t26',
      coreFactory: createMovieCoreFactory({
        graph,
        cacheStore: makeCardStore(),
        roomId: '!room:t26',
        controlVerdict: async (_node, args): Promise<{ value: boolean; note: string }> => ({
          value: args['branch'] === 1,
          note: args['branch'] === 1 ? 'condition unmet' : '',
        }),
        log: (line: string): void => {
          logLines.push(line)
        },
      }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T26 Switch branch-1 verdict run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T26 branch 1 fired and branch 0 stayed inactive',
      recorder.executed.includes('B') && !recorder.executed.includes('A'),
      JSON.stringify(recorder.executed),
    )
    check(
      'T26 the selected branch lifecycle note reached the job log',
      logLines.some((line): boolean => line.includes('[control]') && line.includes('condition unmet')),
      JSON.stringify(logLines),
    )
  }

  // T27 — df14a Switch default: with NO controlVerdict seam wired (offline / no
  // market+room) the token passes through `true`, so an unconfigured Switch
  // behaves as an inert wire (documented default, never a thrown failure).
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'inert' } },
      S: { classType: 'Switch', inputs: { in: ['T', 0] } },
      A: { classType: 'SaveOutput', inputs: { media: ['S', 0] } },
      B: { classType: 'SaveOutput', inputs: { media: ['S', 1] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t27',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t27' }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T27 unconfigured Switch run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T27 with no condition seam the Switch defaults to the true branch',
      recorder.executed.includes('A') && !recorder.executed.includes('B'),
      JSON.stringify(recorder.executed),
    )
  }

  // T28 — df14a multi-match: two INDEPENDENT Switches in one run, each fed by
  // its own source, both verdict true → BOTH true-branches fire and neither
  // false-branch does. The verdict resolves once per node; routing stays
  // per-token, so parallel control nodes never cross-talk.
  {
    const graph = graphOf({
      T1: { classType: 'TextInput', inputs: { text: 'one' } },
      T2: { classType: 'TextInput', inputs: { text: 'two' } },
      S1: { classType: 'Switch', inputs: { in: ['T1', 0] } },
      S2: { classType: 'Switch', inputs: { in: ['T2', 0] } },
      A1: { classType: 'SaveOutput', inputs: { media: ['S1', 0] } },
      B1: { classType: 'SaveOutput', inputs: { media: ['S1', 1] } },
      A2: { classType: 'SaveOutput', inputs: { media: ['S2', 0] } },
      B2: { classType: 'SaveOutput', inputs: { media: ['S2', 1] } },
    })
    let verdictCalls = 0
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t28',
      coreFactory: createMovieCoreFactory({
        graph,
        cacheStore: makeCardStore(),
        roomId: '!room:t28',
        controlVerdict: async (): Promise<{ value: boolean; note: string }> => {
          verdictCalls++
          return { value: true, note: '' }
        },
      }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T28 two independent Switches complete', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T28 both true-branches fired and neither false-branch did',
      recorder.executed.includes('A1') &&
        recorder.executed.includes('A2') &&
        !recorder.executed.includes('B1') &&
        !recorder.executed.includes('B2'),
      JSON.stringify(recorder.executed),
    )
    check('T28 the condition seam resolved once per Switch', verdictCalls === 2, `calls=${String(verdictCalls)}`)
  }

  // T29 — df14b Loop recurrence: three requests arrive out of priority order;
  // the Loop feeds them to the group ONE at a time in PRIORITY order, threading
  // each pass result into the next request, and emits the final result on its
  // `result` slot once the queue drains.
  {
    const received: string[] = []
    const captured: string[] = []
    const graph = graphOf({
      R: { classType: 'ReqSource', inputs: {} },
      L: { classType: 'Loop', inputs: { in: ['R', 0], feedback: ['G', 0] } },
      G: { classType: 'Group', inputs: { in: ['L', 0] } },
      F: { classType: 'Final', inputs: { in: ['L', 1] } },
    })
    const testCores: Record<string, NodeCore> = {
      // Emitted B,C,A but priorities (A=0 > B=-1 > C=-2) make the Loop process
      // them A,B,C — proving the inbound priority queue orders the sequence.
      ReqSource: requestSourceCore([
        { artifact: 'req-B', priority: -1 },
        { artifact: 'req-C', priority: -2 },
        { artifact: 'req-A', priority: 0 },
      ]),
      Group: groupBodyCore(received),
      Final: captureSinkCore(captured),
    }
    const movieFactory = createMovieCoreFactory({
      graph,
      cacheStore: makeCardStore(),
      roomId: '!room:t29',
      controlVerdict: async (): Promise<{ value: boolean; note: string }> => ({ value: true, note: '' }),
    })
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t29',
      coreFactory: (classType: string, nodeId: string): NodeCore => {
        if (classType === 'Loop') return movieFactory(classType, nodeId)
        const core = testCores[classType]
        if (core === undefined) throw new Error(`no test core for ${classType}`)
        return core
      },
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T29 Loop recurrence completes', outcome.status === 'completed', JSON.stringify(outcome))
    const firstLines = received.map((entry): string => entry.split('\n')[0] ?? '')
    check(
      'T29 the group saw all three requests one-at-a-time in priority order (A,B,C)',
      JSON.stringify(firstLines) === JSON.stringify(['req-A', 'req-B', 'req-C']),
      JSON.stringify(received),
    )
    check(
      'T29 each pass after the first threaded the prior result',
      (received[1] ?? '').includes('[prior 1] result-1') && (received[2] ?? '').includes('[prior 2] result-2'),
      JSON.stringify(received),
    )
    check(
      'T29 the final result was emitted once on the result slot',
      JSON.stringify(captured) === JSON.stringify(['result-3']),
      JSON.stringify(captured),
    )
  }

  // T30 — df14b Loop guard: the imported boolean guard returns false once the
  // first pass result feeds back, so the Loop exits early — only the first
  // request reaches the group, and the final result is the last feedback.
  {
    const received: string[] = []
    const captured: string[] = []
    const guardCalls: Array<Record<string, unknown>> = []
    const graph = graphOf({
      R: { classType: 'ReqSource', inputs: {} },
      L: { classType: 'Loop', inputs: { in: ['R', 0], feedback: ['G', 0] } },
      G: { classType: 'Group', inputs: { in: ['L', 0] } },
      F: { classType: 'Final', inputs: { in: ['L', 1] } },
    })
    const testCores: Record<string, NodeCore> = {
      ReqSource: requestSourceCore([
        { artifact: 'req-A', priority: 0 },
        { artifact: 'req-B', priority: -1 },
        { artifact: 'req-C', priority: -2 },
      ]),
      Group: groupBodyCore(received),
      Final: captureSinkCore(captured),
    }
    const movieFactory = createMovieCoreFactory({
      graph,
      cacheStore: makeCardStore(),
      roomId: '!room:t30',
      controlVerdict: async (_node, args): Promise<{ value: boolean; note: string }> => {
        guardCalls.push({ ...args })
        return { value: (args['iteration'] as number) < 1, note: 'guard tripped' }
      },
    })
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t30',
      coreFactory: (classType: string, nodeId: string): NodeCore => {
        if (classType === 'Loop') return movieFactory(classType, nodeId)
        const core = testCores[classType]
        if (core === undefined) throw new Error(`no test core for ${classType}`)
        return core
      },
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T30 guard-false Loop run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T30 only the first request reached the group before the guard stopped it',
      received.length === 1 && (received[0] ?? '').startsWith('req-A'),
      JSON.stringify(received),
    )
    check(
      'T30 the guard saw the prior result and the final result was emitted once',
      guardCalls.length === 1 && guardCalls[0]?.['input'] === 'result-1' && JSON.stringify(captured) === JSON.stringify(['result-1']),
      JSON.stringify({ guardCalls, captured }),
    )
  }

  // T31 — df14b Loop runaway: a self-feeding recurrence (the group result is
  // wired back to BOTH the Loop's `in` and `feedback`, and the guard always
  // continues) never drains, so the run's maxTokens budget stops it — no hang.
  {
    const received: string[] = []
    const graph = graphOf({
      R: { classType: 'ReqSource', inputs: {} },
      L: { classType: 'Loop', inputs: { in: [['R', 0], ['G', 0]], feedback: ['G', 0] } },
      G: { classType: 'Group', inputs: { in: ['L', 0] } },
    })
    const testCores: Record<string, NodeCore> = {
      ReqSource: requestSourceCore([{ artifact: 'seed-req', priority: 0 }]),
      Group: groupBodyCore(received),
    }
    const movieFactory = createMovieCoreFactory({
      graph,
      cacheStore: makeCardStore(),
      roomId: '!room:t31',
      controlVerdict: async (): Promise<{ value: boolean; note: string }> => ({ value: true, note: '' }),
    })
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t31',
      coreFactory: (classType: string, nodeId: string): NodeCore => {
        if (classType === 'Loop') return movieFactory(classType, nodeId)
        const core = testCores[classType]
        if (core === undefined) throw new Error(`no test core for ${classType}`)
        return core
      },
      seams: { availability: AVAILABILITY },
      budgets: { maxTokens: 20, maxModelCallsPerNode: 10, wallClockMs: 5000 },
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check(
      'T31 a runaway recurrence is stopped by the maxTokens budget (no hang)',
      outcome.status === 'budget' && outcome.limit === 'maxTokens',
      JSON.stringify(outcome),
    )
    check('T31 the runaway looped well past one pass before the budget tripped', received.length > 2, `passes=${String(received.length)}`)
  }

  // T32 — df14b Loop sequencer fallback: with NO feedback back-edge the Loop
  // cannot recur, so it emits the whole request sequence on `out` in one pass
  // (priority-ordered) plus its final result, then finishes.
  {
    const received: string[] = []
    const captured: string[] = []
    const graph = graphOf({
      R: { classType: 'ReqSource', inputs: {} },
      L: { classType: 'Loop', inputs: { in: ['R', 0] } },
      G: { classType: 'Group', inputs: { in: ['L', 0] } },
      F: { classType: 'Final', inputs: { in: ['L', 1] } },
    })
    const testCores: Record<string, NodeCore> = {
      ReqSource: requestSourceCore([
        { artifact: 'req-B', priority: -1 },
        { artifact: 'req-A', priority: 0 },
        { artifact: 'req-C', priority: -2 },
      ]),
      Group: groupBodyCore(received),
      Final: captureSinkCore(captured),
    }
    const movieFactory = createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t32' })
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t32',
      coreFactory: (classType: string, nodeId: string): NodeCore => {
        if (classType === 'Loop') return movieFactory(classType, nodeId)
        const core = testCores[classType]
        if (core === undefined) throw new Error(`no test core for ${classType}`)
        return core
      },
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T32 Loop sequencer fallback completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T32 the whole request sequence was emitted in priority order (A,B,C)',
      JSON.stringify(received) === JSON.stringify(['req-A', 'req-B', 'req-C']),
      JSON.stringify(received),
    )
    check(
      'T32 the final result was emitted on the result slot',
      captured.length === 1 && (captured[0] ?? '').includes('loop'),
      JSON.stringify(captured),
    )
  }

  // df14c — guarded-cycle admission. `topoSortGuarded` drops the Loop
  // `feedback` back-edge so a Loop-guarded recurrence sorts as a residual DAG
  // (the dataflow runtime path), while `topoSort` still rejects it (the batch
  // path). An UNGUARDED cycle is rejected by BOTH sorts.
  {
    const guarded = graphOf({
      S: { classType: 'TextInput', inputs: {} },
      L: { classType: 'Loop', inputs: { in: ['S', 0], feedback: ['G', 0] } },
      G: { classType: 'TestEcho', inputs: { in: ['L', 0] } },
    })
    const strict = topoSort(guarded)
    const loose = topoSortGuarded(guarded)
    check('T33 a Loop-guarded recurrence is a cycle for the batch sort', !strict.ok, JSON.stringify(strict))
    check(
      'T33 the guarded sort admits the Loop recurrence as a residual DAG',
      loose.ok && loose.order.length === 3,
      JSON.stringify(loose),
    )
    check(
      'T33 the guarded order keeps source → Loop → group',
      loose.ok && loose.order.indexOf('S') < loose.order.indexOf('L') && loose.order.indexOf('L') < loose.order.indexOf('G'),
      loose.ok ? JSON.stringify(loose.order) : 'n/a',
    )

    const unguarded = graphOf({
      A: { classType: 'TestEcho', inputs: { in: ['B', 0] } },
      B: { classType: 'TestEcho', inputs: { in: ['A', 0] } },
    })
    check('T33 an unguarded cycle is rejected by the batch sort', !topoSort(unguarded).ok, JSON.stringify(topoSort(unguarded)))
    check('T33 an unguarded cycle is rejected by the guarded sort too', !topoSortGuarded(unguarded).ok, JSON.stringify(topoSortGuarded(unguarded)))

    const acyclic = graphOf({
      S: { classType: 'TextInput', inputs: {} },
      L: { classType: 'Loop', inputs: { in: ['S', 0] } },
      G: { classType: 'TestEcho', inputs: { in: ['L', 0] } },
    })
    const acyclicStrict = topoSort(acyclic)
    const acyclicLoose = topoSortGuarded(acyclic)
    check(
      'T33 an acyclic graph sorts identically on both sorts',
      acyclicStrict.ok && acyclicLoose.ok && JSON.stringify(acyclicStrict.order) === JSON.stringify(acyclicLoose.order),
      `${JSON.stringify(acyclicStrict)} | ${JSON.stringify(acyclicLoose)}`,
    )
  }

  // df17b — Subroutine compilation + Import node. A semantic group compiles to
  // a callable sub-graph (entry binds argument tokens, exit yields results);
  // the Import node runs it on a nested token engine, admitting only a call
  // site whose arity matches.
  {
    // A host graph: external producer P → group{B} → external consumer X.
    const host: PromptGraph = {
      P: { class_type: 'ReqSource', inputs: {} },
      B: { class_type: 'SubEcho', inputs: { in: ['P', 0] }, properties: { groupId: 0, groupTitle: 'Echoer' } },
      X: { class_type: 'TestSink', inputs: { in: ['B', 0] } },
    }
    const sub = compileSubroutine(host, 0)
    check('T34 compileSubroutine returns a subroutine for a known group', sub !== undefined, sub === undefined ? 'undefined' : sub.name)
    check('T34 compileSubroutine returns undefined for an unknown group', compileSubroutine(host, 99) === undefined, 'group 99')
    if (sub === undefined) throw new Error('T34 compilation failed unexpectedly')
    check('T34 arity is one input / one output', sub.arity.inputs === 1 && sub.arity.outputs === 1, JSON.stringify(sub.arity))
    check(
      'T34 the entry member and the exit member are both B',
      JSON.stringify(sub.entryNodes) === JSON.stringify(['B']) && JSON.stringify(sub.exitNodes) === JSON.stringify(['B']),
      `entry=${JSON.stringify(sub.entryNodes)} exit=${JSON.stringify(sub.exitNodes)}`,
    )
    check(
      'T34 the external inbound edge was redirected to a synthetic argument source',
      JSON.stringify((sub.runGraph['B']?.inputs ?? {})['in']) === JSON.stringify(['__sub_in_0', 0]),
      JSON.stringify(sub.runGraph['B']?.inputs),
    )
    check(
      'T34 the synthetic argument source is present and input-less',
      sub.runGraph['__sub_in_0']?.class_type === 'SubroutineInput' && Object.keys(sub.runGraph['__sub_in_0']?.inputs ?? {}).length === 0,
      JSON.stringify(sub.runGraph['__sub_in_0']),
    )
    check(
      'T34 the external producer/consumer are excluded from the run graph',
      sub.runGraph['P'] === undefined && sub.runGraph['X'] === undefined,
      Object.keys(sub.runGraph).join(','),
    )
    check('T34 the subroutine name defaults to the group title', sub.name === 'Echoer', sub.name)
    const okArity = checkSubroutineArity(sub, 1)
    const badArity = checkSubroutineArity(sub, 2)
    check('T34 checkSubroutineArity accepts a matching call site', okArity.ok === true, JSON.stringify(okArity))
    check(
      'T34 checkSubroutineArity rejects a mismatch and names it',
      badArity.ok === false && badArity.problem.includes('expects 1'),
      JSON.stringify(badArity),
    )

    // The nested-run member factory: the subroutine body is one echo node.
    const memberCoreFactory = (classType: string): NodeCore => {
      if (classType === 'SubEcho') return subEchoCore()
      throw new Error(`no member core for ${classType}`)
    }
    const resolveSubroutine = (name: string): Subroutine | undefined => (name === 'Echoer' ? sub : undefined)

    /* -- T34 run: an Import calls the subroutine and emits its result ------ */
    const captured: string[] = []
    const runGraph = graphOf({
      SRC: { classType: 'ReqSource', inputs: {} },
      IMP: { classType: 'Import', inputs: { in: ['SRC', 0], subroutine: 'Echoer' } },
      SINK: { classType: 'TestSink', inputs: { in: ['IMP', 0] } },
    })
    const runSubroutine = createSubroutineRunner({ budgets: BUDGETS, concurrency: 1, memberCoreFactory })
    const runCores: Record<string, NodeCore> = {
      ReqSource: requestSourceCore([{ artifact: 'hello', priority: 0 }]),
      TestSink: captureSinkCore(captured),
    }
    const runMovieFactory = createMovieCoreFactory({ graph: runGraph, cacheStore: makeCardStore(), roomId: '!room:t34', resolveSubroutine, runSubroutine })
    const runOutcome = await runDataflow({
      graph: runGraph,
      runId: 'verify-t34-run',
      coreFactory: (classType: string, nodeId: string): NodeCore => {
        if (classType === 'Import') return runMovieFactory(classType, nodeId)
        const core = runCores[classType]
        if (core === undefined) throw new Error(`no test core for ${classType}`)
        return core
      },
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T34 the Import run completes', runOutcome.status === 'completed', JSON.stringify(runOutcome))
    check(
      'T34 the subroutine echoed the bound argument out of the Import',
      JSON.stringify(captured) === JSON.stringify(['[echo] hello']),
      JSON.stringify(captured),
    )

    /* -- T34 mismatch: two arguments into an arity-1 subroutine ------------ */
    const mismatchGraph = graphOf({
      S1: { classType: 'ReqSource', inputs: {} },
      S2: { classType: 'ReqSource2', inputs: {} },
      IMP: { classType: 'Import', inputs: { in: [['S1', 0], ['S2', 0]], subroutine: 'Echoer' } },
    })
    const mismatchCores: Record<string, NodeCore> = {
      ReqSource: requestSourceCore([{ artifact: 'a', priority: 0 }]),
      ReqSource2: requestSourceCore([{ artifact: 'b', priority: 0 }]),
    }
    const mismatchMovieFactory = createMovieCoreFactory({ graph: mismatchGraph, cacheStore: makeCardStore(), roomId: '!room:t34m', resolveSubroutine, runSubroutine })
    const mismatchOutcome = await runDataflow({
      graph: mismatchGraph,
      runId: 'verify-t34-mismatch',
      coreFactory: (classType: string, nodeId: string): NodeCore => {
        if (classType === 'Import') return mismatchMovieFactory(classType, nodeId)
        const core = mismatchCores[classType]
        if (core === undefined) throw new Error(`no test core for ${classType}`)
        return core
      },
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check(
      'T34 an arity mismatch fails the run at the Import',
      mismatchOutcome.status === 'failed' && mismatchOutcome.nodeId === 'IMP',
      JSON.stringify(mismatchOutcome),
    )
    check(
      'T34 the failure names the arity mismatch',
      mismatchOutcome.status === 'failed' && mismatchOutcome.message.toLowerCase().includes('arity'),
      mismatchOutcome.status === 'failed' ? mismatchOutcome.message : 'n/a',
    )

    /* -- T34 unresolved: an unknown subroutine name fails loudly ----------- */
    const unresolvedGraph = graphOf({
      SRC: { classType: 'ReqSource', inputs: {} },
      IMP: { classType: 'Import', inputs: { in: ['SRC', 0], subroutine: 'Nope' } },
    })
    const unresolvedCores: Record<string, NodeCore> = { ReqSource: requestSourceCore([{ artifact: 'x', priority: 0 }]) }
    const unresolvedMovieFactory = createMovieCoreFactory({ graph: unresolvedGraph, cacheStore: makeCardStore(), roomId: '!room:t34u', resolveSubroutine, runSubroutine })
    const unresolvedOutcome = await runDataflow({
      graph: unresolvedGraph,
      runId: 'verify-t34-unresolved',
      coreFactory: (classType: string, nodeId: string): NodeCore => {
        if (classType === 'Import') return unresolvedMovieFactory(classType, nodeId)
        const core = unresolvedCores[classType]
        if (core === undefined) throw new Error(`no test core for ${classType}`)
        return core
      },
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check(
      'T34 an unresolved subroutine name fails the run at the Import',
      unresolvedOutcome.status === 'failed' && unresolvedOutcome.nodeId === 'IMP' && unresolvedOutcome.message.includes('unresolved subroutine'),
      JSON.stringify(unresolvedOutcome),
    )
  }

  // T35 — df14a N-way Switch (3 branches, first-true-wins): a Switch fans out to
  // THREE sub-routine sinks (out-0→A, out-1→B, out-2→C). The condition skill
  // returns true ONLY for branch 2, so the router polls branches 0,1,2 in
  // sequence order and forwards the token down ONLY slot 2 — proving the
  // merged-output width is derived from the wired edges (3), not the nominal
  // 2-way schema template, and that exactly one branch fires (exclusive).
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'pick' } },
      S: { classType: 'Switch', inputs: { in: ['T', 0] } },
      A: { classType: 'SaveOutput', inputs: { media: ['S', 0] } },
      B: { classType: 'SaveOutput', inputs: { media: ['S', 1] } },
      C: { classType: 'SaveOutput', inputs: { media: ['S', 2] } },
    })
    const verdictArgs: Array<Record<string, unknown>> = []
    let switchArtifact = ''
    const recorder = makeRecorder()
    const sink: DataflowEventSink = {
      ...recorder,
      tokenExecuted(nodeId: string, token: ExecToken, result: CoreResult): void {
        recorder.tokenExecuted(nodeId, token, result)
        if (nodeId === 'S') switchArtifact = result.artifact ?? ''
      },
    }
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t35',
      coreFactory: createMovieCoreFactory({
        graph,
        cacheStore: makeCardStore(),
        roomId: '!room:t35',
        controlVerdict: async (_node, args): Promise<{ value: boolean; note: string }> => {
          verdictArgs.push({ ...args })
          return { value: args['branch'] === 2, note: '' }
        },
      }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink,
      concurrency: 1,
    })
    check('T35 3-way Switch run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T35 only branch 2 fired; branches 0 and 1 stayed inactive',
      recorder.executed.includes('C') && !recorder.executed.includes('A') && !recorder.executed.includes('B'),
      JSON.stringify(recorder.executed),
    )
    check(
      'T35 the skill was polled once per branch in sequence order',
      verdictArgs.length === 3 &&
        verdictArgs[0]?.['branch'] === 0 &&
        verdictArgs[1]?.['branch'] === 1 &&
        verdictArgs[2]?.['branch'] === 2 &&
        verdictArgs[0]?.['branches'] === 3,
      JSON.stringify(verdictArgs),
    )
    check('T35 the Switch artifact names the chosen branch', switchArtifact === '[switch → 2 of 3] pick', switchArtifact)
  }

  // T36 — df14a N-way Switch (force-branch override): the `branch` widget >= 0
  // pins the route to that sequence number and BYPASSES the condition skill
  // entirely (deterministic debugging / failure localization — an always-true
  // Switch plus a forced branch runs exactly one sub-routine). Here branch 1 is
  // forced across three fan-out edges, so B fires and the skill is never called.
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'force' } },
      S: { classType: 'Switch', inputs: { in: ['T', 0], branch: 1 } },
      A: { classType: 'SaveOutput', inputs: { media: ['S', 0] } },
      B: { classType: 'SaveOutput', inputs: { media: ['S', 1] } },
      C: { classType: 'SaveOutput', inputs: { media: ['S', 2] } },
    })
    let verdictCalls = 0
    let switchArtifact = ''
    const recorder = makeRecorder()
    const sink: DataflowEventSink = {
      ...recorder,
      tokenExecuted(nodeId: string, token: ExecToken, result: CoreResult): void {
        recorder.tokenExecuted(nodeId, token, result)
        if (nodeId === 'S') switchArtifact = result.artifact ?? ''
      },
    }
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t36',
      coreFactory: createMovieCoreFactory({
        graph,
        cacheStore: makeCardStore(),
        roomId: '!room:t36',
        controlVerdict: async (): Promise<{ value: boolean; note: string }> => {
          verdictCalls++
          return { value: true, note: '' }
        },
      }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink,
      concurrency: 1,
    })
    check('T36 forced-branch Switch run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T36 the forced branch 1 fired and the others stayed inactive',
      recorder.executed.includes('B') && !recorder.executed.includes('A') && !recorder.executed.includes('C'),
      JSON.stringify(recorder.executed),
    )
    check('T36 the force override bypassed the condition skill', verdictCalls === 0, `calls=${String(verdictCalls)}`)
    check('T36 the Switch artifact marks the forced branch', switchArtifact === '[switch → 1 of 3 forced] force', switchArtifact)
  }

  // T37 — df14a N-way Switch (no branch selected): exclusive routing requires
  // EXACTLY one edge to fire, so a condition skill that rejects every branch
  // fails the run loudly at the Switch rather than silently dropping the token
  // (a silent drop would hide the mis-route — the failure-localization goal).
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'reject' } },
      S: { classType: 'Switch', inputs: { in: ['T', 0] } },
      A: { classType: 'SaveOutput', inputs: { media: ['S', 0] } },
      B: { classType: 'SaveOutput', inputs: { media: ['S', 1] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t37',
      coreFactory: createMovieCoreFactory({
        graph,
        cacheStore: makeCardStore(),
        roomId: '!room:t37',
        controlVerdict: async (): Promise<{ value: boolean; note: string }> => ({ value: false, note: '' }),
      }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check(
      'T37 an all-false verdict fails the run at the Switch',
      outcome.status === 'failed' && outcome.nodeId === 'S' && outcome.message.includes('no branch selected'),
      JSON.stringify(outcome),
    )
    check(
          'T37 no downstream branch fired',
          !recorder.executed.includes('A') && !recorder.executed.includes('B'),
          JSON.stringify(recorder.executed),
        )
  }

  // T38 — df14a N-way Switch (forced branch not wired): a `branch` override that
  // names a sequence number with no fan-out edge fails the run loudly rather
  // than silently mis-routing or emitting on a slot nothing subscribes to.
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'bad' } },
      S: { classType: 'Switch', inputs: { in: ['T', 0], branch: 5 } },
      A: { classType: 'SaveOutput', inputs: { media: ['S', 0] } },
      B: { classType: 'SaveOutput', inputs: { media: ['S', 1] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t38',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t38' }),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check(
      'T38 a forced branch that is not wired fails the run at the Switch',
      outcome.status === 'failed' && outcome.nodeId === 'S' && outcome.message.includes('not wired'),
      JSON.stringify(outcome),
    )
  }

  // T39 — df16 Tool node (bash, MOCK seam): a TextInput trigger fires a
  // ToolRunner whose STATIC `command` widget is run via the tool seam as
  // `bash -c <command>`; the child's stdout is emitted on `stdout` (slot 0) and
  // flows to a downstream SaveOutput. Proves the core reads the widgets, calls
  // the seam with the right argv, and forwards stdout downstream.
  {
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: 'trigger' } },
      W: { classType: 'ToolRunner', inputs: { in: ['T', 0], executable: 'bash', command: 'echo hello' } },
      O: { classType: 'SaveOutput', inputs: { media: ['W', 0] } },
    })
    const mock = makeMockTool('hello\n')
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t39',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t39' }),
      seams: { availability: AVAILABILITY, tool: mock.tool },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T39 bash Tool node run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T39 the seam was invoked once as `bash -c <static command>`',
      mock.calls.length === 1 && mock.calls[0]!.command === 'bash' && mock.calls[0]!.args.join(' ') === '-c echo hello',
      JSON.stringify(mock.calls),
    )
    check(
      'T39 the Tool node fired and its stdout reached the downstream SaveOutput',
      recorder.executed.includes('W') && recorder.executed.includes('O'),
      JSON.stringify(recorder.executed),
    )
  }

  // T40 — df16 env-scrub security: the spawned child inherits ONLY the
  // allowlisted PATH/HOME/TEMP, so no DSH_* secret, API key or token in the
  // gateway's own environment can leak into a command. Asserted both at the
  // pure `scrubEnv` boundary AND by really spawning a child that echoes the
  // (absent) secrets. A non-zero exit must also reject loudly (failure
  // localization) rather than resolving with empty stdout.
  {
    const poisoned: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/test',
      TEMP: '/tmp',
      DSH_API_KEY: 'super-secret',
      DSH_DB_PASSWORD: 'hunter2',
      OPENAI_API_KEY: 'sk-leak',
      RANDOM_VAR: 'noise',
    }
    const scrubbed = scrubEnv(poisoned)
    const scrubbedKeys = Object.keys(scrubbed).sort()
    check(
      'T40 scrubEnv keeps only the allowlisted PATH/HOME/TEMP',
      scrubbedKeys.join(',') === [...TOOL_ALLOWED_ENV].sort().join(','),
      JSON.stringify(scrubbedKeys),
    )
    check(
      'T40 scrubEnv drops every DSH_*/secret/key/password variable',
      !Object.keys(scrubbed).some((key): boolean => key.startsWith('DSH_') || key.includes('API_KEY') || key.includes('PASSWORD') || key.includes('SECRET')),
      JSON.stringify(Object.keys(scrubbed)),
    )
    // Real spawn: the child echoes the poisoned secrets — all must be empty,
    // while the allowlisted PATH still resolves (proves env REPLACES, not merges).
    const spawnTool = new SpawnToolStep(poisoned)
    const probe = await spawnTool.invoke('bash', ['-c', 'echo "[$DSH_API_KEY][$OPENAI_API_KEY][$DSH_DB_PASSWORD][$RANDOM_VAR][$PATH]"'])
    check(
      'T40 the spawned child sees no secret values (only the allowlisted PATH)',
      !probe.stdout.includes('super-secret') && !probe.stdout.includes('sk-leak') && !probe.stdout.includes('hunter2') && !probe.stdout.includes('noise') && probe.stdout.includes('/usr/bin'),
      probe.stdout.trim(),
    )
    // A non-zero exit rejects with the stderr diagnostic (never a silent resolve).
    let rejected = ''
    try {
      await new SpawnToolStep(poisoned).invoke('bash', ['-c', 'echo oops >&2; exit 3'])
    } catch (error) {
      rejected = error instanceof Error ? error.message : String(error)
    }
    check(
      'T40 a non-zero exit rejects loudly with the exit code and stderr',
      rejected.includes('exited 3') && rejected.includes('oops'),
      rejected,
    )
  }

  // T41 — df16 static-widget-only: the optional variadic `in` is a TRIGGER edge
  // whose token content must NEVER reach the command. A malicious upstream
  // string is fed into `in` while the static widget stays `echo safe`; the
  // recorded argv must be exactly the static command with no injection text.
  {
    const injection = 'INJECT; rm -rf /'
    const graph = graphOf({
      T: { classType: 'TextInput', inputs: { text: injection } },
      W: { classType: 'ToolRunner', inputs: { in: ['T', 0], executable: 'bash', command: 'echo safe' } },
    })
    const mock = makeMockTool('safe\n')
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t41',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t41' }),
      seams: { availability: AVAILABILITY, tool: mock.tool },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T41 the trigger-token run completes', outcome.status === 'completed', JSON.stringify(outcome))
    const argBlob = mock.calls.map((call): string => `${call.command} ${call.args.join(' ')}`).join(' | ')
    check('T41 the command came ONLY from the static widget', mock.calls.length === 1 && argBlob === 'bash -c echo safe', argBlob)
    check('T41 the upstream token text NEVER reached the spawned command', !argBlob.includes('INJECT') && !argBlob.includes('rm -rf'), argBlob)
  }

  // T42 — df16 host-seat gate: with NO tool seam wired (an untrusted/offline
  // run) the Tool node FAILS LOUDLY at the node, like Import, rather than
  // silently no-op'ing or spawning. An empty static command also fails loudly.
  {
    const graph = graphOf({
      W: { classType: 'ToolRunner', inputs: { executable: 'bash', command: 'echo hi' } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t42',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t42' }),
      seams: { availability: AVAILABILITY }, // deliberately NO tool seam
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check(
      'T42 a Tool node with no tool seam fails loudly at the node',
      outcome.status === 'failed' && outcome.nodeId === 'W' && outcome.message.includes('no local-tool seam'),
      JSON.stringify(outcome),
    )

    const emptyGraph = graphOf({
      W: { classType: 'ToolRunner', inputs: { executable: 'bash', command: '   ' } },
    })
    const mock = makeMockTool('unused\n')
    const emptyOutcome = await runDataflow({
      graph: emptyGraph,
      runId: 'verify-t42-empty',
      coreFactory: createMovieCoreFactory({ graph: emptyGraph, cacheStore: makeCardStore(), roomId: '!room:t42e' }),
      seams: { availability: AVAILABILITY, tool: mock.tool },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check(
      'T42 an empty static command fails loudly without spawning',
      emptyOutcome.status === 'failed' && emptyOutcome.nodeId === 'W' && emptyOutcome.message.includes('empty') && mock.calls.length === 0,
      JSON.stringify(emptyOutcome),
    )
  }

  // T43 — df16 ffmpeg path: the `ffmpeg` executable tokenizes the static command
  // line into argv (spawned shell-free), unlike bash which takes it verbatim via
  // `-c`. Also unit-checks the tokenizer's quote/escape handling.
  {
    const quoted = tokenizeCommand('-i in.mp4 -vf "scale=640:480" out.mp4')
    check(
      'T43 tokenizeCommand splits on whitespace and strips double quotes',
      JSON.stringify(quoted) === JSON.stringify(['-i', 'in.mp4', '-vf', 'scale=640:480', 'out.mp4']),
      JSON.stringify(quoted),
    )
    const escaped = tokenizeCommand("-filter 'a b' c\\ d")
    check(
      'T43 tokenizeCommand honors single quotes and backslash escapes',
      JSON.stringify(escaped) === JSON.stringify(['-filter', 'a b', 'c d']),
      JSON.stringify(escaped),
    )
    const graph = graphOf({
      W: { classType: 'ToolRunner', inputs: { executable: 'ffmpeg', command: '-version' } },
    })
    const mock = makeMockTool('ffmpeg version 6.0\n')
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t43',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t43' }),
      seams: { availability: AVAILABILITY, tool: mock.tool },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T43 the ffmpeg Tool node run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check(
      'T43 ffmpeg is invoked with the tokenized static argv (no shell)',
      mock.calls.length === 1 && mock.calls[0]!.command === 'ffmpeg' && mock.calls[0]!.args.join(',') === '-version',
      JSON.stringify(mock.calls),
    )
  }

  // T44 — Model-B fan-out (Storyboard): a shot plan of N lines makes ONE media
  // call per shot and emits N tokens — each an [PROMPT shot text, FIRST frame]
  // bundle when the item carries text — so a single-slot SaveOutput downstream
  // fires once per frame (per-shot review / clipping, no new downstream
  // semantics). The Character Sheet variant emits exactly `maxItems`
  // standard views of one description.
  {
    const shotPrompts: string[] = []
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: '1. hero enters\n2. close-up\n3. wide shot' } },
      B: { classType: 'Storyboard', inputs: { prompt: ['A', 0] } },
      S: { classType: 'SaveOutput', inputs: { media: ['B', 0] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t44',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t44' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (_step: string, inputs: Record<string, unknown>): Promise<{ artifact: string; media: string }> => {
            const prompt = String(inputs['prompt'] ?? '')
            shotPrompts.push(prompt)
            return { artifact: `https://img/${shotPrompts.length}.png`, media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T44 storyboard fan-out run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check('T44 the media seam was called once per shot (3)', shotPrompts.length === 3, JSON.stringify(shotPrompts))
    check(
      'T44 shot markers were stripped, prose kept in order',
      JSON.stringify(shotPrompts) === JSON.stringify(['hero enters', 'close-up', 'wide shot']),
      JSON.stringify(shotPrompts),
    )
    check(
      'T44 the single-slot SaveOutput fired once per emitted frame (3)',
      recorder.executed.filter((node): boolean => node === 'S').length === 3,
      JSON.stringify(recorder.executed),
    )

    // Character Sheet: maxItems caps the standard-view list.
    const viewPrompts: string[] = []
    const sheet = graphOf({
      D: { classType: 'TextInput', inputs: { text: 'a red-cloaked knight' } },
      C: { classType: 'CharacterSheet', inputs: { prompt: ['D', 0], maxItems: 2 } },
    })
    const sheetOutcome = await runDataflow({
      graph: sheet,
      runId: 'verify-t44-sheet',
      coreFactory: createMovieCoreFactory({ graph: sheet, cacheStore: makeCardStore(), roomId: '!room:t44s' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (_step: string, inputs: Record<string, unknown>): Promise<{ artifact: string; media: string }> => {
            viewPrompts.push(String(inputs['prompt'] ?? ''))
            return { artifact: `https://img/view${viewPrompts.length}.png`, media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T44 character-sheet run completes', sheetOutcome.status === 'completed', JSON.stringify(sheetOutcome))
    check(
      'T44 the character sheet emitted exactly maxItems (2) views, front-first',
      viewPrompts.length === 2 && viewPrompts[0]!.includes('front view') && viewPrompts[1]!.includes('three-quarter view'),
      JSON.stringify(viewPrompts),
    )
  }

  // T45 — Model-B fan-out fail-loudly: a Storyboard whose linked text carries
  // no shot lines (whitespace only) rejects the run AT the node rather than
  // silently emitting zero frames. (A fully empty TextInput emits no token at
  // all, so the node never fires; whitespace IS delivered and trips the guard.)
  {
    let seamCalls = 0
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: '   ' } },
      B: { classType: 'Storyboard', inputs: { prompt: ['A', 0] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t45',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t45' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string }> => {
            seamCalls++
            return { artifact: 'https://img/x.png', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T45 an empty shot plan fails loudly at the Storyboard node', outcome.status === 'failed' && outcome.nodeId === 'B', JSON.stringify(outcome))
    check('T45 the failure names the missing shot items', outcome.status === 'failed' && outcome.message.includes('no shot items'), outcome.status === 'failed' ? outcome.message : '')
    check('T45 the media seam was never called', seamCalls === 0, `seamCalls=${String(seamCalls)}`)
  }

  // T46 — df18 Text Split fan-out: a pure deterministic parser (NO model call,
  // no availability gate) splits the linked text and emits EACH piece as its own
  // TEXT token, so a single-slot sink downstream fires once per piece in order.
  // The `maxItems` knob caps the emission (run-budget guard) and the `paragraphs`
  // rule splits on blank-line-separated blocks.
  {
    // A capture sink: records every popped piece's artifact (content + order).
    const sinkFor = (log: string[]): NodeCore => ({
      usesModel: false,
      usesTool: false,
      async invoke(input: CoreInput): Promise<CoreResult> {
        for (const token of input.tokens) {
          for (const piece of token.pieces) log.push(piece.artifact)
        }
        return { emissions: [], artifact: 'saved' }
      },
    })

    // (a) lines rule — one piece per non-empty line, in order; no model call.
    const linesSeen: string[] = []
    let seamCalls = 0
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: 'alpha\nbeta\ngamma' } },
      T: { classType: 'TextSplit', inputs: { in: ['A', 0] } },
      S: { classType: 'SaveOutput', inputs: { media: ['T', 0] } },
    })
    const base = createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t46' })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t46',
      coreFactory: (classType: string, nodeId: string): NodeCore => (nodeId === 'S' ? sinkFor(linesSeen) : base(classType, nodeId)),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string }> => {
            seamCalls++
            return { artifact: 'https://img/x.png', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T46 text-split fan-out run completes', outcome.status === 'completed', JSON.stringify(outcome))
    check('T46 the media seam was never called (pure parser, no model)', seamCalls === 0, `seamCalls=${String(seamCalls)}`)
    check('T46 the single-slot sink fired once per piece (3)', recorder.executed.filter((node): boolean => node === 'S').length === 3, JSON.stringify(recorder.executed))
    check('T46 each piece carried its own line, in order', JSON.stringify(linesSeen) === JSON.stringify(['alpha', 'beta', 'gamma']), JSON.stringify(linesSeen))

    // (b) maxItems caps the emission to the FIRST N pieces.
    const cappedSeen: string[] = []
    const capGraph = graphOf({
      A: { classType: 'TextInput', inputs: { text: 'one\ntwo\nthree\nfour' } },
      T: { classType: 'TextSplit', inputs: { in: ['A', 0], maxItems: 2 } },
      S: { classType: 'SaveOutput', inputs: { media: ['T', 0] } },
    })
    const capBase = createMovieCoreFactory({ graph: capGraph, cacheStore: makeCardStore(), roomId: '!room:t46c' })
    const capOutcome = await runDataflow({
      graph: capGraph,
      runId: 'verify-t46-cap',
      coreFactory: (classType: string, nodeId: string): NodeCore => (nodeId === 'S' ? sinkFor(cappedSeen) : capBase(classType, nodeId)),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T46 the maxItems-capped run completes', capOutcome.status === 'completed', JSON.stringify(capOutcome))
    check('T46 maxItems=2 emitted only the first two pieces', JSON.stringify(cappedSeen) === JSON.stringify(['one', 'two']), JSON.stringify(cappedSeen))

    // (c) paragraphs rule — one piece per blank-line-separated block.
    const paraSeen: string[] = []
    const paraGraph = graphOf({
      A: { classType: 'TextInput', inputs: { text: 'scene one\n\nscene two\n\nscene three' } },
      T: { classType: 'TextSplit', inputs: { in: ['A', 0], rule: 'paragraphs' } },
      S: { classType: 'SaveOutput', inputs: { media: ['T', 0] } },
    })
    const paraBase = createMovieCoreFactory({ graph: paraGraph, cacheStore: makeCardStore(), roomId: '!room:t46p' })
    const paraOutcome = await runDataflow({
      graph: paraGraph,
      runId: 'verify-t46-para',
      coreFactory: (classType: string, nodeId: string): NodeCore => (nodeId === 'S' ? sinkFor(paraSeen) : paraBase(classType, nodeId)),
      seams: { availability: AVAILABILITY },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: makeRecorder(),
      concurrency: 1,
    })
    check('T46 the paragraphs-rule run completes', paraOutcome.status === 'completed', JSON.stringify(paraOutcome))
    check('T46 the paragraphs rule split on blank lines (3 blocks)', JSON.stringify(paraSeen) === JSON.stringify(['scene one', 'scene two', 'scene three']), JSON.stringify(paraSeen))
  }

  // T47 — df18 Text Split fail-loudly: a linked text the rule cannot split
  // (whitespace only) rejects the run AT the node rather than silently emitting
  // zero tokens. (A fully empty TextInput emits no token at all, so the node
  // never fires; whitespace IS delivered and trips the guard.)
  {
    let seamCalls = 0
    const graph = graphOf({
      A: { classType: 'TextInput', inputs: { text: '   ' } },
      T: { classType: 'TextSplit', inputs: { in: ['A', 0] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t47',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t47' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (): Promise<{ artifact: string; media: string }> => {
            seamCalls++
            return { artifact: 'https://img/x.png', media: 'canned' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T47 an un-splittable text fails loudly at the Text Split node', outcome.status === 'failed' && outcome.nodeId === 'T', JSON.stringify(outcome))
    check('T47 the failure names the empty split', outcome.status === 'failed' && outcome.message.includes('no pieces'), outcome.status === 'failed' ? outcome.message : '')
    check('T47 the media seam was never called', seamCalls === 0, `seamCalls=${String(seamCalls)}`)
  }

  // T48 — slice-1 chat-driven drama: the materialized `/drama` graph is a valid
  // PromptGraph, topo-sorts under the guarded sort, and runs end-to-end on canned
  // seams — the two TextGenerator legs each make ONE model call, Storyboard fans
  // the numbered shot plan into N frames, VideoGenerator renders one clip per
  // fanned frame, and MediaConcat ACCUMULATES the clips across its per-clip
  // firings then assembles them ONCE at the engine's quiescence flush, so the
  // single-slot SaveOutput fires exactly once with the montage.
  // df19: the two Cache checkpoints (`Frame cache` node 8, `Clip cache` node 9)
  // record every item as a card WITHOUT duplicating the downstream deliveries —
  // a single-link Cache fed by a streaming fan-out fires per item and must
  // replay only the cards it has not replayed yet this run.
  {
    const { prompt, workflow } = materializeMoviePipeline({ story: 'a knight rescues a dragon, style: watercolor' })
    const validation = validatePromptGraph(prompt)
    check('T48 the materialized drama graph validates as a PromptGraph', validation.ok, validation.ok ? `${Object.keys(prompt).length} nodes` : JSON.stringify(validation.nodeErrors))
    const sorted = topoSortGuarded(prompt)
    check('T48 the materialized drama graph topo-sorts (acyclic, 9 nodes)', sorted.ok && sorted.order.length === 9, sorted.ok ? sorted.order.join(' -> ') : `cycle: ${sorted.cycle.join(',')}`)
    check(
      'T48 the canvas workflow mirrors the prompt graph (9 nodes, 8 links)',
      workflow.nodes.length === 9 && (workflow.links?.length ?? 0) === 8 && workflow.last_node_id === 9 && workflow.last_link_id === 8,
      `${workflow.nodes.length} nodes / ${String(workflow.links?.length ?? 0)} links`,
    )
    check(
      'T48 both cache checkpoints ship in replace mode',
      prompt['8']?.class_type === 'Cache' && prompt['9']?.class_type === 'Cache' &&
        (prompt['8']?.inputs as Record<string, unknown>)['onRerun'] === 'replace' &&
        (prompt['9']?.inputs as Record<string, unknown>)['onRerun'] === 'replace',
      `${prompt['8']?.class_type ?? '?'}/${prompt['9']?.class_type ?? '?'}`,
    )

    let textCalls = 0
    let imageCalls = 0
    let videoCalls = 0
    const videoInputs: Array<Record<string, unknown>> = []
    const recorder = makeRecorder()
    const store = makeCardStore()
    const outcome = await runDataflow({
      graph: prompt,
      runId: 'verify-t48',
      coreFactory: createMovieCoreFactory({ graph: prompt, cacheStore: store, roomId: '!room:t48' }),
      seams: {
        availability: AVAILABILITY,
        text: async (): Promise<string> => {
          textCalls++
          return '1. hero enters\n2. close-up\n3. wide shot'
        },
        media: {
          generate: async (step: string, inputs: Record<string, unknown>): Promise<{ artifact: string; media: string }> => {
            if (step === 'VideoGenerator') {
              videoCalls++
              videoInputs.push(inputs)
              return { artifact: `https://v/clip${String(videoCalls)}.mp4`, media: 'video' }
            }
            imageCalls++
            return { artifact: `https://img/frame${String(imageCalls)}.png`, media: 'image' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T48 the drama run completes end-to-end', outcome.status === 'completed', JSON.stringify(outcome))
    check('T48 exactly two model calls fired (script + shot-plan legs)', textCalls === 2, `textCalls=${String(textCalls)}`)
    check('T48 Storyboard fanned the 3-line shot plan into 3 frames', imageCalls === 3, `imageCalls=${String(imageCalls)}`)
    check('T48 VideoGenerator rendered one clip per frame (3)', videoCalls === 3, `videoCalls=${String(videoCalls)}`)
    // Real montage: MediaConcat accumulates the 3 clip references across its
    // per-clip firings (emitting nothing), then the quiescence flush assembles
    // them and emits ONCE — so SaveOutput fires exactly once with the montage,
    // not once per clip. (No ffmpeg/local files on the canned seams → the
    // assembler degrades to its human placeholder, but the single-fire shape holds.)
    check('T48 SaveOutput fired ONCE with the assembled montage (not per clip)', recorder.executed.filter((node): boolean => node === '7').length === 1, JSON.stringify(recorder.executed))
    // The clip-irrelevance regression lock: EVERY VideoGenerator firing must
    // see its shot-plan line as the prompt and its storyboard frame as the
    // image reference (the fan-out bundle's per-piece REF routing). An empty
    // prompt here means the provider falls back to a generic clip.
    check(
      'T48 every clip firing carried its shot line as the prompt',
      JSON.stringify(videoInputs.map((entry): unknown => entry['prompt'])) === JSON.stringify(['hero enters', 'close-up', 'wide shot']),
      JSON.stringify(videoInputs.map((entry): unknown => entry['prompt'])),
    )
    check(
      'T48 every clip firing carried its storyboard frame as the image reference',
      JSON.stringify(videoInputs.map((entry): unknown => entry['image'])) === JSON.stringify([['https://img/frame1.png'], ['https://img/frame2.png'], ['https://img/frame3.png']]),
      JSON.stringify(videoInputs.map((entry): unknown => entry['image'])),
    )
    // df19 checkpoint locks: the Frame cache holds one ASSEMBLED card per shot
    // (shot line as TEXT/PROMPT + frame as IMAGE/FIRST, so the replayed bundle
    // still drives a per-clip i2v prompt), and the Clip cache one VIDEO card
    // per rendered clip. Three cards each — NOT the 1+2+3 a per-firing full
    // replay would produce downstream.
    const frames = store.dump('!room:t48', '8')
    check('T48 the Frame cache recorded exactly one card per shot (3)', frames.length === 3, `${String(frames.length)} cards`)
    check(
      'T48 every frame card kept its shot line (TEXT/PROMPT) beside its frame (IMAGE/FIRST)',
      frames.every((card): boolean =>
        card.pieces.length === 2 &&
        card.pieces[0]?.sourceType === 'TEXT' && card.pieces[0]?.role === 'PROMPT' &&
        card.pieces[1]?.sourceType === 'IMAGE' && card.pieces[1]?.role === 'FIRST',
      ),
      JSON.stringify(frames.map((card): unknown => card.pieces)),
    )
    const clips = store.dump('!room:t48', '9')
    check('T48 the Clip cache recorded exactly one VIDEO card per clip (3)', clips.length === 3 && clips.every((card): boolean => card.pieces.length === 1 && card.pieces[0]?.sourceType === 'VIDEO'), JSON.stringify(clips.map((card): unknown => card.pieces)))
    check(
      'T48 the clip cards replayed in render order',
      JSON.stringify(clips.map((card): string => card.pieces[0]?.artifact ?? '')) === JSON.stringify(['https://v/clip1.mp4', 'https://v/clip2.mp4', 'https://v/clip3.mp4']),
      JSON.stringify(clips.map((card): string => card.pieces[0]?.artifact ?? '')),
    )

    // df19 replace-mode rerun: the SAME graph + room runs again — the prior
    // cards are superseded per source (still 3 + 3, never 6 + 6) and the
    // second run renders the same 3 clips with their shot-line prompts.
    textCalls = 0
    imageCalls = 0
    videoCalls = 0
    videoInputs.length = 0
    const rerunRecorder = makeRecorder()
    const rerun = await runDataflow({
      graph: prompt,
      runId: 'verify-t48-rerun',
      coreFactory: createMovieCoreFactory({ graph: prompt, cacheStore: store, roomId: '!room:t48' }),
      seams: {
        availability: AVAILABILITY,
        text: async (): Promise<string> => {
          textCalls++
          return '1. hero enters\n2. close-up\n3. wide shot'
        },
        media: {
          generate: async (step: string, inputs: Record<string, unknown>): Promise<{ artifact: string; media: string }> => {
            if (step === 'VideoGenerator') {
              videoCalls++
              videoInputs.push(inputs)
              return { artifact: `https://v/rerun${String(videoCalls)}.mp4`, media: 'video' }
            }
            imageCalls++
            return { artifact: `https://img/rerun${String(imageCalls)}.png`, media: 'image' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: rerunRecorder,
      concurrency: 1,
    })
    check('T48 the drama rerun completes end-to-end', rerun.status === 'completed', JSON.stringify(rerun))
    check('T48 the rerun rendered 3 clips again (no replay duplication)', videoCalls === 3 && imageCalls === 3, `imageCalls=${String(imageCalls)} videoCalls=${String(videoCalls)}`)
    const framesAfter = store.dump('!room:t48', '8')
    const clipsAfter = store.dump('!room:t48', '9')
    check('T48 replace mode superseded the prior cards (3 + 3, not 6 + 6)', framesAfter.length === 3 && clipsAfter.length === 3, `${String(framesAfter.length)} frames / ${String(clipsAfter.length)} clips`)
    check(
      'T48 the rerun cards hold the new artifacts',
      JSON.stringify(clipsAfter.map((card): string => card.pieces[0]?.artifact ?? '')) === JSON.stringify(['https://v/rerun1.mp4', 'https://v/rerun2.mp4', 'https://v/rerun3.mp4']),
      JSON.stringify(clipsAfter.map((card): string => card.pieces[0]?.artifact ?? '')),
    )
    check(
      'T48 the rerun clip prompts still carried their shot lines',
      JSON.stringify(videoInputs.map((entry): unknown => entry['prompt'])) === JSON.stringify(['hero enters', 'close-up', 'wide shot']),
      JSON.stringify(videoInputs.map((entry): unknown => entry['prompt'])),
    )
  }

  // T49 — df19 append mode under a streaming fan-out: a single-link Cache fed
  // per item still ACCUMULATES across runs (T12 semantics intact), and the
  // per-run replay dedup keeps the downstream deliveries linear — run 2 replays
  // the prior cards once plus this run's new cards, never 1+2+…+N.
  {
    const store = makeCardStore()
    const build = (): PromptGraph => graphOf({
      A: { classType: 'TextInput', inputs: { text: '1. alpha\n2. beta' } },
      B: { classType: 'Storyboard', inputs: { prompt: ['A', 0], maxItems: 2 } },
      C: { classType: 'Cache', inputs: { in: ['B', 0], onRerun: 'append' } },
      S: { classType: 'SaveOutput', inputs: { media: ['C', 0] } },
    })
    const seam = (tag: string): { generate: (step: string, inputs: Record<string, unknown>) => Promise<{ artifact: string; media: string }> } => ({
      generate: async (): Promise<{ artifact: string; media: string }> => ({ artifact: `https://img/${tag}.png`, media: 'image' }),
    })
    const run1 = build()
    const recorder1 = makeRecorder()
    const outcome1 = await runDataflow({
      graph: run1,
      runId: 'verify-t49-run1',
      coreFactory: createMovieCoreFactory({ graph: run1, cacheStore: store, roomId: '!room:t49' }),
      seams: { availability: AVAILABILITY, media: seam('one') },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder1,
      concurrency: 1,
    })
    check('T49 the append-mode run completes', outcome1.status === 'completed', JSON.stringify(outcome1))
    check('T49 run 1 stored one card per fanned frame (2)', store.dump('!room:t49', 'C').length === 2, `${String(store.dump('!room:t49', 'C').length)} cards`)
    check('T49 run 1 delivered each card once downstream', recorder1.executed.filter((node): boolean => node === 'S').length === 2, JSON.stringify(recorder1.executed))

    const run2 = build()
    const recorder2 = makeRecorder()
    const outcome2 = await runDataflow({
      graph: run2,
      runId: 'verify-t49-run2',
      coreFactory: createMovieCoreFactory({ graph: run2, cacheStore: store, roomId: '!room:t49' }),
      seams: { availability: AVAILABILITY, media: seam('two') },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder2,
      concurrency: 1,
    })
    check('T49 the append-mode rerun completes', outcome2.status === 'completed', JSON.stringify(outcome2))
    check('T49 run 2 ACCUMULATED the cards (4, not replaced)', store.dump('!room:t49', 'C').length === 4, `${String(store.dump('!room:t49', 'C').length)} cards`)
    check('T49 run 2 replayed every card exactly once (4 deliveries, not 6)', recorder2.executed.filter((node): boolean => node === 'S').length === 4, JSON.stringify(recorder2.executed))
  }

  process.stdout.write(failures === 0 ? '\nALL DATAFLOW-ENGINE CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

void main()
