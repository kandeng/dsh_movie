/**
 * The unified per-room movie agent (hierarchical state machine).
 *
 * One class — {@link MovieAgent} — replaces the three parallel, env-switched
 * conversation surfaces that superseded each other (the Phase-9
 * `ConversationController`, the belief-card `ClarifyController`, and the
 * director/D7 fallbacks — all now deleted). It is the filmmaking analogue of a
 * coding agent:
 * a vague creative goal enters IDLE, is decomposed privately in THINKING, its
 * blocking uncertainties are resolved publicly in TALKING, and the committed DAG
 * runs host-gated in EXECUTING — with observations folding back into THINKING
 * for a bounded autonomous replan.
 *
 * The four top states are a PURE view over one durable per-room belief card:
 *
 *   IDLE       no card, or a done/declined card (await a new goal or reply)
 *   THINKING   a clarifying card with no open ask (decompose / re-score / triage)
 *   TALKING    a clarifying card with an open ask (await the user's reply)
 *   EXECUTING  a committed/executing/review card, or a live host plan gate
 *
 * Two layers keep it testable and deadlock-free, exactly like the controllers it
 * unifies:
 *  - {@link evaluateAgent}: a PURE transition `(state, event) -> (decision,
 *    state')`. It folds the plan-executor gate, the checkpoint/review absorb,
 *    the deterministic number reply, the belief classifier verdict, the pure
 *    policy ladder ({@link import('./clarify/policy.ts').nextAction}), the graph
 *    run-lifecycle spine (INCLUDING the declared-checkpoint review the clarify
 *    controller lacked), and the proactive timer ladder into ONE decision. No
 *    I/O, no LLM.
 *  - {@link MovieAgent}: the async orchestrator — admit a new goal, classify,
 *    evaluate, dispatch exactly one effect (ask / contrastive stills / draft
 *    plan / commit / decline / gate delegation / replan), persist the card.
 *
 * Design invariants carried from the seam study:
 *  - `submit` returns `{ decision, dialogue: { phase }, agent: { phase } }` so the
 *    gateway's existing `activeRooms` bookkeeping works UNCHANGED (`cardPhase`
 *    maps the card onto idle/capturing/running/review/done) while the richer
 *    `agent.phase` exposes the proposal's IDLE/THINKING/TALKING/EXECUTING vocab.
 *  - Turns are serialized per room (a promise queue) so concurrent events never
 *    interleave; every effect failure is caught + logged, never rethrown.
 *  - Commit ALWAYS goes through `startPlan(..., 'ask')`: the host-gated plan gate
 *    is the single approval surface. The assumption manifest is posted first so
 *    the host reads what the agent assumed before approving.
 *  - Deterministic paths (family selection, bare-number replies) never call the
 *    LLM; the model is used ONLY for belief updates, outline drafting, and the
 *    checkpoint/review verdicts.
 *
 * @module dsh-movie-gateway/movie-executor/movie-agent
 */

import type { MatrixUserId, WorkflowGraph } from '@dsh-movie/protocol'

import type {
  ControllerCommitter,
  ControllerEvent,
  ControllerExecutor,
  ControllerLogger,
  ControllerNotifier,
  GraphEvent,
} from './conversation-controller.ts'
import { HEARTBEAT_MS, menuQuestion } from './conversation-controller.ts'
import { t } from './bot-i18n.ts'
import type { ModelAvailability } from './model-catalog.ts'
import type { MediaProvider } from './media-provider.ts'
import { instantiate, templateById, type Checkpoint } from './template.ts'
import type { ActPolicy, PlanGateState, WorkspaceMemory } from './workspace-memory.ts'

import type { BeliefCard } from './clarify/belief.ts'
import { applyUpdate, cardPhase, commitAnswers, confusionScore, instantiateCard, type BeliefUpdate, type CardPhase } from './clarify/belief.ts'
import type { ClarifyLlm, ClarifyVerdict } from './clarify/classify.ts'
import { buildBeliefPrompt, buildDraftPrompt, parseBeliefReply, parseDraftReply } from './clarify/classify.ts'
import type { FamilyRegistry, FamilySchema, RequiredModality } from './clarify/family-schema.ts'
import { selectFamily, universalFamily, UNIVERSAL_FAMILY_ID } from './clarify/family-schema.ts'
import type { ClarifyAction } from './clarify/policy.ts'
import { missingModalities, nextAction, silenceDecision } from './clarify/policy.ts'
import * as render from './clarify/render.ts'
import type { ClarifyStore } from './clarify/store.ts'

/** The Bailian image model the contrastive stills pin (matches the templates). */
const STILL_MODEL = 'qwen-image-3.0-pro'

/**
 * A pending clarification ask earns its first silence nudge after this long
 * (then one more window before the forced step-mode commit). Conversational
 * pace, not idle-room pace: an explicit open question stalls the whole room.
 */
export const ASK_NUDGE_MS = 4 * 60 * 1000

/**
 * How many times a `run-error` observation may autonomously reopen the card from
 * EXECUTING back to THINKING before the agent escalates to the host instead of
 * looping. Mirrors the canvas `MAX_REPLANS` bound.
 */
export const MAX_AGENT_REPLANS = 2

/** A bare-number reply matcher (deterministic menu pick; no LLM). */
const NUMBER_REPLY = /^\s*(\d+)\s*$/

/* -------------------------------------------------------------------------- */
/* Hierarchical state vocabulary (the proposal's four top states).            */
/* -------------------------------------------------------------------------- */

/** The four top states of the unified movie-agent HSM. */
export type AgentPhase = 'idle' | 'thinking' | 'talking' | 'executing'

/** The nested substate within a top state (diagnostics + the HSM view). */
export type AgentSubphase =
  | 'none'
  /* THINKING */
  | 'extract-uncertainty'
  /* TALKING */
  | 'await-reply'
  /* EXECUTING */
  | 'host-gate'
  | 'invoke-skill'
  | 'review'

/**
 * Derive the top HSM state from the durable card + the live plan gate. PURE:
 * no card (or a done/declined card) is IDLE; a committed/executing/review card
 * or an open host gate is EXECUTING; a clarifying card with an open ask is
 * TALKING; a clarifying card with no open ask is THINKING.
 * @param card - the room's belief card, or null.
 * @param gate - the plan-executor gate for the room.
 * @returns the top state.
 */
