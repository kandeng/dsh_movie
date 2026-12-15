/**
 * The conversation controller (Phase-9 D1, D2, D7, D10).
 *
 * A hidden-graph, template-first conversation for a NON-PROFESSIONAL user on a
 * phone. The controller is the EFSM that decides *when to say what*: it folds
 * three event sources — an inbound `message`, a gateway `timer` sweep, and a
 * `graph` (node/run lifecycle) event — against the room's TWO coupled states
 * (the persisted {@link DialogueState} + the plan-executor gate) and emits ONE
 * decision from a priority-ordered ECA rule table (D2).
 *
 * "LLM proposes, template state disposes": the model is demoted to a CLASSIFIER
 * + slot-extractor ({@link TurnClassifier}, wired to `llm-text.classifyTurn` at
 * P9-M5); the deterministic rule table — never the model — decides SILENT /
 * ANSWER / ASK / ACT. This is the guard against the misclassification disaster
 * (free synthesis from chatter): ACT fires only on a selected template with all
 * required slots filled.
 *
 * Two layers keep it testable and deadlock-free:
 *  - {@link evaluateController}: a PURE transition `delta(state, event) ->
 *    (decision, state')`. `scripts/verify-controller.ts` asserts every rule.
 *  - {@link ConversationController}: the async orchestrator — classify, evaluate,
 *    dispatch effects (ASK via the notifier, ACT via commit + `startPlan`, gate
 *    answers DELEGATED to the executor's OWN queue, D10), persist the dialogue.
 *
 * @module dsh-movie-gateway/movie-executor/conversation-controller
 */

import type { ExecMessage, MatrixUserId, WorkflowGraph } from '@dsh-movie/protocol'
import type { PlanBlueprint } from './plan-executor.ts'
import type { BotVoice } from './bot-voice.ts'
import type { ActPolicy, DialogueState, PlanGateState, WorkspaceMemory } from './workspace-memory.ts'
import {
  TEMPLATES,
  instantiate,
  resolveSlots,
  selectTemplate,
  slotQuestion,
  templateById,
  type SlotSpec,
  type Template,
} from './template.ts'

/** Character budget for the assembled memory context fed to the classifier. */
const MEMORY_ASSEMBLE_BUDGET = 4000

/** Post a "still working" heartbeat once a run has been quiet this long (D7). */
export const HEARTBEAT_MS = 90_000
/** Re-prompt an open question / checkpoint that has waited this long (D7). */
export const REPROMPT_MS = 60 * 60 * 1000
/** Nudge a stalled mid-conversation room after this much idle time (D7). */
export const IDLE_NUDGE_MS = 30 * 60 * 1000

/* -------------------------------------------------------------------------- */
/* Events (D1: message | timer | graph).                                       */
/* -------------------------------------------------------------------------- */

/**
 * A graph (node/run) lifecycle event, distilled from an {@link ExecMessage} by
 * {@link graphEventFromExec}. `node-complete`/`node-error` carry the prompt-graph
 * node id; the gateway (P9-M6) resolves the workflow-node `title` from HEAD so a
 * declared {@link Checkpoint} can be matched (the raw exec frame carries only the
 * id, never the title).
 */
export type GraphEvent =
  | { type: 'node-complete'; nodeId: string; title?: string; classType?: string; output?: Record<string, unknown> }
  | { type: 'node-error'; nodeId: string; classType?: string; message: string }
  | { type: 'progress'; nodeId: string }
  | { type: 'run-success' }
  | { type: 'run-error'; message: string }

/** One controller turn: an inbound message, a timer sweep, or a graph event. */
export type ControllerEvent =
  | { kind: 'message'; roomId: string; senderId: MatrixUserId; body: string; utterance: string }
  | { kind: 'timer'; roomId: string }
  | { kind: 'graph'; roomId: string; event: GraphEvent }

/* -------------------------------------------------------------------------- */
/* Classification seam (D2: the LLM only classifies + extracts slots).         */
/* -------------------------------------------------------------------------- */

/**
 * The message classes the classifier may return. `chatter` -> SILENT,
 * `question` -> ANSWER, `intent` -> select/capture, `answer` -> fill the open
 * slot, `approve`/`reject` -> resolve a pending checkpoint or host gate.
 */
