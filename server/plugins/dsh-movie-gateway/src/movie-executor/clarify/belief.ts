/**
 * The understanding card (belief state) + its pure math (Tasks 1 + 3).
 *
 * One card per conversation: the family schema instantiated into LIVE
 * confidences. A `choice` axis carries a probability distribution over its
 * option ids (the spread IS the confusion); an `open` axis carries verbatim
 * free text plus, for the story axis, 1–3 drafted outline candidates and the
 * user's outline pick. The card also holds the open constraint list, the ask /
 * preview-budget counters, and the lock bookkeeping (a user-answered axis is
 * locked; the agent's own defaults stay unlocked so a veto re-opens them).
 *
 * Everything here is PURE and offline-testable: `confusionScore` is the
 * weighted normalized entropy the policy loop minimizes, `applyUpdate` folds
 * one classifier verdict in, and `commitAnswers` collapses the card to one
 * value per question plus the assumption list (Task 6's manifest input).
 *
 * @module dsh-movie-gateway/movie-executor/clarify/belief
 */

import type { FamilyQuestion, FamilySchema } from './family-schema.ts'

/** How one axis reached its committed value. */
export type LockRoute = 'user' | 'agent' | null

/** The live belief over one choice axis. */
export interface AxisBelief {
  /** The schema question id. */
  questionId: string
  /** Option id -> probability (sums to 1 once normalized; uniform at birth). */
  probs: Record<string, number>
  /** Who locked this axis (`user` = answered, `agent` = assumed, null = open). */
  lockedBy: LockRoute
}

/** How a bare-number reply to a pending ask folds into the card. */
export type PendingKind = 'none' | 'axis' | 'outline'

/**
 * The card lifecycle status. `stopped` is the resumable park a host `/stop`
 * puts a live film into: the card keeps its captured belief but the nudge /
 * heartbeat ladders skip it (silent) until `/resume` restores the prior status.
 */
export type CardStatus = 'clarifying' | 'committed' | 'executing' | 'review' | 'done' | 'declined' | 'stopped'

/** The persisted understanding card (one per room; `clarify.json`). */
export interface BeliefCard {
  /** The family schema id this card instantiates. */
  schemaId: string
  /** The schema version the card was born from (compatibility telemetry). */
  schemaVersion: number
  /** The user's original goal utterance. */
  goal: string
  /** Lifecycle status. */
  status: CardStatus
  /** Live belief per choice axis. */
  axes: AxisBelief[]
  /** Verbatim free text per open axis (story idea, purpose, …). */
  freeText: Record<string, string>
  /** The drafted outline candidates (story axis; 1–3 short beat outlines). */
  outlineCandidates: string[]
  /** The user's outline pick (-1 = none yet). */
  outlineChoice: number
  /** Open free-text constraints ("no dialogue", "vertical video", …). */
  constraints: string[]
  /** The axis/outline question currently awaiting the user's reply ('' = none). */
  pendingAsk: string
  /** How a bare-number reply to `pendingAsk` folds in. */
  pendingKind: PendingKind
  /** The numbered options presented by `pendingAsk` (for deterministic replies). */
  pendingOptions: string[]
  /** The declared checkpoint awaiting review approval ('' = none). */
  pendingReview: string
  /** Clarification asks spent (budget counter). */
  asksUsed: number
  /** Preview credits spent (stills / drafts; budget counter). */
  previewCreditsUsed: number
  /** The confusion score of the previous turn (diminishing-returns check). */
  lastScore: number
  /** Silence nudges sent for the current pending ask (0/1 ladder). */
  nudges: number
  /** Total controller turns spent on this card (telemetry). */
  turns: number
  /** Epoch millis of the last graph-progress event (heartbeat scheduling). */
  lastProgressAt: number
  /** Epoch millis of the last proactive nudge (re-prompt throttle). */
  lastNudgeAt: number
  /** Epoch millis the card was created. */
  createdAt: number
  /** Epoch millis of the last transition. */
  updatedAt: number
  /**
   * Bounded autonomous-replan counter (the unified {@link MovieAgent} HSM): how
   * many times a `run-error` observation has reopened the card from EXECUTING
   * back to THINKING. Capped by `MAX_AGENT_REPLANS` so a persistently failing
   * pipeline escalates to the host instead of looping forever. Optional and
   * additive so pre-unification `clarify.json` cards stay loadable (absent = 0).
   */
  replanCount?: number | undefined
  /**
   * The most recent execution failure (node label, raw message, timestamp), so
   * a follow-up "why did it fail?" question can be answered from the card.
   * Optional and additive so older cards stay loadable (absent = no failure).
   */
  lastFailure?: { nodeLabel: string; message: string; at: number } | undefined
  /**
   * Set when the graph `run-success` arrives WHILE a checkpoint review is open,
   * so the completion is RECORDED instead of swallowed: the review stays open
   * (the user still owes the checkpoint a verdict) but the card remembers the
   * run finished, so an approve resolves straight to DONE rather than resuming
   * a pipeline that is already complete. Optional and additive so older
   * `clarify.json` cards stay loadable (absent = the run has not succeeded).
   */
  runSucceeded?: boolean | undefined
  /**
   * Echo the selected outline back for confirmation before committing. Set by
   * the policy when a turn steers an already-outlined brief (an outline pick or
   * a restyle of a picked outline); cleared once the echo is posted. Optional
   * and additive so older cards stay loadable (absent = false).
   */
  confirmBrief?: boolean | undefined
  /**
   * df20: the focused-item discussion buffer. Set when the user quotes ONE
   * storyboard frame/clip and starts a multi-message back-and-forth about it;
   * each `discuss` turn appends a line to `buffer`, and an `apply` turn distills
   * the buffer into a single regeneration instruction then clears it. `index` is
   * the 1-based render index resolved from the quoted media's event_id;
   * `anchorEventId` is that Matrix event id. Optional and additive so older
   * `clarify.json` cards stay loadable (absent = no open item discussion).
   */
  itemDiscussion?: { target: 'frame' | 'clip'; index: number; anchorEventId: string; buffer: string[]; since: number } | undefined
}

