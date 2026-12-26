/**
 * The reasoning-lens library (Phase 11, Task 1).
 *
 * A **lens** is a named, family-agnostic reasoning primitive the belief
 * classifier composes into ONE call, instead of a scattered `if` branch inside a
 * prompt builder. The library is small and CLOSED (code-owned): selection is
 * deterministic, and the lenses only ever produce candidates + annotations — the
 * deterministic validators (`topo`, `missingModalities`, `policy.nextAction`)
 * remain the sole authority for any plan effect.
 *
 * This module owns the trusted Region A/B assembly of the classifier prompt
 * (`composeBeliefPrompt`), folded through the trust-graded region assembler
 * (`../prompt-regions.ts`) so the layout is strictly A → B → C: trusted
 * instructions (role · lens moves · family guidance · axes · output contract),
 * then trusted user data (card state · the user message), then — only for an
 * advisory lens with `allowsUntrusted` — the optional untrusted Region C craft
 * section. The authoritative belief path never carries Region C.
 *
 * PARITY NOTE: the belief-only prompt carries the SAME sections as the pre-lens
 * `buildBeliefPrompt`; Task 2 reorders them into strict trust-region order (the
 * output contract now precedes the card state / user message) so untrusted text
 * can never precede a trusted instruction. Extra lenses append an
 * "## Also this turn" section and extra JSON contract keys.
 *
 * @module dsh-movie-gateway/movie-executor/clarify/lenses
 */

import { botLanguageName } from '../bot-i18n.ts'
import { composeRegions, composeUntrustedSection, CRAFT_SKILL_FRAME, type UntrustedBlock } from '../prompt-regions.ts'
import type { BeliefCard, CardStatus } from './belief.ts'
import { axisOf } from './belief.ts'
import type { FamilySchema } from './family-schema.ts'

/** The stable id of a reasoning lens (the closed library key). */
export type LensId =
  | 'belief-extraction'
  | 'answer-interpretation'
  | 'candidate-approaches'
  | 'uncertainty-scan'
  | 'contradiction-check'

/** Whether a lens's output may write the card directly or is advisory only. */
export type LensAuthority = 'writes-card' | 'advisory'

/** One reasoning lens: a reusable move composed into the classifier call. */
export interface Lens {
  /** Stable library key. */
  readonly id: LensId
  /**
   * The family-agnostic instruction fragment injected into Region A. Empty for
   * the always-on `belief-extraction` base (its move IS the base task text).
   */
  readonly move: string
  /** The response-JSON keys this lens contributes (for the audit contract). */
  readonly slots: readonly string[]
  /** The literal JSON contract lines injected for this lens (empty when its keys are already in the base contract). */
  readonly contractLines: readonly string[]
  /** Whether the lens writes the card or is advisory (validated before any effect). */
  readonly authority: LensAuthority
  /** Whether this lens may carry untrusted Region C craft material (Task 5). */
  readonly allowsUntrusted: boolean
}

/** Maximum lenses composed into a single call (LLM-frugality + auditability). */
export const MAX_ACTIVE_LENSES = 4

/** The closed lens library. */
export const LENS_LIBRARY: readonly Lens[] = [
  {
    id: 'belief-extraction',
    move: '',
    slots: ['reasoning', 'reasoningCompact', 'kind', 'family', 'topic', 'axisUpdates', 'freeText', 'constraints', 'customOptions'],
    contractLines: [],
    authority: 'writes-card',
    allowsUntrusted: false,
  },
  {
    id: 'answer-interpretation',
    move: 'Read this message as the answer to what the card waits on: a pending question (pick an option or its number, restate verbatim text, or reject the proposal), or an outline pick — the user may reference a drafted outline by number ("2"), by letter ("option B" = the 2nd candidate), or by describing its beats; map it to the 0-based "outlineChoice" index.',
    slots: ['outlineChoice'],
    contractLines: [],
    authority: 'writes-card',
    allowsUntrusted: false,
  },
  {
    id: 'candidate-approaches',
    move: 'Also draft up to 3 DISTINCT candidate outlines for this goal (differing arc, tone, or ending), each on one line with beats separated by " -> ", respecting every hard constraint.',
    slots: ['outlines'],
    contractLines: ['  "outlines": ["<candidate outline 1>", "<candidate outline 2>", "<candidate outline 3>"]'],
    authority: 'writes-card',
    allowsUntrusted: true,
  },
  {
    id: 'uncertainty-scan',
    move: 'Also flag which axes remain genuinely ambiguous and would be worth ONE clarifying question (advisory only — the deterministic policy decides whether to ask).',
    slots: ['uncertainties'],
    contractLines: ['  "uncertainties": [{ "questionId": "<axis id>", "why": "<short reason>" }]'],
    authority: 'advisory',
    allowsUntrusted: false,
  },
  {
    id: 'contradiction-check',
    move: 'Also list any way this message conflicts with a constraint the user already stated (advisory only — never silently edit the plan).',
    slots: ['contradictions'],
    contractLines: ['  "contradictions": ["<verbatim conflict>"]'],
    authority: 'advisory',
    allowsUntrusted: true,
  },
]

