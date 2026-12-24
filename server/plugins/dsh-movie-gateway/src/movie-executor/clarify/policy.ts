/**
 * The clarification policy loop (Tasks 3 + 5, pure).
 *
 * One deterministic rule — `nextAction` — turns the card + its confusion score
 * into the controller's next move. No I/O, no LLM, fully offline-testable:
 *
 *   u <= commit threshold        -> commit (we understand enough)
 *   ask budget exhausted         -> commit (assumptions are cheaper than nagging)
 *   diminishing returns          -> commit (asking more buys < `diminishing`)
 *   story drafted, no outlines   -> draft-plan (the outline packet is the ask)
 *   otherwise                    -> ask about argmax(weight * uncertainty):
 *                                     image-medium axis + preview budget +
 *                                     stills wired -> ask-contrast (top 2),
 *                                     choice axis  -> ask-choice (numbered),
 *                                     open axis    -> ask-open.
 *
 * One rung precedes the ladder: a card flagged `confirmBrief` (a turn just
 * steered an already-outlined brief — an outline pick or a restyle of a picked
 * outline) is echoed back for confirmation BEFORE anything commits, so the
 * host sees the selected storyline rather than a bare manifest.
 *
 * The commit's recommended execution mode rides the residual score: at/below
 * `auto` we recommend hands-off `auto`, otherwise `step` (ask each step) — the
 * host still has the final say through the existing plan gate.
 *
 * The envelope/admit check (Task 5) is also pure: the family's `requires`
 * modalities versus the D15 availability probe. A missing modality means an
 * honest decline BEFORE any clarification spend.
 *
 * @module dsh-movie-gateway/movie-executor/clarify/policy
 */

import type { BeliefCard } from './belief.ts'
import { axisUncertainty, confusionScore } from './belief.ts'
import type { FamilyQuestion, FamilySchema, RequiredModality } from './family-schema.ts'
import type { ModelAvailability } from '../model-catalog.ts'

/** The execution mode recommended at commit time. */
export type RecommendedMode = 'auto' | 'step'

/** One policy decision (a discriminated union the controller dispatches). */
export type ClarifyAction =
  | { type: 'decline'; missing: RequiredModality[] }
  | { type: 'confirm-brief' }
  | { type: 'draft-plan' }
  | { type: 'ask-choice'; questionId: string; options: string[] }
  | { type: 'ask-contrast'; questionId: string; options: [string, string] }
  | { type: 'ask-open'; questionId: string }
  | { type: 'commit'; recommendedMode: RecommendedMode }
  | { type: 'silent' }

/** The policy input for one turn. */
export interface PolicyInput {
  /** The live card. */
  card: BeliefCard
  /** Its family schema. */
  schema: FamilySchema
  /** The confusion score AFTER this turn's belief update. */
  score: number
  /** Whether this turn's update moved the belief at all. */
  moved: boolean
  /** Whether a stills provider is wired (contrastive previews possible). */
  stillsAvailable: boolean
}

/**
 * The envelope/admit check (Task 5): which required modalities are missing
 * from the injected D15 availability probe. Empty = the family is feasible.
 * @param schema - the selected family schema.
 * @param availability - the executor availability probe.
 * @returns the missing modalities in schema order.
 */
export function missingModalities(schema: FamilySchema, availability: ModelAvailability): RequiredModality[] {
  return schema.requires.filter((modality): boolean => availability.for(modality) !== 'available')
}

/**
 * The commit-time mode recommendation: hands-off `auto` when the residual
 * confusion is at/below the family's auto threshold, else `step`.
 * @param score - the confusion score at commit.
 * @param schema - the family schema.
 * @returns the recommended mode.
 */
export function recommendedMode(score: number, schema: FamilySchema): RecommendedMode {
  return score <= schema.thresholds.auto ? 'auto' : 'step'
}

/** Ask-budget headroom for one more contrastive sample pair. */
function contrastAffordable(question: FamilyQuestion, card: BeliefCard, schema: FamilySchema): boolean {
  return card.previewCreditsUsed + question.cost * 2 <= schema.budget.previewCredits && schema.budget.stillsPerTurn >= 2
}

/** The open story-bearing axis (the one the draft-plan packet serves). */
function storyQuestion(schema: FamilySchema): FamilyQuestion | undefined {
  return schema.questions.find((question): boolean => question.kind === 'open' && question.slot === 'story')
}

/**
 * The policy rule: pick the next action for one turn. See the module header
 * for the decision ladder.
 * @param input - the turn's policy input.
 * @returns the action the controller must dispatch.
 */