/** A validated classifier verdict folded into the card. */
export interface BeliefUpdate {
  /** Per-axis probability updates (option id -> weight; normalized on apply). */
  axisUpdates: Record<string, Record<string, number>>
  /** Per-open-axis verbatim text updates. */
  freeText: Record<string, string>
  /** Newly stated constraints (appended, deduped). */
  constraints: string[]
  /** Newly offered custom options per axis (appended to the option list). */
  customOptions: Record<string, string[]>
  /** Freshly drafted outline candidates (draft-plan action output). */
  outlineCandidates?: string[] | undefined
  /** The user's outline pick (0-based; -1 clears). */
  outlineChoice?: number | undefined
  /** Whether the update reflects an explicit USER answer (locks at >= 0.95). */
  fromUser?: boolean | undefined
}

/** Confidence at/above which a user-stated single option locks its axis. */
export const LOCK_THRESHOLD = 0.95

/** Residual uncertainty of an open axis that has verbatim text but no outline. */
const OPEN_DRAFTED = 0.5
/** Residual uncertainty of an open axis whose outline was picked. */
const OPEN_OUTLINED = 0.1
/** Residual uncertainty of an open axis with verbatim text (non-story). */
const OPEN_FILLED = 0.2

/** Normalize one probability map (drops non-positive entries; uniform on empty). */
export function normalizeProbs(probs: Readonly<Record<string, number>>, options: readonly string[]): Record<string, number> {
  const entries = options.map((option): [string, number] => [option, Math.max(0, probs[option] ?? 0)])
  const total = entries.reduce((sum, [, value]): number => sum + value, 0)
  if (total <= 0) {
    const uniform = options.length === 0 ? 0 : 1 / options.length
    return Object.fromEntries(options.map((option): [string, number] => [option, uniform]))
  }
  return Object.fromEntries(entries.map(([option, value]): [string, number] => [option, value / total]))
}

/**
 * Instantiate a fresh card from a family schema: uniform priors on every choice
 * axis, empty free text, full budgets.
 * @param schema - the family schema.
 * @param goal - the user's original utterance.
 * @param now - epoch millis.
 * @returns the newborn card.
 */
export function instantiateCard(schema: FamilySchema, goal: string, now: number): BeliefCard {
  const axes = schema.questions
    .filter((question): boolean => question.kind === 'choice')
    .map((question): AxisBelief => ({
      questionId: question.id,
      probs: normalizeProbs({}, question.options),
      lockedBy: null,
    }))
  return {
    schemaId: schema.id,
    schemaVersion: schema.version,
    goal,
    status: 'clarifying',
    axes,
    freeText: {},
    outlineCandidates: [],
    outlineChoice: -1,
    constraints: [],
    pendingAsk: '',
    pendingKind: 'none',
    pendingOptions: [],
    pendingReview: '',
    asksUsed: 0,
    previewCreditsUsed: 0,
    lastScore: 1,
    nudges: 0,
    turns: 0,
    lastProgressAt: now,
    lastNudgeAt: now,
    createdAt: now,
    updatedAt: now,
  }
}