/** Look up a lens by id (undefined when unknown — the library is closed). */
export function lensById(id: LensId): Lens | undefined {
  return LENS_LIBRARY.find((lens): boolean => lens.id === id)
}

/** The deterministic selection context derived from the card + schema. */
export interface LensContext {
  /** The card lifecycle status, or `'no-card'` before the card exists. */
  readonly status: CardStatus | 'no-card'
  /** Whether a question is currently awaiting the user's reply. */
  readonly pendingAsk: boolean
  /** Whether the story axis carries verbatim text. */
  readonly storySettled: boolean
  /** Whether outline candidates were already drafted. */
  readonly hasOutlines: boolean
  /** Whether one of the drafted outlines is already picked. */
  readonly outlinePicked: boolean
  /** Whether any hard constraint is on the card. */
  readonly hasConstraints: boolean
  /** Whether a plan/outline candidate exists to contradict-check against. */
  readonly hasPlanCandidate: boolean
  /** Clarification asks already spent (gates the advisory uncertainty scan). */
  readonly asksUsed: number
}

/**
 * Derive the lens-selection context from the card + schema (pure).
 * @param schema - the active family schema.
 * @param card - the live card (null before it exists).
 * @returns the deterministic selection context.
 */
export function lensContext(schema: FamilySchema, card: BeliefCard | null): LensContext {
  if (card === null) {
    return { status: 'no-card', pendingAsk: false, storySettled: false, hasOutlines: false, outlinePicked: false, hasConstraints: false, hasPlanCandidate: false, asksUsed: 0 }
  }
  const storyQuestion = schema.questions.find((question): boolean => question.kind === 'open' && question.slot === 'story')
  const storyText = storyQuestion === undefined ? (card.freeText['story'] ?? '') : (card.freeText[storyQuestion.id] ?? '')
  return {
    status: card.status,
    pendingAsk: card.pendingAsk !== '',
    storySettled: storyText.trim() !== '',
    hasOutlines: card.outlineCandidates.length > 0,
    outlinePicked: card.outlineChoice >= 0,
    hasConstraints: card.constraints.length > 0,
    hasPlanCandidate: card.outlineChoice >= 0 || card.status === 'committed' || card.status === 'executing',
    asksUsed: card.asksUsed,
  }
}

/**
 * Resolve a family's raw `lenses` hint strings to known {@link LensId}s. The
 * library is closed, so an unknown id is IGNORED (fail-safe — a bad optional
 * hint never disables a family or throws); duplicates are dropped, order kept.
 * @param hint - the raw declared ids (from `schema.lensHint`).
 * @returns the resolved lens ids.
 */
export function resolveLensHint(hint: readonly string[]): readonly LensId[] {
  const out: LensId[] = []
  for (const raw of hint) {
    const lens = LENS_LIBRARY.find((candidate): boolean => candidate.id === raw)
    if (lens !== undefined && !out.includes(lens.id)) out.push(lens.id)
  }
  return out
}

/**
 * Deterministic, family-agnostic lens selection — the same shape as the
 * `policy.nextAction` ladder, made explicit. Capped at {@link MAX_ACTIVE_LENSES}.
 *
 * The optional family `hint` (Task 4, default off) is unioned AFTER the
 * substate-driven picks, so it can only ADD emphasis — never reorder or drop a
 * chosen lens — and is still subject to the cap (belief-extraction + the
 * substate picks keep priority).
 * @param ctx - the selection context.
 * @param hint - the family's raw lens hint (resolved + unioned; empty = off).
 * @returns the active lens ids, in composition order (belief-extraction first).
 */
