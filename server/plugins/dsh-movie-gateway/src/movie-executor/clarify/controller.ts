/**
 * The general clarification controller (orchestrator; Tasks 1–8).
 *
 * One instance per gateway. It replaces the classic {@link ConversationController}
 * behind an env gate and drives a menu-first, belief-card conversation:
 *
 *   message -> gate delegation | deterministic number reply | belief classifier
 *           -> applyUpdate -> confusion score -> pure policy nextAction
 *           -> dispatch ONE effect (ask / contrast stills / draft-plan / commit
 *              / decline / silent) -> persist the card.
 *   graph   -> run-lifecycle spine (heartbeat, node-error review, run-success done).
 *   timer   -> the silence nudge ladder (one nudge, then a forced step-mode commit).
 *
 * Design invariants carried from the seam study:
 *  - `submit` returns `{ decision, dialogue: { phase } }` so the gateway's
 *    existing `activeRooms` phase bookkeeping works UNCHANGED (cardPhase maps
 *    the card onto idle/capturing/running/review/done).
 *  - Turns are serialized per room (a promise queue) exactly like the classic
 *    controller, so concurrent events never interleave.
 *  - Commit ALWAYS goes through `startPlan(..., 'ask')`: the host-gated mode
 *    gate is the single approval surface. The assumption manifest is posted
 *    first so the host reads what the agent assumed before approving.
 *  - Every effect failure is caught + logged, never rethrown into the queue.
 *  - Deterministic paths (family selection, bare-number replies) never call the
 *    LLM; the model is used ONLY for belief updates and outline drafting.
 *
 * @module dsh-movie-gateway/movie-executor/clarify/controller
 */

import type { MatrixUserId, WorkflowGraph } from '@dsh-movie/protocol'

import type {
  ControllerCommitter,
  ControllerEvent,
  ControllerExecutor,
  ControllerLogger,
  ControllerNotifier,
  GraphEvent,
} from '../conversation-controller.ts'
import { HEARTBEAT_MS, menuQuestion } from '../conversation-controller.ts'
import { t } from '../bot-i18n.ts'
import type { ModelAvailability } from '../model-catalog.ts'
import type { MediaProvider } from '../media-provider.ts'
import { instantiate, templateById } from '../template.ts'
import type { ActPolicy, WorkspaceMemory } from '../workspace-memory.ts'

import type { BeliefCard } from './belief.ts'
import { applyUpdate, cardPhase, commitAnswers, confusionScore, instantiateCard, type BeliefUpdate, type CardPhase } from './belief.ts'
import type { ClarifyLlm, ClarifyVerdict } from './classify.ts'
import { buildBeliefPrompt, buildDraftPrompt, parseBeliefReply, parseDraftReply } from './classify.ts'
import type { FamilyRegistry, FamilySchema } from './family-schema.ts'
import { selectFamily, universalFamily, UNIVERSAL_FAMILY_ID } from './family-schema.ts'
import type { ClarifyAction } from './policy.ts'
import { missingModalities, nextAction, optionsOf, silenceDecision } from './policy.ts'
import * as render from './render.ts'
import type { ClarifyStore } from './store.ts'

/** The Bailian image model the contrastive stills pin (matches the templates). */
const STILL_MODEL = 'qwen-image-3.0-pro'

/**
 * A pending clarification ask earns its first silence nudge after this long
 * (then one more window before the forced step-mode commit). Deliberately
 * much shorter than the classic controller's IDLE_NUDGE_MS: an explicit open
 * question in a live conversation stalls the whole room, so the nudge ladder
 * has to climb at conversational pace, not at idle-room pace.
 */
export const ASK_NUDGE_MS = 4 * 60 * 1000

/** A bare-number reply matcher (deterministic menu pick; no LLM). */
const NUMBER_REPLY = /^\s*(\d+)\s*$/

/** The room-facing narration + optional media seam for contrastive stills. */
export interface ClarifyNotifier extends ControllerNotifier {
  /** Post generated still bytes into the room (optional; absent = text-only). */
  postMedia?(roomId: string, bytes: Uint8Array, filename: string, mime: string): Promise<string | undefined>
}