/** Shannon entropy of a probability map, normalized to [0,1] by ln(K). */
export function entropy(probs: Readonly<Record<string, number>>): number {
  const values = Object.values(probs).filter((value): boolean => value > 0)
  if (values.length <= 1) return 0
  const raw = -values.reduce((sum, value): number => sum + value * Math.log(value), 0)
  return raw / Math.log(values.length)
}

/** Look up one axis belief by question id. */
export function axisOf(card: BeliefCard, questionId: string): AxisBelief | undefined {
  return card.axes.find((axis): boolean => axis.questionId === questionId)
}

/**
 * The residual uncertainty of ONE question given the card, in [0,1]:
 *  - choice: the normalized entropy of its distribution (0 when locked);
 *  - open story axis (the schema's outline-bearing axis): 1 empty, 0.5 drafted,
 *    0.1 once an outline was picked;
 *  - other open axes: 1 empty, 0.2 filled.
 * @param question - the schema question.
 * @param card - the live card.
 * @returns the uncertainty contribution.
 */
export function axisUncertainty(question: FamilyQuestion, card: BeliefCard): number {
  if (question.kind === 'choice') {
    const axis = axisOf(card, question.id)
    if (axis === undefined) return 1
    if (axis.lockedBy !== null) return 0
    return entropy(axis.probs)
  }
  const text = (card.freeText[question.id] ?? '').trim()
  if (question.id === 'story') {
    if (text === '') return 1
    if (card.outlineChoice >= 0 && card.outlineChoice < card.outlineCandidates.length) return OPEN_OUTLINED
    if (card.outlineCandidates.length > 0) return OPEN_DRAFTED
    return OPEN_DRAFTED
  }
  return text === '' ? 1 : OPEN_FILLED
}

/**
 * The card's confusion score: the weight-normalized sum of per-axis
 * uncertainties, in [0,1]. This is the free energy the policy loop minimizes —
 * the weights are the rework costs (how expensive each axis is to get wrong).
 * @param card - the live card.
 * @param schema - its family schema.
 * @returns the confusion score.
 */
export function confusionScore(card: BeliefCard, schema: FamilySchema): number {
  let weighted = 0
  let totalWeight = 0
  for (const question of schema.questions) {
    weighted += question.weight * axisUncertainty(question, card)
    totalWeight += question.weight
  }
  return totalWeight === 0 ? 0 : weighted / totalWeight
}