export function selectLenses(ctx: LensContext, hint: readonly string[] = []): readonly LensId[] {
  const active: LensId[] = ['belief-extraction']
  // An unpicked outline packet is itself an open question: the pick may arrive
  // phrased by number, letter, or description, with no pendingAsk on the card.
  if (ctx.pendingAsk || (ctx.hasOutlines && !ctx.outlinePicked)) active.push('answer-interpretation')
  if (ctx.storySettled && !ctx.hasOutlines) active.push('candidate-approaches')
  if (ctx.status === 'clarifying' && ctx.asksUsed >= 1) active.push('uncertainty-scan')
  if (ctx.hasConstraints && ctx.hasPlanCandidate) active.push('contradiction-check')
  for (const id of resolveLensHint(hint)) {
    if (!active.includes(id)) active.push(id)
  }
  return active.slice(0, MAX_ACTIVE_LENSES)
}

/**
 * The EFFECTIVE belief-call lens set: {@link selectLenses} minus
 * `candidate-approaches` (the double-draft guard — the belief call never drafts
 * outlines; that is the separate `buildDraftPrompt` round-trip). This is the
 * single source of truth shared by the composer's Region assembly AND the Task 5
 * advisory-craft selection, so the two can never drift on which lenses are live.
 * @param schema - the active family schema.
 * @param card - the live card (null before it exists).
 * @param lenses - an explicit lens set (defaults to {@link selectLenses}).
 * @returns the active belief-call lens ids, in composition order.
 */
export function beliefLenses(schema: FamilySchema, card: BeliefCard | null, lenses?: readonly LensId[]): readonly LensId[] {
  const selected = lenses ?? selectLenses(lensContext(schema, card), schema.lensHint)
  return selected.filter((id): boolean => id !== 'candidate-approaches')
}

/**
 * A craft skill made available for advisory Region-C binding (Task 5). The
 * gateway maps a `SkillProfile` (+ its downloaded body) onto this shape; the
 * lens layer stays decoupled from the protocol type and only reads `target`.
 */
export interface AdvisorySkill {
  /** Stable skill id (recorded in the audit contract when admitted). */
  readonly id: string
  /** The generator target the skill serves (a `SkillTarget` value, e.g. `review`). */
  readonly target: string
  /** Human-readable title for the quoted Region-C block. */
  readonly title: string
  /** The untrusted SKILL.md body (quoted + capped by the region assembler). */
  readonly body: string
}

/**
 * The `target` → advisory-lens binding (Task 5, guarded). A skill may inform a
 * reasoning call ONLY through this map, and ONLY when the bound lens is both
 * ACTIVE this turn and `allowsUntrusted`. Unbound targets (`text`, `any`, …) are
 * never admitted. This is the sole path by which untrusted craft enters a
 * reasoning call; it is advisory and deterministically validated before any plan
 * effect (the lens produces candidates only — the validators stay the authority).
 */
export const ADVISORY_CRAFT_BINDING: Readonly<Record<string, LensId>> = {
  review: 'contradiction-check',
  script: 'candidate-approaches',
}

/**
 * Select the untrusted craft blocks admissible into Region C for this turn
 * (pure, fail-closed). A skill is admitted only when its `target` is bound to a
 * lens that is BOTH in `activeLenses` AND `allowsUntrusted`; duplicates are
 * dropped and input order is preserved.
 *
 * On the belief call `candidate-approaches` is filtered out (see
 * {@link beliefLenses}), so a `script` skill is never admitted there — only a
 * `review` skill informing an active `contradiction-check`.
 * @param available - the craft skills the gateway surfaced for this turn.
 * @param activeLenses - the EFFECTIVE active lens ids (post candidate-approaches filter).
 * @returns the admissible Region-C blocks (empty = Region C stays closed).
 */