export type TurnKind = 'chatter' | 'question' | 'intent' | 'answer' | 'approve' | 'reject'

/** The classifier's structured verdict for one utterance. */
export interface TurnClassification {
  /** The message class. */
  kind: TurnKind
  /** The distilled intent (for `intent`), used to select a template. */
  intent?: string
  /** Slot values extracted from the message (slot name -> value). */
  slotValues?: Record<string, unknown>
  /** A direct reply (for `question`). */
  reply?: string
}

/** The dialogue context handed to the classifier so it can extract slots. */
export interface ClassifyContext {
  /** The current dialogue state. */
  dialogue: DialogueState
  /** The selected template id (`''` when none). */
  templateId: string
  /** The bounded memory blob (`WorkspaceMemory.assemble`). */
  memoryContext: string
  /** Whether a host plan gate (mode/step) is awaiting a decision. */
  gateActive: boolean
  /** Whether a checkpoint review is awaiting the user's approval. */
  awaitingReview: boolean
  /**
   * The room's bot locale (Phase-10 step 1, client `Locale` id). When set, the
   * classifier must write any free `reply` in THAT language regardless of the
   * language the message itself is written in.
   */
  locale?: string
}

/** The injected classifier (real impl: `llm-text.classifyTurn`, P9-M5). */
export type TurnClassifier = (utterance: string, context: ClassifyContext) => Promise<TurnClassification>

/* -------------------------------------------------------------------------- */
/* Decisions (the ECA rule table's verdict).                                   */
/* -------------------------------------------------------------------------- */

/** Why an ASK was issued (lets the verifier distinguish the ASK rules). */
export type AskReason = 'slot' | 'checkpoint' | 'recovery' | 'menu'

/** Why a plain narration line was issued. */
export type SayReason = 'report' | 'reprompt' | 'nudge' | 'finish'

/** The single decision the rule table emits for one event. */
export type ControllerDecision =
  | { action: 'silent' }
  | { action: 'answer'; reply: string }
  | { action: 'ask'; reason: AskReason; question: string; slot: string; checkpoint: string }
  | { action: 'act'; templateId: string; values: Record<string, unknown> }
  | { action: 'answer-question'; body: string }
  | { action: 'gate'; approve: boolean }
  | { action: 'say'; reason: SayReason; text: string }

/** A pure transition result: the decision plus the next dialogue state. */
export interface ControllerTransition {
  /** The decision to dispatch. */
  decision: ControllerDecision
  /** The next persisted dialogue state. */
  dialogue: DialogueState
}

/** Everything {@link evaluateController} needs to make one decision. */
export interface EvaluateInput {
  /** The event being handled. */
  event: ControllerEvent
  /** The room's current dialogue state. */
  dialogue: DialogueState
  /** The plan-executor gate (from `pendingGate`). */
  gate: PlanGateState
  /** The classifier verdict (message events only). */
  classification?: TurnClassification
  /** The current wall-clock (epoch millis), injected for deterministic timers. */
  now: number
}

/* -------------------------------------------------------------------------- */
/* Pure helpers.                                                               */
/* -------------------------------------------------------------------------- */

/** The ASK text for a slot: its question plus numbered options for a choice. */
export function askText(slot: SlotSpec): string {
  const base = slotQuestion(slot)
  if (slot.kind === 'choice' && slot.options !== undefined) {
    const options = slot.options.filter((option): boolean => option !== '')
    if (options.length > 0) return `${base}\n${options.map((option, index): string => `${index + 1}. ${option}`).join('\n')}`
  }
  return base
}

/** The no-fit menu question: a numbered list of what the agent can make (D4). */
export function menuQuestion(catalog: readonly Template[] = TEMPLATES): string {
  const lines = catalog.map((template, index): string => `${index + 1}. ${template.displayName} — ${template.description}`)
  return ['Here is what I can make for you:', ...lines, 'Which would you like?'].join('\n')
}

/** Merge newly-extracted slot values over the accumulated valuation. */
function mergeSlots(dialogue: DialogueState, incoming: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  return incoming === undefined ? { ...dialogue.slotValuation } : { ...dialogue.slotValuation, ...incoming }
}

