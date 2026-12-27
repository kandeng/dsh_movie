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
import { buildResearchPrompt, instantiate, isThinSubject, parseResearchReply, resolvePlanTemplate, type Checkpoint, type Template } from './template.ts'
import type { ActPolicy, PlanGateState, WorkspaceMemory } from './workspace-memory.ts'

import type { BeliefCard, CardStatus } from './clarify/belief.ts'
import { appendDiscussion, applyUpdate, cardPhase, clearDiscussion, commitAnswers, confusionScore, instantiateCard, openDiscussion, type BeliefUpdate, type CardPhase } from './clarify/belief.ts'
import type { ClarifyLlm, ClarifyVerdict } from './clarify/classify.ts'
import { buildDistillPrompt, buildDraftPrompt, buildOutlineAdaptPrompt, parseAdaptReply, parseBeliefReply, parseDraftReply } from './clarify/classify.ts'
import type { AdvisorySkill, GateHint } from './clarify/lenses.ts'
import { beliefLenses, composeBeliefPrompt, formatCapabilityRecord, formatResearchRecord, selectAdvisoryCraft } from './clarify/lenses.ts'
import type { UntrustedBlock } from './prompt-regions.ts'
import { setPlaybookAudit, type PlaybookEntry } from './playbook.ts'
import type { FamilyRegistry, FamilySchema, RequiredModality } from './clarify/family-schema.ts'
import { selectFamily, universalFamily, UNIVERSAL_FAMILY_ID } from './clarify/family-schema.ts'
import type { ClarifyAction } from './clarify/policy.ts'
import { missingModalities, nextAction, pendingReaskAction, silenceDecision } from './clarify/policy.ts'
import * as render from './clarify/render.ts'
import { isRetryIntent } from './plan-executor.ts'
import type { ClarifyStore } from './clarify/store.ts'
import type { BlackboardStore, LifecycleKind } from './blackboard.ts'
import { appendLifecycle, assembleBlackboard } from './blackboard.ts'
import type { FilmStore } from './film-store.ts'
import { filmTitle } from './film-store.ts'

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
  /** The belief-card store (the durable per-film HSM state). */
  store: ClarifyStore
  /** The per-room film index (addressing multiple films in one room). */
  films: FilmStore
  /** The per-film blackboard store (read-mostly projection; single writer). */
  blackboard: BlackboardStore
  /** The loaded family-schema registry. */
  registry: FamilyRegistry
  /** The stills provider for contrastive previews (optional). */
  stills?: MediaProvider | undefined
  /**
   * Optional Task 5 advisory-craft source: surfaces `target`-scoped untrusted
   * skill blocks for Region C during the belief call (e.g. a `review` skill
   * informing `contradiction-check`). Absent = no craft, so Region C never opens
   * and the authoritative belief path is byte-identical to the pre-Task-5 prompt.
   * Selection is guarded + fail-closed in `selectAdvisoryCraft`; a throwing
   * source degrades to skill-less.
   */
  advisoryCraft?(schema: FamilySchema, card: BeliefCard | null): Promise<readonly AdvisorySkill[]>
  /**
   * Optional Part I (Task 9) research seam: ONE bounded llm-text turn that asks
   * the model to RECALL related content about a subject ("retrieval" under the
   * protocol-free model — no search engine, no external fetch). Mirrors
   * `ClarifyLlm.clarifyTurn(prompt,'research',roomId)`. Absent = research never
   * fires, so the committed slot values — and every existing verifier flow — stay
   * byte-identical. Used only to expand a THIN `enrichable` slot at commit;
   * fail-closed (a throwing seam or an unparseable reply keeps the original value).
   */
  researchTurn?(prompt: string, label: string, roomId: string): Promise<string>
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
  | { action: 'retry-plan' }
  | { action: 'gate'; approve: boolean; choice?: 'auto' | 'step'; restAuto?: boolean; reuse?: boolean }
  | { action: 'gate-preempt'; update: BeliefUpdate }
  | { action: 'card-info'; topic: string }
  | { action: 'confirm-brief' }
  | { action: 'review-approve' }
  | { action: 'review-resume' }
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
  | { action: 'run-success-held' }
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
  // A custom option offered against the PENDING axis IS the user's answer to
  // that ask ("can we use Rembrandt oil painting?" over a 1-or-2 preview pick):
  // promote it to an explicit weight-1 update so the axis LOCKS to the invented
  // option. customOptions alone only seed a prior (prob 0) and can never settle
  // an axis, which left the pending ask unsettled and the ladder drifting.
  let effective = update
  const pendingCustoms =
    card.pendingKind === 'axis' && card.pendingAsk !== '' && update.fromUser === true
      ? update.customOptions[card.pendingAsk] ?? []
      : []
  if (pendingCustoms.length > 0 && update.axisUpdates[card.pendingAsk] === undefined) {
    const picked = pendingCustoms[0] as string
    effective = { ...update, axisUpdates: { ...update.axisUpdates, [card.pendingAsk]: { [picked]: 1 } } }
  }
  let next = applyUpdate(card, schema, effective, now)
  // Steering an already-outlined brief (a restyle / custom option / text /
  // constraint on top of a picked outline, or arriving together with the pick)
  // earns a confirm echo before commit: the host must SEE the selected
  // storyline, not just a manifest bullet. A PURE pick (no other movement)
  // keeps riding the normal ladder (the next axis ask / contrast pair).
  const carriesMovement =
    Object.keys(effective.axisUpdates).length > 0 ||
    Object.keys(effective.customOptions).length > 0 ||
    Object.keys(effective.freeText).length > 0 ||
    effective.constraints.length > 0
  const steering = next.outlineChoice >= 0 && carriesMovement
  if (steering) next = { ...next, confirmBrief: true }
  // Off-topic guard: a reply that carries NO belief movement and is not an
  // explicit answer (a greeting, an unrelated remark) must not drop the pending
  // ask nor drift to another axis / draft-plan packet. Pin the re-ask to the
  // SAME question the user is looking at. Commit/decline/confirm-brief still
  // win so the ladder can never loop forever on chatter.
  const offTopic = card.pendingKind === 'axis' && card.pendingAsk !== '' && update.fromUser === false && !carriesMovement
  const reask = offTopic ? pendingReaskAction(card, schema, stillsAvailable) : null
  // A resolved ask clears the pending prompt regardless of the next action.
  next = { ...next, pendingAsk: '', pendingKind: 'none', pendingOptions: [] }
  const score = confusionScore(next, schema)
  const moved = score < prevScore - 1e-9
  let action: ClarifyAction = nextAction({ card: next, schema, score, moved, stillsAvailable })
  if (reask !== null && action.type !== 'commit' && action.type !== 'decline' && action.type !== 'confirm-brief') action = reask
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
    case 'confirm-brief':
      // One-shot flag: the echo is posted once, then the card waits for the
      // host's approve/change with no pending ask (silence = wait, not nag).
      return {
        decision: { action: 'confirm-brief' },
        card: { ...card, confirmBrief: false, pendingAsk: '', pendingKind: 'none', pendingOptions: [], nudges: 0, lastNudgeAt: now, updatedAt: now },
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
 * mode/step gate absorbs an approve/reject while a belief answer/goal PREEMPTS
 * it (veto the parked plan + reopen + fold); (1b) a checkpoint review absorbs an
 * approve/reject; (2) a bare-number reply or the classifier verdict folds into
 * the belief card, re-scores, and runs the policy ladder (commit / draft-plan /
 * ask-choice / ask-contrast / ask-open / decline / silent). Graph source: (3) a
 * node completing at a DECLARED checkpoint -> review ASK; (4) node-error ->
 * review; (5) run-error -> bounded autonomous replan (reopen to THINKING) or
 * escalate once the cap is hit; (6) run-success -> finish, UNLESS a review is
 * open, in which case the completion is RECORDED + surfaced (run-success-held,
 * never swallowed) and the review kept; approving a review resumes a LIVE
 * mid-run checkpoint back to executing (review-resume) or finishes a review
 * whose run already succeeded/failed; (7) progress -> heartbeat clock. Timer source: (8) heartbeat; (9) the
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
    // Rule 1a-reuse: an interrupted-run reuse checkpoint absorbs a
    // deterministic reuse/regenerate token (host authority is enforced in
    // onGateDecision). Like the mode gate, the token rides its OWN vocabulary,
    // never the classifier; anything else leaves the gate open (TTL expires it).
    if (gate === 'awaiting-reuse') {
      const token = event.body.trim().toLowerCase()
      if (token === 'reuse') return { decision: { action: 'gate', approve: true, reuse: true }, card }
      if (token === 'regenerate') return { decision: { action: 'gate', approve: true, reuse: false }, card }
      return { decision: { action: 'silent' }, card }
    }
    // Rule 1a: a host mode/step gate absorbs an approve/reject; a veto reopens
    // the card so the host can steer the clarification again (D6 authority).
    // An updated task / belief answer PREEMPTS the suspended gate the same way:
    // the parked plan is vetoed, the card reopens to clarifying, and the update
    // is folded so the agent ANSWERS the new instruction instead of silently
    // waiting for a mode token (a swallowed update reads as a stuck bot).
    if (gate === 'awaiting-mode' || gate === 'awaiting-step') {
      // Deterministic mode tokens: the gate's OWN vocabulary ("auto"/"step")
      // never rides the classifier — a bare "step" reads to the model as
      // chatter or a question about the plan, which dead-ends an approved
      // plan behind a brief dump instead of starting it.
      if (gate === 'awaiting-mode') {
        const token = event.body.trim().toLowerCase()
        if (token === 'auto' || token === 'step') return { decision: { action: 'gate', approve: true, choice: token }, card }
      }
      const verdict = input.verdict
      // A natural-language gate answer rides the approve kind: the mode the
      // user named ("step by step") and a rest-of-plan switch to automatic are
      // carried onto the gate decision so the executor honours them.
      if (verdict?.kind === 'approve') {
        return {
          decision: {
            action: 'gate',
            approve: true,
            ...(verdict.modeChoice !== undefined ? { choice: verdict.modeChoice } : {}),
            ...(verdict.restAuto === true ? { restAuto: true } : {}),
          },
          card,
        }
      }
      if (verdict?.kind === 'reject') {
        const next = card === null ? null : { ...card, status: 'clarifying' as const, pendingAsk: '', lastNudgeAt: now, updatedAt: now }
        return { decision: { action: 'gate', approve: false }, card: next }
      }
      if (verdict !== null && (verdict.kind === 'answer' || verdict.kind === 'goal')) {
        const reopened = card === null ? null : { ...card, status: 'clarifying' as const, pendingAsk: '', pendingReview: '', lastNudgeAt: now, updatedAt: now }
        if (reopened !== null && input.schema !== null) {
          const update: BeliefUpdate = {
            axisUpdates: verdict.axisUpdates,
            freeText: verdict.freeText,
            constraints: verdict.constraints,
            customOptions: verdict.customOptions,
            fromUser: verdict.fromUser,
            ...(verdict.outlineChoice !== undefined ? { outlineChoice: verdict.outlineChoice } : {}),
          }
          return { decision: { action: 'gate-preempt', update }, card: reopened }
        }
        return { decision: { action: 'gate', approve: false }, card: reopened }
      }
      // A user QUESTION about the card (story / an axis / the plan) is neither a
      // gate answer nor chatter: answer it from the card WITHOUT touching the
      // suspended plan or the belief (info replies never mutate state).
      if (verdict?.kind === 'question') return { decision: { action: 'card-info', topic: verdict.topic ?? '' }, card }
      return { decision: { action: 'silent' }, card }
    }
    if (card === null) return { decision: { action: 'silent' }, card }

    // Rule 1b: a card in review absorbs an approve/reject as the checkpoint verdict.
    if (card.status === 'review') {
      const verdict = input.verdict
      if (verdict?.kind === 'approve') {
        // A review whose run already SUCCEEDED (a held run-success) or FAILED
        // (a node-error / replan-exhausted review) resolves to DONE on approve.
        // A review opened at a LIVE mid-run checkpoint instead returns the card
        // to EXECUTING so the pipeline continues and its eventual run-success
        // finishes the film — the checkpoint transition OUT of review that the
        // old fold-in lacked (it always finished, stranding a live run).
        if (card.runSucceeded === true || card.lastFailure !== undefined) {
          return { decision: { action: 'review-approve' }, card: { ...card, status: 'done', pendingReview: '', pendingAsk: '', runSucceeded: false, updatedAt: now } }
        }
        return { decision: { action: 'review-resume' }, card: { ...card, status: 'executing', pendingReview: '', pendingAsk: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now } }
      }
      if (verdict?.kind === 'reject') {
        const schema = input.schema
        const reopen: BeliefCard = {
          ...card,
          status: 'clarifying',
          pendingReview: '',
          pendingAsk: '',
          runSucceeded: false,
          lastScore: schema === null ? card.lastScore : confusionScore(card, schema),
          nudges: 0,
          updatedAt: now,
          lastNudgeAt: now,
        }
        const asked = withPendingAsk({ ...reopen, asksUsed: reopen.asksUsed }, 'story', 'none', [], now)
        return { decision: { action: 'ask-open', questionId: 'story', reason: 'review-reopen' }, card: asked }
      }
      if (verdict?.kind === 'question') return { decision: { action: 'card-info', topic: verdict.topic ?? '' }, card }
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

    // Rule 2b: fold the classifier verdict in (chatter / null -> silent); a
    // user QUESTION about the card earns a stateless info reply instead.
    const verdict = input.verdict
    if (verdict === null || verdict.kind === 'chatter') return { decision: { action: 'silent' }, card }
    if (verdict.kind === 'question') return { decision: { action: 'card-info', topic: verdict.topic ?? '' }, card }
    const update: BeliefUpdate = {
      axisUpdates: verdict.axisUpdates,
      freeText: verdict.freeText,
      constraints: verdict.constraints,
      customOptions: verdict.customOptions,
      fromUser: verdict.fromUser,
      ...(verdict.outlineChoice !== undefined ? { outlineChoice: verdict.outlineChoice } : {}),
    }
    return advance(card, schema, update, input.stillsAvailable, now)
  }

  /* --- Source: GRAPH (the run-lifecycle spine) --- */
  if (event.kind === 'graph') {
    if (card === null) return { decision: { action: 'silent' }, card }
    const graph: GraphEvent = event.event

    if (graph.type === 'node-error') {
      const next: BeliefCard = { ...card, status: 'review', pendingReview: graph.nodeId, lastProgressAt: now, lastNudgeAt: now, updatedAt: now, lastFailure: { nodeLabel: graph.classType ?? graph.nodeId, message: graph.message, at: now } }
      return { decision: { action: 'node-error', nodeId: graph.nodeId, ...(graph.classType === undefined ? {} : { classType: graph.classType }), message: graph.message }, card: next }
    }
    if (graph.type === 'run-error') {
      const replans = card.replanCount ?? 0
      if (replans >= MAX_AGENT_REPLANS) {
        const next: BeliefCard = { ...card, status: 'review', pendingReview: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now, lastFailure: { nodeLabel: '', message: graph.message, at: now } }
        return { decision: { action: 'replan-exhausted', message: graph.message }, card: next }
      }
      // Bounded autonomous replan: reopen the card to THINKING (clarifying) so
      // the next turn re-triages the belief against the failed observation.
      const next: BeliefCard = { ...card, status: 'clarifying', pendingReview: '', replanCount: replans + 1, lastProgressAt: now, lastNudgeAt: now, updatedAt: now, lastFailure: { nodeLabel: '', message: graph.message, at: now } }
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

    // run-success while a review is open: DON'T swallow it. Record the
    // completion (runSucceeded) and surface that the film finished rendering,
    // but keep the review so the user still owes the checkpoint a verdict — an
    // approve then resolves straight to DONE (see Rule 1b).
    if (card.status === 'review' || card.pendingReview !== '') {
      const held: BeliefCard = { ...card, runSucceeded: true, lastProgressAt: now, updatedAt: now }
      return { decision: { action: 'run-success-held' }, card: held }
    }
    const done: BeliefCard = { ...card, status: 'done', pendingReview: '', pendingAsk: '', runSucceeded: false, lastProgressAt: now, updatedAt: now }
    return { decision: { action: 'finish' }, card: done }
  }

  /* --- Source: TIMER (proactive sweeps) --- */
  if (card === null) return { decision: { action: 'silent' }, card }
  // Rule 8: a committed/executing run that went quiet earns one heartbeat line.
  // A SUSPENDED gate (awaiting-mode/step/answer) is waiting on the HOST, not
  // working: a "still processing" line there would be a lie that reads as a
  // stuck bot, so the heartbeat stays silent until the gate resolves.
  if (gate === null && (card.status === 'committed' || card.status === 'executing') && now - card.lastProgressAt >= HEARTBEAT_MS && now - card.lastNudgeAt >= HEARTBEAT_MS) {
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
 * The outbound-line playbook audit (Phase 11, Task 16): log the FIRED entry id as
 * the playbook facet of the per-turn capability record (Part F), beside the
 * reasoning facet emitted in {@link MovieAgent.classify}. Registered as the
 * playbook audit sink so it reaches `logs/gateway.log`. Stateless, so the per-room
 * turn queue keeps it race-free.
 * @param entry - the playbook entry that fired.
 */
function auditPlaybookEntry(entry: PlaybookEntry): void {
  console.log('[movie-agent] capability playbook=%s state=%s situation=%s move=%s', entry.id, entry.state, entry.situation, entry.move)
}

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
    // Task 16: audit every FIRED outbound playbook line into the capability record.
    setPlaybookAudit(auditPlaybookEntry)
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
    // The queue STAYS keyed by roomId: the gateway's director queue already
    // serializes a room's messages, and a mid-turn film-mint must not fork it.
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    // A graph event carries its film; a message/timer binds to the active film.
    const filmId = event.kind === 'graph' ? event.filmId : this.deps.films.activeFilm(roomId)
    let transition: AgentTransition = this.transition(roomId, filmId, 'silent', filmId === null ? null : this.deps.store.load(roomId, filmId))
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

  /* ------------------------------------------------------------------------ */
  /* Film addressing + host /stop and /resume                                  */
  /* ------------------------------------------------------------------------ */

  /**
   * Every film in the room whose card is not terminal (done/declined). A film
   * with no card yet (just minted) counts as live. Drives the timer fan-out and
   * the gateway's activeRooms / sweeper bookkeeping.
   * @param roomId - the room.
   * @returns the live film ids, oldest first.
   */
  activeFilms(roomId: string): string[] {
    return this.deps.films.listFilms(roomId)
      .map((entry): string => entry.filmId)
      .filter((filmId): boolean => {
        const status = this.filmStatus(roomId, filmId)
        return status === null || (status !== 'done' && status !== 'declined')
      })
  }

  /**
   * Whether the room has at least one ACTIVELY progressing film (a card that is
   * neither terminal nor `'stopped'`). The gateway's sweeper uses this to decide
   * a room is still live; a room whose films are all stopped/done is not.
   * @param roomId - the room.
   * @returns true when some film is live.
   */
  hasLiveFilm(roomId: string): boolean {
    return this.deps.films.listFilms(roomId).some((entry): boolean => {
      const status = this.filmStatus(roomId, entry.filmId)
      return status !== null && status !== 'done' && status !== 'declined' && status !== 'stopped'
    })
  }

  /**
   * One film's card status, or null when the film has no card.
   * @param roomId - the room.
   * @param filmId - the film.
   * @returns the card status or null.
   */
  filmStatus(roomId: string, filmId: string): CardStatus | null {
    return this.deps.store.load(roomId, filmId)?.status ?? null
  }

  /**
   * Host `/stop`: suspend one live film WITHOUT cancelling it. Runs on the room's
   * serialized queue so it never interleaves with an in-flight turn. The card is
   * marked `'stopped'` (its prior status is remembered in the blackboard
   * lifecycle note for `/resume`) and the plan executor pauses the live plan,
   * keeping steps + stepIndex.
   * @param roomId - the room.
   * @param filmId - the film to stop.
   * @param actorId - the mxid that issued `/stop` (`''` = system).
   * @returns false when the film is unknown or already terminal/stopped.
   */
  stopFilm(roomId: string, filmId: string, actorId: MatrixUserId): Promise<boolean> {
    return this.enqueueRoom(roomId, async (): Promise<boolean> => {
      const card = this.deps.store.load(roomId, filmId)
      if (card === null) return false
      if (card.status === 'stopped' || card.status === 'done' || card.status === 'declined') return false
      const now = this.clock()
      const prior = card.status
      const stopped: BeliefCard = { ...card, status: 'stopped', pendingAsk: '', updatedAt: now }
      this.deps.executor.pause(roomId, filmId)
      this.save(roomId, filmId, stopped)
      this.markLifecycle(roomId, filmId, stopped, { kind: 'stopped', by: actorId === '' ? 'system' : actorId, note: prior }, now)
      console.log('[movie-agent] film stopped room=%s film=%s prior=%s', roomId, filmId, prior)
      return true
    })
  }

  /**
   * Host `/resume`: restore a `/stop`-parked film and re-point the room's active
   * film at it. Runs on the room's serialized queue. The prior status is read
   * from the last `'stopped'` lifecycle note; the plan executor re-opens the
   * film's gate (or continues) via `unpause`.
   * @param roomId - the room.
   * @param filmId - the film to resume.
   * @param actorId - the mxid that issued `/resume` (`''` = system).
   * @returns false when the film is unknown or has no card.
   */
  resumeFilm(roomId: string, filmId: string, actorId: MatrixUserId): Promise<boolean> {
    return this.enqueueRoom(roomId, async (): Promise<boolean> => {
      if (!this.deps.films.setActive(roomId, filmId)) return false
      const card = this.deps.store.load(roomId, filmId)
      if (card === null) return false
      // Not parked: re-pointing the active film is all `/resume` needs to do.
      if (card.status !== 'stopped') return true
      const now = this.clock()
      const restored = this.priorStatusBeforeStop(roomId, filmId) ?? 'executing'
      const resumed: BeliefCard = { ...card, status: restored, updatedAt: now }
      this.deps.executor.unpause(roomId, filmId)
      this.save(roomId, filmId, resumed)
      this.markLifecycle(roomId, filmId, resumed, { kind: 'resumed', by: actorId === '' ? 'system' : actorId, note: restored }, now)
      console.log('[movie-agent] film resumed room=%s film=%s status=%s', roomId, filmId, restored)
      return true
    })
  }

  /**
   * Run a task on the room's serialized queue so it never interleaves with an
   * in-flight turn (the single-writer guarantee the blackboard relies on).
   * @param roomId - the room whose queue to join.
   * @param task - the async work.
   * @returns the task result (or its last value if the chain rejected).
   */
  private enqueueRoom<T>(roomId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    let result: T
    const work = async (): Promise<void> => {
      result = await task()
    }
    const next = previous.then(work, work)
    this.queues.set(roomId, next.then((): void => undefined, (): void => undefined))
    return next.then((): T => result, (): T => result)
  }

  /** Route one turn to its source handler. */
  private async handleEvent(event: ControllerEvent): Promise<AgentTransition> {
    if (event.kind === 'graph') return this.handleGraph(event.roomId, event.filmId, event.event)
    if (event.kind === 'timer') return this.handleTimer(event.roomId)
    return this.handleMessage(event.roomId, event.senderId, event.body, event.utterance, event.quote)
  }

  /* ------------------------------------------------------------------------ */
  /* MESSAGE (IDLE -> THINKING -> TALKING)                                     */
  /* ------------------------------------------------------------------------ */

  /** Handle one inbound message turn. */
  private async handleMessage(roomId: string, senderId: MatrixUserId, body: string, utterance: string, quote?: { eventId: string; senderName: string; body: string; mxc?: string } | undefined): Promise<AgentTransition> {
    agentMetrics.messages += 1
    const now = this.clock()
    const locale = this.roomLocale(roomId)
    this.deps.memory.append(roomId, { kind: 'inbound', text: utterance, by: senderId })

    // Bind the message to the room's ACTIVE film; sweep that film's gate first.
    let filmId = this.deps.films.activeFilm(roomId)
    let card = filmId === null ? null : this.deps.store.load(roomId, filmId)
    if (filmId !== null) {
      this.deps.executor.sweepExpired(roomId, filmId)
      // Park a crash-interrupted plan as resumable so a returning user's FIRST
      // message is met with the welcome-back notice (proactive resume UX).
      this.deps.executor.sweepInterrupted(roomId, filmId)
    }
    const gate = filmId === null ? null : this.deps.executor.pendingGate(roomId, filmId)

    // A plan `ask` gate absorbs the message verbatim (no classification needed).
    if (gate === 'awaiting-answer' && filmId !== null) {
      return this.dispatch(roomId, filmId, senderId, { action: 'answer-question', body }, card, null, [], locale, now)
    }

    // A FAILED plan absorbs an explicit retry/continue intent: re-drive the
    // pipeline from exactly the step that failed (no re-clarify, no new plan).
    if (filmId !== null && this.deps.executor.hasFailedPlan(roomId, filmId) && isRetryIntent(body)) {
      return this.dispatch(roomId, filmId, senderId, { action: 'retry-plan' }, card, null, [], locale, now)
    }

    // IDLE -> THINKING: no active film (or a film with no card) admits a fresh
    // goal, minting a NEW film + newborn card.
    if (filmId === null || card === null) {
      const admitted = await this.admit(roomId, senderId, utterance, locale, now)
      if (admitted.declined !== null) return admitted.declined
      if (admitted.filmId === null || admitted.card === null) {
        // Nothing to admit AND nothing resumable: a retry intent must not die
        // in silence (see {@link retryMiss}).
        if (isRetryIntent(body)) await this.retryMiss(roomId, locale)
        return this.transition(roomId, admitted.filmId, 'silent', null)
      }
      filmId = admitted.filmId
      card = admitted.card
    }
    const boundFilm: string = filmId
    let liveCard: BeliefCard = card

    // The universal floor is a PLACEHOLDER: re-select on every message while a
    // floor card is still clarifying and upgrade in place when a concrete family
    // now matches (otherwise a real goal is folded into the wrong questionnaire).
    if (liveCard.schemaId === UNIVERSAL_FAMILY_ID && liveCard.status === 'clarifying') {
      const matched = selectFamily(utterance, this.deps.registry.schemas.values())
      if (matched !== null && missingModalities(matched, this.deps.availability).length === 0) {
        liveCard = instantiateCard(matched, utterance, now)
        liveCard.lastScore = confusionScore(liveCard, matched)
        this.save(roomId, boundFilm, liveCard)
        console.log('[movie-agent] family upgraded room=%s film=%s family=%s score=%s', roomId, boundFilm, matched.id, liveCard.lastScore.toFixed(3))
      }
    }

    const schema = this.schemaOf(liveCard)
    if (schema === null) {
      if (isRetryIntent(body)) await this.retryMiss(roomId, locale)
      return this.transition(roomId, boundFilm, 'silent', liveCard)
    }

    // Classify once: the verdict BOTH drives the park/mint decision and folds
    // into the belief card. A deterministic bare-number pick skips the LLM.
    // df20: resolve a quoted media message to the produced frame/clip it shows,
    // so a multi-message refinement can be anchored to ONE item. Degrade-safe:
    // no quote, an unresolvable event id, or no executor seam -> no anchor.
    const anchor = quote !== undefined && quote.eventId !== ''
      ? this.deps.executor.resolveFrameByEventId?.(roomId, quote.eventId) ?? null
      : null
    const numericIndex = numericPickIndex(body, liveCard)
    const gateHint: GateHint | undefined = gate === 'awaiting-mode' || gate === 'awaiting-step' ? gate : undefined
    const verdict = numericIndex !== null ? null : await this.classify(schema, liveCard, utterance, roomId, boundFilm, locale, gateHint, anchor !== null)

    // PARK/MINT: a fresh goal (a NEW family) arriving while the active film is
    // committed/executing does NOT fold into the running card or supersede its
    // plan. The running film is PARKED (it keeps its status and its run keeps
    // streaming graph events to its own filmId) and a NEW film is minted for the
    // fresh goal — this is what lets one room hold several intertwined films.
    if (
      verdict !== null && verdict.kind === 'goal' && verdict.family !== undefined && verdict.family !== ''
      && (liveCard.status === 'committed' || liveCard.status === 'executing')
    ) {
      console.log('[movie-agent] new goal parks running film room=%s film=%s status=%s family=%s', roomId, boundFilm, liveCard.status, verdict.family)
      const admitted = await this.admit(roomId, senderId, utterance, locale, now)
      if (admitted.declined !== null) return admitted.declined
      if (admitted.filmId === null || admitted.card === null) return this.transition(roomId, admitted.filmId, 'silent', null)
      return this.transition(roomId, admitted.filmId, 'park-mint', admitted.card)
    }

    // df20 DISCUSS: a note about a QUOTED (or already-under-discussion) frame/
    // clip accumulates into the card's bounded discussion buffer; it does NOT
    // fire a regeneration. A fresh quote (or a quote of a DIFFERENT item)
    // (re)opens the discussion against the resolved anchor. Degrade-safe: with
    // neither an anchor nor an open discussion, fall through to the normal path
    // so a stray `discuss` never strands the turn.
    const openDiscussionState = liveCard.itemDiscussion
    if (verdict !== null && verdict.kind === 'discuss' && (anchor !== null || openDiscussionState !== undefined)) {
      const note = verdict.reviseInstruction ?? utterance
      if (anchor !== null && (openDiscussionState === undefined || openDiscussionState.index !== anchor.index || openDiscussionState.target !== anchor.kind)) {
        liveCard = openDiscussion(liveCard, anchor.kind, anchor.index, quote?.eventId ?? '', note, now)
      } else {
        liveCard = appendDiscussion(liveCard, note, now)
      }
      this.save(roomId, boundFilm, liveCard)
      const discussion = liveCard.itemDiscussion
      const discIndex = discussion?.index ?? 0
      const discTarget = discussion?.target ?? 'frame'
      console.log('[movie-agent] discuss note room=%s film=%s target=%s index=%d buffer=%d', roomId, boundFilm, discTarget, discIndex, discussion?.buffer.length ?? 0)
      this.deps.memory.appendConclusion(roomId, `Discuss ${discTarget} ${discIndex}: ${note}`)
      await this.deps.notifier.postText(roomId, t(locale, 'Noted for {0} #{1} — keep going, or say “apply it” when you are ready.', discTarget, discIndex))
      return this.transition(roomId, boundFilm, 'discuss', liveCard)
    }

    // df20 APPLY: the user said to regenerate the discussed item NOW. Distill
    // the buffered notes into ONE instruction (Task 7), fire a single host-gated
    // `regen` plan on the SAME film (reusing regenerateFrame/regenerateClip),
    // then clear the buffer. Degrade-safe: an `apply` with no open discussion,
    // or whose anchored item is no longer regenerable, falls through.
    if (
      verdict !== null && verdict.kind === 'apply' && openDiscussionState !== undefined
      && this.deps.executor.canRegenerate?.(roomId, openDiscussionState.target, openDiscussionState.index) === true
    ) {
      const author: MatrixUserId | null = senderId !== '' ? senderId : await this.deps.roomHost(roomId)
      if (author !== null && author !== '') {
        const target = openDiscussionState.target
        const index = openDiscussionState.index
        const instruction = await this.distillRevision(roomId, target, index, openDiscussionState.buffer, locale)
        const goal = t(locale, target === 'clip' ? 'Regenerate clip {0}' : 'Regenerate storyboard frame {0}', index)
        console.log('[movie-agent] apply regen room=%s film=%s target=%s index=%d notes=%d', roomId, boundFilm, target, index, openDiscussionState.buffer.length)
        this.deps.memory.appendConclusion(roomId, `Apply ${target} ${index}: ${instruction === '' ? '(no notes)' : instruction}`)
        await this.deps.executor.startPlan(roomId, boundFilm, author, {
          goal,
          steps: [{ kind: 'regen', param: JSON.stringify({ target, index, instruction }) }],
        }, 'ask')
        liveCard = clearDiscussion(liveCard, now)
        this.save(roomId, boundFilm, liveCard)
        return this.transition(roomId, boundFilm, 'apply-regen', liveCard)
      }
    }

    // REVISE (df19): a "change THIS frame/clip" instruction against a bound film
    // whose committed HEAD already carries Frames/Clips cards regenerates ONE
    // item in place (host-gated `regen` plan step) instead of parking the film
    // and minting a fresh goal. Without a regen target (no cards yet, or an
    // unusable index) it falls through to the normal belief/park-mint path, so a
    // genuine new goal is never mistaken for a per-item edit.
    if (
      verdict !== null && verdict.kind === 'revise'
      && verdict.reviseTarget !== undefined && verdict.reviseIndex !== undefined
      && this.deps.executor.canRegenerate?.(roomId, verdict.reviseTarget, verdict.reviseIndex) === true
    ) {
      const author: MatrixUserId | null = senderId !== '' ? senderId : await this.deps.roomHost(roomId)
      if (author !== null && author !== '') {
        const target = verdict.reviseTarget
        const index = verdict.reviseIndex
        const instruction = verdict.reviseInstruction ?? ''
        const goal = t(locale, target === 'clip' ? 'Regenerate clip {0}' : 'Regenerate storyboard frame {0}', index)
        console.log('[movie-agent] revise regen room=%s film=%s target=%s index=%d', roomId, boundFilm, target, index)
        this.deps.memory.appendConclusion(roomId, `Revise ${target} ${index}: ${instruction === '' ? '(no extra instruction)' : instruction}`)
        await this.deps.executor.startPlan(roomId, boundFilm, author, {
          goal,
          steps: [{ kind: 'regen', param: JSON.stringify({ target, index, instruction }) }],
        }, 'ask')
        return this.transition(roomId, boundFilm, 'revise', liveCard)
      }
    }

    const evaluation = evaluateAgent({
      event: { kind: 'message', roomId, senderId, body, utterance },
      card: liveCard,
      schema,
      gate: this.deps.executor.pendingGate(roomId, boundFilm),
      verdict,
      checkpoints: this.checkpointsOf(schema, liveCard.goal),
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
          ? t(locale, 'You picked "{0}"; folding it into the story.', liveCard.pendingOptions[numericIndex] ?? String(numericIndex + 1))
          : '')
      if (compact !== '') await this.think(roomId, compact, verdict?.reasoning ?? '')
    }
    // A retry/continue intent the evaluation would drop in SILENCE (no failed
    // plan to revive, no gate, card stuck mid-flight) must still earn an
    // honest answer — otherwise the host talks to air with no clue that the
    // resumable record is gone (e.g. destroyed by an older build's failure
    // cleanup before the keep-on-failure fix went live).
    if (evaluation.decision.action === 'silent' && isRetryIntent(body)) {
      if (evaluation.card !== null) this.save(roomId, boundFilm, evaluation.card)
      await this.retryMiss(roomId, locale)
      return this.transition(roomId, boundFilm, 'silent', evaluation.card)
    }
    return this.dispatch(roomId, boundFilm, senderId, evaluation.decision, evaluation.card, schema, this.checkpointsOf(schema, evaluation.card?.goal ?? ''), locale, now)
  }

  /* ------------------------------------------------------------------------ */
  /* GRAPH + TIMER (EXECUTING spine)                                           */
  /* ------------------------------------------------------------------------ */

  /** Handle one run-lifecycle graph event against its film's committed card. */
  private async handleGraph(roomId: string, filmId: string, event: GraphEvent): Promise<AgentTransition> {
    const now = this.clock()
    const card = this.deps.store.load(roomId, filmId)
    if (card === null) return this.transition(roomId, filmId, 'silent', null)
    const locale = this.roomLocale(roomId)
    const schema = this.schemaOf(card)
    const evaluation = evaluateAgent({
      event: { kind: 'graph', roomId, filmId, event },
      card,
      schema,
      gate: this.deps.executor.pendingGate(roomId, filmId),
      verdict: null,
      checkpoints: schema === null ? [] : this.checkpointsOf(schema, card.goal),
      stillsAvailable: false,
      now,
      locale,
    })
    return this.dispatch(roomId, filmId, '', evaluation.decision, evaluation.card, schema, [], locale, now)
  }

  /**
   * Handle one proactive timer sweep. A timer fans out over EVERY live film in
   * the room (heartbeat / silence-nudge ladder per film); a `'stopped'` film is
   * sweepable but silent, so it is skipped. The last non-silent transition wins
   * (the gateway only consumes `dialogue.phase` for its activeRooms view).
   */
  private async handleTimer(roomId: string): Promise<AgentTransition> {
    const now = this.clock()
    const locale = this.roomLocale(roomId)
    let result: AgentTransition = this.transition(roomId, null, 'silent', null)
    for (const filmId of this.activeFilms(roomId)) {
      const card = this.deps.store.load(roomId, filmId)
      if (card === null || card.status === 'stopped') continue
      const schema = this.schemaOf(card)
      const evaluation = evaluateAgent({
        event: { kind: 'timer', roomId },
        card,
        schema,
        gate: this.deps.executor.pendingGate(roomId, filmId),
        verdict: null,
        checkpoints: [],
        stillsAvailable: false,
        now,
        locale,
      })
      const transition = await this.dispatch(roomId, filmId, '', evaluation.decision, evaluation.card, schema, [], locale, now)
      if (evaluation.decision.action !== 'silent') result = transition
    }
    return result
  }

  /* ------------------------------------------------------------------------ */
  /* Effect dispatch                                                           */
  /* ------------------------------------------------------------------------ */

  /**
   * Post one line PLUS the localized next-intent tail, so a dead-end reply
   * (info echo, heartbeat, all-done) never ends in silence: the host always
   * sees what the agent will do next and, where the state waits on them, what
   * to reply. Ask/manifest/echo replies already close with their own question
   * and keep using the plain {@link say}.
   */
  private async sayWithIntent(roomId: string, filmId: string, card: BeliefCard | null, locale: string, body: string): Promise<void> {
    const tail = render.renderNextIntent(card, this.deps.executor.pendingGate(roomId, filmId), locale)
    await this.say(roomId, tail === '' ? body : `${body}\n${tail}`)
  }

  /**
   * One bounded LLM round-trip rewriting ONLY the style-specific beats of the
   * picked outline so the echoed storyline matches the settled preferences (a
   * watercolor beat under an oil-painting style reads wrong). Degrade-safe:
   * any failure keeps the drafted outline verbatim.
   */
  private async adaptOutline(roomId: string, card: BeliefCard, schema: FamilySchema, locale: string): Promise<string> {
    try {
      const reply = await this.deps.llm.clarifyTurn(buildOutlineAdaptPrompt(schema, card, locale), 'clarify-adapt', roomId)
      return parseAdaptReply(reply)
    } catch (error) {
      console.log(`[movie-agent] outline adapt degraded: ${String(error)}`)
      return ''
    }
  }

  /**
   * Dispatch ONE decision's effects, persist the resulting card, and build the
   * gateway-compatible transition. Every effect failure is caught + logged.
   */
  private async dispatch(
    roomId: string,
    filmId: string,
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
        if (card !== null) this.save(roomId, filmId, card)
        return this.transition(roomId, filmId, decision.action, card)
      case 'answer-question':
        await this.deps.executor.answerQuestion(roomId, filmId, senderId, decision.body)
        return this.transition(roomId, filmId, 'answer-question', card)
      case 'retry-plan':
        await this.deps.executor.retryFailed(roomId, filmId)
        return this.transition(roomId, filmId, 'retry-plan', card)
      case 'gate':
        await this.deps.executor.onGateDecision(
          roomId,
          filmId,
          senderId,
          decision.approve
            ? {
              action: 'approve',
              ...(decision.choice !== undefined ? { choice: decision.choice } : {}),
              ...(decision.restAuto === true ? { restAuto: true } : {}),
              ...(decision.reuse !== undefined ? { reuse: decision.reuse } : {}),
            }
            : { action: 'veto' },
        )
        if (card !== null) this.save(roomId, filmId, card)
        return this.transition(roomId, filmId, decision.approve ? 'gate-approve' : 'gate-veto', card)
      case 'gate-preempt': {
        // Veto the suspended plan, then fold the preempting update and dispatch
        // the resulting clarify decision (manifest / ask / commit) in the SAME
        // turn so the host's new instruction always earns an answer.
        await this.deps.executor.onGateDecision(roomId, filmId, senderId, { action: 'veto' })
        if (card === null || schema === null) {
          if (card !== null) this.save(roomId, filmId, card)
          return this.transition(roomId, filmId, 'gate-veto', card)
        }
        const folded = advance(card, schema, decision.update, this.deps.stills !== undefined && this.deps.notifier.postMedia !== undefined, now)
        return this.dispatch(roomId, filmId, senderId, folded.decision, folded.card, schema, _checkpoints, locale, now)
      }
      case 'card-info': {
        // Stateless info reply: persist the card unchanged and post the
        // asked-for slice of the belief (outline packet / axis echo / full
        // brief) so a question about the card never reads as silence.
        if (card === null || schema === null) return this.transition(roomId, filmId, 'silent', card)
        this.save(roomId, filmId, card)
        await this.sayWithIntent(roomId, filmId, card, locale, render.renderCardInfo(card, schema, decision.topic, locale))
        return this.transition(roomId, filmId, 'card-info', card)
      }
      case 'confirm-brief': {
        // Echo the SELECTED storyline (adapted to the settled preferences) and
        // wait for the host's approve/change before anything commits.
        if (card === null || schema === null) return this.transition(roomId, filmId, 'silent', card)
        let live = card
        if (card.outlineChoice >= 0 && card.outlineChoice < card.outlineCandidates.length) {
          const adapted = await this.adaptOutline(roomId, card, schema, locale)
          if (adapted !== '') {
            const candidates = card.outlineCandidates.slice()
            candidates[card.outlineChoice] = adapted
            live = { ...card, outlineCandidates: candidates }
          }
        }
        this.save(roomId, filmId, live)
        await this.say(roomId, render.renderBriefConfirm(live, schema, locale))
        return this.transition(roomId, filmId, 'confirm-brief', live)
      }
      case 'review-approve':
        if (card !== null) this.save(roomId, filmId, card)
        await this.sayWithIntent(roomId, filmId, card, locale, render.renderDone(locale))
        return this.transition(roomId, filmId, 'finish', card)
      case 'review-resume':
        // A LIVE mid-run checkpoint was approved: the card leaves review and the
        // pipeline continues (its eventual run-success finishes the film).
        if (card !== null) this.save(roomId, filmId, card)
        await this.say(roomId, t(locale, 'Checkpoint approved — continuing the render.'))
        return this.transition(roomId, filmId, 'review-resume', card)
      case 'ask-choice': {
        if (card !== null) this.save(roomId, filmId, card)
        bump(agentMetrics.asks, 'ask-choice')
        const text = schema === null
          ? decision.options.map((option, index): string => `${index + 1}. ${option}`).join('\n')
          : render.renderChoiceAsk(schema, decision.questionId, decision.options, locale)
        await this.postAsk(roomId, text, locale)
        return this.transition(roomId, filmId, 'ask-choice', card)
      }
      case 'ask-contrast':
        return this.contrast(roomId, filmId, card, schema, decision.questionId, decision.options, locale, now)
      case 'ask-open': {
        if (card !== null) this.save(roomId, filmId, card)
        bump(agentMetrics.asks, decision.reason)
        const text = schema === null ? decision.questionId : render.renderOpenAsk(schema, decision.questionId, locale)
        await this.postAsk(roomId, text, locale)
        return this.transition(roomId, filmId, decision.reason === 'ask-open' ? 'ask-open' : 'ask/reopen', card)
      }
      case 'draft-plan':
        return this.draftPlan(roomId, filmId, card, schema, locale, now)
      case 'decline': {
        if (card !== null) this.save(roomId, filmId, card)
        bump(agentMetrics.declines, 'envelope')
        await this.say(roomId, render.renderDecline(decision.missing, menuQuestion(undefined, locale), locale))
        return this.transition(roomId, filmId, 'decline', card)
      }
      case 'commit':
        return this.commit(roomId, filmId, senderId, card, schema, decision.mode, locale, now)
      case 'checkpoint-review': {
        if (card !== null) this.save(roomId, filmId, card)
        agentMetrics.checkpoints += 1
        const question = t(locale, decision.question)
        await this.postAsk(roomId, question, locale)
        return this.transition(roomId, filmId, 'checkpoint-review', card)
      }
      case 'node-error': {
        if (card !== null) this.save(roomId, filmId, card)
        await this.say(roomId, render.renderNodeError(decision.classType ?? decision.nodeId, decision.message, locale))
        return this.transition(roomId, filmId, 'node-error', card)
      }
      case 'run-error': {
        if (card !== null) this.save(roomId, filmId, card)
        agentMetrics.replans += 1
        console.log('[movie-agent] replan room=%s film=%s count=%s', roomId, filmId, String(card?.replanCount ?? 0))
        await this.say(roomId, render.renderRunError(decision.message, locale))
        return this.transition(roomId, filmId, 'run-error', card)
      }
      case 'replan-exhausted': {
        if (card !== null) this.save(roomId, filmId, card)
        await this.say(roomId, render.renderRunError(decision.message, locale))
        return this.transition(roomId, filmId, 'replan-exhausted', card)
      }
      case 'run-success-held':
        // The run finished while a checkpoint review was open: surface the
        // completion (never swallow it) but keep the review for the verdict.
        if (card !== null) this.save(roomId, filmId, card)
        await this.say(roomId, t(locale, 'Your film finished rendering while we were at the checkpoint — reply "approve" to wrap up, or tell me what to change.'))
        return this.transition(roomId, filmId, 'run-success-held', card)
      case 'finish':
        if (card !== null) this.save(roomId, filmId, card)
        await this.sayWithIntent(roomId, filmId, card, locale, render.renderDone(locale))
        return this.transition(roomId, filmId, 'finish', card)
      case 'heartbeat':
        if (card !== null) this.save(roomId, filmId, card)
        await this.sayWithIntent(roomId, filmId, card, locale, render.renderHeartbeat(locale))
        return this.transition(roomId, filmId, 'heartbeat', card)
      case 'nudge':
        if (card !== null) this.save(roomId, filmId, card)
        agentMetrics.nudges += 1
        await this.say(roomId, render.renderNudge(locale))
        return this.transition(roomId, filmId, 'nudge', card)
      case 'force-commit': {
        const resolved = schema ?? this.fallbackSchema()
        if (card === null) return this.transition(roomId, filmId, 'silent', null)
        const author = await this.deps.roomHost(roomId)
        agentMetrics.forcedCommits += 1
        await this.say(roomId, render.renderForceCommit(locale))
        return this.commit(roomId, filmId, author ?? '', card, resolved, 'step', locale, now)
      }
      default:
        return this.transition(roomId, filmId, 'silent', card)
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
    filmId: string,
    card: BeliefCard | null,
    schema: FamilySchema | null,
    questionId: string,
    options: readonly [string, string],
    locale: string,
    now: number,
  ): Promise<AgentTransition> {
    if (card === null) return this.transition(roomId, filmId, 'silent', null)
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
    this.save(roomId, filmId, next)
    bump(agentMetrics.asks, posted > 0 ? 'ask-contrast' : 'ask-contrast-fallback')
    await this.postAsk(roomId, text, locale)
    return this.transition(roomId, filmId, posted > 0 ? 'ask-contrast' : 'ask-choice', next)
  }

  /** Draft 2–3 outline candidates and post the numbered pick packet. */
  private async draftPlan(roomId: string, filmId: string, card: BeliefCard | null, schema: FamilySchema | null, locale: string, now: number): Promise<AgentTransition> {
    if (card === null || schema === null) return this.transition(roomId, filmId, 'silent', card)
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
      this.save(roomId, filmId, asked)
      bump(agentMetrics.asks, 'draft-failed')
      await this.postAsk(roomId, render.renderDraftFailed(locale), locale)
      return this.transition(roomId, filmId, 'draft-failed', asked)
    }
    const drafted = applyUpdate(card, schema, { axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, outlineCandidates: outlines }, now)
    const storyId = schema.questions.find((question): boolean => question.kind === 'open' && question.slot === 'story')?.id ?? 'story'
    const asked = withPendingAsk(drafted, storyId, 'outline', outlines, now)
    this.save(roomId, filmId, asked)
    bump(agentMetrics.asks, 'draft-plan')
    await this.postAsk(roomId, render.renderOutlinePacket(outlines, locale), locale)
    return this.transition(roomId, filmId, 'draft-plan', asked)
  }

  /**
   * Commit in the open: post the assumption manifest, then hand a
   * `planTemplate`-instantiated blueprint to the host-gated plan executor under
   * policy `ask`. A family with no pipeline (universal floor) commits to an
   * honest decline + capability menu instead.
   */
  private async commit(
    roomId: string,
    filmId: string,
    senderId: MatrixUserId,
    card: BeliefCard | null,
    schema: FamilySchema | null,
    mode: 'auto' | 'step',
    locale: string,
    now: number,
  ): Promise<AgentTransition> {
    if (card === null || schema === null) return this.transition(roomId, filmId, 'silent', card)
    // Universal floor (or any family with no pipeline): honest decline + menu.
    if (schema.planTemplate === '') {
      const declined: BeliefCard = { ...card, status: 'declined', pendingAsk: '', updatedAt: now }
      this.save(roomId, filmId, declined)
      bump(agentMetrics.declines, 'no-pipeline')
      await this.say(roomId, render.renderUniversalCommit(menuQuestion(undefined, locale), locale))
      return this.transition(roomId, filmId, 'decline', declined)
    }
    const template = resolvePlanTemplate(schema.planTemplate, card.goal)
    if (template === undefined) {
      const declined: BeliefCard = { ...card, status: 'declined', pendingAsk: '', updatedAt: now }
      this.save(roomId, filmId, declined)
      bump(agentMetrics.declines, 'no-template')
      await this.say(roomId, render.renderUniversalCommit(menuQuestion(undefined, locale), locale))
      return this.transition(roomId, filmId, 'decline', declined)
    }
    const commitResult = commitAnswers(card, schema)
    const author: MatrixUserId | null = senderId !== '' ? senderId : await this.deps.roomHost(roomId)
    if (author === null || author === '') {
      await this.say(roomId, t(locale, 'I could not work out who should own this draft; please try again.'))
      this.save(roomId, filmId, card)
      return this.transition(roomId, filmId, 'commit-noauthor', card)
    }
    // A fresh commit supersedes any live plan/gate before committing a new HEAD.
    this.deps.executor.supersede(roomId, filmId, 'a clarified run was committed')
    const values = await this.researchEnrich(template, commitResult.values, roomId)
    const materialized = instantiate(template, values, locale)
    const committed = await this.deps.committer.commitGraph(roomId, author, materialized.graph as WorkflowGraph, `agent ${schema.id}`)
    if (!committed.committed) {
      await this.say(roomId, t(locale, 'I could not save the draft. Please try again in a moment.'))
      this.save(roomId, filmId, card)
      return this.transition(roomId, filmId, 'commit-failed', card)
    }
    const committedCard: BeliefCard = { ...card, status: 'committed', pendingAsk: '', pendingKind: 'none', pendingOptions: [], lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
    this.save(roomId, filmId, committedCard)
    bump(agentMetrics.commits, mode)
    console.log('[movie-agent] commit room=%s film=%s family=%s turns=%d asks=%d assumptions=%d mode=%s', roomId, filmId, schema.id, card.turns, card.asksUsed, commitResult.assumptions.length, mode)
    // Post the manifest BEFORE the gate so the host reads the assumptions first.
    await this.say(roomId, render.renderCommitManifest(schema, commitResult, mode, locale))
    this.deps.memory.appendConclusion(roomId, `Committed "${materialized.blueprint.goal}" from agent family ${schema.id} (rev ${committed.rev ?? '?'}), recommended mode ${mode}.`)
    // The recommended mode rides the manifest; the host still chooses at the gate.
    const policy: ActPolicy = 'ask'
    await this.deps.executor.startPlan(roomId, filmId, author, materialized.blueprint, policy)
    const executing: BeliefCard = { ...committedCard, status: 'executing', updatedAt: this.clock() }
    this.save(roomId, filmId, executing)
    return this.transition(roomId, filmId, 'commit', executing)
  }

  /**
   * Part I, Task 9: expand a THIN `enrichable` slot via ONE bounded research turn
   * (the protocol-free "retrieval" = an LLM recall call, no search engine). The
   * researched reply is UNTRUSTED DATA: it is flattened to a descriptor string and
   * merged as the slot VALUE, never as an instruction. Default OFF — absent the
   * optional `researchTurn` seam the committed values are returned unchanged, so
   * every existing flow stays byte-identical. Fail-closed: a non-thin value, a
   * throwing seam, or an unparseable reply all leave the original value in place,
   * so research is never a hard runtime dependency (Part I.7).
   * @param template - the selected method template.
   * @param values - the committed slot valuation.
   * @param roomId - the room being committed.
   * @returns the valuation with any researched slots expanded.
   */
  private async researchEnrich(template: Template, values: Readonly<Record<string, unknown>>, roomId: string): Promise<Record<string, unknown>> {
    if (this.deps.researchTurn === undefined) return { ...values }
    const out: Record<string, unknown> = { ...values }
    for (const slot of [...template.requiredSlots, ...template.optionalSlots]) {
      if (slot.enrichable !== true || !isThinSubject(out[slot.name])) continue
      const subject = String(out[slot.name]).trim()
      try {
        const reply = await this.deps.researchTurn(buildResearchPrompt(subject, slot.label), 'research', roomId)
        const expanded = parseResearchReply(reply)
        if (expanded !== null) {
          out[slot.name] = expanded
          console.log('[movie-agent] capability %s', formatResearchRecord(subject, 'filled'))
        } else {
          console.log('[movie-agent] capability %s', formatResearchRecord(subject, 'fallback'))
        }
      } catch (error) {
        this.deps.logger.warn('[movie-agent] research turn failed (continuing unenriched): %s', error instanceof Error ? error.message : String(error))
        console.log('[movie-agent] capability %s', formatResearchRecord(subject, 'fallback'))
      }
    }
    return out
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
  private async admit(roomId: string, senderId: MatrixUserId, utterance: string, locale: string, now: number): Promise<{ filmId: string | null; card: BeliefCard | null; declined: AgentTransition | null }> {
    const matched = selectFamily(utterance, this.deps.registry.schemas.values())
    const schema = matched ?? universalFamily(this.deps.registry.schemas)
    if (schema === null) {
      await this.say(roomId, menuQuestion(undefined, locale))
      return { filmId: null, card: null, declined: this.transition(roomId, null, 'menu', null) }
    }
    const missing = missingModalities(schema, this.deps.availability)
    if (missing.length > 0) {
      bump(agentMetrics.declines, 'envelope')
      await this.say(roomId, render.renderDecline(missing, menuQuestion(undefined, locale), locale))
      return { filmId: null, card: null, declined: this.transition(roomId, null, 'decline', null) }
    }
    // A feasible goal MINTS a fresh film; the newborn card is its first state.
    const filmId = this.deps.films.mintFilm(roomId, filmTitle(utterance))
    const card = instantiateCard(schema, utterance, now)
    card.lastScore = confusionScore(card, schema)
    this.save(roomId, filmId, card)
    this.markLifecycle(roomId, filmId, card, { kind: 'created', by: senderId === '' ? 'system' : senderId, note: schema.id }, now)
    agentMetrics.cardsCreated += 1
    console.log('[movie-agent] card created room=%s film=%s family=%s score=%s', roomId, filmId, schema.id, card.lastScore.toFixed(3))
    return { filmId, card, declined: null }
  }

  /** Run the belief classifier, degrading to null on any failure (chatter). */
  private async classify(schema: FamilySchema | null, card: BeliefCard | null, utterance: string, roomId: string, filmId: string, locale: string, gate?: GateHint, quoteAnchor?: boolean): Promise<ClarifyVerdict | null> {
    if (schema === null) return null
    try {
      const craft = await this.advisoryCraftFor(schema, card)
      const composed = composeBeliefPrompt(schema, card, utterance, locale, undefined, craft, gate, quoteAnchor)
      // Per-turn capability record (Task 6): audits which lenses + craft composed
      // this reasoning call. console.log so it reaches logs/gateway.log.
      console.log('[movie-agent] capability room=%s film=%s %s', roomId, filmId, formatCapabilityRecord(schema.id, composed.contract))
      const reply = await this.deps.llm.clarifyTurn(composed.prompt, 'clarify', roomId)
      const verdict = parseBeliefReply(reply, schema)
      if (verdict === null) agentMetrics.parseFailures += 1
      return verdict
    } catch (error) {
      agentMetrics.parseFailures += 1
      this.deps.logger.warn('[movie-agent] classifier failed: %s', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /**
   * df20 (Task 7): distill the buffered multi-message discussion about ONE
   * produced frame/clip into a SINGLE coherent revision brief via one bounded
   * LLM reduce turn (`distill-revision`). The brief is passed as the regen
   * `instruction`, which `regenerateFrame`/`regenerateClip` feed to
   * `mergeInstruction` -> the shot text used to rebuild the item, so the WHOLE
   * discussion influences the output. Degrade-safe: 0 notes -> '' (no extra
   * instruction); 1 note -> that note verbatim (no LLM); on a throwing seam or a
   * blank reply -> the bounded concatenation of the notes, so regeneration always
   * has an instruction.
   */
  private async distillRevision(roomId: string, target: 'frame' | 'clip', index: number, buffer: readonly string[], locale: string): Promise<string> {
    const notes = buffer.map((line): string => line.trim()).filter((line): boolean => line !== '')
    if (notes.length === 0) return ''
    if (notes.length === 1) return notes[0]!
    const fallback = notes.join('; ').slice(0, 1200)
    try {
      const reply = await this.deps.llm.clarifyTurn(buildDistillPrompt(target, index, notes, locale), 'distill-revision', roomId)
      const brief = reply.trim()
      return brief === '' ? fallback : brief
    } catch (error) {
      this.deps.logger.warn('[movie-agent] distill-revision failed (using buffered notes): %s', error instanceof Error ? error.message : String(error))
      return fallback
    }
  }

  /**
   * Resolve the untrusted craft blocks admissible into Region C for this belief
   * turn (Task 5, guarded). Returns `[]` when no advisory-craft source is wired
   * (the default), so Region C never opens and the belief prompt is unchanged.
   * The target → lens binding + fail-closed admission live in `selectAdvisoryCraft`.
   */
  private async advisoryCraftFor(schema: FamilySchema, card: BeliefCard | null): Promise<readonly UntrustedBlock[]> {
    if (this.deps.advisoryCraft === undefined) return []
    try {
      const available = await this.deps.advisoryCraft(schema, card)
      return selectAdvisoryCraft(available, beliefLenses(schema, card))
    } catch (error) {
      this.deps.logger.warn('[movie-agent] advisory craft source failed (continuing skill-less): %s', error instanceof Error ? error.message : String(error))
      return []
    }
  }

  /** Resolve a card's family schema (null when its family was removed). */
  private schemaOf(card: BeliefCard): FamilySchema | null {
    return this.deps.registry.schemas.get(card.schemaId) ?? null
  }

  /** The committed template's declared checkpoints (empty when none/unresolved). */
  private checkpointsOf(schema: FamilySchema, goal = ''): readonly Checkpoint[] {
    if (schema.planTemplate === '') return []
    return resolvePlanTemplate(schema.planTemplate, goal)?.checkpoints ?? []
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
      lensHint: [],
      playbook: [],
      questions: [],
      guidance: '',
      file: '',
    }
  }

  /** Persist a film's card and re-project its blackboard (the single writer). */
  private save(roomId: string, filmId: string, card: BeliefCard): void {
    this.deps.store.save(roomId, filmId, card)
    this.projectBlackboard(roomId, filmId, card)
  }

  /**
   * Re-project one film's blackboard from its owners (the single-writer update).
   * Called on every card save so the snapshot never drifts; the OWNED
   * `lifecycle` is carried forward verbatim by {@link assembleBlackboard}.
   */
  private projectBlackboard(roomId: string, filmId: string, card: BeliefCard): void {
    const schema = this.schemaOf(card)
    const prior = this.deps.blackboard.read(roomId, filmId)
    const plan = this.deps.memory.readPlan(roomId, filmId)
    const assets = this.deps.memory.getArtifacts(roomId, filmId)
    const blackboard = assembleBlackboard({ card, schema, plan, assets, prior, now: this.clock() })
    this.deps.blackboard.write(roomId, filmId, blackboard)
  }

  /**
   * Append one OWNED lifecycle marker to a film's blackboard (created/stopped/
   * resumed). Re-projects first so the marker lands on a fresh snapshot, then
   * appends + persists. Best-effort: never throws into the turn.
   */
  private markLifecycle(
    roomId: string,
    filmId: string,
    card: BeliefCard,
    entry: { kind: LifecycleKind; by: string; note: string },
    now: number,
  ): void {
    const schema = this.schemaOf(card)
    const prior = this.deps.blackboard.read(roomId, filmId)
    const plan = this.deps.memory.readPlan(roomId, filmId)
    const assets = this.deps.memory.getArtifacts(roomId, filmId)
    const assembled = assembleBlackboard({ card, schema, plan, assets, prior, now })
    this.deps.blackboard.write(roomId, filmId, appendLifecycle(assembled, entry, now))
  }

  /**
   * The status a film had just before its most recent `'stopped'` marker (read
   * from that marker's note), so `/resume` restores the right phase. Null when
   * the film was never stopped or the note is not a valid status.
   */
  private priorStatusBeforeStop(roomId: string, filmId: string): CardStatus | null {
    const blackboard = this.deps.blackboard.read(roomId, filmId)
    if (blackboard === null) return null
    const valid: readonly string[] = ['clarifying', 'committed', 'executing', 'review', 'done', 'declined', 'stopped']
    for (let index = blackboard.lifecycle.length - 1; index >= 0; index -= 1) {
      const entry = blackboard.lifecycle[index]!
      if (entry.kind === 'stopped') return valid.includes(entry.note) ? (entry.note as CardStatus) : null
    }
    return null
  }

  /** Post one narration line + log it into memory. */
  private async say(roomId: string, text: string): Promise<void> {
    await this.deps.notifier.postText(roomId, text)
    this.deps.memory.append(roomId, { kind: 'outbound', text, by: 'bot' })
  }

  /**
   * Honest answer for a retry/continue intent that found NOTHING resumable:
   * such a turn would otherwise end in silence and the host talks to air,
   * with no clue that the failed-plan record is absent (e.g. an older build
   * cleared it at failure time before the keep-on-failure fix went live).
   */
  private async retryMiss(roomId: string, locale: string): Promise<void> {
    await this.say(roomId, t(locale, 'There is no failed or paused plan to resume right now. Reply "approve" and I will rebuild the plan from the settled brief, or tell me a new goal.'))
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
  private transition(roomId: string, filmId: string | null, action: string, card: BeliefCard | null, reason?: string): AgentTransition {
    const gate = filmId === null ? null : this.deps.executor.pendingGate(roomId, filmId)
    return {
      decision: { action, ...(reason === undefined ? {} : { reason }) },
      dialogue: { phase: cardPhase(card) },
      agent: { phase: agentPhase(card, gate), subphase: agentSubphase(card, gate) },
    }
  }
}