export function agentPhase(card: BeliefCard | null, gate: PlanGateState): AgentPhase {
  if (card === null) return 'idle'
  if (card.status === 'done' || card.status === 'declined') return 'idle'
  if (card.status === 'committed' || card.status === 'executing' || card.status === 'review') return 'executing'
  if (gate === 'awaiting-mode' || gate === 'awaiting-step' || gate === 'awaiting-answer') return 'executing'
  return card.pendingAsk !== '' ? 'talking' : 'thinking'
}

/**
 * Derive the nested substate from the durable card + gate (a refinement of
 * {@link agentPhase}). PURE.
 * @param card - the room's belief card, or null.
 * @param gate - the plan-executor gate for the room.
 * @returns the substate.
 */
export function agentSubphase(card: BeliefCard | null, gate: PlanGateState): AgentSubphase {
  const phase = agentPhase(card, gate)
  if (phase === 'idle') return 'none'
  if (phase === 'talking') return 'await-reply'
  if (phase === 'thinking') return 'extract-uncertainty'
  if (card?.status === 'review') return 'review'
  if (gate === 'awaiting-mode' || gate === 'awaiting-step' || gate === 'awaiting-answer') return 'host-gate'
  return 'invoke-skill'
}

/* -------------------------------------------------------------------------- */
/* Seams + transition shape (identical to the controllers this unifies).      */
/* -------------------------------------------------------------------------- */

/** The room-facing narration + optional media seam for contrastive stills. */
export interface AgentNotifier extends ControllerNotifier {
  /** Post generated still bytes into the room (optional; absent = text-only). */
  postMedia?(roomId: string, bytes: Uint8Array, filename: string, mime: string): Promise<string | undefined>
  /**
   * Post the per-turn compact THINKING trace into the room (optional; absent =
   * the trace is logged only, e.g. the isolated verifier). The verbose
   * chain-of-thought never rides this seam — it stays in the diagnostics log.
   */
  postThinking?(roomId: string, compact: string): Promise<void>
}

/** The services the movie agent drives; injected once at activation. */
export interface MovieAgentDeps {
  /** Per-room session memory (locale + narration persistence). */
  memory: WorkspaceMemory
  /** The room-facing narration + stills seam. */
  notifier: AgentNotifier
  /** The plan-executor seam (commit + host-gated approval + gate delegation). */
  executor: ControllerExecutor
  /** The graph-commit seam. */
  committer: ControllerCommitter
  /** The bounded clarification LLM turn. */
  llm: ClarifyLlm
  /** The D15 model-availability probe (envelope/admit check). */
  availability: ModelAvailability
  /** The belief-card store (the durable per-room HSM state). */
  store: ClarifyStore
  /** The loaded family-schema registry. */
  registry: FamilyRegistry
  /** The stills provider for contrastive previews (optional). */
  stills?: MediaProvider | undefined
  /** Resolve the room's host mxid (commit attribution for non-message turns). */
  roomHost(roomId: string): Promise<MatrixUserId | null>
  /** Diagnostics sink. */
  logger: ControllerLogger
  /** Clock override (deterministic timers in tests); defaults to `Date.now`. */
  now?(): number
}

/** The decision label the gateway logs (mirrors the classic controller shape). */
export interface AgentDecisionLabel {
  /** The coarse action taken. */
  action: string
  /** An optional finer reason (telemetry). */
  reason?: string | undefined
}

/** The transition returned by {@link MovieAgent.submit}. */
export interface AgentTransition {
  /** The decision label. */
  decision: AgentDecisionLabel
  /** The compatibility dialogue view (only `phase` is consumed by the gateway). */
  dialogue: { phase: CardPhase }
  /** The unified HSM view (proposal vocabulary; diagnostics + tests). */
  agent: { phase: AgentPhase; subphase: AgentSubphase }
}

/** Process-wide movie-agent telemetry counters. */
export interface AgentMetrics {
  /** Messages handled. */
  messages: number
  /** Cards created. */
  cardsCreated: number
  /** Clarification asks issued (by kind). */
  asks: Record<string, number>
  /** Commits (by recommended mode). */
  commits: Record<string, number>
  /** Honest declines (by cause). */
  declines: Record<string, number>
  /** Silence nudges + forced commits. */
  nudges: number
  forcedCommits: number
  /** Declared-checkpoint reviews opened. */
  checkpoints: number
  /** Bounded autonomous replans (run-error reopened to THINKING). */
  replans: number
  /** Classifier parse failures (degraded to chatter). */
  parseFailures: number
}

/** The singleton telemetry sink (read by the offline eval harness). */
export const agentMetrics: AgentMetrics = {
  messages: 0,
  cardsCreated: 0,
  asks: {},
  commits: {},
  declines: {},
  nudges: 0,
  forcedCommits: 0,
  checkpoints: 0,
  replans: 0,
  parseFailures: 0,
}

/** Bump a keyed counter in a metrics sub-map. */
function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1
}

/* -------------------------------------------------------------------------- */
/* The PURE decision union (evaluateAgent's verdict).                          */
/* -------------------------------------------------------------------------- */

/** The single decision {@link evaluateAgent} emits for one event. */
export type AgentDecision =
  | { action: 'silent' }
  | { action: 'answer-question'; body: string }
  | { action: 'gate'; approve: boolean }
  | { action: 'review-approve' }
  | { action: 'ask-choice'; questionId: string; options: string[]; outline: boolean; reason: string }
  | { action: 'ask-contrast'; questionId: string; options: [string, string] }
  | { action: 'ask-open'; questionId: string; reason: string }
  | { action: 'draft-plan' }
  | { action: 'decline'; missing: RequiredModality[] }
  | { action: 'commit'; mode: 'auto' | 'step' }
  | { action: 'checkpoint-review'; checkpointId: string; question: string }
  | { action: 'progress' }
  | { action: 'node-error'; nodeId: string; classType?: string | undefined; message: string }
  | { action: 'run-error'; message: string }
  | { action: 'replan-exhausted'; message: string }
  | { action: 'finish' }
  | { action: 'heartbeat' }
  | { action: 'nudge' }
  | { action: 'force-commit' }

