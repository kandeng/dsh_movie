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

import { PIECE_ROLE, isStoryboardBundleToken, stampBundleRoles, validateI2vBundle, type CacheCard, type ExecMessage, type ExecToken, type PromptGraph, type TokenPiece } from '@dsh-movie/protocol'
import {
  runDataflow,
  type DataflowEventSink,
  type DataflowOutcome,
} from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/engine.ts'
import { createMovieCoreFactory } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/cores.ts'
import { handlerFor } from '../plugins/dsh-movie-gateway/src/movie-executor/registry.ts'
import { runDataflowPrompt, execRuntimeFromEnv, type DataflowJobHooks, type RunDataflowPromptDeps } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/runner.ts'
import { createBadgeTracker } from '../plugins/dsh-movie-gateway/src/movie-executor/dataflow/badges.ts'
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
  return {
    getCacheCards(roomId: string, nodeId: string): CacheCard[] {
      return [...(byKey.get(`${roomId}:${nodeId}`) ?? [])]
    },
    appendCacheCards(roomId: string, nodeId: string, arrivals: Array<{ sourceName: string; pieces: CacheCard['pieces'] }>): CacheCard[] {
      const key = `${roomId}:${nodeId}`
      const cards = byKey.get(key) ?? []
      let seq = cards.length > 0 ? Math.max(...cards.map((card): number => card.seq)) : 0
      for (const arrival of arrivals) {
        cards.push({ seq: ++seq, sourceName: arrival.sourceName, arrivedAt: Date.now(), pieces: arrival.pieces })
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
    check('T14 job log recorded both node artifacts', logLines.length === 2 && (logLines[0] ?? '').includes('[TextInput] hi'), JSON.stringify(logLines))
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
      'T18 a bundle missing its LAST frame names that violation',
      !noLast.ok && noLast.problems.length === 1 && noLast.problems[0]?.includes('LAST') === true,
      JSON.stringify(noLast),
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
      'T19 the media seam saw the frame pair in role order (i2v)',
      // Batch-parity note: the shared REF adapter routes replay elements by
      // the Cache's WILDCARD output type, so the prompt text rides along in
      // the refs — identical on both runtimes. The frame pair keeps FIRST/LAST
      // order at the head of the refs, which is what the i2v templates pin.
      JSON.stringify(seamInputs[0]?.['image']) === JSON.stringify(['https://img/first.png', 'https://img/last.png', 'move gently']),
      JSON.stringify(seamInputs[0]),
    )
  }

  // T20 — df13 loud failure: a malformed bundle (a single FIRST image with no
  // LAST frame) rejects BEFORE any model call and names the violation.
  {
    let seamCalls = 0
    const graph = graphOf({
      F: { classType: 'ImageInput', inputs: { image: 'https://img/only.png' } },
      P: { classType: 'TextInput', inputs: { text: 'move gently' } },
      C: { classType: 'Cache', inputs: { in: [['F', 0], ['P', 0]] } },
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
      message.includes('shape validation') && message.includes('LAST'),
      message,
    )
    check('T20 the model was never called', seamCalls === 0 && recorder.failed.length === 1, `seamCalls=${String(seamCalls)}`)
  }

  // T21 — df18 storyboard pipeline on the dataflow runtime: two ImageGenerator
  // storyboard loops (frameRole FIRST/LAST) stamp bundle-tagged pieces, a
  // Cache `assemble` zips them by TAG into one card per bundle (untagged
  // prompts broadcast), and the VideoGenerator fires once per bundle token.
  {
    const seamCalls: Array<{ step: string; prompt?: string }> = []
    const graph = graphOf({
      P0: { classType: 'TextInput', inputs: { text: 'scene a' } },
      P1: { classType: 'TextInput', inputs: { text: 'scene b' } },
      S: { classType: 'TextInput', inputs: { text: 'shared skill prose' } },
      If: { classType: 'ImageGenerator', inputs: { prompt: [['P0', 0], ['P1', 0]], skill: ['S', 0], frameRole: 'FIRST' } },
      Il: { classType: 'ImageGenerator', inputs: { prompt: [['P0', 0], ['P1', 0]], skill: ['S', 0], frameRole: 'LAST' } },
      C: { classType: 'Cache', inputs: { in: [['If', 0], ['Il', 0], ['S', 0]], policy: 'assemble' } },
      V: { classType: 'VideoGenerator', inputs: { in: ['C', 0] } },
    })
    const store = makeCardStore()
    const recorder = makeRecorder()
    const vTokens: ExecToken[] = []
    const sink: DataflowEventSink = {
      ...recorder,
      tokenExecuting(nodeId: string, token: ExecToken): void {
        recorder.tokenExecuting(nodeId, token)
        if (nodeId === 'V') vTokens.push(token)
      },
    }
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t21',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: store, roomId: '!room:t21' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (step: string, inputs: Record<string, unknown>): Promise<{ artifact: string; media: string }> => {
            seamCalls.push({ step, ...(typeof inputs['prompt'] === 'string' ? { prompt: inputs['prompt'] } : {}) })
            if (step === 'VideoGenerator') return { artifact: `https://v/clip-${String(seamCalls.length)}.mp4`, media: 'canned' }
            return { artifact: `https://img/${String(seamCalls.length)}.png`, media: 'llm' }
          },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink,
      concurrency: 1,
    })
    check('T21 storyboard pipeline completes', outcome.status === 'completed', JSON.stringify(outcome))
    const imageCalls = seamCalls.filter((call): boolean => call.step === 'ImageGenerator')
    check(
      'T21 both storyboard loops rendered one frame per prompt (2+2 sequential calls)',
      imageCalls.length === 4 && seamCalls.filter((call): boolean => call.step === 'VideoGenerator').length === 2,
      JSON.stringify(seamCalls.map((call): string => call.step)),
    )
    const cards = store.dump('!room:t21', 'C')
    const cardRoles = (card: CacheCard): string => card.pieces.map((piece): string => String(piece.role)).join(',')
    check(
      'T21 assemble zipped by tag into one card per bundle (FIRST+LAST+PROMPT)',
      cards.length === 2 &&
        cards.every((card): boolean => card.pieces.length === 3) &&
        cards.every((card): boolean => cardRoles(card) === 'FIRST,LAST,PROMPT'),
      JSON.stringify(cards.map((card): Array<string | undefined> => card.pieces.map((piece): string | undefined => piece.role))),
    )
    const tokenRoles = (token: ExecToken): string => token.pieces.map((piece): string => String(piece.role)).join(',')
    check(
      'T21 VideoGenerator fired once per bundle token, in bundle order',
      vTokens.length === 2 &&
        tokenRoles(vTokens[0] as ExecToken) === 'FIRST,LAST,PROMPT' &&
        tokenRoles(vTokens[1] as ExecToken) === 'FIRST,LAST,PROMPT' &&
        (vTokens[0]?.pieces[0]?.bundle ?? -1) === 0 &&
        (vTokens[1]?.pieces[0]?.bundle ?? -1) === 1,
      JSON.stringify(vTokens.map((token): Array<string | undefined> => token.pieces.map((piece): string | undefined => piece.role))),
    )
  }

  // T22 — df18 batch-side Variant A at the handler level: the storyboard loop
  // stamps `{bundle, role}` pieces, and the Cache `assemble` policy zips the
  // tagged pieces by TAG (out-of-order arrivals pair correctly), broadcasting
  // the untagged skill prose into every bundle card.
  {
    const imageHandler = handlerFor('ImageGenerator')
    const cacheHandler = handlerFor('Cache')
    const imageOutputs: unknown[] = []
    const baseCtx = {
      availability: AVAILABILITY,
      nodeTitle: (id: string): string => id,
    }
    const first = await imageHandler?.run({
      ...baseCtx,
      inputs: { prompt: [['P', 0]], frameRole: 'FIRST' },
      resolve: (): unknown => ['scene a', 'scene b'],
      media: {
        generate: async (_step: string, inputs: Record<string, unknown>): Promise<{ artifact: string; media: string }> => {
          const artifact = `https://img/first-${String(inputs['prompt']) === 'scene a' ? 'a' : 'b'}.png`
          imageOutputs.push(artifact)
          return { artifact, media: 'llm' }
        },
      },
    })
    check(
      'T22 storyboard loop stamps one FIRST piece per prompt, in order',
      first?.pieces?.length === 2 &&
        JSON.stringify(first.pieces.map((piece): unknown => [piece.artifact, piece.bundle, piece.role])) ===
          JSON.stringify([['https://img/first-a.png', 0, 'FIRST'], ['https://img/first-b.png', 1, 'FIRST']]),
      JSON.stringify(first?.pieces),
    )
    // The tagged pieces the batch runner would store in its piece table.
    const firstPieces = first?.pieces ?? []
    const lastPieces: TokenPiece[] = [0, 1].map((i): TokenPiece => ({
      artifact: `https://img/last-${i === 0 ? 'a' : 'b'}.png`,
      type: 'IMAGE',
      bundle: i,
      role: 'LAST',
    }))
    const tagged: Record<string, readonly TokenPiece[]> = { If: firstPieces, Il: lastPieces }
    const store = makeCardStore()
    // NOTE: link order deliberately puts Il BEFORE If — the zip must align by
    // tag, never by arrival order.
    const assembled = await cacheHandler?.run({
      ...baseCtx,
      inputs: { in: [['Il', 0], ['If', 0], ['S', 0]], policy: 'assemble' },
      resolve: (sourceId: string): unknown => (sourceId === 'S' ? 'shared prose' : undefined),
      resolvePieces: (sourceId: string): readonly TokenPiece[] | undefined => tagged[sourceId],
      linkSourceType: (sourceId: string): string | undefined => (sourceId === 'S' ? 'TEXT' : 'IMAGE'),
      cache: {
        read: (): CacheCard[] => store.getCacheCards('!room:t22', 'C'),
        append: (arrivals): CacheCard[] => store.appendCacheCards('!room:t22', 'C', arrivals),
      },
    })
    const cards = store.dump('!room:t22', 'C')
    check(
      'T22 assemble zipped out-of-order arrivals by tag into 2 bundle cards',
      cards.length === 2 &&
        cards[0]?.pieces.map((piece): string | undefined => piece.role).join(',') === 'LAST,FIRST,PROMPT' &&
        cards[0]?.pieces[2]?.artifact === 'shared prose',
      JSON.stringify(cards.map((card): string[] => card.pieces.map((piece): string => `${String(piece.role)}:${piece.artifact}`))),
    )
    const replay = assembled?.outputs?.[0] as string[] | undefined
    check(
      'T22 assembled replay is the flat card-ordered artifact list',
      JSON.stringify(replay) === JSON.stringify(['https://img/last-a.png', 'https://img/first-a.png', 'shared prose', 'https://img/last-b.png', 'https://img/first-b.png', 'shared prose']),
      JSON.stringify(replay),
    )
    check('T22 assembled artifact reports the bundle count', (assembled?.artifact ?? '').includes('assembled 2 bundle(s)'), String(assembled?.artifact))
  }

  // T23 — df18 batch-side loud failure: a malformed bundle (LAST frames only)
  // is rejected by the assemble policy BEFORE anything is stored.
  {
    const cacheHandler = handlerFor('Cache')
    const lastOnly: TokenPiece[] = [0, 1].map((i): TokenPiece => ({ artifact: `https://img/l${String(i)}.png`, type: 'IMAGE', bundle: i, role: 'LAST' }))
    const store = makeCardStore()
    let threw = ''
    try {
      await cacheHandler?.run({
        availability: AVAILABILITY,
        inputs: { in: [['Il', 0]], policy: 'assemble' },
        resolve: (): unknown => undefined,
        resolvePieces: (): readonly TokenPiece[] => lastOnly,
        linkSourceType: (): string | undefined => 'IMAGE',
        cache: {
          read: (): CacheCard[] => store.getCacheCards('!room:t23', 'C'),
          append: (arrivals): CacheCard[] => store.appendCacheCards('!room:t23', 'C', arrivals),
        },
      })
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error)
    }
    check(
      'T23 assemble rejects a FIRST-less bundle loudly and stores nothing',
      threw.includes('Cache assemble: bundle 0 failed shape validation') && threw.includes('FIRST') && store.dump('!room:t23', 'C').length === 0,
      threw,
    )
  }

  // T24 — df18 dataflow loud failure: with the LAST-frame generator missing,
  // the Cache assemble rejects before the VideoGenerator ever fires.
  {
    const graph = graphOf({
      P: { classType: 'TextInput', inputs: { text: 'p0' } },
      If: { classType: 'ImageGenerator', inputs: { prompt: ['P', 0], frameRole: 'FIRST' } },
      C: { classType: 'Cache', inputs: { in: [['If', 0], ['P', 0]], policy: 'assemble' } },
      V: { classType: 'VideoGenerator', inputs: { in: ['C', 0] } },
    })
    const recorder = makeRecorder()
    const outcome = await runDataflow({
      graph,
      runId: 'verify-t24',
      coreFactory: createMovieCoreFactory({ graph, cacheStore: makeCardStore(), roomId: '!room:t24' }),
      seams: {
        availability: AVAILABILITY,
        media: {
          generate: async (step: string): Promise<{ artifact: string; media: string }> =>
            step === 'VideoGenerator'
              ? { artifact: 'https://v/clip.mp4', media: 'canned' }
              : { artifact: 'https://img/f0.png', media: 'llm' },
        },
      },
      budgets: BUDGETS,
      signal: new AbortController().signal,
      sink: recorder,
      concurrency: 1,
    })
    check('T24 assemble failure settles the run at C', outcome.status === 'failed' && outcome.nodeId === 'C', JSON.stringify(outcome))
    check(
      'T24 failure names the bundle violation and V never fired',
      outcome.status === 'failed' && outcome.message.includes('Cache assemble') && outcome.message.includes('LAST') && !recorder.executing.includes('V'),
      outcome.status === 'failed' ? outcome.message : '',
    )
  }

  process.stdout.write(failures === 0 ? '\nALL DATAFLOW-ENGINE CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

void main()