export function selectAdvisoryCraft(available: readonly AdvisorySkill[], activeLenses: readonly LensId[]): readonly UntrustedBlock[] {
  const out: UntrustedBlock[] = []
  for (const skill of available) {
    const lensId = ADVISORY_CRAFT_BINDING[skill.target]
    if (lensId === undefined) continue
    if (!activeLenses.includes(lensId)) continue
    const lens = lensById(lensId)
    if (lens === undefined || !lens.allowsUntrusted) continue
    if (out.some((block): boolean => block.id === skill.id)) continue
    out.push({ id: skill.id, title: skill.title, body: skill.body })
  }
  return out
}

/** Render one axis's live distribution for the prompt (2-decimal probs). */
function renderAxis(schema: FamilySchema, card: BeliefCard | null, questionId: string): string {
  const question = schema.questions.find((candidate): boolean => candidate.id === questionId)
  if (question === undefined) return `- ${questionId}: (unknown axis)`
  if (question.kind === 'open') {
    const text = card === null ? '' : (card.freeText[question.id] ?? '').trim()
    return `- ${question.id} (open, weight ${question.weight}): current text: ${text === '' ? '(none)' : JSON.stringify(text)}`
  }
  const axis = card === null ? undefined : axisOf(card, question.id)
  const probs = Object.entries(axis?.probs ?? {})
    .map(([option, value]): string => `${option}=${value.toFixed(2)}`)
    .join(', ')
  const lock = axis?.lockedBy === 'user' ? ' [LOCKED by user]' : axis?.lockedBy === 'agent' ? ' [assumed]' : ''
  return `- ${question.id} (choice, weight ${question.weight})${lock} options: ${probs === '' ? question.options.join('=0.25, ') : probs}`
}

/** The card-state block folded into every classifier prompt (Region B). */
function renderCardState(schema: FamilySchema, card: BeliefCard | null): string {
  if (card === null) return 'No card yet — this is the FIRST message of the conversation.'
  const lines = [
    `Goal so far: ${JSON.stringify(card.goal)}`,
    `Status: ${card.status}; asks used: ${card.asksUsed}/${schema.budget.asks}; last confusion score: ${card.lastScore.toFixed(2)}`,
    ...schema.questions.map((question): string => renderAxis(schema, card, question.id)),
  ]
  if (card.outlineCandidates.length > 0) {
    lines.push(`Outline candidates: ${card.outlineCandidates.map((outline, index): string => `${index + 1}) ${outline}`).join(' | ')}`)
    lines.push(`Outline picked: ${card.outlineChoice >= 0 ? card.outlineChoice + 1 : 'none'}`)
  }
  if (card.constraints.length > 0) lines.push(`Constraints so far: ${card.constraints.map((entry): string => JSON.stringify(entry)).join(', ')}`)
  if (card.pendingAsk !== '') {
    // Surface the FULL pending ask (kind + label + the exact numbered choices
    // the user is looking at) so a reply that names a DIFFERENT value is read
    // against this question instead of being mistaken for a new goal / chatter.
    const pending = schema.questions.find((question): boolean => question.id === card.pendingAsk)
    const label = pending === undefined ? card.pendingAsk : pending.label
    lines.push(`A question is PENDING (id: ${card.pendingAsk}, kind: ${card.pendingKind}) — the bot last asked: "${label}". The user message is likely its answer.`)
    if (card.pendingOptions.length > 0) {
      lines.push('The numbered choices the user is looking at right now:')
      card.pendingOptions.forEach((option, index): void => {
        lines.push(`  ${index + 1}. ${option}`)
      })
    }
    lines.push(
      card.pendingKind === 'outline'
        ? 'Read the message against THIS pending pick: a number, letter, or description naming one of the numbered choices sets outlineChoice (0-based); a message that steers the chosen story (restyle, constraint, new text) is kind=answer carrying that movement; only an explicit NEW creation request is kind=goal; an unrelated remark is kind=chatter.'
        : 'Read the message against THIS pending question: a number, letter, or description naming one of the numbered choices is a pick (axisUpdates weight 1 for that option); a message offering a DIFFERENT value for the same axis (for example a style they prefer) is kind=answer carrying that value in customOptions AND axisUpdates weight 1 for it; only an explicit NEW creation request is kind=goal; an unrelated remark is kind=chatter.',
    )
  }
  // df20: surface an OPEN focused-item discussion so the model reads this turn
  // against the quoted frame/clip (add a note vs. apply) instead of as chatter.
  const discussion = card.itemDiscussion
  if (discussion !== undefined) {
    lines.push(
      `A ${discussion.target} #${discussion.index} is UNDER DISCUSSION (the user quoted it and is adding notes across several messages). Notes so far: ${discussion.buffer.length === 0 ? '(none yet)' : discussion.buffer.map((entry): string => JSON.stringify(entry)).join(' | ')}`,
    )
    lines.push('Read the message against THIS open item: a further note/refinement about it is kind=discuss (carry the note verbatim in reviseInstruction); an instruction to apply/regenerate it now ("apply it", "regenerate", "looks good, do it") is kind=apply; only an explicit NEW creation request is kind=goal; an unrelated remark is kind=chatter.')
  }
  return lines.join('\n')
}

