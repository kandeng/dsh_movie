/**
 * Unified movie-agent FLOW verifier: OFFLINE and key-free.
 *
 * Drives the async {@link MovieAgent} orchestrator with a scripted fake
 * classifier / stills provider / notifier / executor / committer over a REAL
 * file-backed memory + belief-card store, proving BOTH that it reproduces every
 * clarification-flow behavior the superseded `ClarifyController` guaranteed
 * AND the two capabilities it folds in from the Phase-9 controller + proposal:
 *   - admit -> draft-plan packet (family selection + outline drafting),
 *   - a bare-number reply is deterministic (no LLM) and can trigger contrastive
 *     stills (two generated previews posted into the room),
 *   - commit in the open: supersede -> commit graph -> manifest -> startPlan('ask'),
 *   - the universal floor declines honestly (no pipeline, no fake run),
 *   - the D15 envelope check declines a family whose modality is unavailable,
 *   - gate delegation (awaiting-answer) + host gate approve,
 *   - checkpoint review approve -> finish,
 *   - graph node-error -> review, run-success -> done (and a review is preserved),
 *   - the silence nudge ladder -> a forced step-mode commit,
 *   - restart-resume through a fresh store instance,
 *   - NEW: a node completing at a DECLARED checkpoint opens a review ASK,
 *   - NEW: a run-error triggers a BOUNDED autonomous replan (reopen to THINKING)
 *     and escalates once MAX_AGENT_REPLANS is exhausted,
 *   - NEW: the pure IDLE/THINKING/TALKING/EXECUTING HSM view over the card+gate.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-movie-agent.ts
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MatrixUserId, NodeModality, WorkflowGraph } from '@dsh-movie/protocol'

import {
  ASK_NUDGE_MS,
  MAX_AGENT_REPLANS,
  MovieAgent,
  agentMetrics,
  agentPhase,
  agentSubphase,
  type AgentNotifier,
} from '../plugins/dsh-movie-gateway/src/movie-executor/movie-agent.ts'
import type { ClarifyLlm } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/classify.ts'
import { instantiateCard, type BeliefCard } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/belief.ts'
import { loadFamilySchemas, type FamilySchema } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/family-schema.ts'
import { createClarifyStore, type ClarifyStore } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/store.ts'
import {
  type ControllerCommitter,
  type ControllerEvent,
  type ControllerExecutor,
  type ControllerLogger,
  type GraphEvent,
} from '../plugins/dsh-movie-gateway/src/movie-executor/conversation-controller.ts'
import type { PlanBlueprint } from '../plugins/dsh-movie-gateway/src/movie-executor/plan-executor.ts'
import type { ActPolicy, PlanGateState, WorkspaceMemory } from '../plugins/dsh-movie-gateway/src/movie-executor/workspace-memory.ts'
import { createWorkspaceMemory } from '../plugins/dsh-movie-gateway/src/movie-executor/workspace-memory.ts'
import type { MediaGeneration, MediaProvider } from '../plugins/dsh-movie-gateway/src/movie-executor/media-provider.ts'
import type { ModalityAvailability, ModelAvailability } from '../plugins/dsh-movie-gateway/src/movie-executor/model-catalog.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

const HOST: MatrixUserId = '@host:localhost'
const USER: MatrixUserId = '@alice:localhost'
const NOW = 1_700_000_000_000

/* --- Fakes ---------------------------------------------------------------- */

class FakeNotifier implements AgentNotifier {
  readonly posts: string[] = []
  readonly media: { filename: string; mime: string }[] = []
  async postText(_roomId: string, body: string): Promise<void> {
    this.posts.push(body)
  }
  async postMedia(_roomId: string, _bytes: Uint8Array, filename: string, mime: string): Promise<string | undefined> {
    this.media.push({ filename, mime })
    return `mxc://localhost/${this.media.length}`
  }
}