/** The services the clarify controller drives; injected once at activation. */
export interface ClarifyControllerDeps {
  /** Per-room session memory (locale + narration persistence). */
  memory: WorkspaceMemory
  /** The room-facing narration + stills seam. */
  notifier: ClarifyNotifier
  /** The plan-executor seam (commit + host-gated approval + gate delegation). */
  executor: ControllerExecutor
  /** The graph-commit seam. */
  committer: ControllerCommitter
  /** The bounded clarification LLM turn. */
  llm: ClarifyLlm
  /** The D15 model-availability probe (envelope/admit check). */
  availability: ModelAvailability
  /** The belief-card store. */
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
export interface ClarifyDecision {
  /** The coarse action taken. */
  action: string
  /** An optional finer reason (telemetry). */
  reason?: string | undefined
}

/** The transition returned by {@link ClarifyController.submit}. */
export interface ClarifyTransition {
  /** The decision label. */
  decision: ClarifyDecision
  /** The compatibility dialogue view (only `phase` is consumed by the gateway). */
  dialogue: { phase: CardPhase }
}

/** Process-wide clarify telemetry counters (Task 8). */
export interface ClarifyMetrics {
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
  /** Classifier parse failures (degraded to chatter). */
  parseFailures: number
}

/** The singleton telemetry sink (read by the offline eval harness). */
export const clarifyMetrics: ClarifyMetrics = {
  messages: 0,
  cardsCreated: 0,
  asks: {},
  commits: {},
  declines: {},
  nudges: 0,
  forcedCommits: 0,
  parseFailures: 0,
}

/** Bump a keyed counter in a metrics sub-map. */
function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1
}

/**
 * The clarification controller. One instance per gateway; it serializes turns
 * per room and persists the belief card to `clarify.json` on every transition.
 */
export class ClarifyController {
  private readonly deps: ClarifyControllerDeps
  private readonly queues = new Map<string, Promise<void>>()