/**
 * Rule 3/4/5 core: with a template selected, resolve its slots against the
 * accumulated valuation. A missing required slot ASKs exactly ONE question
 * (D5); otherwise every required slot is filled, so ACT.
 */
function captureFrom(template: Template, dialogue: DialogueState, incoming: Readonly<Record<string, unknown>> | undefined, now: number): ControllerTransition {
  const valuation = mergeSlots(dialogue, incoming)
  const resolved = resolveSlots(template, { user: valuation })
  const base: DialogueState = { ...dialogue, phase: 'capturing', templateId: template.id, slotValuation: resolved.values, updatedAt: now }
  const firstMissing = resolved.missingRequired[0]
  if (firstMissing !== undefined) {
    const question = askText(firstMissing)
    return {
      decision: { action: 'ask', reason: 'slot', question, slot: firstMissing.name, checkpoint: '' },
      dialogue: { ...base, missingSlots: resolved.missingRequired.map((slot): string => slot.name), openQuestion: question, openQuestionSlot: firstMissing.name, lastNudgeAt: now },
    }
  }
  return {
    decision: { action: 'act', templateId: template.id, values: resolved.values },
    dialogue: { ...base, phase: 'running', missingSlots: [], openQuestion: '', openQuestionSlot: '', pendingCheckpoint: '', lastProgressAt: now, lastNudgeAt: now },
  }
}

/**
 * The ECA rule table (D2): a PURE, priority-ordered decision over the coupled
 * dialogue + gate state. Returns the FIRST matching rule's decision and the next
 * dialogue state. Rule order (message source): (1) a pending plan gate absorbs
 * the message; (1b) a checkpoint review absorbs approve/reject; (2) chatter ->
 * SILENT, factual question -> ANSWER; (3) new intent -> select a template (or
 * the no-fit menu); (4) a required-and-uninferable slot -> ASK one question;
 * (5) all required slots -> ACT. Graph source: (6) node-complete at a declared
 * checkpoint -> ASK review; (7) node-error -> recovery ASK; (8) progress ->
 * update `lastProgressAt`. Timer source: (9) heartbeat; (10) expiry re-prompt;
 * (11) idle nudge.
 * @param input - the event + coupled state + (message) classification.
 * @returns the decision and the next dialogue state.
 */