class FakeExecutor implements ControllerExecutor {
  gate: PlanGateState = null
  readonly starts: { roomId: string; author: MatrixUserId; blueprint: PlanBlueprint; policy: ActPolicy }[] = []
  readonly answers: { roomId: string; senderId: MatrixUserId; body: string }[] = []
  readonly gateDecisions: { senderId: MatrixUserId; decision: { action: string } }[] = []
  readonly supersedes: string[] = []
  sweeps = 0
  pendingGate(_roomId: string): PlanGateState {
    return this.gate
  }
  async startPlan(roomId: string, author: MatrixUserId, blueprint: PlanBlueprint, policy: ActPolicy): Promise<void> {
    this.starts.push({ roomId, author, blueprint, policy })
  }
  async answerQuestion(roomId: string, senderId: MatrixUserId, body: string): Promise<void> {
    this.answers.push({ roomId, senderId, body })
  }
  async onGateDecision(_roomId: string, senderId: MatrixUserId, decision: { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean } | { action: 'veto' }): Promise<void> {
    this.gateDecisions.push({ senderId, decision })
  }
  supersede(_roomId: string, reason: string): void {
    this.supersedes.push(reason)
  }
  sweepExpired(_roomId: string): void {
    this.sweeps += 1
  }
}

class FakeCommitter implements ControllerCommitter {
  readonly commits: { roomId: string; graph: WorkflowGraph; message: string }[] = []
  committed = true
  async commitGraph(roomId: string, _author: MatrixUserId, graph: WorkflowGraph, message: string): Promise<{ committed: boolean; rev: number | undefined }> {
    this.commits.push({ roomId, graph, message })
    return this.committed ? { committed: true, rev: 1 } : { committed: false, rev: undefined }
  }
}

class FakeLlm implements ClarifyLlm {
  readonly calls: { prompt: string; label: string }[] = []
  belief = ''
  draft = ''
  async clarifyTurn(prompt: string, label: string): Promise<string> {
    this.calls.push({ prompt, label })
    return label === 'clarify-draft' ? this.draft : this.belief
  }
}

class FakeStills implements MediaProvider {
  calls = 0
  async generate(step: string, _inputs: Record<string, unknown>): Promise<MediaGeneration> {
    this.calls += 1
    return { artifact: `[stills ${step}]`, media: 'image', bytes: new Uint8Array([1, 2, 3]), filename: `preview-${this.calls}.png`, mime: 'image/png' }
  }
}

class FakeAvailability implements ModelAvailability {
  readonly missing = new Set<string>()
  for(modality: NodeModality | undefined): ModalityAvailability {
    if (modality === undefined) return 'available'
    return this.missing.has(modality) ? 'unavailable' : 'available'
  }
}

const logger: ControllerLogger = { info: (): void => {}, warn: (): void => {} }

/* --- Event helpers -------------------------------------------------------- */

function msg(body: string, roomId: string, senderId: MatrixUserId = USER): ControllerEvent {
  return { kind: 'message', roomId, senderId, body, utterance: body }
}
function graphEv(event: GraphEvent, roomId: string): ControllerEvent {
  return { kind: 'graph', roomId, event }
}
function timerEv(roomId: string): ControllerEvent {
  return { kind: 'timer', roomId }
}

/* --- Harness -------------------------------------------------------------- */