/** A pure transition result: the decision plus the next durable card. */
export interface AgentEvaluation {
  /** The decision to dispatch. */
  decision: AgentDecision
  /** The next persisted belief card (or null). */
  card: BeliefCard | null
}

/** Everything {@link evaluateAgent} needs to make one decision. */
export interface EvaluateAgentInput {
  /** The event being handled. */
  event: ControllerEvent
  /** The room's current belief card (post-admit / post-upgrade for messages). */
  card: BeliefCard | null
  /** The card's resolved family schema (null when unresolved). */
  schema: FamilySchema | null
  /** The plan-executor gate (from `pendingGate`). */
  gate: PlanGateState
  /** The pre-computed classifier verdict (message events; null when skipped). */
  verdict: ClarifyVerdict | null
  /** The committed template's declared checkpoints (graph review matching). */
  checkpoints: readonly Checkpoint[]
  /** Whether a stills provider + media posting are wired (contrastive previews). */
  stillsAvailable: boolean
  /** The current wall-clock (epoch millis), injected for deterministic timers. */
  now: number
  /** The room's bot locale. */
  locale: string
}

/**
 * The deterministic bare-number menu pick index for a message body, or null when
 * the body is not a valid pick against the card's pending options. PURE.
 * @param body - the raw message body.
 * @param card - the live card.
 * @returns the 0-based option index, or null.
 */
export function numericPickIndex(body: string, card: BeliefCard | null): number | null {
  if (card === null || card.pendingAsk === '' || card.pendingOptions.length === 0) return null
  const match = NUMBER_REPLY.exec(body)
  if (match === null) return null
  const index = Number(match[1]) - 1
  return index >= 0 && index < card.pendingOptions.length ? index : null
}

/** Build the pending-ask bookkeeping an ask decision stamps onto the card. */
function withPendingAsk(
  card: BeliefCard,
  pendingAsk: string,
  pendingKind: 'none' | 'axis' | 'outline',
  pendingOptions: string[],
  now: number,
): BeliefCard {
  return { ...card, pendingAsk, pendingKind, pendingOptions, asksUsed: card.asksUsed + 1, nudges: 0, lastNudgeAt: now, updatedAt: now }
}

/**
 * Fold one belief update in, re-score, run the pure policy ladder, and map the
 * resulting {@link ClarifyAction} onto an {@link AgentDecision} + next card. PURE
 * (the TALKING triage core shared by the numeric-reply and classifier paths).
 */
function advance(card: BeliefCard, schema: FamilySchema, update: BeliefUpdate, stillsAvailable: boolean, now: number): AgentEvaluation {
  const prevScore = card.lastScore
  let next = applyUpdate(card, schema, update, now)
  // A resolved ask clears the pending prompt regardless of the next action.
  next = { ...next, pendingAsk: '', pendingKind: 'none', pendingOptions: [] }
  const score = confusionScore(next, schema)
  const moved = score < prevScore - 1e-9
  const action: ClarifyAction = nextAction({ card: next, schema, score, moved, stillsAvailable })
  next = { ...next, lastScore: score }
  return mapAction(next, action, now)
}

/** Map a pure policy action onto the decision + card mutation it implies. PURE. */
function mapAction(card: BeliefCard, action: ClarifyAction, now: number): AgentEvaluation {
  switch (action.type) {
    case 'decline':
      return { decision: { action: 'decline', missing: action.missing }, card: { ...card, status: 'declined', pendingAsk: '', updatedAt: now } }
    case 'ask-choice': {
      const options = action.options
      const outline = card.outlineCandidates.length > 0
        && options.length === card.outlineCandidates.length
        && options.every((entry, index): boolean => entry === card.outlineCandidates[index])
      const next = withPendingAsk(card, action.questionId, outline ? 'outline' : 'axis', options, now)
      return { decision: { action: 'ask-choice', questionId: action.questionId, options, outline, reason: 'ask-choice' }, card: next }
    }
    case 'ask-contrast': {
      const next = withPendingAsk(card, action.questionId, 'axis', [...action.options], now)
      return { decision: { action: 'ask-contrast', questionId: action.questionId, options: action.options }, card: next }
    }
    case 'ask-open': {
      const next = withPendingAsk(card, action.questionId, 'none', [], now)
      return { decision: { action: 'ask-open', questionId: action.questionId, reason: 'ask-open' }, card: next }
    }
    case 'draft-plan':
      return { decision: { action: 'draft-plan' }, card }
    case 'commit':
      return { decision: { action: 'commit', mode: action.recommendedMode }, card }
    case 'silent':
      return { decision: { action: 'silent' }, card }
  }
}

/**
 * The unified PURE transition: fold one event against the coupled card + gate
 * state and emit exactly ONE decision plus the next durable card. This is the
 * single ECA/policy core the three superseded controllers each reimplemented;
 * `scripts/verify-movie-agent.ts` asserts every rung against it.
 *
 * Message source: (1) a plan `ask` gate absorbs the body (delegate); (1a) a host
 * mode/step gate absorbs an approve/reject; (1b) a checkpoint review absorbs an
 * approve/reject; (2) a bare-number reply or the classifier verdict folds into
 * the belief card, re-scores, and runs the policy ladder (commit / draft-plan /
 * ask-choice / ask-contrast / ask-open / decline / silent). Graph source: (3) a
 * node completing at a DECLARED checkpoint -> review ASK; (4) node-error ->
 * review; (5) run-error -> bounded autonomous replan (reopen to THINKING) or
 * escalate once the cap is hit; (6) run-success -> finish (unless a review is
 * open); (7) progress -> heartbeat clock. Timer source: (8) heartbeat; (9) the
 * silence nudge ladder (nudge, then force-commit).
 * @param input - the event + coupled state + (message) verdict.
 * @returns the decision and the next durable card.
 */