export function evaluateController(input: EvaluateInput): ControllerTransition {
  const { event, dialogue, gate, now } = input

  /* --- Source: MESSAGE --- */
  if (event.kind === 'message') {
    const classification = input.classification ?? { kind: 'chatter' }

    // Rule 1: a plan `ask` step awaits ANY member's answer — delegate, never
    // treat it as a new intent (the shipped deadlock-free separation, D10).
    if (gate === 'awaiting-answer') {
      return { decision: { action: 'answer-question', body: event.body }, dialogue }
    }
    // Rule 1a: a host mode/step gate absorbs an approve/reject; anything else
    // falls through to the normal rules (D6: host authority preserved).
    if (gate === 'awaiting-mode' || gate === 'awaiting-step') {
      if (classification.kind === 'approve') return { decision: { action: 'gate', approve: true }, dialogue }
      if (classification.kind === 'reject') return { decision: { action: 'gate', approve: false }, dialogue }
    }
    // Rule 1b: a checkpoint review absorbs an approve/reject.
    if (dialogue.phase === 'review' && dialogue.pendingCheckpoint !== '') {
      if (classification.kind === 'approve') {
        return {
          decision: { action: 'say', reason: 'finish', text: 'Great — I am wrapping that up for you.' },
          dialogue: { ...dialogue, phase: 'done', pendingCheckpoint: '', openQuestion: '', openQuestionSlot: '', lastNudgeAt: now, updatedAt: now },
        }
      }
      if (classification.kind === 'reject') {
        const question = 'No problem — what would you like me to change?'
        return {
          decision: { action: 'ask', reason: 'recovery', question, slot: '', checkpoint: '' },
          dialogue: { ...dialogue, phase: 'capturing', pendingCheckpoint: '', openQuestion: question, openQuestionSlot: '', lastNudgeAt: now, updatedAt: now },
        }
      }
    }

    // Rule 2: chatter -> SILENT; a factual question -> ANSWER.
    if (classification.kind === 'chatter') return { decision: { action: 'silent' }, dialogue }
    if (classification.kind === 'question') {
      return { decision: { action: 'answer', reply: classification.reply ?? '' }, dialogue }
    }

    // Rule 3: a new intent selects a template (or offers the no-fit menu, D4).
    if (classification.kind === 'intent') {
      const intent = classification.intent !== undefined && classification.intent !== '' ? classification.intent : event.body
      const template = selectTemplate(intent)
      if (template === null) {
        const question = menuQuestion()
        return {
          decision: { action: 'ask', reason: 'menu', question, slot: '', checkpoint: '' },
          dialogue: { ...dialogue, phase: 'selecting', openQuestion: question, openQuestionSlot: '', lastNudgeAt: now, updatedAt: now },
        }
      }
      return captureFrom(template, dialogue, classification.slotValues, now)
    }

    // Rule 4/5: a free-text answer fills the open slot of the selected template.
    if (classification.kind === 'answer') {
      const template = templateById(dialogue.templateId)
      if (template === undefined) return { decision: { action: 'silent' }, dialogue }
      return captureFrom(template, dialogue, classification.slotValues, now)
    }

    // approve/reject with no pending gate or review: nothing to resolve.
    return { decision: { action: 'silent' }, dialogue }
  }

  /* --- Source: GRAPH (the run lifecycle spine, D1) --- */
  if (event.kind === 'graph') {
    const graph = event.event

    // Rule 7: a node error -> a bounded recovery ASK (never a silent stall).
    if (graph.type === 'node-error') {
      const question = `Something went wrong while making "${graph.classType ?? graph.nodeId}" (${graph.message}). Would you like me to try again?`
      return {
        decision: { action: 'ask', reason: 'recovery', question, slot: '', checkpoint: '' },
        dialogue: { ...dialogue, phase: 'review', pendingCheckpoint: '', openQuestion: question, openQuestionSlot: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now },
      }
    }
    if (graph.type === 'run-error') {
      return {
        decision: { action: 'say', reason: 'report', text: `The run stopped: ${graph.message}. Ask me to try again when you are ready.` },
        dialogue: { ...dialogue, phase: 'capturing', pendingCheckpoint: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now },
      }
    }

    // Rule 6: a node completing at a DECLARED checkpoint -> ASK review (D5).
    if (graph.type === 'node-complete') {
      const template = templateById(dialogue.templateId)
      const checkpoint = template?.checkpoints.find((candidate): boolean => candidate.label === graph.title || candidate.label === graph.classType)
      if (checkpoint !== undefined) {
        return {
          decision: { action: 'ask', reason: 'checkpoint', question: checkpoint.question, slot: '', checkpoint: checkpoint.id },
          dialogue: { ...dialogue, phase: 'review', pendingCheckpoint: checkpoint.id, openQuestion: checkpoint.question, openQuestionSlot: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now },
        }
      }
      // Rule 8: ordinary progress -> just record the heartbeat clock.
      return { decision: { action: 'silent' }, dialogue: { ...dialogue, lastProgressAt: now, updatedAt: now } }
    }
    if (graph.type === 'progress') {
      return { decision: { action: 'silent' }, dialogue: { ...dialogue, lastProgressAt: now, updatedAt: now } }
    }

    // run-success: ask the final checkpoint review if one is declared and not
    // already open, else finish.
    if (dialogue.pendingCheckpoint !== '' || dialogue.phase === 'review') {
      return { decision: { action: 'silent' }, dialogue: { ...dialogue, lastProgressAt: now, updatedAt: now } }
    }
    const template = templateById(dialogue.templateId)
    const finalCheckpoint = template === undefined ? undefined : template.checkpoints[template.checkpoints.length - 1]
    if (finalCheckpoint !== undefined) {
      return {
        decision: { action: 'ask', reason: 'checkpoint', question: finalCheckpoint.question, slot: '', checkpoint: finalCheckpoint.id },
        dialogue: { ...dialogue, phase: 'review', pendingCheckpoint: finalCheckpoint.id, openQuestion: finalCheckpoint.question, openQuestionSlot: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now },
      }
    }
    return {
      decision: { action: 'say', reason: 'finish', text: 'All done — your work is posted above.' },
      dialogue: { ...dialogue, phase: 'done', pendingCheckpoint: '', openQuestion: '', openQuestionSlot: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now },
    }
  }

  /* --- Source: TIMER (proactive sweeps, D7) --- */
  // Rule 9: a run that has been quiet for a while earns one heartbeat line.
  if (dialogue.phase === 'running' && now - dialogue.lastProgressAt >= HEARTBEAT_MS && now - dialogue.lastNudgeAt >= HEARTBEAT_MS) {
    return {
      decision: { action: 'say', reason: 'report', text: 'Still working on it — I will let you know the moment there is something to show.' },
      dialogue: { ...dialogue, lastNudgeAt: now },
    }
  }
  // Rule 10: an open question / checkpoint nearing expiry earns a re-prompt.
  if ((dialogue.openQuestion !== '' || dialogue.pendingCheckpoint !== '') && now - dialogue.updatedAt >= REPROMPT_MS && now - dialogue.lastNudgeAt >= REPROMPT_MS) {
    const text = dialogue.pendingCheckpoint !== ''
      ? 'Whenever you are ready, tell me if the last result looks good or if you would like a change.'
      : 'Are you still there? I just need one more detail to keep going.'
    return { decision: { action: 'say', reason: 'reprompt', text }, dialogue: { ...dialogue, lastNudgeAt: now } }
  }
  // Rule 11: a stalled mid-conversation room earns one idle nudge.
  if (dialogue.phase !== 'idle' && dialogue.phase !== 'done' && dialogue.phase !== 'running' && now - dialogue.lastNudgeAt >= IDLE_NUDGE_MS) {
    return {
      decision: { action: 'say', reason: 'nudge', text: 'Just checking in — would you like to pick up where we left off?' },
      dialogue: { ...dialogue, lastNudgeAt: now },
    }
  }
  return { decision: { action: 'silent' }, dialogue }
}

