/**
 * Conversation-controller verifier (Phase-9 P9-M4): OFFLINE and key-free.
 *
 * Drives the D2 ECA rule table two ways: (a) the PURE {@link evaluateController}
 * transition, asserted rule-by-rule with synthetic message/timer/graph events;
 * and (b) the async {@link ConversationController} orchestrator with a fake
 * notifier/executor/committer/classifier over a REAL file-backed memory, proving
 * effect dispatch (ASK posts one question, ACT commits + `startPlan(...,'auto')`,
 * gate answers DELEGATE to the executor) and dialogue persistence/restart-resume.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-controller.ts
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecMessage, MatrixUserId, WorkflowGraph } from '@dsh-movie/protocol'
import {
  ConversationController,
  askText,
  evaluateController,
  graphEventFromExec,
  menuQuestion,
  HEARTBEAT_MS,
  IDLE_NUDGE_MS,
  REPROMPT_MS,
  type ControllerCommitter,
  type ControllerEvent,
  type ControllerExecutor,
  type ControllerLogger,
  type ControllerNotifier,
  type GraphEvent,
  type TurnClassification,
  type TurnClassifier,
} from '../plugins/dsh-movie-gateway/src/movie-executor/conversation-controller.ts'
import type { PlanBlueprint } from '../plugins/dsh-movie-gateway/src/movie-executor/plan-executor.ts'
import {
  createWorkspaceMemory,
  type ActPolicy,
  type DialogueState,
  type PlanGateState,
  type WorkspaceMemory,
} from '../plugins/dsh-movie-gateway/src/movie-executor/workspace-memory.ts'
import { TEMPLATES, type SlotSpec } from '../plugins/dsh-movie-gateway/src/movie-executor/template.ts'
import { createBotVoice } from '../plugins/dsh-movie-gateway/src/movie-executor/bot-voice.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

const HOST: MatrixUserId = '@host:localhost'
const USER: MatrixUserId = '@alice:localhost'
const ROOM = '!verify-controller:localhost'
const NOW = 1_700_000_000_000

/** Build a dialogue state with zeroed defaults, overridden by `partial`. */
function dlg(partial: Partial<DialogueState> = {}): DialogueState {
  return {
    phase: 'idle',
    templateId: '',
    slotValuation: {},
    missingSlots: [],
    openQuestion: '',
    openQuestionSlot: '',
    pendingCheckpoint: '',
    lastProgressAt: 0,
    lastNudgeAt: 0,
    updatedAt: 0,
    ...partial,
  }
}

/** A message event with a fixed body/utterance. */
function msg(body: string, senderId: MatrixUserId = USER): ControllerEvent {
  return { kind: 'message', roomId: ROOM, senderId, body, utterance: body }
}

/** A graph event for a room. */
function graph(event: GraphEvent): ControllerEvent {
  return { kind: 'graph', roomId: ROOM, event }
}

/** A timer event for a room. */
function timer(): ControllerEvent {
  return { kind: 'timer', roomId: ROOM }
}

/* --- Fakes ---------------------------------------------------------------- */