export function evaluateAgent(input: EvaluateAgentInput): AgentEvaluation {
  const { event, card, gate, now } = input

  /* --- Source: MESSAGE --- */
  if (event.kind === 'message') {
    // Rule 1: a plan `ask` step awaits ANY member's answer — delegate verbatim.
    if (gate === 'awaiting-answer') {
      return { decision: { action: 'answer-question', body: event.body }, card }
    }
    // Rule 1a: a host mode/step gate absorbs an approve/reject; a veto reopens
    // the card so the host can steer the clarification again (D6 authority).
    if (gate === 'awaiting-mode' || gate === 'awaiting-step') {
      const verdict = input.verdict
      if (verdict?.kind === 'approve') return { decision: { action: 'gate', approve: true }, card }
      if (verdict?.kind === 'reject') {
        const next = card === null ? null : { ...card, status: 'clarifying' as const, pendingAsk: '', lastNudgeAt: now, updatedAt: now }
        return { decision: { action: 'gate', approve: false }, card: next }
      }
      return { decision: { action: 'silent' }, card }
    }
    if (card === null) return { decision: { action: 'silent' }, card }

    // Rule 1b: a card in review absorbs an approve/reject as the checkpoint verdict.
    if (card.status === 'review') {
      const verdict = input.verdict
      if (verdict?.kind === 'approve') {
        return { decision: { action: 'review-approve' }, card: { ...card, status: 'done', pendingReview: '', pendingAsk: '', updatedAt: now } }
      }
      if (verdict?.kind === 'reject') {
        const schema = input.schema
        const reopen: BeliefCard = {
          ...card,
          status: 'clarifying',
          pendingReview: '',
          pendingAsk: '',
          lastScore: schema === null ? card.lastScore : confusionScore(card, schema),
          nudges: 0,
          updatedAt: now,
          lastNudgeAt: now,
        }
        const asked = withPendingAsk({ ...reopen, asksUsed: reopen.asksUsed }, 'story', 'none', [], now)
        return { decision: { action: 'ask-open', questionId: 'story', reason: 'review-reopen' }, card: asked }
      }
      return { decision: { action: 'silent' }, card }
    }

    const schema = input.schema
    if (schema === null) return { decision: { action: 'silent' }, card }

    // Rule 2a: a deterministic bare-number reply against a pending menu ask.
    const index = numericPickIndex(event.body, card)
    if (index !== null) {
      const picked = card.pendingOptions[index] ?? ''
      const update: BeliefUpdate = card.pendingKind === 'outline'
        ? { axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, outlineChoice: index, fromUser: true }
        : { axisUpdates: { [card.pendingAsk]: { [picked]: 1 } }, freeText: {}, constraints: [], customOptions: {}, fromUser: true }
      return advance(card, schema, update, input.stillsAvailable, now)
    }

    // Rule 2b: fold the classifier verdict in (chatter / null -> silent).
    const verdict = input.verdict
    if (verdict === null || verdict.kind === 'chatter') return { decision: { action: 'silent' }, card }
    const update: BeliefUpdate = {
      axisUpdates: verdict.axisUpdates,
      freeText: verdict.freeText,
      constraints: verdict.constraints,
      customOptions: verdict.customOptions,
      fromUser: verdict.fromUser,
    }
    return advance(card, schema, update, input.stillsAvailable, now)
  }

  /* --- Source: GRAPH (the run-lifecycle spine) --- */
  if (event.kind === 'graph') {
    if (card === null) return { decision: { action: 'silent' }, card }
    const graph: GraphEvent = event.event

    if (graph.type === 'node-error') {
      const next: BeliefCard = { ...card, status: 'review', pendingReview: graph.nodeId, lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
      return { decision: { action: 'node-error', nodeId: graph.nodeId, ...(graph.classType === undefined ? {} : { classType: graph.classType }), message: graph.message }, card: next }
    }
    if (graph.type === 'run-error') {
      const replans = card.replanCount ?? 0
      if (replans >= MAX_AGENT_REPLANS) {
        const next: BeliefCard = { ...card, status: 'review', pendingReview: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
        return { decision: { action: 'replan-exhausted', message: graph.message }, card: next }
      }
      // Bounded autonomous replan: reopen the card to THINKING (clarifying) so
      // the next turn re-triages the belief against the failed observation.
      const next: BeliefCard = { ...card, status: 'clarifying', pendingReview: '', replanCount: replans + 1, lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
      return { decision: { action: 'run-error', message: graph.message }, card: next }
    }
    if (graph.type === 'node-complete') {
      // Rule 3: a node completing at a DECLARED checkpoint opens a review ASK
      // (the Phase-9 capability the clarify controller lacked). The raw exec
      // frame carries only the id; the gateway resolves title/classType from HEAD.
      const checkpoint = input.checkpoints.find((candidate): boolean => candidate.label === graph.title || candidate.label === graph.classType)
      const reviewable = card.status === 'committed' || card.status === 'executing'
      if (checkpoint !== undefined && reviewable && card.pendingReview === '') {
        const next: BeliefCard = { ...card, status: 'review', pendingReview: checkpoint.id, lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
        return { decision: { action: 'checkpoint-review', checkpointId: checkpoint.id, question: checkpoint.question }, card: next }
      }
      const progress: BeliefCard = { ...card, lastProgressAt: now, updatedAt: now, status: card.status === 'committed' ? 'executing' : card.status }
      return { decision: { action: 'progress' }, card: progress }
    }
    if (graph.type === 'progress') {
      const next: BeliefCard = { ...card, lastProgressAt: now, updatedAt: now, status: card.status === 'committed' ? 'executing' : card.status }
      return { decision: { action: 'progress' }, card: next }
    }

    // run-success: keep an open checkpoint review; otherwise finish.
    if (card.status === 'review' || card.pendingReview !== '') {
      return { decision: { action: 'silent' }, card: { ...card, lastProgressAt: now, updatedAt: now } }
    }
    const done: BeliefCard = { ...card, status: 'done', pendingReview: '', pendingAsk: '', lastProgressAt: now, updatedAt: now }
    return { decision: { action: 'finish' }, card: done }
  }

  /* --- Source: TIMER (proactive sweeps) --- */
  if (card === null) return { decision: { action: 'silent' }, card }
  // Rule 8: a committed/executing run that went quiet earns one heartbeat line.
  if ((card.status === 'committed' || card.status === 'executing') && now - card.lastProgressAt >= HEARTBEAT_MS && now - card.lastNudgeAt >= HEARTBEAT_MS) {
    return { decision: { action: 'heartbeat' }, card: { ...card, lastNudgeAt: now, updatedAt: now } }
  }
  // Rule 9: a stalled clarification ask climbs the silence nudge ladder.
  if (card.status === 'clarifying' && card.pendingAsk !== '' && now - card.lastNudgeAt >= ASK_NUDGE_MS) {
    const decision = silenceDecision(card)
    if (decision === 'nudge') {
      return { decision: { action: 'nudge' }, card: { ...card, nudges: card.nudges + 1, lastNudgeAt: now, updatedAt: now } }
    }
    if (decision === 'force-commit') return { decision: { action: 'force-commit' }, card }
  }
  return { decision: { action: 'silent' }, card }
}

/* -------------------------------------------------------------------------- */
/* The async orchestrator.                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The unified movie agent. One instance per gateway; it serializes turns per room
 * and persists the belief card to `clarify.json` on every transition, so a
 * gateway reboot resumes the HSM exactly where it stopped.
 */
export class MovieAgent {
  private readonly deps: MovieAgentDeps
  private readonly queues = new Map<string, Promise<void>>()

  /**
   * @param deps - the injected services.
   */
  constructor(deps: MovieAgentDeps) {
    this.deps = deps
  }

  /** The current wall-clock (honours the injected `now`). */
  private clock(): number {
    return this.deps.now !== undefined ? this.deps.now() : Date.now()
  }

  /** The room's bot locale; absent = English. */
  private roomLocale(roomId: string): string {
    return this.deps.memory.getState(roomId).locale ?? 'en'
  }

  /**
   * Enqueue one turn behind the room's prior turn so concurrent events never
   * interleave. Effect failures are logged, never rethrown into the queue.
   * @param event - the controller turn.
   * @returns the transition produced (or a silent no-op on failure).
   */
  submit(event: ControllerEvent): Promise<AgentTransition> {
    const roomId = event.roomId
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    let transition: AgentTransition = this.transition(roomId, 'silent', this.deps.store.load(roomId))
    const work = async (): Promise<void> => {
      transition = await this.handleEvent(event)
    }
    const next = previous.then(work, work)
    this.queues.set(roomId, next.then((): void => undefined, (): void => undefined))
    return next.then((): AgentTransition => transition, (): AgentTransition => transition)
  }

  /** Drop all per-room queues (plugin disposal). */
  dispose(): void {
    this.queues.clear()
  }

  /** Route one turn to its source handler. */
  private async handleEvent(event: ControllerEvent): Promise<AgentTransition> {
    if (event.kind === 'graph') return this.handleGraph(event.roomId, event.event)
    if (event.kind === 'timer') return this.handleTimer(event.roomId)
    return this.handleMessage(event.roomId, event.senderId, event.body, event.utterance)
  }

  /* ------------------------------------------------------------------------ */
  /* MESSAGE (IDLE -> THINKING -> TALKING)                                     */
  /* ------------------------------------------------------------------------ */

  /** Handle one inbound message turn. */
  private async handleMessage(roomId: string, senderId: MatrixUserId, body: string, utterance: string): Promise<AgentTransition> {
    agentMetrics.messages += 1
    const now = this.clock()
    this.deps.executor.sweepExpired(roomId)
    const locale = this.roomLocale(roomId)
    this.deps.memory.append(roomId, { kind: 'inbound', text: utterance, by: senderId })
    const gate = this.deps.executor.pendingGate(roomId)

    // A plan `ask` gate absorbs the message verbatim (no classification needed).
    if (gate === 'awaiting-answer') {
      const card = this.deps.store.load(roomId)
      return this.dispatch(roomId, senderId, { action: 'answer-question', body }, card, null, [], locale, now)
    }

    let card = this.deps.store.load(roomId)

    // IDLE -> THINKING: admit a fresh goal (family selection + envelope check).
    if (card === null) {
      const admitted = await this.admit(roomId, utterance, locale, now)
      if (admitted.declined !== null) return admitted.declined
      card = admitted.card
      if (card === null) return this.transition(roomId, 'silent', null)
    }

    // The universal floor is a PLACEHOLDER: re-select on every message while a
    // floor card is still clarifying and upgrade in place when a concrete family
    // now matches (otherwise a real goal is folded into the wrong questionnaire).
    if (card.schemaId === UNIVERSAL_FAMILY_ID && card.status === 'clarifying') {
      const matched = selectFamily(utterance, this.deps.registry.schemas.values())
      if (matched !== null && missingModalities(matched, this.deps.availability).length === 0) {
        card = instantiateCard(matched, utterance, now)
        card.lastScore = confusionScore(card, matched)
        this.save(roomId, card)
        console.log('[movie-agent] family upgraded room=%s family=%s score=%s', roomId, matched.id, card.lastScore.toFixed(3))
      }
    }

    const schema = this.schemaOf(card)
    if (schema === null) return this.transition(roomId, 'silent', card)

    // Classify only when a deterministic path does not already own the turn:
    // a host mode/step gate, a review verdict, or a bare-number menu pick.
    const numericIndex = numericPickIndex(body, card)
    const verdict = numericIndex !== null ? null : await this.classify(schema, card, utterance, roomId, locale)
    const evaluation = evaluateAgent({
      event: { kind: 'message', roomId, senderId, body, utterance },
      card,
      schema,
      gate,
      verdict,
      checkpoints: this.checkpointsOf(schema),
      stillsAvailable: this.deps.stills !== undefined && this.deps.notifier.postMedia !== undefined,
      now,
      locale,
    })
    // THINKING trace: post the compact one-sentence rationale into the room as a
    // collapsible `dsh.kind:'thinking'` block (always-emit; each client shows or
    // folds it per-user). The verbose chain-of-thought stays server-side. A
    // deterministic menu pick has no LLM rationale, so one is synthesized; a
    // silent turn (chatter) posts nothing.
    if (evaluation.decision.action !== 'silent') {
      const compact = verdict?.reasoningCompact
        ?? (numericIndex !== null
          ? t(locale, 'You picked "{0}"; folding it into the story.', card.pendingOptions[numericIndex] ?? String(numericIndex + 1))
          : '')
      if (compact !== '') await this.think(roomId, compact, verdict?.reasoning ?? '')
    }
    return this.dispatch(roomId, senderId, evaluation.decision, evaluation.card, schema, this.checkpointsOf(schema), locale, now)
  }

  /* ------------------------------------------------------------------------ */
  /* GRAPH + TIMER (EXECUTING spine)                                           */
  /* ------------------------------------------------------------------------ */

  /** Handle one run-lifecycle graph event against the committed card. */
  private async handleGraph(roomId: string, event: GraphEvent): Promise<AgentTransition> {
    const now = this.clock()
    const card = this.deps.store.load(roomId)
    if (card === null) return this.transition(roomId, 'silent', null)
    const locale = this.roomLocale(roomId)
    const schema = this.schemaOf(card)
    const evaluation = evaluateAgent({
      event: { kind: 'graph', roomId, event },
      card,
      schema,
      gate: this.deps.executor.pendingGate(roomId),
      verdict: null,
      checkpoints: schema === null ? [] : this.checkpointsOf(schema),
      stillsAvailable: false,
      now,
      locale,
    })
    return this.dispatch(roomId, '', evaluation.decision, evaluation.card, schema, [], locale, now)
  }

  /** Handle one proactive timer sweep: heartbeat or the silence nudge ladder. */
  private async handleTimer(roomId: string): Promise<AgentTransition> {
    const now = this.clock()
    const card = this.deps.store.load(roomId)
    if (card === null) return this.transition(roomId, 'silent', null)
    const locale = this.roomLocale(roomId)
    const schema = this.schemaOf(card)
    const evaluation = evaluateAgent({
      event: { kind: 'timer', roomId },
      card,
      schema,
      gate: this.deps.executor.pendingGate(roomId),
      verdict: null,
      checkpoints: [],
      stillsAvailable: false,
      now,
      locale,
    })
    return this.dispatch(roomId, '', evaluation.decision, evaluation.card, schema, [], locale, now)
  }

  /* ------------------------------------------------------------------------ */
  /* Effect dispatch                                                           */
  /* ------------------------------------------------------------------------ */

  /**
   * Dispatch ONE decision's effects, persist the resulting card, and build the
   * gateway-compatible transition. Every effect failure is caught + logged.
   */
  private async dispatch(
    roomId: string,
    senderId: MatrixUserId,
    decision: AgentDecision,
    card: BeliefCard | null,
    schema: FamilySchema | null,
    _checkpoints: readonly Checkpoint[],
    locale: string,
    now: number,
  ): Promise<AgentTransition> {
    switch (decision.action) {
      case 'silent':
      case 'progress':
        if (card !== null) this.save(roomId, card)
        return this.transition(roomId, decision.action, card)
      case 'answer-question':
        await this.deps.executor.answerQuestion(roomId, senderId, decision.body)
        return this.transition(roomId, 'answer-question', card)
      case 'gate':
        await this.deps.executor.onGateDecision(roomId, senderId, decision.approve ? { action: 'approve' } : { action: 'veto' })
        if (card !== null) this.save(roomId, card)
        return this.transition(roomId, decision.approve ? 'gate-approve' : 'gate-veto', card)
      case 'review-approve':
        if (card !== null) this.save(roomId, card)
        await this.say(roomId, render.renderDone(locale))
        return this.transition(roomId, 'finish', card)
      case 'ask-choice': {
        if (card !== null) this.save(roomId, card)
        bump(agentMetrics.asks, 'ask-choice')
        const text = schema === null
          ? decision.options.map((option, index): string => `${index + 1}. ${option}`).join('\n')
          : render.renderChoiceAsk(schema, decision.questionId, decision.options, locale)
        await this.postAsk(roomId, text, locale)
        return this.transition(roomId, 'ask-choice', card)
      }
      case 'ask-contrast':
        return this.contrast(roomId, card, schema, decision.questionId, decision.options, locale, now)
      case 'ask-open': {
        if (card !== null) this.save(roomId, card)
        bump(agentMetrics.asks, decision.reason)
        const text = schema === null ? decision.questionId : render.renderOpenAsk(schema, decision.questionId, locale)
        await this.postAsk(roomId, text, locale)
        return this.transition(roomId, decision.reason === 'ask-open' ? 'ask-open' : 'ask/reopen', card)
      }
      case 'draft-plan':
        return this.draftPlan(roomId, card, schema, locale, now)
      case 'decline': {
        if (card !== null) this.save(roomId, card)
        bump(agentMetrics.declines, 'envelope')
        await this.say(roomId, render.renderDecline(decision.missing, menuQuestion(undefined, locale), locale))
        return this.transition(roomId, 'decline', card)
      }
      case 'commit':
        return this.commit(roomId, senderId, card, schema, decision.mode, locale, now)
      case 'checkpoint-review': {
        if (card !== null) this.save(roomId, card)
        agentMetrics.checkpoints += 1
        const question = t(locale, decision.question)
        await this.postAsk(roomId, question, locale)
        return this.transition(roomId, 'checkpoint-review', card)
      }
      case 'node-error': {
        if (card !== null) this.save(roomId, card)
        await this.say(roomId, render.renderNodeError(decision.classType ?? decision.nodeId, decision.message, locale))
        return this.transition(roomId, 'node-error', card)
      }
      case 'run-error': {
        if (card !== null) this.save(roomId, card)
        agentMetrics.replans += 1
        console.log('[movie-agent] replan room=%s count=%s', roomId, String(card?.replanCount ?? 0))
        await this.say(roomId, render.renderRunError(decision.message, locale))
        return this.transition(roomId, 'run-error', card)
      }
      case 'replan-exhausted': {
        if (card !== null) this.save(roomId, card)
        await this.say(roomId, render.renderRunError(decision.message, locale))
        return this.transition(roomId, 'replan-exhausted', card)
      }
      case 'finish':
        if (card !== null) this.save(roomId, card)
        await this.say(roomId, render.renderDone(locale))
        return this.transition(roomId, 'finish', card)
      case 'heartbeat':
        if (card !== null) this.save(roomId, card)
        await this.say(roomId, render.renderHeartbeat(locale))
        return this.transition(roomId, 'heartbeat', card)
      case 'nudge':
        if (card !== null) this.save(roomId, card)
        agentMetrics.nudges += 1
        await this.say(roomId, render.renderNudge(locale))
        return this.transition(roomId, 'nudge', card)
      case 'force-commit': {
        const resolved = schema ?? this.fallbackSchema()
        if (card === null) return this.transition(roomId, 'silent', null)
        const author = await this.deps.roomHost(roomId)
        agentMetrics.forcedCommits += 1
        await this.say(roomId, render.renderForceCommit(locale))
        return this.commit(roomId, author ?? '', card, resolved, 'step', locale, now)
      }
      default:
        return this.transition(roomId, 'silent', card)
    }
  }

  /** Post an ask line (+ the planned-silence note) and record the open question. */
  private async postAsk(roomId: string, text: string, locale: string): Promise<void> {
    await this.say(roomId, `${text}\n${render.renderWaitNote(locale)}`)
    this.deps.memory.openQuestion(roomId, text)
  }

  /** Generate + post two contrastive stills, then the numbered pick caption. */
  private async contrast(
    roomId: string,
    card: BeliefCard | null,
    schema: FamilySchema | null,
    questionId: string,
    options: readonly [string, string],
    locale: string,
    now: number,
  ): Promise<AgentTransition> {
    if (card === null) return this.transition(roomId, 'silent', null)
    const question = schema?.questions.find((candidate): boolean => candidate.id === questionId)
    const cost = (question?.cost ?? 1) * 2
    let posted = 0
    if (this.deps.stills !== undefined && this.deps.notifier.postMedia !== undefined) {
      const story = (card.freeText['story'] ?? '').trim()
      for (const option of options) {
        const prompt = `${story === '' ? card.goal : story} — ${option} style, one representative film still, no text`
        try {
          const still = await this.deps.stills.generate('ImageGenerator', { prompt, model: STILL_MODEL })
          if (still.bytes !== undefined) {
            await this.deps.notifier.postMedia(roomId, still.bytes, still.filename ?? `preview-${option}.png`, still.mime ?? 'image/png')
            posted += 1
          }
        } catch (error) {
          this.deps.logger.warn('[movie-agent] still generation failed room=%s option=%s: %s', roomId, option, error instanceof Error ? error.message : String(error))
        }
      }
    }
    const text = schema === null
      ? `${options[0]} or ${options[1]}?`
      : posted > 0
        ? render.renderContrastAsk(schema, questionId, options, locale)
        : render.renderContrastFallback(schema, questionId, options, locale)
    const next: BeliefCard = { ...card, previewCreditsUsed: card.previewCreditsUsed + (posted > 0 ? cost : 0), updatedAt: now }
    this.save(roomId, next)
    bump(agentMetrics.asks, posted > 0 ? 'ask-contrast' : 'ask-contrast-fallback')
    await this.postAsk(roomId, text, locale)
    return this.transition(roomId, posted > 0 ? 'ask-contrast' : 'ask-choice', next)
  }

  /** Draft 2–3 outline candidates and post the numbered pick packet. */
  private async draftPlan(roomId: string, card: BeliefCard | null, schema: FamilySchema | null, locale: string, now: number): Promise<AgentTransition> {
    if (card === null || schema === null) return this.transition(roomId, 'silent', card)
    let outlines: string[] = []
    try {
      const reply = await this.deps.llm.clarifyTurn(buildDraftPrompt(schema, card, locale), 'clarify-draft', roomId)
      outlines = parseDraftReply(reply)
    } catch (error) {
      this.deps.logger.warn('[movie-agent] draft-plan failed room=%s: %s', roomId, error instanceof Error ? error.message : String(error))
    }
    if (outlines.length === 0) {
      // Degrade to a plain open ask on the story axis rather than stalling.
      const asked = withPendingAsk(card, 'story', 'none', [], now)
      this.save(roomId, asked)
      bump(agentMetrics.asks, 'draft-failed')
      await this.postAsk(roomId, render.renderDraftFailed(locale), locale)
      return this.transition(roomId, 'draft-failed', asked)
    }
    const drafted = applyUpdate(card, schema, { axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, outlineCandidates: outlines }, now)
    const storyId = schema.questions.find((question): boolean => question.kind === 'open' && question.slot === 'story')?.id ?? 'story'
    const asked = withPendingAsk(drafted, storyId, 'outline', outlines, now)
    this.save(roomId, asked)
    bump(agentMetrics.asks, 'draft-plan')
    await this.postAsk(roomId, render.renderOutlinePacket(outlines, locale), locale)
    return this.transition(roomId, 'draft-plan', asked)
  }

  /**
   * Commit in the open: post the assumption manifest, then hand a
   * `planTemplate`-instantiated blueprint to the host-gated plan executor under
   * policy `ask`. A family with no pipeline (universal floor) commits to an
   * honest decline + capability menu instead.
   */
  private async commit(
    roomId: string,
    senderId: MatrixUserId,
    card: BeliefCard | null,
    schema: FamilySchema | null,
    mode: 'auto' | 'step',
    locale: string,
    now: number,
  ): Promise<AgentTransition> {
    if (card === null || schema === null) return this.transition(roomId, 'silent', card)
    // Universal floor (or any family with no pipeline): honest decline + menu.
    if (schema.planTemplate === '') {
      const declined: BeliefCard = { ...card, status: 'declined', pendingAsk: '', updatedAt: now }
      this.save(roomId, declined)
      bump(agentMetrics.declines, 'no-pipeline')
      await this.say(roomId, render.renderUniversalCommit(menuQuestion(undefined, locale), locale))
      return this.transition(roomId, 'decline', declined)
    }
    const template = templateById(schema.planTemplate)
    if (template === undefined) {
      const declined: BeliefCard = { ...card, status: 'declined', pendingAsk: '', updatedAt: now }
      this.save(roomId, declined)
      bump(agentMetrics.declines, 'no-template')
      await this.say(roomId, render.renderUniversalCommit(menuQuestion(undefined, locale), locale))
      return this.transition(roomId, 'decline', declined)
    }
    const commitResult = commitAnswers(card, schema)
    const author: MatrixUserId | null = senderId !== '' ? senderId : await this.deps.roomHost(roomId)
    if (author === null || author === '') {
      await this.say(roomId, t(locale, 'I could not work out who should own this draft; please try again.'))
      this.save(roomId, card)
      return this.transition(roomId, 'commit-noauthor', card)
    }
    // A fresh commit supersedes any live plan/gate before committing a new HEAD.
    this.deps.executor.supersede(roomId, 'a clarified run was committed')
    const materialized = instantiate(template, commitResult.values, locale)
    const committed = await this.deps.committer.commitGraph(roomId, author, materialized.graph as WorkflowGraph, `agent ${schema.id}`)
    if (!committed.committed) {
      await this.say(roomId, t(locale, 'I could not save the draft. Please try again in a moment.'))
      this.save(roomId, card)
      return this.transition(roomId, 'commit-failed', card)
    }
    const committedCard: BeliefCard = { ...card, status: 'committed', pendingAsk: '', pendingKind: 'none', pendingOptions: [], lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
    this.save(roomId, committedCard)
    bump(agentMetrics.commits, mode)
    console.log('[movie-agent] commit room=%s family=%s turns=%d asks=%d assumptions=%d mode=%s', roomId, schema.id, card.turns, card.asksUsed, commitResult.assumptions.length, mode)
    // Post the manifest BEFORE the gate so the host reads the assumptions first.
    await this.say(roomId, render.renderCommitManifest(schema, commitResult, mode, locale))
    this.deps.memory.appendConclusion(roomId, `Committed "${materialized.blueprint.goal}" from agent family ${schema.id} (rev ${committed.rev ?? '?'}), recommended mode ${mode}.`)
    // The recommended mode rides the manifest; the host still chooses at the gate.
    const policy: ActPolicy = 'ask'
    await this.deps.executor.startPlan(roomId, author, materialized.blueprint, policy)
    const executing: BeliefCard = { ...committedCard, status: 'executing', updatedAt: this.clock() }
    this.save(roomId, executing)
    return this.transition(roomId, 'commit', executing)
  }

  /* ------------------------------------------------------------------------ */
  /* Helpers                                                                  */
  /* ------------------------------------------------------------------------ */

  /**
   * IDLE -> THINKING admit: select the family (deterministic), run the envelope
   * feasibility check (decline infeasible families BEFORE any spend), and
   * instantiate + persist the newborn card.
   * @returns the created card (or null) and whether a decline/menu was posted.
   */
  private async admit(roomId: string, utterance: string, locale: string, now: number): Promise<{ card: BeliefCard | null; declined: AgentTransition | null }> {
    const matched = selectFamily(utterance, this.deps.registry.schemas.values())
    const schema = matched ?? universalFamily(this.deps.registry.schemas)
    if (schema === null) {
      await this.say(roomId, menuQuestion(undefined, locale))
      return { card: null, declined: this.transition(roomId, 'menu', null) }
    }
    const missing = missingModalities(schema, this.deps.availability)
    if (missing.length > 0) {
      bump(agentMetrics.declines, 'envelope')
      await this.say(roomId, render.renderDecline(missing, menuQuestion(undefined, locale), locale))
      return { card: null, declined: this.transition(roomId, 'decline', null) }
    }
    const card = instantiateCard(schema, utterance, now)
    card.lastScore = confusionScore(card, schema)
    this.save(roomId, card)
    agentMetrics.cardsCreated += 1
    console.log('[movie-agent] card created room=%s family=%s score=%s', roomId, schema.id, card.lastScore.toFixed(3))
    return { card, declined: null }
  }

  /** Run the belief classifier, degrading to null on any failure (chatter). */
  private async classify(schema: FamilySchema | null, card: BeliefCard | null, utterance: string, roomId: string, locale: string): Promise<ClarifyVerdict | null> {
    if (schema === null) return null
    try {
      const reply = await this.deps.llm.clarifyTurn(buildBeliefPrompt(schema, card, utterance, locale), 'clarify', roomId)
      const verdict = parseBeliefReply(reply, schema)
      if (verdict === null) agentMetrics.parseFailures += 1
      return verdict
    } catch (error) {
      agentMetrics.parseFailures += 1
      this.deps.logger.warn('[movie-agent] classifier failed: %s', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /** Resolve a card's family schema (null when its family was removed). */
  private schemaOf(card: BeliefCard): FamilySchema | null {
    return this.deps.registry.schemas.get(card.schemaId) ?? null
  }

  /** The committed template's declared checkpoints (empty when none/unresolved). */
  private checkpointsOf(schema: FamilySchema): readonly Checkpoint[] {
    if (schema.planTemplate === '') return []
    return templateById(schema.planTemplate)?.checkpoints ?? []
  }

  /** A safe schema for render fallbacks (the universal floor, else a stub). */
  private fallbackSchema(): FamilySchema {
    return universalFamily(this.deps.registry.schemas) ?? {
      id: '_fallback',
      version: 0,
      displayName: 'Project',
      description: '',
      hints: [],
      requires: [],
      budget: { asks: 3, previewCredits: 0, stillsPerTurn: 0 },
      thresholds: { commit: 0.35, auto: 0.2, diminishing: 0.05 },
      planTemplate: '',
      questions: [],
      guidance: '',
      file: '',
    }
  }

  /** Persist a card. */
  private save(roomId: string, card: BeliefCard): void {
    this.deps.store.save(roomId, card)
  }

  /** Post one narration line + log it into memory. */
  private async say(roomId: string, text: string): Promise<void> {
    await this.deps.notifier.postText(roomId, text)
    this.deps.memory.append(roomId, { kind: 'outbound', text, by: 'bot' })
  }

  /**
   * Post the compact THINKING trace into the room (persisted, collapsible) and
   * keep the verbose chain-of-thought SERVER-SIDE only (diagnostics log). The
   * trace is best-effort: a notifier without `postThinking` (e.g. the isolated
   * verifier) degrades to log-only and never throws into the turn.
   */
  private async think(roomId: string, compact: string, verbose: string): Promise<void> {
    if (verbose !== '') console.log('[movie-agent] thinking room=%s: %s', roomId, verbose)
    await this.deps.notifier.postThinking?.(roomId, compact)
  }

  /** Build the gateway-compatible transition from a decision label + card. */
  private transition(roomId: string, action: string, card: BeliefCard | null, reason?: string): AgentTransition {
    const gate = this.deps.executor.pendingGate(roomId)
    return {
      decision: { action, ...(reason === undefined ? {} : { reason }) },
      dialogue: { phase: cardPhase(card) },
      agent: { phase: agentPhase(card, gate), subphase: agentSubphase(card, gate) },
    }
  }
}