/** The gate states that change how an inbound reply must be read. */
export type GateHint = 'awaiting-mode' | 'awaiting-step'

/** The audit contract of a composed call (which lenses fired, which keys to expect). */
export interface ComposedContract {
  /** The active lens ids, in composition order. */
  readonly lenses: readonly LensId[]
  /** The response-JSON keys the call is expected to carry. */
  readonly keys: readonly string[]
  /** The untrusted craft ids admitted into Region C (empty on the authoritative belief path). */
  readonly craft: readonly string[]
}

/** A composed classifier call: the prompt plus its audit contract. */
export interface ComposedCall {
  /** The full prompt (trusted Regions A + B, plus the optional untrusted Region C). */
  readonly prompt: string
  /** The per-turn audit contract. */
  readonly contract: ComposedContract
}

/**
 * Compose the belief-update classifier prompt for one inbound message from the
 * active lenses, folded through the trust-graded region assembler in strict
 * A → B → C order: Region A (role · lens moves · family guidance · questionnaire
 * axes · output contract), Region B (card state · the user message), and an
 * optional Region C (quoted craft material).
 *
 * Region C is admitted ONLY when an active lens `allowsUntrusted` (on the belief
 * call that is `contradiction-check`, since `candidate-approaches` is filtered
 * out below) AND craft blocks are supplied; otherwise it is dropped (fail
 * closed). The authoritative belief path never carries Region C.
 *
 * The belief call never drafts outlines here: `candidate-approaches` is filtered
 * out so this composer cannot double-draft against the separate `buildDraftPrompt`
 * round-trip. Folding that round-trip into the belief call (eliminating the second
 * LLM turn) is DEFERRED HSM work: it flips `verify-movie-agent`'s "2 LLM turns"
 * invariant and reroutes the `draft-plan` policy decision to `ask-choice`, so it
 * lands as its own reviewed step rather than inside the de-hardcode.
 *
 * @param schema - the active family schema.
 * @param card - the live card (null before the card exists).
 * @param utterance - the user's message.
 * @param locale - the room locale; pins the OUTPUT LANGUAGE directive.
 * @param lenses - an explicit lens set (defaults to {@link selectLenses}).
 * @param craft - optional untrusted craft blocks for Region C (advisory lenses only).
 * @param gate - a pending host gate hint; teaches the classifier the gate's
 *   vocabulary so a NATURAL-LANGUAGE reply ("step by step", "run the rest
 *   automatically") is read as the gate's answer instead of chatter.
 * @param quoteAnchor - df20: true when THIS turn quoted a media message that
 *   resolved to a produced frame/clip index. Together with an already-open
 *   `itemDiscussion`, it unlocks the `discuss`/`apply` kinds so a quoted item can
 *   start (or continue) a multi-message refinement before regenerating.
 * @returns the composed prompt + its audit contract.
 */