interface Harness {
  agent: MovieAgent
  notifier: FakeNotifier
  executor: FakeExecutor
  committer: FakeCommitter
  llm: FakeLlm
  stills: FakeStills
  availability: FakeAvailability
  store: ClarifyStore
  movie: FamilySchema
  clock(): number
  setClock(value: number): void
  reset(): void
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-movie-agent-'))
  let clock = NOW
  try {
    const memory: WorkspaceMemory = createWorkspaceMemory(root)
    const store = createClarifyStore(root)
    const registry = loadFamilySchemas()
    const movie = registry.schemas.get('movie')
    if (movie === undefined) throw new Error('movie family schema did not load')
    const notifier = new FakeNotifier()
    const executor = new FakeExecutor()
    const committer = new FakeCommitter()
    const llm = new FakeLlm()
    const stills = new FakeStills()
    const availability = new FakeAvailability()
    const agent = new MovieAgent({
      memory,
      notifier,
      executor,
      committer,
      llm,
      availability,
      store,
      registry,
      stills,
      roomHost: async (): Promise<MatrixUserId | null> => HOST,
      logger,
      now: (): number => clock,
    })

    const harness: Harness = {
      agent, notifier, executor, committer, llm, stills, availability, store, movie,
      clock: (): number => clock,
      setClock: (value: number): void => { clock = value },
      reset: (): void => {
        clock = NOW
        notifier.posts.length = 0
        notifier.media.length = 0
        executor.starts.length = 0
        executor.answers.length = 0
        executor.gateDecisions.length = 0
        executor.supersedes.length = 0
        executor.gate = null
        committer.commits.length = 0
        llm.calls.length = 0
        stills.calls = 0
        availability.missing.clear()
      },
    }

    hsmPhaseView(harness)
    await admitDraftPlan(harness)
    await numberReplyContrast(harness)
    await commitPath(harness)
    await universalDecline(harness)
    await universalUpgrade(harness)
    await envelopeDecline(harness)
    await gateDelegation(harness)
    await gateApprove(harness)
    await reviewFinish(harness)
    await graphLifecycle(harness)
    await checkpointReview(harness)
    await replanBounded(harness)
    await silenceLadder(harness)
    restartResume(harness, root)

    agent.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  process.stdout.write(failures === 0 ? '\nALL MOVIE-AGENT CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

/* --- Scenarios ------------------------------------------------------------ */

function hsmPhaseView(h: Harness): void {
  process.stdout.write('— hsm: the pure IDLE/THINKING/TALKING/EXECUTING view over card+gate —\n')
  const base = instantiateCard(h.movie, 'a film', NOW)
  check('no card is IDLE', agentPhase(null, null) === 'idle')
  check('a clarifying card with no open ask is THINKING', agentPhase({ ...base, status: 'clarifying', pendingAsk: '' }, null) === 'thinking')
  check('a clarifying card with an open ask is TALKING', agentPhase({ ...base, status: 'clarifying', pendingAsk: 'style' }, null) === 'talking')
  check('an executing card is EXECUTING', agentPhase({ ...base, status: 'executing' }, null) === 'executing')
  check('a review card is EXECUTING/review', agentPhase({ ...base, status: 'review' }, null) === 'executing' && agentSubphase({ ...base, status: 'review' }, null) === 'review')
  check('a live host gate over a clarifying card is EXECUTING/host-gate', agentPhase({ ...base, status: 'clarifying' }, 'awaiting-mode') === 'executing' && agentSubphase({ ...base, status: 'clarifying' }, 'awaiting-mode') === 'host-gate')
  check('a done card is IDLE', agentPhase({ ...base, status: 'done' }, null) === 'idle')
  check('a declined card is IDLE', agentPhase({ ...base, status: 'declined' }, null) === 'idle')
  check('TALKING subphase is await-reply', agentSubphase({ ...base, status: 'clarifying', pendingAsk: 'style' }, null) === 'await-reply')
}

async function admitDraftPlan(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: admit a movie goal -> draft-plan outline packet —\n')
  h.reset()
  const createdBefore = agentMetrics.cardsCreated
  h.llm.belief = JSON.stringify({ kind: 'goal', family: 'movie', axisUpdates: {}, freeText: { story: 'a lighthouse keeper watches the last ship' }, constraints: [], customOptions: {} })
  h.llm.draft = JSON.stringify({ outlines: ['rise -> fall -> dawn', 'flashback -> return -> goodbye', 'storm -> rescue -> calm'] })
  const turn = await h.agent.submit(msg('make a short film about a lighthouse keeper', '!s1'))
  const card = h.store.load('!s1')
  check('a card was admitted + persisted', card !== null && card.schemaId === 'movie', JSON.stringify(card?.schemaId))
  check('cardsCreated telemetry bumped', agentMetrics.cardsCreated === createdBefore + 1)
  check('a drafted story with no outlines asks for a draft-plan', turn.decision.action === 'draft-plan', JSON.stringify(turn.decision))
  check('the outline packet was posted (numbered pick)', h.notifier.posts.length === 1 && h.notifier.posts[0]!.includes('which version should I film'), JSON.stringify(h.notifier.posts))
  check('the ask carries the planned-silence note', h.notifier.posts[0]!.includes('I will wait quietly for your reply now'), JSON.stringify(h.notifier.posts))
  check('the pending ask is the outline pick (3 options)', card?.pendingKind === 'outline' && card?.pendingOptions.length === 3 && card?.outlineCandidates.length === 3)
  check('the dialogue phase maps to capturing', turn.dialogue.phase === 'capturing')
  check('the HSM view is TALKING (an ask is open)', turn.agent.phase === 'talking', JSON.stringify(turn.agent))
  check('the classifier + draft were both called (2 LLM turns)', h.llm.calls.length === 2, String(h.llm.calls.length))
}

async function numberReplyContrast(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a bare-number reply is deterministic -> contrastive stills —\n')
  const callsBefore = h.llm.calls.length
  const mediaBefore = h.notifier.media.length
  h.notifier.posts.length = 0
  const turn = await h.agent.submit(msg('1', '!s1'))
  check('a bare number reply issues NO LLM call', h.llm.calls.length === callsBefore, `${callsBefore} -> ${h.llm.calls.length}`)
  check('the settled story + open image axis becomes an ask-contrast', turn.decision.action === 'ask-contrast', JSON.stringify(turn.decision))
  check('two stills were generated', h.stills.calls === 2, String(h.stills.calls))
  check('two previews were posted into the room', h.notifier.media.length === mediaBefore + 2, String(h.notifier.media.length))
  const card = h.store.load('!s1')
  check('the outline pick folded in + the pending ask is now the style axis', card?.outlineChoice === 0 && card?.pendingKind === 'axis' && card?.pendingOptions.length === 2)
  check('preview credits + asks were spent', card?.previewCreditsUsed === 16 && card?.asksUsed === 2, JSON.stringify({ pc: card?.previewCreditsUsed, asks: card?.asksUsed }))
}

async function commitPath(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a settled card commits in the open —\n')
  h.reset()
  h.llm.belief = JSON.stringify({ kind: 'answer', axisUpdates: { style: { noir: 1 }, shotCount: { '6': 1 } }, freeText: { story: 'a keeper tends a dying light' }, constraints: ['no dialogue'], customOptions: {} })
  const turn = await h.agent.submit(msg('make a short film, noir, six shots', '!s3'))
  check('a confident card commits', turn.decision.action === 'commit', JSON.stringify(turn.decision))
  check('the prior plan was superseded before committing', h.executor.supersedes.length === 1, JSON.stringify(h.executor.supersedes))
  check('a template graph was committed to HEAD', h.committer.commits.length === 1 && h.committer.commits[0]!.graph.nodes.length > 0, JSON.stringify(h.committer.commits.map((c): string => c.message)))
  check("the plan started under the host-gated 'ask' policy as the user", h.executor.starts.length === 1 && h.executor.starts[0]!.policy === 'ask' && h.executor.starts[0]!.author === USER, JSON.stringify(h.executor.starts.map((s): string => `${s.policy}/${s.author}`)))
  check('the assumption manifest was posted', h.notifier.posts.some((p): boolean => p.includes('what I understood')), JSON.stringify(h.notifier.posts))
  const card = h.store.load('!s3')
  check('the card is executing after commit', card?.status === 'executing', JSON.stringify(card?.status))
  check('the dialogue phase maps to running', turn.dialogue.phase === 'running')
  check('the HSM view is EXECUTING', turn.agent.phase === 'executing', JSON.stringify(turn.agent))
}

async function universalDecline(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: the universal floor declines honestly (no pipeline) —\n')
  h.reset()
  h.llm.belief = JSON.stringify({ kind: 'answer', axisUpdates: { tone: { factual: 1 } }, freeText: { purpose: 'plan a birthday party', audience: 'friends', length: 'one page', format: 'a printed itinerary' }, constraints: [], customOptions: {} })
  const startsBefore = h.executor.starts.length
  const turn = await h.agent.submit(msg('help me plan a birthday party itinerary', '!s4'))
  const card = h.store.load('!s4')
  check('an unmatched goal falls to the universal floor', card?.schemaId === '_universal', JSON.stringify(card?.schemaId))
  check('the universal card declines instead of running', turn.decision.action === 'decline', JSON.stringify(turn.decision))
  check('no plan was started for an unbuilt kind', h.executor.starts.length === startsBefore && h.committer.commits.length === 0)
  check('the honest decline + capability menu was posted', h.notifier.posts.some((p): boolean => p.includes('cannot make that kind of thing yet') && p.includes('Here is what I can make')), JSON.stringify(h.notifier.posts))
  check('the card is declined', card?.status === 'declined')
  check('the dialogue phase maps to done', turn.dialogue.phase === 'done')
}

async function universalUpgrade(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a floor card created by chatter upgrades to the movie family —\n')
  h.reset()
  h.llm.belief = ''
  const first = await h.agent.submit(msg('are you available?', '!s11'))
  const floor = h.store.load('!s11')
  check('chatter admits a universal-floor card', floor !== null && floor.schemaId === '_universal', JSON.stringify(floor?.schemaId))
  check('the chatter turn stays silent', first.decision.action === 'silent', JSON.stringify(first.decision))
  const createdBefore = agentMetrics.cardsCreated
  const second = await h.agent.submit(msg('make a short film about a lighthouse keeper watching the last ship', '!s11'))
  const upgraded = h.store.load('!s11')
  check('a movie goal upgrades the floor card in place', upgraded?.schemaId === 'movie', JSON.stringify(upgraded?.schemaId))
  check('the upgrade re-seeds the card from the goal (no second admit)', upgraded !== null && upgraded.goal.includes('lighthouse') && agentMetrics.cardsCreated === createdBefore, JSON.stringify(upgraded?.goal))
  check('the upgraded turn stays silent on an unusable belief reply', second.decision.action === 'silent', JSON.stringify(second.decision))
}

async function envelopeDecline(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: the D15 envelope check declines a missing modality —\n')
  h.reset()
  h.availability.missing.add('video')
  h.llm.belief = JSON.stringify({ kind: 'goal', axisUpdates: {}, freeText: { story: 'x' }, constraints: [], customOptions: {} })
  const callsBefore = h.llm.calls.length
  const turn = await h.agent.submit(msg('make a short film', '!s5'))
  check('a movie with no video backend declines', turn.decision.action === 'decline', JSON.stringify(turn.decision))
  check('the envelope check runs BEFORE any classifier spend', h.llm.calls.length === callsBefore, String(h.llm.calls.length))
  check('no card is persisted for an infeasible family', h.store.load('!s5') === null)
  check('the decline names the missing capability', h.notifier.posts.some((p): boolean => p.includes('cannot make that yet') && p.includes('video')), JSON.stringify(h.notifier.posts))
  check('an infeasible family maps to idle', turn.dialogue.phase === 'idle')
}

async function gateDelegation(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a live awaiting-answer gate absorbs the message —\n')
  h.reset()
  h.executor.gate = 'awaiting-answer'
  const turn = await h.agent.submit(msg('six shots please', '!s6'))
  check('the message delegates to answerQuestion', turn.decision.action === 'answer-question' && h.executor.answers.length === 1 && h.executor.answers[0]!.body === 'six shots please', JSON.stringify(h.executor.answers))
  check('gate delegation short-circuits before the classifier', h.llm.calls.length === 0, String(h.llm.calls.length))
}

async function gateApprove(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a host mode gate absorbs an approve —\n')
  h.reset()
  h.store.save('!s7', instantiateCard(h.movie, 'a film', h.clock()))
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const turn = await h.agent.submit(msg('yes go', '!s7'))
  check('approve at a host gate calls onGateDecision(approve) as the user', turn.decision.action === 'gate-approve' && h.executor.gateDecisions.length === 1 && h.executor.gateDecisions[0]!.decision.action === 'approve' && h.executor.gateDecisions[0]!.senderId === USER, JSON.stringify(h.executor.gateDecisions))
}

async function reviewFinish(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a checkpoint review approve finishes —\n')
  h.reset()
  h.store.save('!s8', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'review', pendingReview: 'storyboard' })
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const turn = await h.agent.submit(msg('looks great', '!s8'))
  check('approving a review finishes the card', turn.decision.action === 'finish' && h.store.load('!s8')?.status === 'done', JSON.stringify(turn.decision))
  check('the all-done line was posted', h.notifier.posts.some((p): boolean => p.includes('All done')), JSON.stringify(h.notifier.posts))
  check('the dialogue phase maps to done', turn.dialogue.phase === 'done')
}

async function graphLifecycle(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: graph node-error -> review, run-success -> done —\n')
  h.reset()
  h.store.save('!s9', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const errTurn = await h.agent.submit(graphEv({ type: 'node-error', nodeId: '5', classType: 'VideoGenerator', message: 'model unavailable' }, '!s9'))
  check('a node error moves the card to review', errTurn.decision.action === 'node-error' && h.store.load('!s9')?.status === 'review', JSON.stringify(h.store.load('!s9')?.status))
  check('the node error was reported to the room', h.notifier.posts.some((p): boolean => p.includes('went wrong')), JSON.stringify(h.notifier.posts))
  // A run-success arriving WHILE a review is open must NOT clobber the review
  // (the Phase-9 fold-in: the user still owes the checkpoint a verdict).
  h.notifier.posts.length = 0
  const heldTurn = await h.agent.submit(graphEv({ type: 'run-success' }, '!s9'))
  check('run-success while a review is open is held (silent)', heldTurn.decision.action === 'silent' && h.store.load('!s9')?.status === 'review', JSON.stringify(heldTurn.decision))
  // A clean run-success on an executing card finishes it.
  h.store.save('!s9b', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const okTurn = await h.agent.submit(graphEv({ type: 'run-success' }, '!s9b'))
  check('run-success on an executing card finishes it', okTurn.decision.action === 'finish' && h.store.load('!s9b')?.status === 'done', JSON.stringify(h.store.load('!s9b')?.status))
  check('the dialogue phase maps to done', okTurn.dialogue.phase === 'done')
}

async function checkpointReview(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a node completing at a DECLARED checkpoint opens a review —\n')
  h.reset()
  h.store.save('!c1', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const checkpointsBefore = agentMetrics.checkpoints
  const turn = await h.agent.submit(graphEv({ type: 'node-complete', nodeId: '3', title: 'Storyboard' }, '!c1'))
  const card = h.store.load('!c1')
  check('a declared checkpoint opens a review ASK', turn.decision.action === 'checkpoint-review', JSON.stringify(turn.decision))
  check('the card moves to review with the checkpoint pending', card?.status === 'review' && card?.pendingReview === 'storyboard', JSON.stringify({ s: card?.status, p: card?.pendingReview }))
  check('the checkpoint question was posted', h.notifier.posts.some((p): boolean => p.includes('Shall I render the clips')), JSON.stringify(h.notifier.posts))
  check('checkpoint telemetry bumped', agentMetrics.checkpoints === checkpointsBefore + 1)
  check('the HSM view is EXECUTING/review', turn.agent.phase === 'executing' && turn.agent.subphase === 'review', JSON.stringify(turn.agent))
  // An UNDECLARED node completion is ordinary progress (no review).
  h.store.save('!c2', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const progTurn = await h.agent.submit(graphEv({ type: 'node-complete', nodeId: '2', title: 'Script' }, '!c2'))
  check('an undeclared node completion is ordinary progress', progTurn.decision.action === 'progress' && h.store.load('!c2')?.status === 'executing', JSON.stringify(progTurn.decision))
}

async function replanBounded(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a run-error triggers a BOUNDED autonomous replan —\n')
  h.reset()
  h.store.save('!r1', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing', replanCount: 0 })
  const replansBefore = agentMetrics.replans
  const turn = await h.agent.submit(graphEv({ type: 'run-error', message: 'the render farm timed out' }, '!r1'))
  const card = h.store.load('!r1')
  check('a first run-error reopens the card to THINKING (clarifying)', turn.decision.action === 'run-error' && card?.status === 'clarifying', JSON.stringify({ d: turn.decision, s: card?.status }))
  check('the replan counter incremented', card?.replanCount === 1, String(card?.replanCount))
  check('replan telemetry bumped', agentMetrics.replans === replansBefore + 1)
  check('the reopened HSM view is THINKING', turn.agent.phase === 'thinking', JSON.stringify(turn.agent))
  // Once the cap is exhausted the agent escalates instead of looping forever.
  h.store.save('!r2', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing', replanCount: MAX_AGENT_REPLANS })
  const exhausted = await h.agent.submit(graphEv({ type: 'run-error', message: 'still failing' }, '!r2'))
  check('a run-error at the replan cap escalates (no reopen)', exhausted.decision.action === 'replan-exhausted' && h.store.load('!r2')?.status === 'review', JSON.stringify({ d: exhausted.decision, s: h.store.load('!r2')?.status }))
}

async function silenceLadder(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: the silence nudge ladder -> a forced step-mode commit —\n')
  h.reset()
  const seeded: BeliefCard = { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'clarifying', pendingAsk: 'style', pendingKind: 'axis', pendingOptions: ['noir', 'anime'], lastNudgeAt: h.clock() - ASK_NUDGE_MS - 1, lastScore: 0.8 }
  h.store.save('!s10', seeded)
  const nudgesBefore = agentMetrics.nudges
  const nudgeTurn = await h.agent.submit(timerEv('!s10'))
  check('the first stalled silence earns one nudge', nudgeTurn.decision.action === 'nudge' && h.store.load('!s10')?.nudges === 1, JSON.stringify(nudgeTurn.decision))
  check('the nudge was posted + telemetry bumped', h.notifier.posts.some((p): boolean => p.includes('Still there?')) && agentMetrics.nudges === nudgesBefore + 1)
  // Advance the clock past the idle window and fire again -> force-commit.
  h.notifier.posts.length = 0
  h.setClock(h.clock() + ASK_NUDGE_MS + 1)
  const forcedBefore = agentMetrics.forcedCommits
  const startsBefore = h.executor.starts.length
  const forceTurn = await h.agent.submit(timerEv('!s10'))
  check('a second silence forces a commit', forceTurn.decision.action === 'commit' && agentMetrics.forcedCommits === forcedBefore + 1, JSON.stringify(forceTurn.decision))
  check("the forced commit hands the host an 'ask'-gated plan", h.executor.starts.length === startsBefore + 1 && h.executor.starts[startsBefore]!.policy === 'ask', JSON.stringify(h.executor.starts.map((s): string => s.policy)))
  check('the force-commit line was posted', h.notifier.posts.some((p): boolean => p.includes('No reply for a while')), JSON.stringify(h.notifier.posts))
  check('the forced card is executing', h.store.load('!s10')?.status === 'executing')
}

function restartResume(h: Harness, root: string): void {
  process.stdout.write('\n— flow: restart-resume through a fresh store —\n')
  const resumed: ClarifyStore = createClarifyStore(root)
  check('a fresh store re-reads the committed card', resumed.load('!s3')?.status === 'executing', JSON.stringify(resumed.load('!s3')?.status))
  check('a fresh store re-reads the done card', resumed.load('!s9b')?.status === 'done')
  check('telemetry accumulated across the run', agentMetrics.messages > 0 && agentMetrics.cardsCreated > 0)
  void h
}

void run()