export function nextAction(input: PolicyInput): ClarifyAction {
  const { card, schema, score, moved, stillsAvailable } = input
  // 0. A just-steered outlined brief is echoed back (selected outline + settled
  //    preferences) for confirmation before anything commits.
  if (card.confirmBrief === true) return { type: 'confirm-brief' }
  // 1. Confident enough: commit now.
  if (score <= schema.thresholds.commit) return { type: 'commit', recommendedMode: recommendedMode(score, schema) }
  // 2. Ask budget exhausted: commit with an honest assumption manifest.
  if (card.asksUsed >= schema.budget.asks) return { type: 'commit', recommendedMode: recommendedMode(score, schema) }
  // 3. Diminishing returns: two asks spent and the last turn bought < threshold.
  const gained = card.lastScore - score
  if (card.asksUsed >= 2 && (!moved || gained < schema.thresholds.diminishing)) {
    return { type: 'commit', recommendedMode: recommendedMode(score, schema) }
  }
  // 4. Story drafted but never outlined: the draft-plan packet is the best ask.
  const story = storyQuestion(schema)
  if (
    story !== undefined &&
    (card.freeText[story.id] ?? '').trim() !== '' &&
    card.outlineCandidates.length === 0 &&
    card.outlineChoice < 0
  ) {
    return { type: 'draft-plan' }
  }
  // 5. Ask about the axis with the highest weighted residual uncertainty.
  let best: FamilyQuestion | null = null
  let bestWu = 0
  for (const question of schema.questions) {
    const wu = question.weight * axisUncertainty(question, card)
    if (wu > bestWu) {
      best = question
      bestWu = wu
    }
  }
  if (best === null || bestWu <= 0) {
    // Every axis is settled but the score still exceeds the commit threshold
    // (only possible with zero weights): commit rather than loop forever.
    return { type: 'commit', recommendedMode: recommendedMode(score, schema) }
  }
  if (best.kind === 'open') {
    // An open axis with outlines drafted but unpicked becomes a numbered pick,
    // which ask-choice renders from the outline candidates.
    if (card.outlineCandidates.length > 0 && card.outlineChoice < 0) {
      return { type: 'ask-choice', questionId: best.id, options: card.outlineCandidates }
    }
    return { type: 'ask-open', questionId: best.id }
  }
  const options = optionsOf(best, card)
  if (best.medium === 'image' && stillsAvailable && contrastAffordable(best, card, schema) && options.length >= 2) {
    const top = topTwo(best, card)
    return { type: 'ask-contrast', questionId: best.id, options: top }
  }
  return { type: 'ask-choice', questionId: best.id, options }
}

/**
 * The card's live option list for a choice axis: schema options plus any
 * custom options the user invented (they live as extra probability keys).
 * @param question - the choice question.
 * @param card - the live card.
 * @returns the full option list.
 */
export function optionsOf(question: FamilyQuestion, card: BeliefCard): string[] {
  const axis = card.axes.find((candidate): boolean => candidate.questionId === question.id)
  if (axis === undefined) return [...question.options]
  const customs = Object.keys(axis.probs).filter((option): boolean => !question.options.includes(option))
  return [...question.options, ...customs]
}

/** The two highest-probability options of a choice axis (distinct). */
function topTwo(question: FamilyQuestion, card: BeliefCard): [string, string] {
  const axis = card.axes.find((candidate): boolean => candidate.questionId === question.id)
  const ranked = Object.entries(axis?.probs ?? {})
    .sort((a, b): number => b[1] - a[1])
    .map(([option]): string => option)
  const list = ranked.length >= 2 ? ranked : optionsOf(question, card)
  return [list[0] ?? question.default, list[1] ?? list[0] ?? question.default]
}

/**
 * The re-ask action for a still-pending AXIS ask (the off-topic-reply guard).
 * When the user's message carries no belief movement for the open question
 * (an unrelated remark, a greeting, a question of their own), the controller
 * must re-render the SAME question the user is looking at instead of dropping
 * the pending ask and drifting to another axis or a draft-plan packet.
 * Mirrors the step-5 ask construction of {@link nextAction} for the pending id.
 * @param card - the live card carrying the pending ask.
 * @param schema - its family schema.
 * @param stillsAvailable - whether contrastive previews are possible.
 * @returns the ask action for the pending axis, or null when nothing is pending.
 */
export function pendingReaskAction(card: BeliefCard, schema: FamilySchema, stillsAvailable: boolean): ClarifyAction | null {
  if (card.pendingAsk === '' || card.pendingKind !== 'axis') return null
  const question = schema.questions.find((candidate): boolean => candidate.id === card.pendingAsk)
  if (question === undefined) return null
  if (question.kind === 'open') return { type: 'ask-open', questionId: question.id }
  const options = optionsOf(question, card)
  if (question.medium === 'image' && stillsAvailable && contrastAffordable(question, card, schema) && options.length >= 2) {
    return { type: 'ask-contrast', questionId: question.id, options: topTwo(question, card) }
  }
  return { type: 'ask-choice', questionId: question.id, options }
}

/**
 * Silence handling (Task 7): decide whether a stalled pending ask earns a
 * nudge. At most one nudge per pending ask; a second silence after the nudge
 * forces a step-mode commit so the host regains control instead of the bot
 * looping or going mute.
 * @param card - the live card.
 * @returns 'nudge' (first silence), 'force-commit' (second), or 'wait'.
 */
export function silenceDecision(card: BeliefCard): 'nudge' | 'force-commit' | 'wait' {
  if (card.pendingAsk === '') return 'wait'
  return card.nudges === 0 ? 'nudge' : 'force-commit'
}

/** Re-export so callers can compute the score with the same import surface. */
export { confusionScore }