/** Fold one validated classifier update into the card (immutable copy). */
export function applyUpdate(card: BeliefCard, schema: FamilySchema, update: BeliefUpdate, now: number): BeliefCard {
  const next: BeliefCard = {
    ...card,
    axes: card.axes.map((axis): AxisBelief => ({ ...axis, probs: { ...axis.probs } })),
    freeText: { ...card.freeText },
    constraints: [...card.constraints],
    outlineCandidates: [...card.outlineCandidates],
    turns: card.turns + 1,
    updatedAt: now,
  }
  // Custom options extend the option lists (priors, not cages): the schema
  // objects are shared, so extensions live on the CARD as extra prob keys.
  for (const [questionId, customs] of Object.entries(update.customOptions)) {
    const axis = next.axes.find((candidate): boolean => candidate.questionId === questionId)
    if (axis === undefined) continue
    for (const custom of customs) {
      if (custom !== '' && axis.probs[custom] === undefined) axis.probs[custom] = 0
    }
  }
  // Axis probability updates: merge over the existing distribution and lock the
  // axis when it reflects an explicit user answer at/above the lock threshold.
  for (const [questionId, probs] of Object.entries(update.axisUpdates)) {
    const axis = next.axes.find((candidate): boolean => candidate.questionId === questionId)
    if (axis === undefined) continue
    if (update.fromUser === true) {
      // An explicit user answer states ABSOLUTE posteriors for the options it
      // mentions (weight 1 = stated outright); the residual mass (1 - stated)
      // is spread over the unmentioned options by their prior share. Blending
      // the stated weight with the stale uniform priors instead would cap a
      // confident single-option answer well below the lock threshold, so the
      // axis could never settle — the whole point of a direct answer.
      const prior = axis.probs
      const options = Object.keys({ ...prior, ...probs })
      const stated = options.reduce((sum, option): number => sum + (probs[option] === undefined ? 0 : Math.max(0, probs[option] ?? 0)), 0)
      const residual = Math.max(0, 1 - stated)
      const unmentioned = options.filter((option): boolean => probs[option] === undefined)
      const priorSum = unmentioned.reduce((sum, option): number => sum + Math.max(0, prior[option] ?? 0), 0)
      const merged: Record<string, number> = {}
      for (const option of options) {
        if (probs[option] !== undefined) merged[option] = Math.max(0, probs[option] ?? 0)
        else if (priorSum > 0) merged[option] = residual * (Math.max(0, prior[option] ?? 0) / priorSum)
        else merged[option] = residual / Math.max(1, unmentioned.length)
      }
      axis.probs = normalizeProbs(merged, options)
      if (axis.lockedBy === null) {
        const max = Math.max(...Object.values(axis.probs))
        if (max >= LOCK_THRESHOLD) axis.lockedBy = 'user'
      }
    } else {
      // A soft (non-user) belief nudge blends over the existing distribution.
      const options = Object.keys({ ...axis.probs, ...probs })
      axis.probs = normalizeProbs({ ...axis.probs, ...probs }, options)
    }
  }
  // Free text: a non-empty update overwrites; an empty string never erases.
  for (const [questionId, text] of Object.entries(update.freeText)) {
    if (text.trim() !== '') next.freeText[questionId] = text.trim()
  }
  // Constraints: append, dedupe case-insensitively.
  for (const constraint of update.constraints) {
    const trimmed = constraint.trim()
    if (trimmed === '') continue
    const lower = trimmed.toLowerCase()
    if (!next.constraints.some((existing): boolean => existing.toLowerCase() === lower)) next.constraints.push(trimmed)
  }
  // Draft-plan output: fresh outline candidates replace the prior draft.
  if (update.outlineCandidates !== undefined && update.outlineCandidates.length > 0) {
    next.outlineCandidates = update.outlineCandidates.slice(0, 3)
    next.outlineChoice = -1
  }
  if (update.outlineChoice !== undefined) {
    next.outlineChoice = update.outlineChoice >= 0 && update.outlineChoice < next.outlineCandidates.length ? update.outlineChoice : -1
    if (next.outlineChoice >= 0) {
      // Picking an outline is an explicit user answer on the story axis.
      const axis = next.axes.find((candidate): boolean => candidate.questionId === 'story')
      if (axis !== undefined) axis.lockedBy = axis.lockedBy ?? 'user'
    }
  }
  // Keep the schema reference honest (custom options may exist only on the card).
  void schema
  return next
}

/** One committed answer for the assumption manifest. */
export interface CommitAnswer {
  /** The schema question id. */
  questionId: string
  /** The human label. */
  label: string
  /** The committed value. */
  value: string
  /** `user` = answered explicitly; `agent` = assumed by default/argmax. */
  route: 'user' | 'agent'
}

/** The collapsed card: one value per question + assumptions + template values. */
export interface CommitResult {
  /** Every question's committed answer. */
  answers: CommitAnswer[]
  /** The subset the agent assumed (the manifest's "tell me if wrong" list). */
  assumptions: CommitAnswer[]
  /** The template slot valuation (questions with a `slot` mapping). */
  values: Record<string, unknown>
  /** The story text: verbatim free text + the picked outline (when any). */
  story: string
}

/** Pick the committed value of one question (argmax / free text / default). */
function answerOf(question: FamilyQuestion, card: BeliefCard): CommitAnswer {
  if (question.kind === 'open') {
    const text = (card.freeText[question.id] ?? '').trim()
    return { questionId: question.id, label: question.label, value: text, route: text === '' ? 'agent' : 'user' }
  }
  const axis = axisOf(card, question.id)
  const probs = axis?.probs ?? {}
  let best = question.default
  let bestProb = -1
  for (const [option, prob] of Object.entries(probs)) {
    if (prob > bestProb) {
      best = option
      bestProb = prob
    }
  }
  if (bestProb < 0) best = question.default
  const route: 'user' | 'agent' = axis?.lockedBy === 'user' && bestProb >= LOCK_THRESHOLD ? 'user' : 'agent'
  return { questionId: question.id, label: question.label, value: best, route }
}

/**
 * Collapse the card into its commit form (Task 6): one answer per question,
 * the agent-assumed subset, and the template slot valuation. The story slot is
 * the verbatim free text plus the picked outline so the pipeline sees both.
 * @param card - the live card.
 * @param schema - its family schema.
 * @returns the commit result.
 */