  /**
   * @param deps - the injected services.
   */
  constructor(deps: ClarifyControllerDeps) {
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
   * interleave. Effect failures are logged, never rethrown.
   * @param event - the controller turn.
   * @returns the transition produced (or a silent no-op on failure).
   */
  submit(event: ControllerEvent): Promise<ClarifyTransition> {
    const roomId = event.roomId
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    let transition: ClarifyTransition = { decision: { action: 'silent' }, dialogue: { phase: cardPhase(this.deps.store.load(roomId)) } }
    const work = async (): Promise<void> => {
      transition = await this.handleEvent(event)
    }
    const next = previous.then(work, work)
    this.queues.set(roomId, next.then((): void => undefined, (): void => undefined))
    return next.then((): ClarifyTransition => transition, (): ClarifyTransition => transition)
  }

  /** Drop all per-room queues (plugin disposal). */
  dispose(): void {
    this.queues.clear()
  }

  /** Route one turn to its source handler. */
  private async handleEvent(event: ControllerEvent): Promise<ClarifyTransition> {
    if (event.kind === 'graph') return this.handleGraph(event.roomId, event.event)
    if (event.kind === 'timer') return this.handleTimer(event.roomId)
    return this.handleMessage(event.roomId, event.senderId, event.body, event.utterance)
  }

  /* ------------------------------------------------------------------------ */
  /* MESSAGE                                                                  */
  /* ------------------------------------------------------------------------ */

  /** Handle one inbound message turn. */
  private async handleMessage(roomId: string, senderId: MatrixUserId, body: string, utterance: string): Promise<ClarifyTransition> {
    clarifyMetrics.messages += 1
    const now = this.clock()
    this.deps.executor.sweepExpired(roomId)
    const locale = this.roomLocale(roomId)
    this.deps.memory.append(roomId, { kind: 'inbound', text: utterance, by: senderId })

    // Gate delegation FIRST (D10): a live plan gate absorbs the message.
    const gate = this.deps.executor.pendingGate(roomId)
    let card = this.deps.store.load(roomId)
    if (gate === 'awaiting-answer') {
      await this.deps.executor.answerQuestion(roomId, senderId, body)
      return this.transition('answer-question', card)
    }
    if (gate === 'awaiting-mode' || gate === 'awaiting-step') {
      const schema = card === null ? null : this.schemaOf(card)
      const verdict = await this.classify(schema, card, utterance, roomId)
      if (verdict?.kind === 'approve') {
        await this.deps.executor.onGateDecision(roomId, senderId, { action: 'approve' })
        return this.transition('gate-approve', card)
      }
      if (verdict?.kind === 'reject') {
        await this.deps.executor.onGateDecision(roomId, senderId, { action: 'veto' })
        if (card !== null) this.save(roomId, { ...card, status: 'clarifying', pendingAsk: '', lastNudgeAt: now, updatedAt: now })
        return this.transition('gate-veto', this.deps.store.load(roomId))
      }
      return this.transition('silent', card)
    }

    // A card in review absorbs an approve/reject as the checkpoint verdict.
    if (card !== null && card.status === 'review') {
      const schema = this.schemaOf(card)
      const verdict = await this.classify(schema, card, utterance, roomId)
      if (verdict?.kind === 'approve') {
        const done: BeliefCard = { ...card, status: 'done', pendingReview: '', pendingAsk: '', updatedAt: now }
        this.save(roomId, done)
        await this.say(roomId, render.renderDone(locale))
        return this.transition('finish', done)
      }
      if (verdict?.kind === 'reject') {
        const resolved = schema ?? this.fallbackSchema()
        const reopen: BeliefCard = { ...card, status: 'clarifying', pendingReview: '', pendingAsk: '', lastScore: confusionScore(card, resolved), nudges: 0, updatedAt: now, lastNudgeAt: now }
        this.save(roomId, reopen)
        await this.ask(roomId, reopen, resolved, 'review-reopen', render.renderOpenAsk(resolved, 'story', locale), '', 'none', [], now, locale)
        return this.transition('ask/reopen', reopen)
      }
      return this.transition('silent', card)
    }

    // No card yet: admit a new goal (family selection + envelope check).
    if (card === null) {
      const admitted = await this.admit(roomId, utterance, locale, now)
      card = admitted.card
      if (admitted.declined !== null) return this.transition('decline', this.deps.store.load(roomId))
      if (card === null) return this.transition('silent', null)
    }

    // The universal floor is a PLACEHOLDER: selectFamily otherwise runs only at
    // admit, so a real goal arriving while a floor card (e.g. one created by a
    // chatter message) is live would be folded into the wrong questionnaire
    // forever. Re-select on every message while the floor card is still
    // clarifying and upgrade in place when a concrete family now matches.
    if (card !== null && card.schemaId === UNIVERSAL_FAMILY_ID && card.status === 'clarifying') {
      const matched = selectFamily(utterance, this.deps.registry.schemas.values())
      if (matched !== null && missingModalities(matched, this.deps.availability).length === 0) {
        card = instantiateCard(matched, utterance, now)
        card.lastScore = confusionScore(card, matched)
        this.save(roomId, card)
        console.log('[clarify] family upgraded room=%s family=%s score=%s', roomId, matched.id, card.lastScore.toFixed(3))
      }
    }

    const schema = this.schemaOf(card)
    if (schema === null) return this.transition('silent', card)

    // Deterministic bare-number reply against a pending menu ask (no LLM).
    const numeric = NUMBER_REPLY.exec(body)
    if (numeric !== null && card.pendingAsk !== '' && card.pendingOptions.length > 0) {
      const index = Number(numeric[1]) - 1
      if (index >= 0 && index < card.pendingOptions.length) {
        const picked = card.pendingOptions[index] ?? ''
        const update: BeliefUpdate = card.pendingKind === 'outline'
          ? { axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, outlineChoice: index, fromUser: true }
          : { axisUpdates: { [card.pendingAsk]: { [picked]: 1 } }, freeText: {}, constraints: [], customOptions: {}, fromUser: true }
        return this.advance(roomId, senderId, card, schema, update, locale, now, true)
      }
    }

    // Otherwise run the belief classifier and fold its verdict in.
    const verdict = await this.classify(schema, card, utterance, roomId)
    if (verdict === null || verdict.kind === 'chatter') {
      return this.transition('silent', card)
    }
    const update: BeliefUpdate = {
      axisUpdates: verdict.axisUpdates,
      freeText: verdict.freeText,
      constraints: verdict.constraints,
      customOptions: verdict.customOptions,
      fromUser: verdict.fromUser,
    }
    return this.advance(roomId, senderId, card, schema, update, locale, now, false)
  }

  /**
   * Fold one belief update into the card, recompute the confusion score, run
   * the pure policy, dispatch the resulting action, and persist.
   */
  private async advance(
    roomId: string,
    senderId: MatrixUserId,
    card: BeliefCard,
    schema: FamilySchema,
    update: BeliefUpdate,
    locale: string,
    now: number,
    numeric: boolean,
  ): Promise<ClarifyTransition> {
    const prevScore = card.lastScore
    let next = applyUpdate(card, schema, update, now)
    // A resolved ask clears the pending prompt regardless of the next action.
    next = { ...next, pendingAsk: '', pendingKind: 'none', pendingOptions: [] }
    const score = confusionScore(next, schema)
    const moved = score < prevScore - 1e-9
    const action = nextAction({ card: next, schema, score, moved, stillsAvailable: this.deps.stills !== undefined && this.deps.notifier.postMedia !== undefined })
    console.log('[clarify] room=%s kind=%s score=%s action=%s asks=%d%s', roomId, numeric ? 'number' : update.fromUser ? 'answer' : 'belief', score.toFixed(3), action.type, next.asksUsed, '')
    next = { ...next, lastScore: score }
    return this.dispatch(roomId, senderId, next, schema, action, locale, now)
  }

  /** Dispatch one policy action's effects and persist the resulting card. */
  private async dispatch(
    roomId: string,
    senderId: MatrixUserId,
    card: BeliefCard,
    schema: FamilySchema,
    action: ClarifyAction,
    locale: string,
    now: number,
  ): Promise<ClarifyTransition> {
    switch (action.type) {
      case 'decline': {
        const declined: BeliefCard = { ...card, status: 'declined', pendingAsk: '', updatedAt: now }
        this.save(roomId, declined)
        bump(clarifyMetrics.declines, 'envelope')
        await this.say(roomId, render.renderDecline(action.missing, menuQuestion(undefined, locale), locale))
        return this.transition('decline', declined)
      }
      case 'ask-choice': {
        const options = action.options
        const isOutline = card.outlineCandidates.length > 0 && options.length === card.outlineCandidates.length && options.every((entry, index): boolean => entry === card.outlineCandidates[index])
        return this.ask(roomId, card, schema, 'ask-choice', render.renderChoiceAsk(schema, action.questionId, options, locale), action.questionId, isOutline ? 'outline' : 'axis', options, now, locale)
      }
      case 'ask-contrast': {
        return this.contrast(roomId, card, schema, action.questionId, action.options, locale, now)
      }
      case 'ask-open': {
        return this.ask(roomId, card, schema, 'ask-open', render.renderOpenAsk(schema, action.questionId, locale), action.questionId, 'none', [], now, locale)
      }
      case 'draft-plan': {
        return this.draftPlan(roomId, card, schema, locale, now)
      }
      case 'commit': {
        return this.commit(roomId, senderId, card, schema, action.recommendedMode, locale, now)
      }
      case 'silent': {
        this.save(roomId, card)
        return this.transition('silent', card)
      }
    }
  }

  /** Post a numbered/open ask, record the pending prompt, and persist. */
  private async ask(
    roomId: string,
    card: BeliefCard,
    schema: FamilySchema,
    reason: string,
    text: string,
    pendingAsk: string,
    pendingKind: 'none' | 'axis' | 'outline',
    pendingOptions: string[],
    now: number,
    locale: string,
  ): Promise<ClarifyTransition> {
    const next: BeliefCard = { ...card, pendingAsk, pendingKind, pendingOptions, asksUsed: card.asksUsed + 1, nudges: 0, lastNudgeAt: now, updatedAt: now }
    this.save(roomId, next)
    bump(clarifyMetrics.asks, reason)
    // The ask doubles as the planned-silence notification: the room learns up
    // front that the bot now waits on purpose and what the silence ladder does
    // next, so a quiet room reads as patience, never as a stuck bot.
    await this.say(roomId, `${text}\n${render.renderWaitNote(locale)}`)
    this.deps.memory.openQuestion(roomId, text)
    void schema
    return this.transition(reason, next)
  }

  /** Generate + post two contrastive stills, then the numbered pick caption. */
  private async contrast(
    roomId: string,
    card: BeliefCard,
    schema: FamilySchema,
    questionId: string,
    options: readonly [string, string],
    locale: string,
    now: number,
  ): Promise<ClarifyTransition> {
    const question = schema.questions.find((candidate): boolean => candidate.id === questionId)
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
          this.deps.logger.warn('[clarify] still generation failed room=%s option=%s: %s', roomId, option, error instanceof Error ? error.message : String(error))
        }
      }
    }
    const text = posted > 0
      ? render.renderContrastAsk(schema, questionId, options, locale)
      : render.renderContrastFallback(schema, questionId, options, locale)
    const next: BeliefCard = {
      ...card,
      pendingAsk: questionId,
      pendingKind: 'axis',
      pendingOptions: [...options],
      asksUsed: card.asksUsed + 1,
      previewCreditsUsed: card.previewCreditsUsed + (posted > 0 ? cost : 0),
      nudges: 0,
      lastNudgeAt: now,
      updatedAt: now,
    }
    this.save(roomId, next)
    bump(clarifyMetrics.asks, posted > 0 ? 'ask-contrast' : 'ask-contrast-fallback')
    await this.say(roomId, `${text}\n${render.renderWaitNote(locale)}`)
    this.deps.memory.openQuestion(roomId, text)
    return this.transition(posted > 0 ? 'ask-contrast' : 'ask-choice', next)
  }

  /** Draft 2–3 outline candidates and post the numbered pick packet. */
  private async draftPlan(roomId: string, card: BeliefCard, schema: FamilySchema, locale: string, now: number): Promise<ClarifyTransition> {
    let outlines: string[] = []
    try {
      const reply = await this.deps.llm.clarifyTurn(buildDraftPrompt(schema, card, locale), 'clarify-draft', roomId)
      outlines = parseDraftReply(reply)
    } catch (error) {
      this.deps.logger.warn('[clarify] draft-plan failed room=%s: %s', roomId, error instanceof Error ? error.message : String(error))
    }
    if (outlines.length === 0) {
      // Degrade to a plain open ask on the story axis rather than stalling.
      return this.ask(roomId, card, schema, 'draft-failed', render.renderDraftFailed(locale), 'story', 'none', [], now, locale)
    }
    const drafted = applyUpdate(card, schema, { axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, outlineCandidates: outlines }, now)
    const storyId = schema.questions.find((question): boolean => question.kind === 'open' && question.slot === 'story')?.id ?? 'story'
    return this.ask(roomId, drafted, schema, 'draft-plan', render.renderOutlinePacket(outlines, locale), storyId, 'outline', outlines, now, locale)
  }

  /**
   * Commit in the open (Task 6): post the assumption manifest, then hand a
   * `planTemplate`-instantiated blueprint to the host-gated plan executor under
   * policy `ask`. A family with no pipeline (universal floor) commits to an
   * honest decline + capability menu instead.
   */
  private async commit(
    roomId: string,
    senderId: MatrixUserId,
    card: BeliefCard,
    schema: FamilySchema,
    mode: 'auto' | 'step',
    locale: string,
    now: number,
  ): Promise<ClarifyTransition> {
    // Universal floor (or any family with no pipeline): honest decline + menu.
    if (schema.planTemplate === '') {
      const declined: BeliefCard = { ...card, status: 'declined', pendingAsk: '', updatedAt: now }
      this.save(roomId, declined)
      bump(clarifyMetrics.declines, 'no-pipeline')
      await this.say(roomId, render.renderUniversalCommit(menuQuestion(undefined, locale), locale))
      return this.transition('decline', declined)
    }
    const template = templateById(schema.planTemplate)
    if (template === undefined) {
      const declined: BeliefCard = { ...card, status: 'declined', pendingAsk: '', updatedAt: now }
      this.save(roomId, declined)
      bump(clarifyMetrics.declines, 'no-template')
      await this.say(roomId, render.renderUniversalCommit(menuQuestion(undefined, locale), locale))
      return this.transition('decline', declined)
    }
    const commitResult = commitAnswers(card, schema)
    const author: MatrixUserId | null = senderId !== '' ? senderId : await this.deps.roomHost(roomId)
    if (author === null || author === '') {
      await this.say(roomId, t(locale, 'I could not work out who should own this draft; please try again.'))
      this.save(roomId, card)
      return this.transition('commit-noauthor', card)
    }
    // A fresh commit supersedes any live plan/gate before committing a new HEAD.
    this.deps.executor.supersede(roomId, 'a clarified run was committed')
    const materialized = instantiate(template, commitResult.values, locale)
    const committed = await this.deps.committer.commitGraph(roomId, author, materialized.graph as WorkflowGraph, `clarify ${schema.id}`)
    if (!committed.committed) {
      await this.say(roomId, t(locale, 'I could not save the draft. Please try again in a moment.'))
      this.save(roomId, card)
      return this.transition('commit-failed', card)
    }
    const committedCard: BeliefCard = { ...card, status: 'committed', pendingAsk: '', pendingKind: 'none', pendingOptions: [], lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
    this.save(roomId, committedCard)
    bump(clarifyMetrics.commits, mode)
    console.log('[clarify] commit room=%s family=%s turns=%d asks=%d assumptions=%d mode=%s', roomId, schema.id, card.turns, card.asksUsed, commitResult.assumptions.length, mode)
    // Post the manifest BEFORE the gate so the host reads the assumptions first.
    await this.say(roomId, render.renderCommitManifest(schema, commitResult, mode, locale))
    this.deps.memory.appendConclusion(roomId, `Committed "${materialized.blueprint.goal}" from clarify family ${schema.id} (rev ${committed.rev ?? '?'}), recommended mode ${mode}.`)
    // The recommended mode rides the manifest; the host still chooses at the gate.
    const policy: ActPolicy = 'ask'
    await this.deps.executor.startPlan(roomId, author, materialized.blueprint, policy)
    const executing: BeliefCard = { ...committedCard, status: 'executing', updatedAt: this.clock() }
    this.save(roomId, executing)
    return this.transition('commit', executing)
  }

  /* ------------------------------------------------------------------------ */
  /* GRAPH + TIMER                                                            */
  /* ------------------------------------------------------------------------ */

  /** Handle one run-lifecycle graph event against the committed card. */
  private async handleGraph(roomId: string, event: GraphEvent): Promise<ClarifyTransition> {
    const now = this.clock()
    const card = this.deps.store.load(roomId)
    if (card === null) return this.transition('silent', null)
    const locale = this.roomLocale(roomId)
    if (event.type === 'progress' || event.type === 'node-complete') {
      const next: BeliefCard = { ...card, lastProgressAt: now, updatedAt: now, status: card.status === 'committed' ? 'executing' : card.status }
      this.save(roomId, next)
      return this.transition('progress', next)
    }
    if (event.type === 'node-error') {
      const next: BeliefCard = { ...card, status: 'review', pendingReview: event.nodeId, lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
      this.save(roomId, next)
      await this.say(roomId, render.renderNodeError(event.classType ?? event.nodeId, event.message, locale))
      return this.transition('node-error', next)
    }
    if (event.type === 'run-error') {
      const next: BeliefCard = { ...card, status: 'clarifying', pendingReview: '', lastProgressAt: now, lastNudgeAt: now, updatedAt: now }
      this.save(roomId, next)
      await this.say(roomId, render.renderRunError(event.message, locale))
      return this.transition('run-error', next)
    }
    // run-success
    const next: BeliefCard = { ...card, status: 'done', pendingReview: '', pendingAsk: '', lastProgressAt: now, updatedAt: now }
    this.save(roomId, next)
    await this.say(roomId, render.renderDone(locale))
    return this.transition('finish', next)
  }

  /** Handle one proactive timer sweep: heartbeat or the silence nudge ladder. */
  private async handleTimer(roomId: string): Promise<ClarifyTransition> {
    const now = this.clock()
    const card = this.deps.store.load(roomId)
    if (card === null) return this.transition('silent', null)
    const locale = this.roomLocale(roomId)
    // A committed/executing run that went quiet earns one heartbeat line.
    if ((card.status === 'committed' || card.status === 'executing') && now - card.lastProgressAt >= HEARTBEAT_MS && now - card.lastNudgeAt >= HEARTBEAT_MS) {
      const next: BeliefCard = { ...card, lastNudgeAt: now, updatedAt: now }
      this.save(roomId, next)
      await this.say(roomId, render.renderHeartbeat(locale))
      return this.transition('heartbeat', next)
    }
    // A stalled clarification ask climbs the nudge ladder (Task 7).
    if (card.status === 'clarifying' && card.pendingAsk !== '' && now - card.lastNudgeAt >= ASK_NUDGE_MS) {
      const decision = silenceDecision(card)
      if (decision === 'nudge') {
        const next: BeliefCard = { ...card, nudges: card.nudges + 1, lastNudgeAt: now, updatedAt: now }
        this.save(roomId, next)
        clarifyMetrics.nudges += 1
        await this.say(roomId, render.renderNudge(locale))
        return this.transition('nudge', next)
      }
      if (decision === 'force-commit') {
        // Second silence: stop asking, hand a step-mode plan to the host.
        const schema = this.schemaOf(card)
        if (schema === null) return this.transition('silent', card)
        const author = await this.deps.roomHost(roomId)
        clarifyMetrics.forcedCommits += 1
        await this.say(roomId, render.renderForceCommit(locale))
        return this.commit(roomId, author ?? '', card, schema, 'step', locale, now)
      }
    }
    return this.transition('silent', card)
  }

  /* ------------------------------------------------------------------------ */
  /* Helpers                                                                  */
  /* ------------------------------------------------------------------------ */

  /**
   * Admit a fresh goal: select the family (deterministic), run the envelope
   * check, and instantiate + persist the newborn card. A missing modality or an
   * unmatched goal declines honestly with the capability menu.
   * @returns the created card (or null) and whether a decline was posted.
   */
  private async admit(roomId: string, utterance: string, locale: string, now: number): Promise<{ card: BeliefCard | null; declined: ClarifyTransition | null }> {
    const matched = selectFamily(utterance, this.deps.registry.schemas.values())
    const schema = matched ?? universalFamily(this.deps.registry.schemas)
    if (schema === null) {
      await this.say(roomId, menuQuestion(undefined, locale))
      return { card: null, declined: this.transition('menu', null) }
    }
    const missing = missingModalities(schema, this.deps.availability)
    if (missing.length > 0) {
      bump(clarifyMetrics.declines, 'envelope')
      await this.say(roomId, render.renderDecline(missing, menuQuestion(undefined, locale), locale))
      return { card: null, declined: this.transition('decline', null) }
    }
    const card = instantiateCard(schema, utterance, now)
    card.lastScore = confusionScore(card, schema)
    this.save(roomId, card)
    clarifyMetrics.cardsCreated += 1
    console.log('[clarify] card created room=%s family=%s score=%s', roomId, schema.id, card.lastScore.toFixed(3))
    return { card, declined: null }
  }

  /** Run the belief classifier, degrading to null on any failure (chatter). */
  private async classify(schema: FamilySchema | null, card: BeliefCard | null, utterance: string, roomId: string): Promise<ClarifyVerdict | null> {
    if (schema === null) return null
    try {
      const reply = await this.deps.llm.clarifyTurn(buildBeliefPrompt(schema, card, utterance), 'clarify', roomId)
      const verdict = parseBeliefReply(reply, schema)
      if (verdict === null) clarifyMetrics.parseFailures += 1
      return verdict
    } catch (error) {
      clarifyMetrics.parseFailures += 1
      this.deps.logger.warn('[clarify] classifier failed: %s', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /** Resolve a card's family schema (null when its family was removed). */
  private schemaOf(card: BeliefCard): FamilySchema | null {
    return this.deps.registry.schemas.get(card.schemaId) ?? null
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

  /** Build the gateway-compatible transition from a decision label + card. */
  private transition(action: string, card: BeliefCard | null, reason?: string): ClarifyTransition {
    return { decision: { action, ...(reason === undefined ? {} : { reason }) }, dialogue: { phase: cardPhase(card) } }
  }
}

/** Re-export so callers can build option lists with the same import surface. */
export { optionsOf }