export function composeBeliefPrompt(
  schema: FamilySchema,
  card: BeliefCard | null,
  utterance: string,
  locale?: string,
  lenses?: readonly LensId[],
  craft?: readonly UntrustedBlock[],
  gate?: GateHint,
  quoteAnchor?: boolean,
): ComposedCall {
  const active = beliefLenses(schema, card, lenses)
  const activeLenses = active
    .map((id): Lens | undefined => lensById(id))
    .filter((lens): lens is Lens => lens !== undefined)
  const extra = activeLenses.filter((lens): boolean => lens.id !== 'belief-extraction')
  const language = locale === undefined ? undefined : botLanguageName(locale)

  const questionBlock = schema.questions
    .map((question): string =>
      question.kind === 'choice'
        ? `- ${question.id}: ${question.label} (choice; options: ${question.options.join(', ')}; default ${question.default})`
        : `- ${question.id}: ${question.label} (open text)`,
    )
    .join('\n')

  // df19 per-item regeneration: only teach the `revise` shape once the film has
  // PRODUCED items (committed/executing/done), so a still-clarifying card never
  // invites a single-item edit it has nothing to address.
  const canRevise = card !== null && (card.status === 'committed' || card.status === 'executing' || card.status === 'done')
  // df20: the multi-turn discuss/apply kinds are offered ONLY once a produced
  // item is in play AND this turn either quoted such an item or continues an
  // already-open discussion — so a still-clarifying card never invites them.
  const canDiscuss = canRevise && (quoteAnchor === true || (card !== null && card.itemDiscussion !== undefined))
  const jsonInner: string[] = [
    '  "reasoning": "<your step-by-step chain of thought — at most ~120 words>",',
    '  "reasoningCompact": "<ONE sentence (<= 25 words) user-facing summary of the reasoning above>",',
    canDiscuss
      ? '  "kind": "goal" | "answer" | "chatter" | "approve" | "reject" | "question" | "revise" | "discuss" | "apply",'
      : canRevise
        ? '  "kind": "goal" | "answer" | "chatter" | "approve" | "reject" | "question" | "revise",'
        : '  "kind": "goal" | "answer" | "chatter" | "approve" | "reject" | "question",',
    '  "topic": "<axis id or plan or failure, only when kind=question>",',
    '  "family": "<family id, only when kind=goal and the message names a NEW goal>",',
    '  "axisUpdates": { "<questionId>": { "<option>": <weight 0..1> } },',
    '  "freeText": { "<questionId>": "<verbatim text the user stated>" },',
    '  "constraints": ["<each new hard constraint, verbatim>"],',
    '  "customOptions": { "<questionId>": ["<option label the user invented>"] },',
    '  "outlineChoice": <0-based index when the user picks a drafted outline (by number, letter, or description), else omit>',
    ...(canRevise
      ? [
        '  "reviseTarget": "frame" | "clip" (only when kind=revise: WHICH storyboard frame or rendered clip the user wants changed),',
        '  "reviseIndex": <1-based item number the user names, e.g. "the 2nd frame" -> 2; only when kind=revise>,',
        '  "reviseInstruction": "<the verbatim change the user wants for that ONE item; only when kind=revise>",',
      ]
      : []),
    ...(canDiscuss
      ? [
        '  "reviseInstruction": "<for kind=discuss: the verbatim note the user is adding about the quoted/under-discussion item; for kind=apply: omit — it fires on the open discussion>",',
      ]
      : []),
    ...(gate === undefined
      ? []
      : [
        '  "modeChoice": "auto" | "step" (only when kind=approve and the user names an execution mode, however phrased),',
        '  "restAuto": true (only when the user switches the remaining steps to automatic),',
      ]),
    ...extra.flatMap((lens): string[] => [...lens.contractLines]),
  ]

  const extraMoves = extra.map((lens): string => `- ${lens.move}`)

  // REGION A — trusted system frame (instructions).
  const regionA: string[] = [
    'You are the belief-update classifier of a clarification controller for a creative automation bot.',
    `Job family: "${schema.displayName}" — ${schema.description}`,
    '',
    '## Family guidance',
    schema.guidance,
    '',
    '## Questionnaire axes',
    questionBlock,
    '',
    '## Your task',
    'Classify the message and extract EVERY belief movement it carries. FIRST reason step by step about what the message reveals, what is still uncertain, and what you will do next; THEN summarise that reasoning in one sentence for the user. Reply with ONE JSON object and nothing else:',
    '{',
    ...jsonInner,
    '}',
    'Rules: kind=goal for a fresh creation request; kind=answer when it responds to a pending question or supplies axis information; kind=approve/reject only for an explicit yes/no on a proposed plan; kind=question when the user asks YOU about the card (the story, one axis, the plan, or WHY a step failed) instead of moving the belief — set "topic" to the axis id, "plan", or "failure" (use "failure" when they ask about the root cause / reason of an error) and leave axisUpdates/freeText/constraints/customOptions empty; kind=chatter otherwise.',
    ...(canRevise
      ? ['Revise rule: when the user asks to CHANGE exactly ONE already-produced storyboard frame or video clip and keep the rest (e.g. "make the 2nd frame night", "redo clip 3 with rain", "change the last image"), reply kind=revise with reviseTarget ("frame" or "clip"), reviseIndex (1-based) and reviseInstruction (the verbatim change). Use kind=revise ONLY for a single-item edit of produced media; a whole-story change or a brand-new idea stays kind=goal.']
      : []),
    ...(canDiscuss
      ? ['Discuss/apply rule (multi-turn refinement of ONE quoted item): when the user QUOTED a produced frame/clip, or an item is already UNDER DISCUSSION, and this message adds a note/refinement about it WITHOUT asking to regenerate yet ("make it dusk", "the sky should be warmer", "also add a bird"), reply kind=discuss and carry the note verbatim in reviseInstruction (do NOT set reviseIndex — the anchor is already known). When the user instead says to APPLY/regenerate the discussed item now ("apply it", "regenerate", "looks good, do it", "go ahead and change it"), reply kind=apply (no reviseIndex/reviseInstruction needed). A single self-contained "change frame N to X" with no ongoing discussion is still kind=revise, NOT discuss.']
      : []),
    'Use the weights to express confidence (1 = the user stated it outright). Do NOT invent information the message does not carry. Empty objects/arrays are fine.',
    ...(gate === undefined
      ? []
      : [
        '',
        '## Pending host gate',
        gate === 'awaiting-mode'
          ? 'The bot is waiting on HOW to run the drafted plan: run every step automatically ("auto") or ask before each step ("step"). The user answers in NATURAL LANGUAGE, in any language: "run it automatically", "just go", "hands off", "no need to ask" mean auto; "step by step", "one at a time", "ask me first", "let me approve each step" mean step. Reply kind=approve with "modeChoice" set accordingly; a bare grant that names no mode is kind=approve with no modeChoice; a refusal or cancel is kind=reject. Do NOT treat a mode answer as chatter, a question, or a new goal.'
          : 'The bot is waiting on whether to run the NEXT step: approve it, switch the remaining steps to automatic, or cancel. The user answers in NATURAL LANGUAGE, in any language: "yes", "go ahead", "run it", "looks good" mean approve; "the rest automatically", "stop asking me" mean approve with "restAuto":true; "no", "stop", "cancel" mean kind=reject. Reply kind=approve (plus "restAuto":true when they switch the remainder to automatic) or kind=reject. Do NOT treat a gate answer as chatter, a question, or a new goal.',
      ]),
    ...(extraMoves.length > 0 ? ['', '## Also this turn', ...extraMoves] : []),
    ...(language === undefined ? [] : [`OUTPUT LANGUAGE: write "reasoning" and "reasoningCompact" in ${language} (the user's chosen interface language), regardless of the language the message is written in; keep axis ids, option ids and any verbatim user text exactly as they are.`]),
  ]

  // REGION B — trusted user data.
  const regionB: string[] = [
    '## Current card state',
    renderCardState(schema, card),
    '',
    '## User message',
    JSON.stringify(utterance),
  ]

  // REGION C — untrusted quoted craft, admitted ONLY for an advisory lens that
  // allows untrusted material (fail closed otherwise). On the belief call that
  // is `contradiction-check` (candidate-approaches is filtered out above).
  const admitsUntrusted = activeLenses.some((lens): boolean => lens.allowsUntrusted)
  const craftBlocks = craft ?? []
  const admitCraft = admitsUntrusted && craftBlocks.length > 0
  const regionC = admitCraft
    ? composeUntrustedSection({ ...CRAFT_SKILL_FRAME, blocks: craftBlocks })
    : ''

  const keys = activeLenses.flatMap((lens): string[] => [...lens.slots])
  const craftIds = admitCraft ? craftBlocks.map((block): string => block.id) : []
  return {
    prompt: composeRegions(regionA.join('\n'), regionB.join('\n'), regionC),
    contract: { lenses: active, keys, craft: craftIds },
  }
}