export function commitAnswers(card: BeliefCard, schema: FamilySchema): CommitResult {
  const answers = schema.questions.map((question): CommitAnswer => answerOf(question, card))
  const assumptions = answers.filter((answer): boolean => answer.route === 'agent' && answer.value !== '')
  const values: Record<string, unknown> = {}
  for (const question of schema.questions) {
    if (question.slot === undefined) continue
    const answer = answers.find((candidate): boolean => candidate.questionId === question.id)
    if (answer === undefined) continue
    if (question.slot !== undefined && Number.isFinite(Number(answer.value)) && answer.value !== '') {
      // Numeric slots (e.g. shotCount) commit as numbers so templates see ints.
      values[question.slot] = Number(answer.value)
    } else {
      values[question.slot] = answer.value
    }
  }
  const picked = card.outlineChoice >= 0 ? card.outlineCandidates[card.outlineChoice] : undefined
  const storyText = (card.freeText['story'] ?? '').trim()
  const story = picked === undefined ? storyText : storyText === '' ? picked : `${storyText}\n\nBeat outline:\n${picked}`
  if (schema.questions.some((question): boolean => question.slot === 'story')) values['story'] = story
  if (card.constraints.length > 0) {
    const prior = typeof values['story'] === 'string' ? values['story'] : storyText
    values['story'] = `${prior}\n\nConstraints:\n${card.constraints.map((constraint): string => `- ${constraint}`).join('\n')}`
  }
  return { answers, assumptions, values, story }
}

/** The card's lifecycle phase mapped onto the classic DialoguePhase vocabulary. */
export type CardPhase = 'idle' | 'capturing' | 'running' | 'review' | 'done'

/**
 * Map a card (or its absence) onto the gateway's activeRooms phase vocabulary,
 * so the clarify controller slots into the existing sweeper/listener plumbing:
 * no card = idle; clarifying = capturing; committed/executing = running;
 * review = review; done/declined = done.
 * @param card - the room's card, or null.
 * @returns the compatibility phase.
 */
export function cardPhase(card: BeliefCard | null): CardPhase {
  if (card === null) return 'idle'
  switch (card.status) {
    case 'clarifying':
      return 'capturing'
    case 'committed':
    case 'executing':
      return 'running'
    case 'review':
      return 'review'
    case 'done':
    case 'declined':
      return 'done'
    case 'stopped':
      // A parked film stays sweepable (so `/films` and the sweeper see it) but
      // is SILENT: the nudge/heartbeat ladders only fire on clarifying /
      // committed / executing cards, never on `stopped`.
      return 'capturing'
  }
}

/* -------------------------------------------------------------------------- */
/* df20: focused-item discussion buffer (pure, immutable helpers).            */
/* -------------------------------------------------------------------------- */

/** The bounded discussion-buffer cap (note lines kept per open item). */
const MAX_DISCUSSION_BUFFER = 20

/**
 * Open (or replace) the focused-item discussion on a card. Pure: returns a new
 * card whose `itemDiscussion` is seeded with the first note line. A blank first
 * line still opens the discussion (the anchor alone is meaningful).
 */
export function openDiscussion(card: BeliefCard, target: 'frame' | 'clip', index: number, anchorEventId: string, firstLine: string, now: number): BeliefCard {
  const trimmed = firstLine.trim()
  const buffer = trimmed === '' ? [] : [trimmed]
  return { ...card, itemDiscussion: { target, index, anchorEventId, buffer, since: now }, updatedAt: now }
}

/**
 * Append one note line to the open discussion's bounded buffer, dropping the
 * oldest line past {@link MAX_DISCUSSION_BUFFER}. Pure; a no-op (returns the
 * same card) when no discussion is open or the line is blank.
 */
export function appendDiscussion(card: BeliefCard, line: string, now: number): BeliefCard {
  const open = card.itemDiscussion
  if (open === undefined) return card
  const trimmed = line.trim()
  if (trimmed === '') return card
  const buffer = [...open.buffer, trimmed]
  while (buffer.length > MAX_DISCUSSION_BUFFER) buffer.shift()
  return { ...card, itemDiscussion: { ...open, buffer }, updatedAt: now }
}

/**
 * Clear the open focused-item discussion (after an `apply` fires the
 * regeneration, or when the user abandons it). Pure; returns the card unchanged
 * when none is open.
 */
export function clearDiscussion(card: BeliefCard, now: number): BeliefCard {
  if (card.itemDiscussion === undefined) return card
  return { ...card, itemDiscussion: undefined, updatedAt: now }
}