class FakeNotifier implements ControllerNotifier {
  readonly posts: string[] = []
  async postText(_roomId: string, body: string): Promise<void> {
    this.posts.push(body)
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

const logger: ControllerLogger = { info: (): void => {}, warn: (): void => {} }

/* --- Pure ECA rule table -------------------------------------------------- */

function pureRules(): void {
  process.stdout.write('— ECA rule 2: chatter -> SILENT, question -> ANSWER —\n')
  const chatter = evaluateController({ event: msg('lol ok'), dialogue: dlg(), gate: null, classification: { kind: 'chatter' }, now: NOW })
  check('chatter is silent', chatter.decision.action === 'silent', JSON.stringify(chatter.decision))
  const question = evaluateController({ event: msg('how many shots?'), dialogue: dlg(), gate: null, classification: { kind: 'question', reply: 'Six by default.' }, now: NOW })
  check('a factual question is answered', question.decision.action === 'answer' && question.decision.reply === 'Six by default.', JSON.stringify(question.decision))

  process.stdout.write('\n— ECA rule 3/4: intent -> select, missing required slot -> ASK one —\n')
  const partial = evaluateController({ event: msg('make a birthday card'), dialogue: dlg(), gate: null, classification: { kind: 'intent', intent: 'birthday card', slotValues: { message: 'Happy birthday!' } }, now: NOW })
  check('an intent selects a template (phase=capturing)', partial.decision.action === 'ask' && partial.dialogue.phase === 'capturing' && partial.dialogue.templateId === 'birthday-greeting', JSON.stringify({ d: partial.decision, phase: partial.dialogue.phase, t: partial.dialogue.templateId }))
  check('a missing required slot ASKs exactly that slot', partial.decision.action === 'ask' && partial.decision.reason === 'slot' && partial.decision.slot === 'theme', JSON.stringify(partial.decision))
  check('the ASK records the open question + slot', partial.dialogue.openQuestion !== '' && partial.dialogue.openQuestionSlot === 'theme' && partial.dialogue.missingSlots.join(',') === 'theme')

  process.stdout.write('\n— ECA rule 3 (no fit): intent -> the numbered menu —\n')
  const nofit = evaluateController({ event: msg('what is the weather'), dialogue: dlg(), gate: null, classification: { kind: 'intent', intent: 'what is the weather today' }, now: NOW })
  check('an intent no template fits offers the menu', nofit.decision.action === 'ask' && nofit.decision.reason === 'menu' && nofit.dialogue.phase === 'selecting', JSON.stringify(nofit.decision))

  process.stdout.write('\n— ECA rule 5: all required slots -> ACT —\n')
  const ready = evaluateController({ event: msg('a dragon card'), dialogue: dlg(), gate: null, classification: { kind: 'intent', intent: 'birthday card', slotValues: { message: 'Happy birthday!', theme: 'a dragon' } }, now: NOW })
  check('all required slots filled -> ACT', ready.decision.action === 'act' && ready.decision.templateId === 'birthday-greeting', JSON.stringify(ready.decision))
  check('ACT moves the phase to running + records progress', ready.dialogue.phase === 'running' && ready.dialogue.lastProgressAt === NOW && ready.dialogue.missingSlots.length === 0)

  process.stdout.write('\n— ECA rule 4/5: a free-text answer fills the open slot —\n')
  const capturing = dlg({ phase: 'capturing', templateId: 'birthday-greeting', slotValuation: { message: 'Happy birthday!' }, openQuestion: 'theme?', openQuestionSlot: 'theme' })
  const answered = evaluateController({ event: msg('a dragon'), dialogue: capturing, gate: null, classification: { kind: 'answer', slotValues: { theme: 'a dragon' } }, now: NOW })
  check('answering the open slot completes the template -> ACT', answered.decision.action === 'act' && answered.dialogue.phase === 'running', JSON.stringify(answered.decision))

  process.stdout.write('\n— ECA rule 1: pending answer + message -> answerQuestion (not a new intent) —\n')
  const gated = evaluateController({ event: msg('make me a whole new movie'), dialogue: dlg({ phase: 'running', templateId: 'short-drama' }), gate: 'awaiting-answer', classification: { kind: 'intent', intent: 'a new movie' }, now: NOW })
  check('a message during awaiting-answer delegates to answerQuestion', gated.decision.action === 'answer-question' && gated.decision.body === 'make me a whole new movie', JSON.stringify(gated.decision))

  process.stdout.write('\n— ECA rule 1a: host gate + approve/reject -> gate decision —\n')
  const approve = evaluateController({ event: msg('yes go'), dialogue: dlg({ phase: 'running' }), gate: 'awaiting-mode', classification: { kind: 'approve' }, now: NOW })
  check('approve at a host gate -> gate(approve)', approve.decision.action === 'gate' && approve.decision.approve === true, JSON.stringify(approve.decision))
  const veto = evaluateController({ event: msg('no cancel'), dialogue: dlg({ phase: 'running' }), gate: 'awaiting-step', classification: { kind: 'reject' }, now: NOW })
  check('reject at a host gate -> gate(veto)', veto.decision.action === 'gate' && veto.decision.approve === false, JSON.stringify(veto.decision))

  process.stdout.write('\n— ECA rule 6: node-complete at a declared checkpoint -> ASK review —\n')
  const running = dlg({ phase: 'running', templateId: 'birthday-greeting', lastProgressAt: NOW })
  const cardDone = evaluateController({ event: graph({ type: 'node-complete', nodeId: '2', title: 'Card' }), dialogue: running, gate: null, now: NOW })
  check('a checkpoint node completion ASKs review', cardDone.decision.action === 'ask' && cardDone.decision.reason === 'checkpoint' && cardDone.decision.checkpoint === 'card', JSON.stringify(cardDone.decision))
  check('the review moves the phase to review + records the checkpoint', cardDone.dialogue.phase === 'review' && cardDone.dialogue.pendingCheckpoint === 'card')
  const plainProgress = evaluateController({ event: graph({ type: 'node-complete', nodeId: '1', title: 'Greeting' }), dialogue: running, gate: null, now: NOW })
  check('a non-checkpoint node completion is silent progress', plainProgress.decision.action === 'silent' && plainProgress.dialogue.lastProgressAt === NOW, JSON.stringify(plainProgress.decision))

  process.stdout.write('\n— ECA rule 7: node-error -> recovery ASK —\n')
  const errored = evaluateController({ event: graph({ type: 'node-error', nodeId: '2', classType: 'ImageGenerator', message: 'model unavailable' }), dialogue: running, gate: null, now: NOW })
  check('a node error ASKs recovery', errored.decision.action === 'ask' && errored.decision.reason === 'recovery' && errored.decision.question.includes('try again'), JSON.stringify(errored.decision))

  process.stdout.write('\n— ECA: run-success asks the final checkpoint, then finishes —\n')
  const success = evaluateController({ event: graph({ type: 'run-success' }), dialogue: running, gate: null, now: NOW })
  check('run-success with no open review asks the final checkpoint', success.decision.action === 'ask' && success.decision.reason === 'checkpoint' && success.decision.checkpoint === 'card', JSON.stringify(success.decision))
  const alreadyReview = evaluateController({ event: graph({ type: 'run-success' }), dialogue: dlg({ phase: 'review', templateId: 'birthday-greeting', pendingCheckpoint: 'card' }), gate: null, now: NOW })
  check('run-success while a review is open stays silent (no double-ask)', alreadyReview.decision.action === 'silent', JSON.stringify(alreadyReview.decision))

  process.stdout.write('\n— ECA: checkpoint review approve/reject —\n')
  const review = dlg({ phase: 'review', templateId: 'birthday-greeting', pendingCheckpoint: 'card', openQuestion: 'looks good?' })
  const approved = evaluateController({ event: msg('looks great'), dialogue: review, gate: null, classification: { kind: 'approve' }, now: NOW })
  check('approving a checkpoint finishes (phase=done)', approved.decision.action === 'say' && approved.decision.reason === 'finish' && approved.dialogue.phase === 'done', JSON.stringify(approved.decision))
  const rejected = evaluateController({ event: msg('make it blue'), dialogue: review, gate: null, classification: { kind: 'reject' }, now: NOW })
  check('rejecting a checkpoint re-opens capturing with a change ASK', rejected.decision.action === 'ask' && rejected.decision.reason === 'recovery' && rejected.dialogue.phase === 'capturing' && rejected.dialogue.pendingCheckpoint === '', JSON.stringify(rejected.decision))

  process.stdout.write('\n— ECA rules 9/10/11: timer heartbeat / re-prompt / idle nudge —\n')
  const heartbeat = evaluateController({ event: timer(), dialogue: dlg({ phase: 'running', templateId: 'short-drama', lastProgressAt: NOW - HEARTBEAT_MS - 1, lastNudgeAt: NOW - HEARTBEAT_MS - 1 }), gate: null, now: NOW })
  check('a quiet run earns one heartbeat', heartbeat.decision.action === 'say' && heartbeat.decision.reason === 'report' && heartbeat.dialogue.lastNudgeAt === NOW, JSON.stringify(heartbeat.decision))
  const reprompt = evaluateController({ event: timer(), dialogue: dlg({ phase: 'capturing', templateId: 'birthday-greeting', openQuestion: 'theme?', updatedAt: NOW - REPROMPT_MS - 1, lastNudgeAt: NOW - REPROMPT_MS - 1 }), gate: null, now: NOW })
  check('a stale open question earns a re-prompt', reprompt.decision.action === 'say' && reprompt.decision.reason === 'reprompt', JSON.stringify(reprompt.decision))
  const nudge = evaluateController({ event: timer(), dialogue: dlg({ phase: 'capturing', templateId: 'birthday-greeting', lastNudgeAt: NOW - IDLE_NUDGE_MS - 1, updatedAt: NOW }), gate: null, now: NOW })
  check('a stalled room earns an idle nudge', nudge.decision.action === 'say' && nudge.decision.reason === 'nudge', JSON.stringify(nudge.decision))
  const idleSilent = evaluateController({ event: timer(), dialogue: dlg({ phase: 'idle' }), gate: null, now: NOW })
  check('an idle room earns no timer narration', idleSilent.decision.action === 'silent', JSON.stringify(idleSilent.decision))
}

/* --- Pure helpers --------------------------------------------------------- */

function helperChecks(): void {
  process.stdout.write('\n— askText / menuQuestion formatting (mobile, numbered) —\n')
  const choice: SlotSpec = { name: 'style', label: 'art style', kind: 'choice', required: true, options: ['warm', 'watercolor', 'cartoon'] }
  const choiceText = askText(choice)
  check('a choice-slot ASK lists numbered options', choiceText.includes('1. warm') && choiceText.includes('2. watercolor') && choiceText.includes('3. cartoon'), choiceText.replace(/\n/g, ' | '))
  const textSlot: SlotSpec = { name: 'story', label: 'story idea', kind: 'text', required: true }
  check('a text-slot ASK is a single plain question', askText(textSlot) === 'What story idea would you like?', askText(textSlot))
  const menu = menuQuestion(TEMPLATES)
  check('the menu lists every template numbered', menu.includes('1. Photo Slideshow') && menu.includes('2. Birthday Card') && menu.includes('3. Short Drama'), menu.replace(/\n/g, ' | '))

  process.stdout.write('\n— graphEventFromExec: exec frame -> graph event —\n')
  const executed: ExecMessage = { type: 'executed', data: { prompt_id: 'p1', node: '3', output: { artifact: 'artifacts/x.png' } } }
  const ev1 = graphEventFromExec(executed)
  check('executed -> node-complete (nodeId + output)', ev1 !== null && ev1.type === 'node-complete' && ev1.nodeId === '3' && ev1.output !== undefined, JSON.stringify(ev1))
  const err: ExecMessage = { type: 'execution_error', data: { prompt_id: 'p1', node_id: '2', node_type: 'ImageGenerator', exception_type: 'E', exception_message: 'boom', executed: [], current_inputs: {}, current_outputs: {} } }
  const ev2 = graphEventFromExec(err)
  check('execution_error -> node-error (nodeId + classType + message)', ev2 !== null && ev2.type === 'node-error' && ev2.nodeId === '2' && ev2.classType === 'ImageGenerator' && ev2.message === 'boom', JSON.stringify(ev2))
  const ok: ExecMessage = { type: 'execution_success', data: { prompt_id: 'p1' } }
  check('execution_success -> run-success', graphEventFromExec(ok)?.type === 'run-success')
  const interrupted: ExecMessage = { type: 'execution_interrupted', data: { prompt_id: 'p1', node_id: '2', node_type: 'VideoGenerator' } }
  check('execution_interrupted -> run-error', graphEventFromExec(interrupted)?.type === 'run-error')
  const progress: ExecMessage = { type: 'progress', data: { prompt_id: 'p1', node: '2', value: 50, max: 100 } }
  check('progress -> progress', graphEventFromExec(progress)?.type === 'progress')
  const status: ExecMessage = { type: 'status', data: { status: { exec_info: { queue_remaining: 0 } } } }
  check('an unrelated frame maps to null', graphEventFromExec(status) === null)
}

/* --- Async orchestration + effects + persistence -------------------------- */

async function orchestration(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-controller-verify-'))
  try {
    const memory: WorkspaceMemory = createWorkspaceMemory(root)
    const notifier = new FakeNotifier()
    const executor = new FakeExecutor()
    const committer = new FakeCommitter()
    let classification: TurnClassification = { kind: 'chatter' }
    const classify: TurnClassifier = async (): Promise<TurnClassification> => classification
    const controller = new ConversationController({
      memory,
      notifier,
      executor,
      committer,
      classify,
      roomHost: async (): Promise<MatrixUserId | null> => HOST,
      logger,
      now: (): number => NOW,
    })

    process.stdout.write('\n— orchestration: ACT commits the graph + startPlan(auto) —\n')
    classification = { kind: 'intent', intent: 'birthday card', slotValues: { message: 'Happy birthday!', theme: 'a dragon' } }
    const actTurn = await controller.handleEvent(msg('make a dragon birthday card'))
    check('handleEvent returns the ACT decision', actTurn.decision.action === 'act', JSON.stringify(actTurn.decision))
    const firstCommit = committer.commits[0]
    check('ACT committed a template graph to HEAD', committer.commits.length === 1 && firstCommit !== undefined && firstCommit.graph.nodes.length > 0 && firstCommit.message.includes('birthday-greeting'), JSON.stringify(committer.commits.map((c): string => c.message)))
    const firstStart = executor.starts[0]
    check("ACT started the plan under the default 'auto' policy", executor.starts.length === 1 && firstStart !== undefined && firstStart.policy === 'auto' && firstStart.author === USER, JSON.stringify(executor.starts.map((s): string => `${s.policy}/${s.author}`)))
    check('ACT superseded any prior plan before committing', executor.supersedes.length === 1, JSON.stringify(executor.supersedes))
    check('ACT narrated the blueprint goal to the room', notifier.posts.some((post): boolean => post.includes('Birthday Card')), JSON.stringify(notifier.posts))
    check('the dialogue phase is persisted as running', memory.readDialogue(ROOM).phase === 'running' && memory.readDialogue(ROOM).templateId === 'birthday-greeting', JSON.stringify(memory.readDialogue(ROOM)))

    process.stdout.write('\n— orchestration: a missing slot ASKs exactly one question —\n')
    notifier.posts.length = 0
    memory.clearDialogue(ROOM)
    classification = { kind: 'intent', intent: 'birthday card', slotValues: { message: 'Hi' } }
    await controller.handleEvent(msg('make a birthday card'))
    check('exactly one question is posted for the missing slot', notifier.posts.length === 1 && notifier.posts[0]?.includes('theme') === true, JSON.stringify(notifier.posts))
    check('no plan is started while a slot is missing', executor.starts.length === 1, `starts ${executor.starts.length}`)
    check('the open question is recorded in memory', memory.getOpenQuestions(ROOM).length === 1 && memory.readDialogue(ROOM).openQuestionSlot === 'theme')

    process.stdout.write('\n— orchestration: pending answer delegates to answerQuestion —\n')
    notifier.posts.length = 0
    executor.gate = 'awaiting-answer'
    classification = { kind: 'intent', intent: 'a brand new movie' }
    const answerTurn = await controller.handleEvent(msg('six shots please'))
    check('the message routes to answerQuestion, not a new intent', answerTurn.decision.action === 'answer-question' && executor.answers.length === 1 && executor.answers[0]?.body === 'six shots please', JSON.stringify(executor.answers))
    check('no new plan was started for the delegated answer', executor.starts.length === 1, `starts ${executor.starts.length}`)
    executor.gate = null

    process.stdout.write('\n— orchestration: a host gate approve delegates to onGateDecision —\n')
    executor.gate = 'awaiting-mode'
    classification = { kind: 'approve' }
    await controller.handleEvent(msg('auto please'))
    check('approve at a host gate calls onGateDecision(approve)', executor.gateDecisions.length === 1 && executor.gateDecisions[0]?.decision.action === 'approve' && executor.gateDecisions[0]?.senderId === USER, JSON.stringify(executor.gateDecisions))
    executor.gate = null

    process.stdout.write('\n— orchestration: a checkpoint review ASK is posted —\n')
    notifier.posts.length = 0
    memory.clearDialogue(ROOM)
    memory.writeDialogue(ROOM, dlg({ phase: 'running', templateId: 'birthday-greeting', lastProgressAt: NOW }))
    await controller.handleEvent(graph({ type: 'node-complete', nodeId: '2', title: 'Card' }))
    check('the checkpoint review question is posted', notifier.posts.length === 1 && (notifier.posts[0] ?? '').includes('card'), JSON.stringify(notifier.posts))
    check('the review state persists (restart-resume)', memory.readDialogue(ROOM).phase === 'review' && memory.readDialogue(ROOM).pendingCheckpoint === 'card')

    process.stdout.write('\n— orchestration: restart-resume through a fresh controller —\n')
    const resumedMemory = createWorkspaceMemory(root)
    check('a fresh memory instance re-reads the review dialogue', resumedMemory.readDialogue(ROOM).phase === 'review' && resumedMemory.readDialogue(ROOM).templateId === 'birthday-greeting', JSON.stringify(resumedMemory.readDialogue(ROOM)))
    const classify2: TurnClassifier = async (): Promise<TurnClassification> => ({ kind: 'approve' })
    const controller2 = new ConversationController({ memory: resumedMemory, notifier, executor, committer, classify: classify2, roomHost: async (): Promise<MatrixUserId | null> => HOST, logger, now: (): number => NOW })
    const finishTurn = await controller2.handleEvent(msg('looks great'))
    check('approving after a restart finishes the dialogue', finishTurn.decision.action === 'say' && resumedMemory.readDialogue(ROOM).phase === 'done', JSON.stringify(finishTurn.decision))

    process.stdout.write('\n— orchestration: a commit failure does not start a plan —\n')
    memory.clearDialogue(ROOM)
    committer.committed = false
    notifier.posts.length = 0
    const startsBefore = executor.starts.length
    classification = { kind: 'intent', intent: 'birthday card', slotValues: { message: 'Hi', theme: 'a cat' } }
    await controller.handleEvent(msg('make a cat card'))
    check('a failed commit reports back and starts no plan', executor.starts.length === startsBefore && notifier.posts.some((post): boolean => post.includes('could not save')), JSON.stringify(notifier.posts))

    controller.dispose()
    controller2.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/* --- Phase-10 step 1: the bot voice renders posted lines into the room locale */

async function voiceChecks(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-controller-voice-'))
  try {
    const memory: WorkspaceMemory = createWorkspaceMemory(root)
    const notifier = new FakeNotifier()
    const executor = new FakeExecutor()
    const committer = new FakeCommitter()
    let renders = 0
    let failRender = false
    const voice = createBotVoice(async (languageName: string, canonical: string): Promise<string> => {
      renders += 1
      if (failRender) throw new Error('model down')
      return `«${languageName}» ${canonical}`
    })
    const classification: { current: TurnClassification } = { current: { kind: 'chatter' } }
    const controller = new ConversationController({
      memory,
      notifier,
      executor,
      committer,
      classify: async (): Promise<TurnClassification> => classification.current,
      voice,
      roomHost: async (): Promise<MatrixUserId | null> => HOST,
      logger,
      now: (): number => NOW,
    })

    process.stdout.write('\n— bot voice: the room locale renders every posted line —\n')
    memory.putState(ROOM, { locale: 'zh-TW' })
    classification.current = { kind: 'intent', intent: 'birthday card', slotValues: { message: 'Hi' } }
    await controller.handleEvent(msg('make a birthday card'))
    const renderedPost = notifier.posts[0] ?? ''
    check('a zh-TW room renders the ASK through the voice', renderedPost.startsWith('«Traditional Chinese»') && renderedPost.includes('theme'), JSON.stringify(notifier.posts))
    check('the renderer received the language name, not the locale id', renders === 1, `renders ${renders}`)

    process.stdout.write('\n— bot voice: rendered lines are cached per (locale, canonical) —\n')
    notifier.posts.length = 0
    memory.clearDialogue(ROOM)
    await controller.handleEvent(msg('make a birthday card again'))
    check('the identical question is served from cache', renders === 1 && (notifier.posts[0] ?? '').startsWith('«Traditional Chinese»'), `renders ${renders}`)

    process.stdout.write('\n— bot voice: a model failure posts the canonical line —\n')
    notifier.posts.length = 0
    memory.clearDialogue(ROOM)
    failRender = true
    classification.current = { kind: 'intent', intent: 'birthday card', slotValues: { theme: 'a cat' } }
    await controller.handleEvent(msg('make a birthday card'))
    check('a failing renderer falls back to canonical English', (notifier.posts[0] ?? '') === 'What should the card say?', JSON.stringify(notifier.posts))
    failRender = false

    process.stdout.write('\n— bot voice: English rooms skip the renderer entirely —\n')
    notifier.posts.length = 0
    memory.clearDialogue(ROOM)
    memory.putState(ROOM, { locale: 'en' })
    const before = renders
    await controller.handleEvent(msg('make a birthday card'))
    check('an en room posts canonical text with no render call', renders === before && (notifier.posts[0] ?? '') === 'What should the card say?', JSON.stringify(notifier.posts))

    process.stdout.write('\n— bot voice: the locale survives a restart —\n')
    memory.putState(ROOM, { locale: 'ja' })
    const resumed = createWorkspaceMemory(root)
    check('a fresh memory instance re-reads the room locale', resumed.getState(ROOM).locale === 'ja', JSON.stringify(resumed.getState(ROOM)))
    check('an unknown locale id renders as canonical', (await voice.render('xx-YY', 'hello')) === 'hello')

    controller.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function run(): Promise<void> {
  pureRules()
  helperChecks()
  await orchestration()
  await voiceChecks()
  process.stdout.write(failures === 0 ? '\nALL CONTROLLER CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

void run()