/**
 * Distill one {@link ExecMessage} into a {@link GraphEvent} (or null when the
 * frame carries no controller-relevant lifecycle signal). The gateway's
 * `broadcastExec` fan-out calls this per frame and, for `node-complete`, resolves
 * the workflow-node `title` from HEAD before injecting the graph turn (P9-M6).
 * @param message - the exec lifecycle frame.
 * @returns the graph event, or null.
 */
export function graphEventFromExec(message: ExecMessage): GraphEvent | null {
  switch (message.type) {
    case 'executed':
      return { type: 'node-complete', nodeId: message.data.node, output: message.data.output }
    case 'progress':
      return { type: 'progress', nodeId: message.data.node }
    case 'execution_success':
      return { type: 'run-success' }
    case 'execution_error':
      return { type: 'node-error', nodeId: message.data.node_id, classType: message.data.node_type, message: message.data.exception_message }
    case 'execution_interrupted':
      return { type: 'run-error', message: 'the run was interrupted' }
    default:
      return null
  }
}

/* -------------------------------------------------------------------------- */
/* Effect seams (narrow interfaces the real services satisfy structurally).    */
/* -------------------------------------------------------------------------- */

/** The room-facing narration seam (`RoomNotifier` satisfies this). */
export interface ControllerNotifier {
  /** Post a plain narration line into the room. */
  postText(roomId: string, body: string): Promise<void>
}

/** The plan-executor seam ({@link import('./plan-executor.ts').PlanExecutor} satisfies this). */
export interface ControllerExecutor {
  /** The gate a room's live plan is suspended on (or null). */
  pendingGate(roomId: string): PlanGateState
  /** Persist + start a plan under a policy (its OWN queue; D10). */
  startPlan(roomId: string, author: MatrixUserId, blueprint: PlanBlueprint, policy: ActPolicy): Promise<void>
  /** Record a member's answer to an `ask` step and resume. */
  answerQuestion(roomId: string, senderId: MatrixUserId, body: string): Promise<void>
  /** Handle a host approve/veto gate decision. */
  onGateDecision(roomId: string, senderId: MatrixUserId, decision: { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean } | { action: 'veto' }): Promise<void>
  /** Cancel any live plan (a new act intent supersedes a pending gate). */
  supersede(roomId: string, reason: string): void
  /** Lazily expire a zombie gate on room activity. */
  sweepExpired(roomId: string): void
}