/**
 * Format the per-turn capability record (Phase 11, Task 6): one greppable line
 * auditing WHICH capabilities composed a reasoning call — the family id, the
 * active lens ids, and the untrusted craft ids admitted into Region C (`none`
 * when closed). The caller logs it via `console.log` so it reaches
 * `logs/gateway.log`. Pure + deterministic so the verifier can lock its shape.
 * Task 16 emits the fired playbook entry id as the OUTBOUND-line facet of this
 * record (a sibling `[movie-agent] capability` line via the playbook audit sink),
 * since the outbound line fires after this reasoning call.
 * @param familyId - the active family schema id.
 * @param contract - the composed call's audit contract.
 * @returns the single-line capability record.
 */
export function formatCapabilityRecord(familyId: string, contract: ComposedContract): string {
  const lenses = contract.lenses.length === 0 ? 'none' : contract.lenses.join('|')
  const craft = contract.craft.length === 0 ? 'none' : contract.craft.join('|')
  return `family=${familyId} lenses=${lenses} craft=${craft} keys=${contract.keys.length}`
}

/**
 * Format the RESEARCH facet of the per-turn capability record (Phase 11, Part I,
 * Task 10): a sibling `[movie-agent] capability` line to the reasoning facet
 * ({@link formatCapabilityRecord}) and the playbook facet. It records the subject
 * a research turn recalled content for and whether the slot was `filled` or
 * degraded to `fallback`. The researched text itself is UNTRUSTED DATA — merged as
 * a slot VALUE, never logged verbatim and never treated as an instruction (Part
 * I.7) — so only the subject + status are audited. Pure + deterministic so the
 * verifier can lock its shape.
 * @param subject - the thin subject token the research turn expanded.
 * @param status - whether the parsed reply `filled` the slot or fell back.
 * @returns the audit fragment, e.g. `research=Notre-Dame status=filled`.
 */
