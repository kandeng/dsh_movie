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
 *   - graph node-error -> review, run-success -> done (a review held open by a
 *     run-success is RECORDED + surfaced, never swallowed; approving a LIVE
 *     mid-run checkpoint resumes it back to executing),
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

import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MatrixUserId, NodeModality, WorkflowGraph } from '@dsh-movie/protocol'

import {
  ASK_NUDGE_MS,
  MAX_AGENT_REPLANS,
  MovieAgent,
  agentMetrics,
  agentPhase,
  agentSubphase,
  evaluateAgent,
  type AgentNotifier,
} from '../plugins/dsh-movie-gateway/src/movie-executor/movie-agent.ts'
import type { ClarifyLlm, ClarifyVerdict } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/classify.ts'
import { parseBeliefReply } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/classify.ts'
import { instantiateCard, type BeliefCard } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/belief.ts'
import { diagnoseFailure } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/diagnose.ts'
import { renderNodeError, renderRunError } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/render.ts'
import { loadFamilySchemas, type FamilyRegistry, type FamilySchema } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/family-schema.ts'
import { createClarifyStore, type ClarifyStore } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/store.ts'
import { createFilmStore, type FilmStore } from '../plugins/dsh-movie-gateway/src/movie-executor/film-store.ts'
import { createBlackboardStore, type BlackboardStore } from '../plugins/dsh-movie-gateway/src/movie-executor/blackboard.ts'
import {
  type ControllerCommitter,
  type ControllerEvent,
  type ControllerExecutor,
  type ControllerLogger,
  type GraphEvent,
} from '../plugins/dsh-movie-gateway/src/movie-executor/conversation-controller.ts'
import { isRetryIntent, type PlanBlueprint } from '../plugins/dsh-movie-gateway/src/movie-executor/plan-executor.ts'
import { MODEL_DEFAULTS_CONFIG_PATH, PREFERRED_MODELS, PREFERRED_PROVIDERS, loadPreferredModels, loadPreferredProviders, preferredModelFor, preferredProviderFor } from '../plugins/dsh-movie-gateway/src/movie-executor/model-defaults.ts'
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
  readonly starts: { roomId: string; filmId: string; author: MatrixUserId; blueprint: PlanBlueprint; policy: ActPolicy }[] = []
  readonly answers: { roomId: string; filmId: string; senderId: MatrixUserId; body: string }[] = []
  readonly gateDecisions: { filmId: string; senderId: MatrixUserId; decision: { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean; reuse?: boolean } | { action: 'veto' } }[] = []
  readonly supersedes: string[] = []
  readonly pauses: string[] = []
  readonly unpauses: string[] = []
  sweeps = 0
  interruptedSweeps = 0
  pendingGate(_roomId: string, _filmId: string): PlanGateState {
    return this.gate
  }
  async startPlan(roomId: string, filmId: string, author: MatrixUserId, blueprint: PlanBlueprint, policy: ActPolicy): Promise<void> {
    this.starts.push({ roomId, filmId, author, blueprint, policy })
  }
  async answerQuestion(roomId: string, filmId: string, senderId: MatrixUserId, body: string): Promise<void> {
    this.answers.push({ roomId, filmId, senderId, body })
  }
  async onGateDecision(_roomId: string, filmId: string, senderId: MatrixUserId, decision: { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean; reuse?: boolean } | { action: 'veto' }): Promise<void> {
    this.gateDecisions.push({ filmId, senderId, decision })
  }
  supersede(_roomId: string, _filmId: string, reason: string): void {
    this.supersedes.push(reason)
  }
  sweepExpired(_roomId: string, _filmId: string): void {
    this.sweeps += 1
  }
  sweepInterrupted(_roomId: string, _filmId: string): void {
    this.interruptedSweeps += 1
  }
  pause(_roomId: string, filmId: string): void {
    this.pauses.push(filmId)
  }
  unpause(_roomId: string, filmId: string): void {
    this.unpauses.push(filmId)
  }
  readonly retries: string[] = []
  failed = false
  hasFailedPlan(_roomId: string, _filmId: string): boolean {
    return this.failed
  }
  async retryFailed(_roomId: string, filmId: string): Promise<void> {
    this.retries.push(filmId)
  }
  /** Toggles the per-item regen seam (revise routing) on/off for a scenario. */
  canRegen = false
  readonly regenProbes: { roomId: string; target: 'frame' | 'clip'; index: number }[] = []
  canRegenerate(roomId: string, target: 'frame' | 'clip', index: number): boolean {
    this.regenProbes.push({ roomId, target, index })
    return this.canRegen
  }
  /** df20: controllable quote-anchor resolution (a quoted event_id -> its item). */
  anchors: Record<string, { index: number; kind: 'frame' | 'clip'; nodeId: string; filmId?: string | undefined }> = {}
  readonly anchorProbes: { roomId: string; eventId: string }[] = []
  resolveFrameByEventId(roomId: string, eventId: string): { index: number; kind: 'frame' | 'clip'; nodeId: string; filmId?: string | undefined } | null {
    this.anchorProbes.push({ roomId, eventId })
    return this.anchors[eventId] ?? null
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
  adapt = ''
  distill = ''
  async clarifyTurn(prompt: string, label: string): Promise<string> {
    this.calls.push({ prompt, label })
    if (label === 'clarify-draft') return this.draft
    if (label === 'clarify-adapt') return this.adapt
    if (label === 'distill-revision') return this.distill
    return this.belief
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

function msg(body: string, roomId: string, senderId: MatrixUserId = USER, quote?: { eventId: string; senderName: string; body: string; mxc?: string }): ControllerEvent {
  return { kind: 'message', roomId, senderId, body, utterance: body, quote }
}
function graphEv(event: GraphEvent, roomId: string, filmId: string): ControllerEvent {
  return { kind: 'graph', roomId, filmId, event }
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
  films: FilmStore
  blackboard: BlackboardStore
  movie: FamilySchema
  memory: WorkspaceMemory
  registry: FamilyRegistry
  clock(): number
  setClock(value: number): void
  reset(): void
}

/**
 * Mint a film for `roomId`, persist `card` under it (mintFilm marks it active),
 * and return the new filmId — the seed step every pre-arranged scenario uses so
 * a message/graph/timer turn binds to a known film.
 */
function seedFilm(h: Harness, roomId: string, card: BeliefCard): string {
  const filmId = h.films.mintFilm(roomId, card.goal)
  h.store.save(roomId, filmId, card)
  return filmId
}

/** The room's ACTIVE film card, or null when the room has no active film. */
function activeCard(h: Harness, roomId: string): BeliefCard | null {
  const filmId = h.films.activeFilm(roomId)
  return filmId === null ? null : h.store.load(roomId, filmId)
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-movie-agent-'))
  let clock = NOW
  try {
    const memory: WorkspaceMemory = createWorkspaceMemory(root)
    const store = createClarifyStore(root)
    const films = createFilmStore(root)
    const blackboard = createBlackboardStore(root)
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
      films,
      blackboard,
      registry,
      stills,
      roomHost: async (): Promise<MatrixUserId | null> => HOST,
      logger,
      now: (): number => clock,
    })

    const harness: Harness = {
      agent, notifier, executor, committer, llm, stills, availability, store, films, blackboard, movie, memory, registry,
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
        executor.pauses.length = 0
        executor.unpauses.length = 0
        executor.gate = null
        executor.canRegen = false
        executor.regenProbes.length = 0
        executor.anchors = {}
        executor.anchorProbes.length = 0
        committer.commits.length = 0
        llm.calls.length = 0
        llm.distill = ''
        stills.calls = 0
        availability.missing.clear()
      },
    }

    hsmPhaseView(harness)
    await admitDraftPlan(harness)
    await playbookAudit(harness)
    await numberReplyContrast(harness)
    await pendingAskGuard(harness)
    await commitPath(harness)
    await researchCommit(harness)
    await universalDecline(harness)
    await universalUpgrade(harness)
    await envelopeDecline(harness)
    await gateDelegation(harness)
    await gateApprove(harness)
    await gatePreempt(harness)
    await briefConfirm(harness)
    await reviewFinish(harness)
    await graphLifecycle(harness)
    await failureDiagnosis(harness)
    await retryFromFailed(harness)
    await checkpointReview(harness)
    await replanBounded(harness)
    await silenceLadder(harness)
    await stopResume(harness)
    await parkMint(harness)
    await reviseRouting(harness)
    await multiTurnDiscussion(harness)
    await blackboardProjection(harness)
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
  const card = activeCard(h, '!s1')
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

async function playbookAudit(h: Harness): Promise<void> {
  process.stdout.write('\n— audit: the fired playbook entry id folds into the capability record (Task 16) —\n')
  h.reset()
  h.llm.belief = JSON.stringify({ kind: 'goal', family: 'movie', axisUpdates: {}, freeText: { story: 'a lighthouse keeper watches the last ship' }, constraints: [], customOptions: {} })
  h.llm.draft = JSON.stringify({ outlines: ['rise -> fall -> dawn', 'flashback -> return -> goodbye', 'storm -> rescue -> calm'] })

  // Capture the agent's console.log facets for ONE ask turn: the reasoning facet
  // (classify) and the outbound-line playbook facet (the audit sink) both log
  // under the `[movie-agent] capability` prefix.
  const captured: unknown[][] = []
  const realLog = console.log
  console.log = (...args: unknown[]): void => { captured.push(args) }
  try {
    await h.agent.submit(msg('make a short film about a lighthouse keeper', '!audit1'))
  } finally {
    console.log = realLog
  }

  const capability = captured.filter((args): boolean => typeof args[0] === 'string' && (args[0] as string).includes('[movie-agent] capability'))
  check('the reasoning facet of the capability record is emitted', capability.some((args): boolean => (args[0] as string).includes('room=') && args.some((a): boolean => typeof a === 'string' && a.includes('family=movie'))), JSON.stringify(capability.map((a): string => String(a[0]))))
  const playbookFacet = capability.filter((args): boolean => (args[0] as string).includes('playbook='))
  check('an outbound ask folds its FIRED playbook entry id into the capability record', playbookFacet.some((args): boolean => args.includes('clarify.talking.await-reply.ask-wait-note')), JSON.stringify(playbookFacet))
  check('the playbook facet records the fired entry state + move', playbookFacet.some((args): boolean => args.includes('talking.await-reply') && args.includes('clarify')), JSON.stringify(playbookFacet))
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
  const card = activeCard(h, '!s1')
  check('the outline pick folded in + the pending ask is now the style axis', card?.outlineChoice === 0 && card?.pendingKind === 'axis' && card?.pendingOptions.length === 2)
  check('preview credits + asks were spent', card?.previewCreditsUsed === 16 && card?.asksUsed === 2, JSON.stringify({ pc: card?.previewCreditsUsed, asks: card?.asksUsed }))
}

async function pendingAskGuard(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a pending choice survives an off-answer / off-topic reply —\n')
  h.reset()
  const pending = (over: Partial<BeliefCard>): BeliefCard => ({
    ...instantiateCard(h.movie, 'a film', NOW),
    status: 'clarifying',
    pendingAsk: 'style',
    pendingKind: 'axis',
    pendingOptions: ['watercolor', 'noir'],
    asksUsed: 1,
    lastScore: 0.9,
    ...over,
  })
  // (1) A reply that names a DIFFERENT value for the pending axis is its answer:
  // the invented option locks the axis instead of leaving the ask unsettled.
  const custom: ClarifyVerdict = { kind: 'answer', axisUpdates: {}, freeText: {}, constraints: [], customOptions: { style: ['Rembrandt oil painting'] }, fromUser: true }
  const styled = evaluateAgent({ event: msg('can we use Rembrandt oil painting instead', '!s9'), card: pending({}), schema: h.movie, gate: null, verdict: custom, checkpoints: [], stillsAvailable: true, now: NOW, locale: 'en' })
  const styleAxis = styled.card?.axes.find((axis): boolean => axis.questionId === 'style')
  check('a custom option offered against the pending axis locks it', styleAxis?.lockedBy === 'user' && Math.round((styleAxis?.probs['Rembrandt oil painting'] ?? 0) * 100) / 100 === 1, JSON.stringify(styleAxis))
  check('the answered pending ask is resolved (no longer pending)', styled.card?.pendingAsk !== 'style', String(styled.card?.pendingAsk))
  // (2) Pure off-topic chatter during a pending ask stays SILENT and keeps the
  // pending ask pinned (no drift); the silence ladder re-prompts later.
  const chatter: ClarifyVerdict = { kind: 'chatter', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, fromUser: false }
  const offTopic = evaluateAgent({ event: msg('hello there', '!s9'), card: pending({ freeText: { story: 'a keeper tends a dying light' } }), schema: h.movie, gate: null, verdict: chatter, checkpoints: [], stillsAvailable: true, now: NOW, locale: 'en' })
  check('off-topic chatter during a pending ask stays silent (no drift)', offTopic.decision.action === 'silent', JSON.stringify(offTopic.decision))
  check('the pending ask stays pinned through the silent turn', offTopic.card?.pendingAsk === 'style' && offTopic.card?.pendingKind === 'axis' && offTopic.card?.pendingOptions.length === 2, JSON.stringify({ ask: offTopic.card?.pendingAsk, options: offTopic.card?.pendingOptions }))
  // (3) A no-movement, non-answer verdict (approve/reject) that DOES reach the
  // ladder must re-ask the SAME pending axis, not drift (here the ladder would
  // otherwise draft the outline packet because the story is set + unoutlined).
  const stray: ClarifyVerdict = { kind: 'approve', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, fromUser: false }
  const pinned = evaluateAgent({ event: msg('yes go ahead', '!s9'), card: pending({ freeText: { story: 'a keeper tends a dying light' } }), schema: h.movie, gate: null, verdict: stray, checkpoints: [], stillsAvailable: true, now: NOW, locale: 'en' })
  check('a no-movement verdict re-asks the SAME pending axis (no drift)', (pinned.decision.action === 'ask-contrast' || pinned.decision.action === 'ask-choice') && 'questionId' in pinned.decision && pinned.decision.questionId === 'style', JSON.stringify(pinned.decision))
  check('the re-asked card keeps the same pending axis', pinned.card?.pendingAsk === 'style' && pinned.card?.pendingKind === 'axis' && pinned.card?.pendingOptions.length === 2, JSON.stringify({ ask: pinned.card?.pendingAsk, options: pinned.card?.pendingOptions }))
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
  const card = activeCard(h, '!s3')
  check('the card is executing after commit', card?.status === 'executing', JSON.stringify(card?.status))
  check('the dialogue phase maps to running', turn.dialogue.phase === 'running')
  check('the HSM view is EXECUTING', turn.agent.phase === 'executing', JSON.stringify(turn.agent))
}

async function researchCommit(h: Harness): Promise<void> {
  process.stdout.write('\n— Part I: a THIN enrichable slot is expanded by ONE research turn at commit (Task 9) —\n')
  h.reset()
  const reply = JSON.stringify({ subject: 'Notre-Dame', summary: 'Gothic cathedral on the Ile de la Cite', palette: 'stone grey + rose glass', vignettes: ['rose window', 'flying buttresses'] })
  const calls: { prompt: string; label: string; roomId: string }[] = []
  const agent = new MovieAgent({
    memory: h.memory, notifier: h.notifier, executor: h.executor, committer: h.committer,
    llm: h.llm, availability: h.availability, store: h.store, films: h.films, blackboard: h.blackboard,
    registry: h.registry, stills: h.stills,
    researchTurn: async (prompt: string, label: string, roomId: string): Promise<string> => { calls.push({ prompt, label, roomId }); return reply },
    roomHost: async (): Promise<MatrixUserId | null> => HOST,
    logger, now: h.clock,
  })
  h.llm.belief = JSON.stringify({ kind: 'answer', axisUpdates: { style: { noir: 1 }, shotCount: { '6': 1 } }, freeText: { story: 'Notre-Dame' }, constraints: [], customOptions: {} })
  const captured: unknown[][] = []
  const realLog = console.log
  console.log = (...args: unknown[]): void => { captured.push(args) }
  const turn = await agent.submit(msg('make a short film: Notre-Dame', '!research1')).finally((): void => { console.log = realLog })
  check('the card committed', turn.decision.action === 'commit', JSON.stringify(turn.decision))
  check('exactly ONE research turn fired for the thin enrichable story slot', calls.length === 1, String(calls.length))
  check("the research turn used the 'research' label + a one-JSON-object prompt naming the subject", calls[0]?.label === 'research' && (calls[0]?.prompt ?? '').includes('Notre-Dame') && (calls[0]?.prompt ?? '').includes('EXACTLY one JSON'), JSON.stringify(calls[0]))
  const seeded = JSON.stringify(h.committer.commits[0]?.graph ?? {})
  check('the researched descriptor reached the committed graph (the slot was expanded)', seeded.includes('rose window') && seeded.includes('Gothic cathedral'), seeded.slice(0, 160))
  const researchFacet = captured.filter((args): boolean => typeof args[0] === 'string' && (args[0] as string).includes('[movie-agent] capability') && args.some((a): boolean => typeof a === 'string' && a.startsWith('research=')))
  check('the research facet of the capability record logs subject + status=filled (not the researched text)', researchFacet.some((args): boolean => args.includes('research=Notre-Dame status=filled')), JSON.stringify(researchFacet))
  agent.dispose()

  // Fail-closed: an unparseable research reply leaves the original token untouched.
  h.reset()
  const failCalls: string[] = []
  const failAgent = new MovieAgent({
    memory: h.memory, notifier: h.notifier, executor: h.executor, committer: h.committer,
    llm: h.llm, availability: h.availability, store: h.store, films: h.films, blackboard: h.blackboard,
    registry: h.registry, stills: h.stills,
    researchTurn: async (prompt: string): Promise<string> => { failCalls.push(prompt); return 'I cannot help with that.' },
    roomHost: async (): Promise<MatrixUserId | null> => HOST,
    logger, now: h.clock,
  })
  h.llm.belief = JSON.stringify({ kind: 'answer', axisUpdates: { style: { noir: 1 }, shotCount: { '6': 1 } }, freeText: { story: 'Notre-Dame' }, constraints: [], customOptions: {} })
  await failAgent.submit(msg('make a short film: Notre-Dame', '!research2'))
  const failSeeded = JSON.stringify(h.committer.commits[0]?.graph ?? {})
  check('an unparseable research reply degraded to the original token (fail-closed)', failCalls.length === 1 && failSeeded.includes('Notre-Dame') && !failSeeded.includes('rose window'), failSeeded.slice(0, 120))
  failAgent.dispose()
}

async function universalDecline(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: the universal floor declines honestly (no pipeline) —\n')
  h.reset()
  h.llm.belief = JSON.stringify({ kind: 'answer', axisUpdates: { tone: { factual: 1 } }, freeText: { purpose: 'plan a birthday party', audience: 'friends', length: 'one page', format: 'a printed itinerary' }, constraints: [], customOptions: {} })
  const startsBefore = h.executor.starts.length
  const turn = await h.agent.submit(msg('help me plan a birthday party itinerary', '!s4'))
  const card = activeCard(h, '!s4')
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
  const floor = activeCard(h, '!s11')
  check('chatter admits a universal-floor card', floor !== null && floor.schemaId === '_universal', JSON.stringify(floor?.schemaId))
  check('the chatter turn stays silent', first.decision.action === 'silent', JSON.stringify(first.decision))
  const createdBefore = agentMetrics.cardsCreated
  const second = await h.agent.submit(msg('make a short film about a lighthouse keeper watching the last ship', '!s11'))
  const upgraded = activeCard(h, '!s11')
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
  check('no card is persisted for an infeasible family', activeCard(h, '!s5') === null && h.films.listFilms('!s5').length === 0)
  check('the decline names the missing capability', h.notifier.posts.some((p): boolean => p.includes('cannot make that yet') && p.includes('video')), JSON.stringify(h.notifier.posts))
  check('an infeasible family maps to idle', turn.dialogue.phase === 'idle')
}

async function gateDelegation(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a live awaiting-answer gate absorbs the message —\n')
  h.reset()
  seedFilm(h, '!s6', instantiateCard(h.movie, 'a film', h.clock()))
  h.executor.gate = 'awaiting-answer'
  const turn = await h.agent.submit(msg('six shots please', '!s6'))
  check('the message delegates to answerQuestion', turn.decision.action === 'answer-question' && h.executor.answers.length === 1 && h.executor.answers[0]!.body === 'six shots please', JSON.stringify(h.executor.answers))
  check('gate delegation short-circuits before the classifier', h.llm.calls.length === 0, String(h.llm.calls.length))
}

async function gateApprove(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a host mode gate absorbs an approve —\n')
  h.reset()
  seedFilm(h, '!s7', instantiateCard(h.movie, 'a film', h.clock()))
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const turn = await h.agent.submit(msg('yes go', '!s7'))
  check('approve at a host gate calls onGateDecision(approve) as the user', turn.decision.action === 'gate-approve' && h.executor.gateDecisions.length === 1 && h.executor.gateDecisions[0]!.decision.action === 'approve' && h.executor.gateDecisions[0]!.senderId === USER, JSON.stringify(h.executor.gateDecisions))

  // The gate vocabulary rides the classifier, so a NATURAL-LANGUAGE answer in
  // any language resolves the gate (no bare token required).
  const parsed = parseBeliefReply(JSON.stringify({ kind: 'approve', modeChoice: 'step', restAuto: true }), h.movie)
  check('parseBeliefReply carries the gate vocabulary', parsed?.modeChoice === 'step' && parsed?.restAuto === true, JSON.stringify(parsed))
  const parsedBad = parseBeliefReply(JSON.stringify({ kind: 'approve', modeChoice: 'sideways', restAuto: 'yes' }), h.movie)
  check('parseBeliefReply drops invalid gate fields', parsedBad?.modeChoice === undefined && parsedBad?.restAuto === undefined, JSON.stringify(parsedBad))

  h.reset()
  seedFilm(h, '!s7', instantiateCard(h.movie, 'a film', h.clock()))
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'approve', modeChoice: 'step' })
  const stepped = await h.agent.submit(msg('一步一步做吧', '!s7'))
  const stepDecision = h.executor.gateDecisions[0]?.decision
  check('a natural-language mode answer approves WITH the named mode', stepped.decision.action === 'gate-approve' && stepDecision?.action === 'approve' && stepDecision.choice === 'step', JSON.stringify(h.executor.gateDecisions))

  h.reset()
  seedFilm(h, '!s7', instantiateCard(h.movie, 'a film', h.clock()))
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'approve', modeChoice: 'nope' })
  const bare = await h.agent.submit(msg('go ahead', '!s7'))
  const bareDecision = h.executor.gateDecisions[0]?.decision
  check('an invalid modeChoice is dropped (bare approve)', bare.decision.action === 'gate-approve' && bareDecision?.action === 'approve' && bareDecision.choice === undefined, JSON.stringify(h.executor.gateDecisions))

  h.reset()
  seedFilm(h, '!s7', instantiateCard(h.movie, 'a film', h.clock()))
  h.executor.gate = 'awaiting-step'
  h.llm.belief = JSON.stringify({ kind: 'approve', restAuto: true })
  const rest = await h.agent.submit(msg('剩下的自动跑吧', '!s7'))
  const restDecision = h.executor.gateDecisions[0]?.decision
  check('a natural-language rest-auto answer carries restAuto', rest.decision.action === 'gate-approve' && restDecision?.action === 'approve' && restDecision.restAuto === true, JSON.stringify(h.executor.gateDecisions))
}