/** The graph-commit seam (the gateway wraps `putGraph` + `broadcastWatch`). */
export interface ControllerCommitter {
  /** Commit a built graph to the room HEAD; returns whether it committed. */
  commitGraph(roomId: string, author: MatrixUserId, graph: WorkflowGraph, message: string): Promise<{ committed: boolean; rev: number | undefined }>
}

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface ControllerLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The services the controller drives; injected once at gateway activation. */
export interface ConversationControllerDeps {
  /** Per-room session memory (dialogue + narration persistence). */
  memory: WorkspaceMemory
  /** The room-facing narration seam. */
  notifier: ControllerNotifier
  /** The plan-executor seam (ACT + gate delegation). */
  executor: ControllerExecutor
  /** The graph-commit seam (ACT commits the built template graph). */
  committer: ControllerCommitter
  /** The classifier (real impl: `llm-text.classifyTurn`, P9-M5). */
  classify: TurnClassifier
  /**
   * Optional bot voice (Phase-10 step 1): renders every posted line into the
   * room's locale via a prompt directive. Absent = post canonical English.
   */
  voice?: BotVoice
  /** Resolve the room's host mxid (ACT attribution for non-message turns). */
  roomHost(roomId: string): Promise<MatrixUserId | null>
  /** Diagnostics sink. */
  logger: ControllerLogger
  /** Clock override (deterministic timers in tests); defaults to `Date.now`. */
  now?(): number
}

/**
 * The conversation controller. One instance per gateway; it serializes turns per
 * room (D10) and persists every dialogue transition to `dialogue.json`.
 */
export class ConversationController {
  private readonly deps: ConversationControllerDeps
  private readonly queues = new Map<string, Promise<void>>()

  /**
   * @param deps - the injected services.
   */
  constructor(deps: ConversationControllerDeps) {
    this.deps = deps
  }

  /** The current wall-clock (honours the injected `now`). */
  private clock(): number {
    return this.deps.now !== undefined ? this.deps.now() : Date.now()
  }

  /**
   * Enqueue one turn behind the room's prior turn so concurrent events never
   * interleave (D10). Effect failures are logged, never rethrown, so a dead
   * homeserver cannot wedge the per-room queue.
   * @param event - the controller turn.
   * @returns the transition produced (or a silent no-op on failure).
   */
  submit(event: ControllerEvent): Promise<ControllerTransition> {
    const roomId = event.roomId
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    let transition: ControllerTransition = { decision: { action: 'silent' }, dialogue: this.deps.memory.readDialogue(roomId) }
    const work = async (): Promise<void> => {
      transition = await this.handleEvent(event)
    }
    const next = previous.then(work, work)
    this.queues.set(roomId, next.then((): void => undefined, (): void => undefined))
    return next.then((): ControllerTransition => transition, (): ControllerTransition => transition)
  }

  /**
   * Handle ONE turn: read the coupled state, classify (message events), evaluate
   * the ECA table, dispatch effects, and persist the next dialogue state.
   * @param event - the controller turn.
   * @returns the decision + next dialogue state (for the gateway's activeRooms).
   */
  async handleEvent(event: ControllerEvent): Promise<ControllerTransition> {
    const roomId = event.roomId
    const now = this.clock()
    if (event.kind === 'message') this.deps.executor.sweepExpired(roomId)
    const dialogue = this.deps.memory.readDialogue(roomId)
    const gate = this.deps.executor.pendingGate(roomId)

    let classification: TurnClassification | undefined
    if (event.kind === 'message') {
      this.deps.memory.append(roomId, { kind: 'inbound', text: event.utterance, by: event.senderId })
      classification = await this.deps.classify(event.utterance, {
        dialogue,
        templateId: dialogue.templateId,
        memoryContext: this.deps.memory.assemble(roomId, MEMORY_ASSEMBLE_BUDGET),
        gateActive: gate === 'awaiting-mode' || gate === 'awaiting-step',
        awaitingReview: dialogue.phase === 'review' && dialogue.pendingCheckpoint !== '',
        locale: this.roomLocale(roomId),
      })
    }

    const transition = evaluateController({ event, dialogue, gate, ...(classification === undefined ? {} : { classification }), now })
    console.log('[movie-gateway] controller room=%s source=%s decision=%s%s', roomId, event.kind, transition.decision.action, transition.decision.action === 'ask' ? `/${transition.decision.reason}` : '')
    try {
      await this.applyEffects(event, transition.decision)
    } catch (error) {
      this.deps.logger.warn('[movie-gateway] controller effect failed room=%s: %s', roomId, error instanceof Error ? error.message : String(error))
    }
    if (JSON.stringify(transition.dialogue) !== JSON.stringify(dialogue)) {
      this.deps.memory.writeDialogue(roomId, transition.dialogue)
    }
    return transition
  }