export function formatResearchRecord(subject: string, status: 'filled' | 'fallback'): string {
  return `research=${subject} status=${status}`
}

/** The resolution route for ONE uncertain axis (Part I.4, Task 12). */
export type UncertaintyRoute = 'research' | 'ask' | 'default'

/**
 * The deterministic decision context for one uncertain axis flagged by the
 * advisory `uncertainty-scan` lens. Pure data — the caller derives it from the
 * card + schema and supplies the thin-subject gate (Task 9's `isThinSubject`), so
 * this module stays decoupled from the template/domain layer.
 */
export interface UncertaintyContext {
  /** Whether the axis is an OPEN text axis whose value a research turn can expand. */
  readonly openAxis: boolean
  /** Whether the axis's current value is a THIN, researchable subject token. */
  readonly researchable: boolean
  /** Whether a research-turn seam is wired this run (Task 9 — absent → never research). */
  readonly researchAvailable: boolean
  /** Clarification asks already spent on the card. */
  readonly asksUsed: number
  /** The family's clarification-ask budget. */
  readonly asksBudget: number
}

/**
 * Decide how to resolve ONE uncertain axis (Part I.4, Task 12): the third route
 * beyond ask / default is RESEARCH — propose a *researched* default (an LLM recall
 * turn, Task 9) for the user to accept instead of spending a clarifying question,
 * extending the "use samples instead of questionnaires" principle from generated
 * stills to LLM-recalled subject matter. There is NO provenance: the proposed
 * default is model synthesis the user accepts as such.
 *
 * Deterministic + pure — the model never picks the route (code decides, so the
 * `uncertainty-scan` lens stays advisory and auditability holds). Preference:
 *  1. `research` — only when a research seam is wired AND the axis is an open,
 *     thin/researchable subject (it proposes content without spending an ask).
 *  2. `ask` — a clarifying question is still affordable within the budget.
 *  3. `default` — budget exhausted and nothing researchable: fall back to the
 *     axis default.
 * @param ctx - the axis's decision context.
 * @returns the chosen resolution route.
 */
export function uncertaintyRoute(ctx: UncertaintyContext): UncertaintyRoute {
  if (ctx.researchAvailable && ctx.openAxis && ctx.researchable) return 'research'
  if (ctx.asksUsed < ctx.asksBudget) return 'ask'
  return 'default'
}