async function gatePreempt(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: an updated task at a host gate preempts it —\n')
  const base = instantiateCard(h.movie, 'a film', NOW)
  const committed: BeliefCard = { ...base, status: 'committed' }
  const verdict: ClarifyVerdict = {
    kind: 'answer',
    axisUpdates: { style: { noir: 1 } },
    freeText: {},
    constraints: [],
    customOptions: {},
    fromUser: true,
  }
  const preempted = evaluateAgent({ event: msg('use noir instead', '!s8'), card: committed, schema: h.movie, gate: 'awaiting-mode', verdict, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('a belief answer at a mode gate preempts (reopen + fold)', preempted.decision.action === 'gate-preempt' && preempted.card?.status === 'clarifying', preempted.decision.action)
  const chatty = evaluateAgent({ event: msg('hello there', '!s8'), card: committed, schema: h.movie, gate: 'awaiting-mode', verdict: { ...verdict, kind: 'chatter' }, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('chatter at a mode gate stays silent', chatty.decision.action === 'silent', chatty.decision.action)
  const quiet: BeliefCard = { ...committed, status: 'executing', lastProgressAt: NOW - 60 * 60 * 1000, lastNudgeAt: NOW - 60 * 60 * 1000 }
  const gated = evaluateAgent({ event: timerEv('!s8'), card: quiet, schema: h.movie, gate: 'awaiting-mode', verdict: null, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('a suspended gate suppresses the heartbeat', gated.decision.action === 'silent', gated.decision.action)
  const running = evaluateAgent({ event: timerEv('!s8'), card: quiet, schema: h.movie, gate: null, verdict: null, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('a genuinely running plan still heartbeats', running.decision.action === 'heartbeat', running.decision.action)
  const questioned = evaluateAgent({ event: msg('what is the storyline?', '!s8'), card: committed, schema: h.movie, gate: 'awaiting-mode', verdict: { ...verdict, kind: 'question', topic: 'story', axisUpdates: {} }, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('a user question at a mode gate earns a stateless card-info reply', questioned.decision.action === 'card-info' && questioned.card?.status === 'committed', questioned.decision.action)
  const openQuestion = evaluateAgent({ event: msg('what style did I pick?', '!s8'), card: base, schema: h.movie, gate: null, verdict: { ...verdict, kind: 'question', topic: 'style', axisUpdates: {} }, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('a user question outside a gate also earns card-info', openQuestion.decision.action === 'card-info', openQuestion.decision.action)

  h.reset()
  seedFilm(h, '!s8', instantiateCard(h.movie, 'a film', h.clock()))
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'answer', axisUpdates: { style: { noir: 1 } }, freeText: {}, constraints: [], customOptions: {} })
  const turn = await h.agent.submit(msg('use noir instead of watercolor', '!s8'))
  check('the preempt vetoes the suspended plan', h.executor.gateDecisions.length === 1 && h.executor.gateDecisions[0]!.decision.action === 'veto', JSON.stringify(h.executor.gateDecisions))
  check('the preempting update earns an in-turn reply', turn.decision.action !== 'silent' && h.notifier.posts.length > 0, `${turn.decision.action} posts=${h.notifier.posts.length}`)
  const card = activeCard(h, '!s8')
  const styleAxis = card?.axes.find((axis): boolean => axis.questionId === 'style')
  check('the card reopens clarifying with the update folded', card !== null && card.status === 'clarifying' && (styleAxis?.probs['noir'] ?? 0) > 0, `${String(card?.status)} noir=${String(styleAxis?.probs['noir'])}`)

  h.reset()
  const outlined: BeliefCard = { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'committed', outlineCandidates: ['arrive -> survey -> vanish', 'open -> rise -> hold', 'dusk -> recall -> dawn'] }
  seedFilm(h, '!s9', outlined)
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'question', topic: 'story' })
  const info = await h.agent.submit(msg('what is the storyline?', '!s9'))
  check('the question posts the outline packet and vetoes nothing', info.decision.action === 'card-info' && h.executor.gateDecisions.length === 0 && h.notifier.posts.some((post): boolean => post.includes('1. arrive -> survey -> vanish')), `${info.decision.action} posts=${h.notifier.posts.length}`)
  check('an info reply leaves the card untouched', activeCard(h, '!s9')?.status === 'committed', String(activeCard(h, '!s9')?.status))
  check('the info reply closes with the next-intent tail', h.notifier.posts.some((post): boolean => post.includes('Next: I will keep waiting for your approval')), JSON.stringify(h.notifier.posts))

  h.reset()
  seedFilm(h, '!s12', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'committed' })
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'question', topic: 'plan' })
  const stepped = await h.agent.submit(msg('step', '!s12'))
  const gateCall = h.executor.gateDecisions[0]?.decision as { action: string; choice?: string } | undefined
  check('a bare mode token approves the gate deterministically', stepped.decision.action === 'gate-approve' && gateCall?.action === 'approve' && gateCall?.choice === 'step', JSON.stringify(h.executor.gateDecisions))
}

async function briefConfirm(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: a phrased outline pick + restyle echoes the brief —\n')
  const parsed = parseBeliefReply(JSON.stringify({ kind: 'answer', outlineChoice: 1, axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} }), h.movie)
  check('the classifier verdict carries a phrased outline pick', parsed?.outlineChoice === 1, String(parsed?.outlineChoice))
  const outlined: BeliefCard = {
    ...instantiateCard(h.movie, 'a film', NOW),
    status: 'committed',
    outlineCandidates: ['arrive -> survey -> vanish', 'open -> rise -> hold', 'dusk -> recall -> dawn'],
  }
  const verdict: ClarifyVerdict = { kind: 'answer', outlineChoice: 1, axisUpdates: { style: { 'oil-painting': 1 } }, freeText: {}, constraints: [], customOptions: {}, fromUser: true }
  const preempted = evaluateAgent({ event: msg('let us select option B but restyle it', '!s11'), card: outlined, schema: h.movie, gate: 'awaiting-mode', verdict, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('a phrased pick at a mode gate preempts WITH the outline pick', preempted.decision.action === 'gate-preempt' && preempted.decision.update.outlineChoice === 1, preempted.decision.action)
  const open = evaluateAgent({ event: msg('let us select option B but restyle it', '!s11'), card: { ...outlined, status: 'clarifying' }, schema: h.movie, gate: null, verdict, checkpoints: [], stillsAvailable: false, now: NOW, locale: 'en' })
  check('a phrased pick outside a gate folds into a confirm-brief echo', open.decision.action === 'confirm-brief' && open.card?.outlineChoice === 1 && open.card?.confirmBrief === false, `${open.decision.action} pick=${String(open.card?.outlineChoice)}`)

  h.reset()
  seedFilm(h, '!s11', {
    ...instantiateCard(h.movie, 'a film', h.clock()),
    status: 'committed',
    freeText: { story: 'the architectural beauty of Notre-Dame' },
    outlineCandidates: ['arrive -> survey -> vanish', 'open -> rise -> hold', 'dusk -> recall -> dawn'],
  })
  h.executor.gate = 'awaiting-mode'
  h.llm.belief = JSON.stringify({ kind: 'answer', outlineChoice: 1, axisUpdates: { style: { 'oil-painting': 1 } }, freeText: {}, constraints: [], customOptions: {} })
  h.llm.adapt = JSON.stringify({ outline: 'open -> rise -> hold, oiled' })
  const turn = await h.agent.submit(msg('let us select option B but change its style to oil-painting', '!s11'))
  check('the pick vetoes the parked plan once', h.executor.gateDecisions.length === 1 && h.executor.gateDecisions[0]!.decision.action === 'veto', JSON.stringify(h.executor.gateDecisions))
  check('the echo quotes the ADAPTED selected outline', turn.decision.action === 'confirm-brief' && h.notifier.posts.some((post): boolean => post.includes('2. open -> rise -> hold, oiled')), `${turn.decision.action} posts=${h.notifier.posts.length}`)
  check('the echo states the settled style', h.notifier.posts.some((post): boolean => post.includes('oil-painting')), JSON.stringify(h.notifier.posts))
  check('nothing commits before the host confirms', h.executor.starts.length === 0 && h.committer.commits.length === 0, `${h.executor.starts.length}/${h.committer.commits.length}`)
  const card = activeCard(h, '!s11')
  check('the card keeps the adapted pick and clears the flag', card?.outlineChoice === 1 && card.confirmBrief === false && (card.outlineCandidates[1] ?? '') === 'open -> rise -> hold, oiled', `pick=${String(card?.outlineChoice)} flag=${String(card?.confirmBrief)}`)
  h.executor.gate = null
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const approved = await h.agent.submit(msg('approve', '!s11'))
  check('approve after the echo commits and starts the plan', h.executor.starts.length === 1, `${approved.decision.action} starts=${h.executor.starts.length}`)
}

async function reviewFinish(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: approving a review AFTER the run finished, finishes —\n')
  h.reset()
  // A review whose run already SUCCEEDED (a held run-success) resolves to DONE.
  seedFilm(h, '!s8', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'review', pendingReview: 'storyboard', runSucceeded: true })
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const turn = await h.agent.submit(msg('looks great', '!s8'))
  check('approving a review whose run succeeded finishes the card', turn.decision.action === 'finish' && activeCard(h, '!s8')?.status === 'done', JSON.stringify(turn.decision))
  check('the all-done line was posted', h.notifier.posts.some((p): boolean => p.includes('All done')), JSON.stringify(h.notifier.posts))
  check('the dialogue phase maps to done', turn.dialogue.phase === 'done')

  // A review opened by a node ERROR (lastFailure set) also resolves to DONE on
  // approve — the run is not live, so there is nothing to resume.
  h.reset()
  seedFilm(h, '!s8e', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'review', pendingReview: '5', lastFailure: { nodeLabel: 'VideoGenerator', message: 'model unavailable', at: h.clock() } })
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const errTurn = await h.agent.submit(msg('ok, thanks', '!s8e'))
  check('approving a node-error review finishes the card (no live run to resume)', errTurn.decision.action === 'finish' && activeCard(h, '!s8e')?.status === 'done', JSON.stringify(errTurn.decision))
}

async function graphLifecycle(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: graph node-error -> review, run-success -> done —\n')
  h.reset()
  const f9 = seedFilm(h, '!s9', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const errTurn = await h.agent.submit(graphEv({ type: 'node-error', nodeId: '5', classType: 'VideoGenerator', message: 'model unavailable' }, '!s9', f9))
  check('a node error moves the card to review', errTurn.decision.action === 'node-error' && h.store.load('!s9', f9)?.status === 'review', JSON.stringify(h.store.load('!s9', f9)?.status))
  check('the node error was reported to the room', h.notifier.posts.some((p): boolean => p.includes('went wrong')), JSON.stringify(h.notifier.posts))
  // A run-success arriving WHILE a review is open must NOT clobber the review
  // (the user still owes the checkpoint a verdict) — but it is NOT swallowed
  // either: the completion is RECORDED (runSucceeded) and surfaced to the room.
  h.notifier.posts.length = 0
  const heldTurn = await h.agent.submit(graphEv({ type: 'run-success' }, '!s9', f9))
  check('run-success while a review is open is held + surfaced (not swallowed)', heldTurn.decision.action === 'run-success-held' && h.store.load('!s9', f9)?.status === 'review' && h.store.load('!s9', f9)?.runSucceeded === true, JSON.stringify(heldTurn.decision))
  check('the held run-success told the room the film finished rendering', h.notifier.posts.some((p): boolean => p.includes('finished rendering')), JSON.stringify(h.notifier.posts))
  // Approving that held review now resolves straight to DONE (run already done).
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const heldApprove = await h.agent.submit(msg('approve', '!s9'))
  check('approving a held run-success review finishes the card', heldApprove.decision.action === 'finish' && h.store.load('!s9', f9)?.status === 'done', JSON.stringify(heldApprove.decision))
  // A clean run-success on an executing card finishes it.
  const f9b = seedFilm(h, '!s9b', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const okTurn = await h.agent.submit(graphEv({ type: 'run-success' }, '!s9b', f9b))
  check('run-success on an executing card finishes it', okTurn.decision.action === 'finish' && h.store.load('!s9b', f9b)?.status === 'done', JSON.stringify(h.store.load('!s9b', f9b)?.status))
  check('the dialogue phase maps to done', okTurn.dialogue.phase === 'done')
}

async function failureDiagnosis(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a failure reports its root cause + suggested fix —\n')
  const raw = 'video generation failed: Output data is suspected of being involved in IP infringement'
  const ip = diagnoseFailure(raw)
  check('the IP-infringement signature matches the content-guard rule', ip.matched && ip.cause.includes('content guard'), JSON.stringify(ip))
  check('an unknown error degrades to the generic pair', diagnoseFailure('zzz totally unknown zzz').matched === false, 'matched=true')
  const nodeErr = renderNodeError('VideoGenerator', raw, 'en')
  check('renderNodeError carries root cause + fix lines', nodeErr.includes('Root cause:') && nodeErr.includes('Suggested fix:'), nodeErr)
  check('renderRunError carries root cause + fix lines', renderRunError('timeout while rendering', 'en').includes('Root cause:'), renderRunError('timeout while rendering', 'en'))

  h.reset()
  const fd = seedFilm(h, '!fd', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const errTurn = await h.agent.submit(graphEv({ type: 'node-error', nodeId: '5', classType: 'VideoGenerator', message: raw }, '!fd', fd))
  const card = h.store.load('!fd', fd)
  check('a node-error stores lastFailure on the card', errTurn.decision.action === 'node-error' && card?.lastFailure?.nodeLabel === 'VideoGenerator' && (card.lastFailure?.message ?? '').includes('IP infringement'), JSON.stringify(card?.lastFailure))
  check('the node-error post carries root cause + fix', h.notifier.posts.some((p): boolean => p.includes('content guard') && p.includes('Suggested fix:')), JSON.stringify(h.notifier.posts))

  h.notifier.posts.length = 0
  h.llm.belief = JSON.stringify({ kind: 'question', topic: 'failure' })
  const ask = await h.agent.submit(msg('What is the root cause of the failure?', '!fd'))
  check('a failure question earns a card-info diagnosis', ask.decision.action === 'card-info' && h.notifier.posts.some((p): boolean => p.includes('content guard') && p.includes('IP infringement')), JSON.stringify({ d: ask.decision, posts: h.notifier.posts }))
}

async function retryFromFailed(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a retry intent re-drives a FAILED plan from its failed step —\n')
  check('isRetryIntent matches an explicit English retry', isRetryIntent('we have configured the video generation model. You can retry the video generation now.'), 'no match')
  check('isRetryIntent matches a zh continue', isRetryIntent('模型配置好了，继续吧'), 'no match')
  check('isRetryIntent ignores unrelated chatter', isRetryIntent('what is the story about?') === false, 'matched')
  check('preferredModelFor video head tracks the compiled head (JSON sync locked below)', preferredModelFor('video') === PREFERRED_MODELS.video[0], preferredModelFor('video'))
  check('preferredModelFor refines down to a served fallback', preferredModelFor('video', (id): boolean => id === 'wan2.6-t2v') === 'wan2.6-t2v', preferredModelFor('video', (id): boolean => id === 'wan2.6-t2v'))

  // The curated table is human-editable JSON in server/ (the unified
  // provider-registry.json); prove the loader actually reads it (not just the
  // compiled-in fallback) and that the fallback stays in sync.
  const registryJson = JSON.parse(
    readFileSync(fileURLToPath(new URL('../provider-registry.json', import.meta.url)), 'utf8'),
  ) as Record<string, unknown>
  const loaded = loadPreferredModels()
  const loadedProviders = loadPreferredProviders()
  const providersBlock = ((registryJson['models'] as Record<string, unknown> | undefined)?.['providers'] ?? {}) as Record<string, unknown>
  const bailianModalities = (((providersBlock['bailian'] ?? {}) as Record<string, unknown>)['modalities'] ?? {}) as Record<string, { models?: string[] }>
  const defaultsBlock = (registryJson['defaults'] ?? {}) as Record<string, { provider?: string }>
  const videoEntry = { provider: defaultsBlock['video']?.provider, models: bailianModalities['video']?.models }
  check('the loader targets server/provider-registry.json (exists on disk)', MODEL_DEFAULTS_CONFIG_PATH.endsWith('/server/provider-registry.json') && existsSync(MODEL_DEFAULTS_CONFIG_PATH), MODEL_DEFAULTS_CONFIG_PATH)
  check('loadPreferredModels reflects the provider-registry.json bailian catalog', JSON.stringify(loaded.video) === JSON.stringify(videoEntry.models), JSON.stringify({ loaded: loaded.video, file: videoEntry.models }))
  check('the JSON ships a non-empty best-first catalog + preferred provider per modality', (['video', 'image', 'audio', 'text'] as const).every((m): boolean => {
    const models = bailianModalities[m]?.models
    const provider = defaultsBlock[m]?.provider
    return Array.isArray(models) && models.length > 0 && (provider === 'bailian' || provider === 'comfy')
  }), JSON.stringify({ catalog: Object.keys(bailianModalities), defaults: Object.keys(defaultsBlock) }))
  check('the compiled-in fallback head matches the shipped JSON head (kept in sync)', PREFERRED_MODELS.video[0] === videoEntry.models?.[0], `${PREFERRED_MODELS.video[0]} vs ${videoEntry.models?.[0]}`)
  check('loadPreferredProviders reflects the JSON defaults provider', loadedProviders.video === videoEntry.provider, `${loadedProviders.video} vs ${videoEntry.provider}`)
  check('preferredProviderFor returns the curated provider per modality', preferredProviderFor('video') === 'bailian' && preferredProviderFor('image') === 'bailian', preferredProviderFor('video'))
  check('the compiled-in provider fallback matches the shipped JSON provider (kept in sync)', PREFERRED_PROVIDERS.video === videoEntry.provider, `${PREFERRED_PROVIDERS.video} vs ${videoEntry.provider}`)
  check('the compiled-in text fallback head matches the shipped JSON text catalog head (kept in sync)', PREFERRED_MODELS.text[0] === bailianModalities['text']?.models?.[0], `${PREFERRED_MODELS.text[0]} vs ${bailianModalities['text']?.models?.[0]}`)
  check('preferredModelFor text returns the config-driven default LLM (catalog head)', preferredModelFor('text') === bailianModalities['text']?.models?.[0], preferredModelFor('text'))

  h.reset()
  const fr = seedFilm(h, '!rt', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  h.executor.failed = true
  const turn = await h.agent.submit(msg('we have configured the video generation model. You can retry now.', '!rt'))
  check('a retry intent against a failed plan dispatches retry-plan', turn.decision.action === 'retry-plan', JSON.stringify(turn.decision))
  check('the executor retry was invoked for the film', h.executor.retries.includes(fr), JSON.stringify(h.executor.retries))
  h.executor.failed = false
  const chatter = await h.agent.submit(msg('what is the story about?', '!rt'))
  check('without a failed plan the same text is NOT a retry', chatter.decision.action !== 'retry-plan', JSON.stringify(chatter.decision))
  // A retry intent with NO resumable record must answer honestly, never sit in
  // silence (the host otherwise talks to air when the record was destroyed).
  h.notifier.posts.length = 0
  h.llm.belief = JSON.stringify({ kind: 'chatter' })
  const miss = await h.agent.submit(msg('please resume the workflow from the step that failed just now.', '!rt'))
  check('a retry intent with NO failed plan answers honestly instead of silence', miss.decision.action === 'silent' && h.notifier.posts.some((p): boolean => p.includes('There is no failed or paused plan to resume')), JSON.stringify({ d: miss.decision, posts: h.notifier.posts }))
  check('the honest retry-miss reply never dispatches a retry', h.executor.retries.length === 1, JSON.stringify(h.executor.retries))
}

async function checkpointReview(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a node completing at a DECLARED checkpoint opens a review —\n')
  h.reset()
  const fc1 = seedFilm(h, '!c1', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const checkpointsBefore = agentMetrics.checkpoints
  const turn = await h.agent.submit(graphEv({ type: 'node-complete', nodeId: '3', title: 'Storyboard' }, '!c1', fc1))
  const card = h.store.load('!c1', fc1)
  check('a declared checkpoint opens a review ASK', turn.decision.action === 'checkpoint-review', JSON.stringify(turn.decision))
  check('the card moves to review with the checkpoint pending', card?.status === 'review' && card?.pendingReview === 'storyboard', JSON.stringify({ s: card?.status, p: card?.pendingReview }))
  check('the checkpoint question was posted', h.notifier.posts.some((p): boolean => p.includes('Shall I render the clips')), JSON.stringify(h.notifier.posts))
  check('checkpoint telemetry bumped', agentMetrics.checkpoints === checkpointsBefore + 1)
  check('the HSM view is EXECUTING/review', turn.agent.phase === 'executing' && turn.agent.subphase === 'review', JSON.stringify(turn.agent))
  // Approving a LIVE mid-run checkpoint transitions the card OUT of review back
  // to EXECUTING (the run is still live — its eventual run-success finishes it).
  h.llm.belief = JSON.stringify({ kind: 'approve' })
  const resumeTurn = await h.agent.submit(msg('looks good, keep going', '!c1'))
  check('approving a live mid-run checkpoint resumes the card to executing', resumeTurn.decision.action === 'review-resume' && h.store.load('!c1', fc1)?.status === 'executing' && h.store.load('!c1', fc1)?.pendingReview === '', JSON.stringify({ d: resumeTurn.decision, s: h.store.load('!c1', fc1)?.status }))
  check('the resume line was posted', h.notifier.posts.some((p): boolean => p.includes('Checkpoint approved')), JSON.stringify(h.notifier.posts))
  // With the card back to executing, the run's success now finishes the film.
  const finishTurn = await h.agent.submit(graphEv({ type: 'run-success' }, '!c1', fc1))
  check('the resumed run finishing moves the card to done', finishTurn.decision.action === 'finish' && h.store.load('!c1', fc1)?.status === 'done', JSON.stringify(finishTurn.decision))
  // An UNDECLARED node completion is ordinary progress (no review).
  const fc2 = seedFilm(h, '!c2', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  const progTurn = await h.agent.submit(graphEv({ type: 'node-complete', nodeId: '2', title: 'Script' }, '!c2', fc2))
  check('an undeclared node completion is ordinary progress', progTurn.decision.action === 'progress' && h.store.load('!c2', fc2)?.status === 'executing', JSON.stringify(progTurn.decision))
}

async function replanBounded(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a run-error triggers a BOUNDED autonomous replan —\n')
  h.reset()
  const fr1 = seedFilm(h, '!r1', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing', replanCount: 0 })
  const replansBefore = agentMetrics.replans
  const turn = await h.agent.submit(graphEv({ type: 'run-error', message: 'the render farm timed out' }, '!r1', fr1))
  const card = h.store.load('!r1', fr1)
  check('a first run-error reopens the card to THINKING (clarifying)', turn.decision.action === 'run-error' && card?.status === 'clarifying', JSON.stringify({ d: turn.decision, s: card?.status }))
  check('the replan counter incremented', card?.replanCount === 1, String(card?.replanCount))
  check('replan telemetry bumped', agentMetrics.replans === replansBefore + 1)
  check('the reopened HSM view is THINKING', turn.agent.phase === 'thinking', JSON.stringify(turn.agent))
  // Once the cap is exhausted the agent escalates instead of looping forever.
  const fr2 = seedFilm(h, '!r2', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing', replanCount: MAX_AGENT_REPLANS })
  const exhausted = await h.agent.submit(graphEv({ type: 'run-error', message: 'still failing' }, '!r2', fr2))
  check('a run-error at the replan cap escalates (no reopen)', exhausted.decision.action === 'replan-exhausted' && h.store.load('!r2', fr2)?.status === 'review', JSON.stringify({ d: exhausted.decision, s: h.store.load('!r2', fr2)?.status }))
}

async function silenceLadder(h: Harness): Promise<void> {
  process.stdout.write('\n— flow: the silence nudge ladder -> a forced step-mode commit —\n')
  h.reset()
  const seeded: BeliefCard = { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'clarifying', pendingAsk: 'style', pendingKind: 'axis', pendingOptions: ['noir', 'anime'], lastNudgeAt: h.clock() - ASK_NUDGE_MS - 1, lastScore: 0.8 }
  const f10 = seedFilm(h, '!s10', seeded)
  const nudgesBefore = agentMetrics.nudges
  const nudgeTurn = await h.agent.submit(timerEv('!s10'))
  check('the first stalled silence earns one nudge', nudgeTurn.decision.action === 'nudge' && h.store.load('!s10', f10)?.nudges === 1, JSON.stringify(nudgeTurn.decision))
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
  check('the forced card is executing', h.store.load('!s10', f10)?.status === 'executing')
}

async function stopResume(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): host /stop parks a film, /resume restores it —\n')
  h.reset()
  const f = seedFilm(h, '!stop1', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  check('a seeded executing film is live', h.agent.hasLiveFilm('!stop1') === true && h.agent.filmStatus('!stop1', f) === 'executing')
  const stopped = await h.agent.stopFilm('!stop1', f, HOST)
  check('stopFilm parks a live film', stopped === true && h.store.load('!stop1', f)?.status === 'stopped', JSON.stringify(h.store.load('!stop1', f)?.status))
  check('stopFilm paused the plan executor', h.executor.pauses.includes(f), JSON.stringify(h.executor.pauses))
  check('a stopped film is no longer live', h.agent.hasLiveFilm('!stop1') === false)
  check('stopping an already-stopped film is a no-op', await h.agent.stopFilm('!stop1', f, HOST) === false)
  const resumed = await h.agent.resumeFilm('!stop1', f, HOST)
  check('resumeFilm restores the prior status', resumed === true && h.store.load('!stop1', f)?.status === 'executing', JSON.stringify(h.store.load('!stop1', f)?.status))
  check('resumeFilm un-paused the plan executor', h.executor.unpauses.includes(f), JSON.stringify(h.executor.unpauses))
  check('a resumed film is live again', h.agent.hasLiveFilm('!stop1') === true)
  check('an unknown film cannot be stopped', await h.agent.stopFilm('!stop1', 'f-nope', HOST) === false)
}

async function parkMint(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a fresh goal PARKS the running film + MINTS a new one —\n')
  h.reset()
  // Film A is already executing in the room (its run keeps streaming graph events).
  const fA = seedFilm(h, '!park', { ...instantiateCard(h.movie, 'the first film', h.clock()), status: 'executing' })
  // A fresh, unrelated movie goal arrives while A is mid-run.
  h.llm.belief = JSON.stringify({ kind: 'goal', family: 'movie', axisUpdates: {}, freeText: { story: 'a second, unrelated film' }, constraints: [], customOptions: {} })
  h.llm.draft = JSON.stringify({ outlines: ['arrive -> search -> depart'] })
  const turn = await h.agent.submit(msg('now make another short film about a desert road trip', '!park'))
  const slate = h.films.listFilms('!park')
  const fB = h.films.activeFilm('!park')
  check('the fresh goal takes the park-mint path', turn.decision.action === 'park-mint', JSON.stringify(turn.decision))
  check('the room now holds two films', slate.length === 2, String(slate.length))
  check('the newly minted film B is now the active film', fB !== null && fB !== fA, JSON.stringify(fB))
  check('the parked film A KEEPS its executing status', h.store.load('!park', fA)?.status === 'executing', JSON.stringify(h.store.load('!park', fA)?.status))
  check('film B is a distinct newborn movie card', fB !== null && h.store.load('!park', fB)?.schemaId === 'movie', JSON.stringify(fB === null ? null : h.store.load('!park', fB)?.schemaId))
  // A graph event addressed to the PARKED film A still binds to A (its run lives on).
  const okTurn = await h.agent.submit(graphEv({ type: 'run-success' }, '!park', fA))
  check('a run-success still reaches the parked film A', okTurn.decision.action === 'finish' && h.store.load('!park', fA)?.status === 'done', JSON.stringify(h.store.load('!park', fA)?.status))
  check('finishing A leaves the active film B untouched', fB !== null && h.store.load('!park', fB)?.status !== 'done', JSON.stringify(fB === null ? null : h.store.load('!park', fB)?.status))
}

async function reviseRouting(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): a revise verdict regenerates ONE item in place (no park/mint) —\n')
  h.reset()
  // A film is already executing with committed Frames/Clips cards behind it.
  const fA = seedFilm(h, '!revise', { ...instantiateCard(h.movie, 'a finished film', h.clock()), status: 'executing' })
  // POSITIVE: the regen seam is available, so "change frame 2" routes to a
  // host-gated one-shot `regen` plan step instead of parking + minting.
  h.executor.canRegen = true
  h.llm.belief = JSON.stringify({ kind: 'revise', reviseTarget: 'frame', reviseIndex: 2, reviseInstruction: 'make it dusk', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} })
  const turn = await h.agent.submit(msg('change the second storyboard image to dusk', '!revise'))
  check('the revise verdict takes the revise path', turn.decision.action === 'revise', JSON.stringify(turn.decision))
  check('canRegenerate was probed for the right item', h.executor.regenProbes.length === 1 && h.executor.regenProbes[0]?.roomId === '!revise' && h.executor.regenProbes[0]?.target === 'frame' && h.executor.regenProbes[0]?.index === 2, JSON.stringify(h.executor.regenProbes))
  check('exactly one host-gated plan was started', h.executor.starts.length === 1 && h.executor.starts[0]?.policy === 'ask', JSON.stringify(h.executor.starts.map((s): string => s.policy)))
  const step = h.executor.starts[0]?.blueprint.steps[0]
  check('the plan carries a single regen step', h.executor.starts[0]?.blueprint.steps.length === 1 && step?.kind === 'regen', JSON.stringify(h.executor.starts[0]?.blueprint.steps))
  const param = step?.param === undefined ? null : JSON.parse(step.param) as { target: string; index: number; instruction: string }
  check('the regen param addresses frame 2 with the instruction', param?.target === 'frame' && param?.index === 2 && param?.instruction === 'make it dusk', JSON.stringify(param))
  check('the plan targets the SAME bound film (no new film minted)', h.executor.starts[0]?.filmId === fA, JSON.stringify(h.executor.starts[0]?.filmId))
  check('the room still holds ONE film', h.films.listFilms('!revise').length === 1, String(h.films.listFilms('!revise').length))
  check('the bound film KEEPS its executing status (not parked)', h.store.load('!revise', fA)?.status === 'executing', JSON.stringify(h.store.load('!revise', fA)?.status))

  // NEGATIVE: without the regen seam the revise verdict must NOT start a regen
  // plan; it falls through to the normal belief path (degrade-safe).
  h.reset()
  seedFilm(h, '!revise2', { ...instantiateCard(h.movie, 'another film', h.clock()), status: 'executing' })
  h.executor.canRegen = false
  h.llm.belief = JSON.stringify({ kind: 'revise', reviseTarget: 'clip', reviseIndex: 1, reviseInstruction: 'trim it', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} })
  const fallThrough = await h.agent.submit(msg('change the first clip', '!revise2'))
  check('a revise verdict without the seam does NOT take the revise path', fallThrough.decision.action !== 'revise', JSON.stringify(fallThrough.decision))
  check('no regen plan was started without the seam', h.executor.starts.every((s): boolean => s.blueprint.steps.every((st): boolean => st.kind !== 'regen')), JSON.stringify(h.executor.starts.map((s): unknown => s.blueprint.steps)))
}

async function multiTurnDiscussion(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): quote a frame -> discuss across turns -> apply regenerates it once —\n')
  h.reset()
  // A film is already executing with committed Frames cards behind it.
  const fA = seedFilm(h, '!discuss', { ...instantiateCard(h.movie, 'a finished film', h.clock()), status: 'executing' })
  // The quoted frame event resolves to frame #2; the regen seam is available.
  h.executor.anchors['$frame2'] = { index: 2, kind: 'frame', nodeId: 'storyboard', filmId: fA }
  h.executor.canRegen = true

  // TURN 1: quote frame #2 + a first note -> OPENS the discussion (no plan yet).
  h.llm.belief = JSON.stringify({ kind: 'discuss', reviseInstruction: 'make it dusk', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} })
  const t1 = await h.agent.submit(msg('about this frame', '!discuss', USER, { eventId: '$frame2', senderName: 'Bot', body: '[image]' }))
  let card = h.store.load('!discuss', fA)
  check('turn 1 takes the discuss path', t1.decision.action === 'discuss', JSON.stringify(t1.decision))
  check('the quote anchor was probed', h.executor.anchorProbes.length === 1 && h.executor.anchorProbes[0]?.eventId === '$frame2', JSON.stringify(h.executor.anchorProbes))
  check('turn 1 opened the discussion anchored to frame 2', card?.itemDiscussion?.target === 'frame' && card?.itemDiscussion?.index === 2 && card?.itemDiscussion?.anchorEventId === '$frame2', JSON.stringify(card?.itemDiscussion))
  check('turn 1 seeded the buffer with the first note', JSON.stringify(card?.itemDiscussion?.buffer) === JSON.stringify(['make it dusk']), JSON.stringify(card?.itemDiscussion?.buffer))
  check('turn 1 started NO plan', h.executor.starts.length === 0, String(h.executor.starts.length))
  check('turn 1 did NOT park the film (still executing, one film)', card?.status === 'executing' && h.films.listFilms('!discuss').length === 1, JSON.stringify(card?.status))

  // TURN 2: a further note (no new quote) ACCUMULATES into the open buffer.
  h.llm.belief = JSON.stringify({ kind: 'discuss', reviseInstruction: 'warm sky', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} })
  const t2 = await h.agent.submit(msg('and the sky warmer', '!discuss'))
  card = h.store.load('!discuss', fA)
  check('turn 2 stays on the discuss path', t2.decision.action === 'discuss', JSON.stringify(t2.decision))
  check('turn 2 appended to the buffer (both notes kept)', JSON.stringify(card?.itemDiscussion?.buffer) === JSON.stringify(['make it dusk', 'warm sky']), JSON.stringify(card?.itemDiscussion?.buffer))
  check('turn 2 started NO plan', h.executor.starts.length === 0, String(h.executor.starts.length))

  // TURN 3: apply -> distill -> ONE host-gated regen plan on the SAME film/index.
  h.llm.belief = JSON.stringify({ kind: 'apply', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} })
  h.llm.distill = 'dusk with a warm sky'
  const t3 = await h.agent.submit(msg('apply it', '!discuss'))
  card = h.store.load('!discuss', fA)
  check('turn 3 takes the apply-regen path', t3.decision.action === 'apply-regen', JSON.stringify(t3.decision))
  check('a distill-revision LLM turn ran over the buffer', h.llm.calls.some((c): boolean => c.label === 'distill-revision'), JSON.stringify(h.llm.calls.map((c): string => c.label)))
  check('exactly ONE host-gated plan was started', h.executor.starts.length === 1 && h.executor.starts[0]?.policy === 'ask', JSON.stringify(h.executor.starts.map((s): string => s.policy)))
  const step = h.executor.starts[0]?.blueprint.steps[0]
  const param = step?.param === undefined ? null : JSON.parse(step.param) as { target: string; index: number; instruction: string }
  check('the plan is a single regen step on frame 2 with the DISTILLED brief', h.executor.starts[0]?.blueprint.steps.length === 1 && step?.kind === 'regen' && param?.target === 'frame' && param?.index === 2 && param?.instruction === 'dusk with a warm sky', JSON.stringify(param))
  check('the regen targets the SAME bound film (no new film minted)', h.executor.starts[0]?.filmId === fA, JSON.stringify(h.executor.starts[0]?.filmId))
  check('apply cleared the discussion buffer', card?.itemDiscussion === undefined, JSON.stringify(card?.itemDiscussion))
  check('the room still holds ONE film (not parked)', h.films.listFilms('!discuss').length === 1, String(h.films.listFilms('!discuss').length))

  // DEGRADE A: an unresolvable quote anchor does NOT open a discussion / fire.
  h.reset()
  seedFilm(h, '!discuss-bad', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  h.executor.canRegen = true
  h.llm.belief = JSON.stringify({ kind: 'discuss', reviseInstruction: 'make it dusk', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} })
  const bad = await h.agent.submit(msg('about this', '!discuss-bad', USER, { eventId: '$unknown', senderName: 'Bot', body: '[image]' }))
  const badFilm = h.films.activeFilm('!discuss-bad')
  check('an unresolvable anchor does NOT take the discuss path', bad.decision.action !== 'discuss', JSON.stringify(bad.decision))
  check('an unresolvable anchor opened NO discussion', badFilm === null || h.store.load('!discuss-bad', badFilm)?.itemDiscussion === undefined, JSON.stringify(badFilm === null ? null : h.store.load('!discuss-bad', badFilm)?.itemDiscussion))
  check('an unresolvable anchor started NO regen plan', h.executor.starts.every((s): boolean => s.blueprint.steps.every((st): boolean => st.kind !== 'regen')), String(h.executor.starts.length))

  // DEGRADE B: apply with NO open discussion does NOT fire.
  h.reset()
  seedFilm(h, '!apply-noop', { ...instantiateCard(h.movie, 'a film', h.clock()), status: 'executing' })
  h.executor.canRegen = true
  h.llm.belief = JSON.stringify({ kind: 'apply', axisUpdates: {}, freeText: {}, constraints: [], customOptions: {} })
  const noop = await h.agent.submit(msg('apply it', '!apply-noop'))
  check('apply with no open discussion does NOT take the apply path', noop.decision.action !== 'apply-regen', JSON.stringify(noop.decision))
  check('apply with no open discussion started NO regen plan', h.executor.starts.every((s): boolean => s.blueprint.steps.every((st): boolean => st.kind !== 'regen')), String(h.executor.starts.length))
}

async function blackboardProjection(h: Harness): Promise<void> {
  process.stdout.write('\n— flow (NEW): the blackboard projects its owners + lifecycle survives —\n')
  h.reset()
  // Admit a movie card THROUGH the agent so save() projects the blackboard and
  // admit() appends a 'created' lifecycle marker.
  h.llm.belief = JSON.stringify({ kind: 'goal', family: 'movie', axisUpdates: {}, freeText: { story: 'a cartographer maps a vanishing island' }, constraints: ['no narration'], customOptions: {} })
  h.llm.draft = JSON.stringify({ outlines: ['arrive -> survey -> vanish'] })
  await h.agent.submit(msg('make a short film about a cartographer', '!bb'))
  const f = h.films.activeFilm('!bb')
  const card = f === null ? null : h.store.load('!bb', f)
  const bb = f === null ? null : h.blackboard.read('!bb', f)
  check('a card was admitted for the blackboard room', card !== null && f !== null)
  check('the blackboard snapshot was projected on save', bb !== null)
  // The projection EQUALS its owners (round-trip): intent mirrors the card.
  check('intent projects the card goal/family/status', bb?.intent?.goal === card?.goal && bb?.intent?.family === card?.schemaId && bb?.intent?.status === card?.status, JSON.stringify(bb?.intent))
  check('story projects the card freeText + constraints', bb?.story?.text === (card?.freeText['story'] ?? '').trim() && JSON.stringify(bb?.story?.constraints) === JSON.stringify(card?.constraints ?? []), JSON.stringify(bb?.story))
  check('a created lifecycle marker was appended', bb?.lifecycle.length === 1 && bb?.lifecycle[0]?.kind === 'created' && bb?.lifecycle[0]?.note === 'movie', JSON.stringify(bb?.lifecycle))
  // /stop re-projects intent.status and appends a 'stopped' marker; the prior
  // 'created' marker SURVIVES (the owned lifecycle is append-only).
  await h.agent.stopFilm('!bb', f!, HOST)
  const stoppedBb = h.blackboard.read('!bb', f!)
  check('stop re-projected intent.status to stopped', stoppedBb?.intent?.status === 'stopped', JSON.stringify(stoppedBb?.intent))
  check('the created marker survived + a stopped marker was appended', stoppedBb?.lifecycle.length === 2 && stoppedBb?.lifecycle[0]?.kind === 'created' && stoppedBb?.lifecycle[1]?.kind === 'stopped', JSON.stringify(stoppedBb?.lifecycle))
  check('the stopped marker remembers the prior status in its note', stoppedBb?.lifecycle[1]?.note === 'clarifying', JSON.stringify(stoppedBb?.lifecycle[1]))
  // /resume restores intent.status and appends a 'resumed' marker; ALL prior
  // markers survive.
  await h.agent.resumeFilm('!bb', f!, HOST)
  const resumedBb = h.blackboard.read('!bb', f!)
  check('resume restored the projected intent status', resumedBb?.intent?.status === 'clarifying', JSON.stringify(resumedBb?.intent))
  check('every lifecycle marker survives (created,stopped,resumed)', resumedBb?.lifecycle.length === 3 && resumedBb?.lifecycle.map((e): string => e.kind).join(',') === 'created,stopped,resumed', JSON.stringify(resumedBb?.lifecycle.map((e): string => e.kind)))
}

function restartResume(h: Harness, root: string): void {
  process.stdout.write('\n— flow: restart-resume through a fresh store —\n')
  const resumed: ClarifyStore = createClarifyStore(root)
  const resumedFilms: FilmStore = createFilmStore(root)
  const s3Film = resumedFilms.activeFilm('!s3')
  check('a fresh store re-reads the committed card', s3Film !== null && resumed.load('!s3', s3Film)?.status === 'executing', JSON.stringify(s3Film === null ? null : resumed.load('!s3', s3Film)?.status))
  const s9bFilm = resumedFilms.activeFilm('!s9b')
  check('a fresh store re-reads the done card', s9bFilm !== null && resumed.load('!s9b', s9bFilm)?.status === 'done')
  check('telemetry accumulated across the run', agentMetrics.messages > 0 && agentMetrics.cardsCreated > 0)
  void h
}

void run()