  /** Drop all per-room queues (plugin disposal). */
  dispose(): void {
    this.queues.clear()
  }

  /** The room's bot locale (Phase-10 step 1); absent = English. */
  private roomLocale(roomId: string): string {
    return this.deps.memory.getState(roomId).locale ?? 'en'
  }

  /**
   * Render one canonical bot line into the room's locale (Phase-10 step 1).
   * Falls back to the canonical line when no voice is injected, so the
   * verifier's voice-less fakes keep their exact historical strings.
   */
  private async say(roomId: string, canonical: string): Promise<string> {
    const voice = this.deps.voice
    if (voice === undefined) return canonical
    return voice.render(this.roomLocale(roomId), canonical)
  }

  /** Dispatch one decision's side effects. */
  private async applyEffects(event: ControllerEvent, decision: ControllerDecision): Promise<void> {
    const roomId = event.roomId
    switch (decision.action) {
      case 'silent':
        return
      case 'answer': {
        if (decision.reply === '') return
        const reply = await this.say(roomId, decision.reply)
        await this.deps.notifier.postText(roomId, reply)
        this.deps.memory.append(roomId, { kind: 'outbound', text: reply, by: 'bot' })
        return
      }
      case 'ask': {
        const question = await this.say(roomId, decision.question)
        await this.deps.notifier.postText(roomId, question)
        this.deps.memory.openQuestion(roomId, question)
        this.deps.memory.append(roomId, { kind: 'outbound', text: question, by: 'bot' })
        return
      }
      case 'say': {
        const text = await this.say(roomId, decision.text)
        await this.deps.notifier.postText(roomId, text)
        this.deps.memory.append(roomId, { kind: 'outbound', text, by: 'bot' })
        return
      }
      case 'answer-question': {
        if (event.kind !== 'message') return
        await this.deps.executor.answerQuestion(roomId, event.senderId, decision.body)
        return
      }
      case 'gate': {
        if (event.kind !== 'message') return
        await this.deps.executor.onGateDecision(roomId, event.senderId, decision.approve ? { action: 'approve' } : { action: 'veto' })
        return
      }
      case 'act': {
        await this.runAct(event, decision.templateId, decision.values)
        return
      }
    }
  }

  /** The ACT effect: commit the built template graph, then start the plan (D5). */
  private async runAct(event: ControllerEvent, templateId: string, values: Record<string, unknown>): Promise<void> {
    const roomId = event.roomId
    const template = templateById(templateId)
    if (template === undefined) return
    const author: MatrixUserId | null = event.kind === 'message' ? event.senderId : await this.deps.roomHost(roomId)
    if (author === null) {
      await this.deps.notifier.postText(roomId, await this.say(roomId, 'I could not work out who should own this draft; please try again.'))
      return
    }
    // A fresh act supersedes any live plan/gate before committing a new HEAD.
    this.deps.executor.supersede(roomId, 'a new template run was requested')
    const materialized = instantiate(template, values)
    const commit = await this.deps.committer.commitGraph(roomId, author, materialized.graph, `template ${template.id}`)
    if (!commit.committed) {
      await this.deps.notifier.postText(roomId, await this.say(roomId, 'I could not save the draft. Please try again in a moment.'))
      return
    }
    const policy: ActPolicy = this.deps.memory.getState(roomId).actPolicy ?? 'auto'
    await this.deps.executor.startPlan(roomId, author, materialized.blueprint, policy)
    const narration = await this.say(roomId, materialized.narration)
    await this.deps.notifier.postText(roomId, narration)
    this.deps.memory.append(roomId, { kind: 'outbound', text: narration, by: 'bot' })
    this.deps.memory.appendConclusion(roomId, `Started "${materialized.blueprint.goal}" from template ${template.id} (rev ${commit.rev ?? '?'}).`)
  }
}
