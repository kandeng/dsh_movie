/**
 * The schema-driven belief-update classifier (Task 2).
 *
 * One LLM call per inbound user message, shaped entirely by the active family
 * schema: the prompt embeds the schema's prose guidance, the questionnaire
 * axes with their live probabilities, and the current card state; the reply is
 * ONE JSON object describing how the message moves the belief. Everything is
 * degrade-safe — an unreachable LLM, non-JSON prose, or a malformed verdict all
 * collapse to `null`, which the controller treats as "chatter" and never lets
 * a parse failure throw into the message path.
 *
 * Deterministic paths deliberately bypass this module: a bare number reply
 * (`/^\s*(\d+)\s*$/`) against a pending ask is parsed by the controller
 * without any LLM call.
 *
 * @module dsh-movie-gateway/movie-executor/clarify/classify
 */

import { botLanguageName } from '../bot-i18n.ts'
import type { BeliefCard } from './belief.ts'
import { axisOf } from './belief.ts'
import type { FamilySchema } from './family-schema.ts'
import { composeBeliefPrompt } from './lenses.ts'

/** The LLM seam: `LlmTextAgent.clarifyTurn` in production. */
export interface ClarifyLlm {
  /**
   * Run one bounded clarification turn.
   * @param prompt - the full prompt.
   * @param label - telemetry label.
   * @param roomId - the room being clarified (its dedicated executor session scope).
   * @returns the raw reply text ('' on failure/timeout).
   */
  clarifyTurn(prompt: string, label: string, roomId: string): Promise<string>
}

/** What kind of move the user's message makes. */
export type VerdictKind = 'goal' | 'answer' | 'chatter' | 'approve' | 'reject' | 'question' | 'revise' | 'discuss' | 'apply'

/** The validated classifier verdict (the `BeliefUpdate` superset). */
export interface ClarifyVerdict {
  /** The message's move kind. */
  kind: VerdictKind
  /** Family hint when `kind === 'goal'` (the controller re-checks it). */
  family?: string | undefined
  /** The card topic a `kind === 'question'` asks about (an axis id, or 'plan'). */
  topic?: string | undefined
  /**
   * The drafted outline the user picked (0-based index into
   * `card.outlineCandidates`), however they phrased it ("2", "option B", "the
   * second one"). Absent when the message picks nothing.
   */
  outlineChoice?: number | undefined
  /** Per-axis probability updates (question id -> option -> weight). */
  axisUpdates: Record<string, Record<string, number>>
  /** Per-open-axis verbatim text updates (question id -> text). */
  freeText: Record<string, string>
  /** Newly stated constraints. */
  constraints: string[]
  /** Newly offered custom options per axis (question id -> option labels). */
  customOptions: Record<string, string[]>
  /** Whether the update reflects an explicit user answer (locks axes). */
  fromUser: boolean
  /**
   * The execution mode the user named while answering a pending mode gate,
   * however they phrased it ("step by step", "run it automatically"). Absent
   * when the message grants without naming a mode.
   */
  modeChoice?: 'auto' | 'step' | undefined
  /**
   * True when the user switches the REMAINING steps of a step-by-step plan to
   * automatic while approving the current step.
   */
  restAuto?: boolean | undefined
  /**
   * The model's verbose step-by-step chain of thought for this turn. Kept
   * SERVER-SIDE only (diagnostics log); never posted to the room. Absent when
   * the model omitted it or the turn took a deterministic (no-LLM) path.
   */
  reasoning?: string | undefined
  /**
   * A one-sentence user-facing summary of {@link reasoning}. This is the ONLY
   * thinking text posted into the room (as the collapsible `dsh.kind:'thinking'`
   * block). Absent when the model omitted it.
   */
  reasoningCompact?: string | undefined
  /**
   * df19 per-item regeneration: when `kind === 'revise'`, WHICH item the user
   * wants changed — a storyboard `frame` or a rendered `clip`. Absent when the
   * message is not a well-formed per-item revision (the agent then falls back to
   * the normal belief/park-mint path).
   */
  reviseTarget?: 'frame' | 'clip' | undefined
  /**
   * The 1-based item number to regenerate (as the user counts the frames/clips).
   * Absent when the revision named no valid positive index.
   */
  reviseIndex?: number | undefined
  /** The free-text revision instruction ("make it night", "add rain"). */
  reviseInstruction?: string | undefined
}

const VERDICT_KINDS: readonly VerdictKind[] = ['goal', 'answer', 'chatter', 'approve', 'reject', 'question', 'revise', 'discuss', 'apply']

/**
 * Build the belief-update classifier prompt for one inbound message.
 *
 * Delegates to the lens composer ({@link composeBeliefPrompt}), which assembles
 * the trusted Regions A/B from the deterministically-selected active lenses.
 * Kept as a thin wrapper so existing callers and the parity oracle stay
 * unchanged; the default (belief-extraction-only) prompt is byte-identical to
 * the pre-lens text.
 * @param schema - the active family schema.
 * @param card - the live card (null before the card exists).
 * @param utterance - the user's message.
 * @param locale - the room locale; pins the OUTPUT LANGUAGE directive.
 * @returns the full prompt.
 */
export function buildBeliefPrompt(schema: FamilySchema, card: BeliefCard | null, utterance: string, locale?: string): string {
  return composeBeliefPrompt(schema, card, utterance, locale).prompt
}

/**
 * Build the outline-drafting prompt (the draft-plan action): 2–3 short beat
 * outlines consistent with the card's story text and constraints.
 *
 * Family-agnostic: the movie-specific wording lives in the family's
 * `## Draft-plan guidance` prose (folded into `schema.guidance`), the role is
 * parameterized by `schema.displayName`, the story text is read through the
 * `story` SLOT (never a hardcoded axis id), and every choice axis is surfaced by
 * its current argmax — so a new family needs zero edits here.
 * @param schema - the active family schema.
 * @param card - the live card (must carry story free text).
 * @param locale - the room locale; pins the OUTPUT LANGUAGE of the outlines.
 * @returns the full prompt.
 */
export function buildDraftPrompt(schema: FamilySchema, card: BeliefCard, locale?: string): string {
  const language = locale === undefined ? undefined : botLanguageName(locale)
  const storyQuestion = schema.questions.find((question): boolean => question.kind === 'open' && question.slot === 'story')
  const storyText = storyQuestion === undefined ? (card.freeText['story'] ?? '') : (card.freeText[storyQuestion.id] ?? '')
  // Settle every choice axis to its current argmax so the draft respects the
  // user's picks WITHOUT the builder reaching for a family-specific axis id.
  const picks = schema.questions
    .filter((question): boolean => question.kind === 'choice')
    .map((question): string => {
      const axis = axisOf(card, question.id)
      const top = Object.entries(axis?.probs ?? {}).sort((a, b): number => b[1] - a[1])[0]?.[0] ?? ''
      return top === '' ? '' : `- ${question.label}: ${top}`
    })
    .filter((line): boolean => line !== '')
  return [
    `You draft candidate plan outlines for the "${schema.displayName}" pipeline.`,
    '',
    '## Family guidance',
    schema.guidance,
    '',
    `Goal (verbatim): ${JSON.stringify(storyText)}`,
    picks.length > 0 ? `Settled preferences:\n${picks.join('\n')}` : 'Settled preferences: none',
    card.constraints.length > 0 ? `Hard constraints: ${card.constraints.map((entry): string => JSON.stringify(entry)).join(', ')}` : 'Hard constraints: none',
    '',
    'Draft exactly 3 DISTINCT candidate outlines for this goal. Each outline is a short sequence of beats on ONE line, beats separated by " -> ". The outlines must differ meaningfully (different arc, tone, structure, or ending) and respect every hard constraint.',
    ...(language === undefined ? [] : [`OUTPUT LANGUAGE: write every outline and every beat in ${language} (the user's chosen interface language), regardless of the language the goal is written in; keep proper nouns and the " -> " beat separator exactly as they are.`]),
    'Reply with ONE JSON object and nothing else: { "outlines": ["<outline 1>", "<outline 2>", "<outline 3>"] }',
  ].join('\n')
}

/** Extract the first JSON object from a reply (fenced or bare). */
function extractJson(reply: string): unknown | null {
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/.exec(reply)
  const body = fenced !== null ? (fenced[1] ?? '') : reply
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(body.slice(start, end + 1)) as unknown
  } catch {
    return null
  }
}

/** Coerce `unknown` to a `Record<string, Record<string, number>>` (drops junk). */
function numMapMap(value: unknown, validKeys: ReadonlySet<string>): Record<string, Record<string, number>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, Record<string, number>> = {}
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (!validKeys.has(key) || typeof inner !== 'object' || inner === null || Array.isArray(inner)) continue
    const probs: Record<string, number> = {}
    for (const [option, weight] of Object.entries(inner as Record<string, unknown>)) {
      const parsed = typeof weight === 'number' ? weight : Number(weight)
      if (typeof option === 'string' && option !== '' && Number.isFinite(parsed) && parsed >= 0) probs[option] = parsed
    }
    if (Object.keys(probs).length > 0) out[key] = probs
  }
  return out
}

/** Coerce `unknown` to a `Record<string, string>` limited to valid keys. */
function strMap(value: unknown, validKeys: ReadonlySet<string>): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, text] of Object.entries(value as Record<string, unknown>)) {
    if (validKeys.has(key) && typeof text === 'string' && text.trim() !== '') out[key] = text.trim()
  }
  return out
}

/** Coerce `unknown` to a trimmed string ('' when absent/blank/non-string). */
function optStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Coerce `unknown` to a `Record<string, string[]>` limited to valid keys. */
function strListMap(value: unknown, validKeys: ReadonlySet<string>): Record<string, string[]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, string[]> = {}
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    if (!validKeys.has(key) || !Array.isArray(list)) continue
    const entries = list.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    if (entries.length > 0) out[key] = entries
  }
  return out
}

/**
 * Parse + validate one classifier reply into a verdict. ANY failure (non-JSON,
 * wrong shape, unknown kind) degrades to `null` — the caller treats null as
 * chatter and moves on; this function never throws.
 * @param reply - the raw LLM reply.
 * @param schema - the active family schema (valid question ids).
 * @returns the verdict, or null when unusable.
 */
export function parseBeliefReply(reply: string, schema: FamilySchema): ClarifyVerdict | null {
  const raw = extractJson(reply)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>
  const kind = typeof entry['kind'] === 'string' ? entry['kind'] : ''
  if (!VERDICT_KINDS.includes(kind as VerdictKind)) return null
  const questionIds = new Set(schema.questions.map((question): string => question.id))
  const verdict: ClarifyVerdict = {
    kind: kind as VerdictKind,
    ...(typeof entry['family'] === 'string' && entry['family'] !== '' ? { family: entry['family'] } : {}),
    axisUpdates: numMapMap(entry['axisUpdates'], questionIds),
    freeText: strMap(entry['freeText'], questionIds),
    constraints: Array.isArray(entry['constraints'])
      ? entry['constraints'].filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : [],
    customOptions: strListMap(entry['customOptions'], questionIds),
    fromUser: kind === 'answer' || kind === 'goal',
  }
  // Best-effort chain-of-thought: never gates the verdict (a missing/blank field
  // simply leaves it absent and the caller falls back to a synthesized line).
  const reasoning = optStr(entry['reasoning'])
  const reasoningCompact = optStr(entry['reasoningCompact'])
  if (reasoning !== '') verdict.reasoning = reasoning
  if (reasoningCompact !== '') verdict.reasoningCompact = reasoningCompact
  const topic = optStr(entry['topic'])
  if (topic !== '') verdict.topic = topic
  // Outline picks arrive phrased any way the user likes ("option B", "the
  // second one"); the model resolves them to a 0-based index here.
  const outlineChoice = entry['outlineChoice']
  if (typeof outlineChoice === 'number' && Number.isFinite(outlineChoice) && outlineChoice >= 0) {
    verdict.outlineChoice = Math.floor(outlineChoice)
  }
  // Gate vocabulary: a natural-language mode / rest-of-plan answer rides the
  // approve kind; anything else is dropped so a stale field can never flip a gate.
  const modeChoice = optStr(entry['modeChoice'])
  if (kind === 'approve' && (modeChoice === 'auto' || modeChoice === 'step')) verdict.modeChoice = modeChoice
  if (kind === 'approve' && entry['restAuto'] === true) verdict.restAuto = true
  // df19 per-item regeneration: a `revise` verdict carries WHICH item and the
  // instruction. Degrade-safe — an unusable target/index simply leaves the
  // fields absent, so the agent falls back to the normal belief/park-mint path
  // instead of regenerating the wrong item.
  // df20 multi-turn discussion reuses the SAME slots: a `discuss` verdict carries
  // this turn's note in `reviseInstruction` (the index/target come from the
  // resolved quote anchor, not the model), and an `apply` verdict fires on the
  // OPEN discussion's anchor (no index required, so it stays absent here).
  if (kind === 'revise' || kind === 'discuss' || kind === 'apply') {
    const target = optStr(entry['reviseTarget'])
    if (target === 'frame' || target === 'clip') verdict.reviseTarget = target
    const rawIndex = entry['reviseIndex']
    const index = typeof rawIndex === 'number' ? rawIndex : Number(rawIndex)
    if (Number.isInteger(index) && index >= 1) verdict.reviseIndex = index
    const instruction = optStr(entry['reviseInstruction'])
    if (instruction !== '') verdict.reviseInstruction = instruction
  }
  return verdict
}

/**
 * Parse one outline-draft reply into 1–3 outline strings (never throws).
 * @param reply - the raw LLM reply.
 * @returns the outlines (empty when unusable).
 */
export function parseDraftReply(reply: string): string[] {
  const raw = extractJson(reply)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const list = (raw as Record<string, unknown>)['outlines']
  if (!Array.isArray(list)) return []
  return list
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    .map((entry): string => entry.trim())
    .slice(0, 3)
}

/**
 * Build the outline-adaptation prompt (the confirm-brief action): rewrite ONLY
 * the style-specific beats of the picked outline so its wording matches the
 * settled visual preferences (e.g. a watercolor beat reworded for oil paint).
 *
 * Family-agnostic like {@link buildDraftPrompt}: the picked outline is quoted
 * verbatim, every choice axis is surfaced by its current argmax, and the
 * rewrite contract keeps the beat count/order and the " -> " separator.
 * @param schema - the active family schema.
 * @param card - the live card (must carry a picked outline candidate).
 * @param locale - the room locale; pins the OUTPUT LANGUAGE of the rewrite.
 * @returns the full prompt.
 */
export function buildOutlineAdaptPrompt(schema: FamilySchema, card: BeliefCard, locale?: string): string {
  const language = locale === undefined ? undefined : botLanguageName(locale)
  const picked = card.outlineCandidates[card.outlineChoice] ?? ''
  const picks = schema.questions
    .filter((question): boolean => question.kind === 'choice')
    .map((question): string => {
      const axis = axisOf(card, question.id)
      const top = Object.entries(axis?.probs ?? {}).sort((a, b): number => b[1] - a[1])[0]?.[0] ?? ''
      return top === '' ? '' : `- ${question.label}: ${top}`
    })
    .filter((line): boolean => line !== '')
  return [
    `You revise ONE drafted beat outline for the "${schema.displayName}" pipeline so its wording matches the settled visual preferences.`,
    '',
    '## Family guidance',
    schema.guidance,
    '',
    `Outline (verbatim): ${JSON.stringify(picked)}`,
    picks.length > 0 ? `Settled preferences:\n${picks.join('\n')}` : 'Settled preferences: none',
    '',
    'Rewrite ONLY the beats whose wording belongs to a different visual style or medium (e.g. a watercolor beat under an oil-painting style). Keep the same beat count, the same order, the same overall structure and the " -> " separator. Do not add, remove or reorder beats.',
    ...(language === undefined ? [] : [`OUTPUT LANGUAGE: write the revised beats in ${language}; keep proper nouns and the " -> " separator exactly.`]),
    'Reply with ONE JSON object and nothing else: { "outline": "<the revised outline on one line>" }',
  ].join('\n')
}

/**
 * Parse one outline-adaptation reply into a single outline string (never
 * throws). Degrades to '' so the caller keeps the original outline verbatim.
 * @param reply - the raw LLM reply.
 * @returns the revised outline ('' when unusable).
 */
export function parseAdaptReply(reply: string): string {
  const raw = extractJson(reply)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ''
  const outline = (raw as Record<string, unknown>)['outline']
  return typeof outline === 'string' ? outline.trim() : ''
}

/**
 * df20 (Task 7): build the distill-revision prompt that reduces a multi-message
 * discussion about ONE produced frame/clip into a SINGLE coherent revision brief.
 * The brief is what `regenerateFrame`/`regenerateClip` feed to `mergeInstruction`
 * (the shot text used to rebuild the item), so the WHOLE discussion influences
 * the output. Self-corrections resolve in favour of LATER notes.
 * @param target - a storyboard `frame` or a rendered `clip`.
 * @param index - the 1-based item number under discussion.
 * @param buffer - the discussion notes in arrival order.
 * @param locale - the room locale; pins the OUTPUT LANGUAGE of the brief.
 * @returns the full prompt (the reply is PLAIN TEXT, not JSON).
 */
export function buildDistillPrompt(target: 'frame' | 'clip', index: number, buffer: readonly string[], locale?: string): string {
  const language = locale === undefined ? undefined : botLanguageName(locale)
  const notes = buffer
    .map((line): string => line.trim())
    .filter((line): boolean => line !== '')
    .map((line, position): string => `${position + 1}. ${line}`)
    .join('\n')
  return [
    `You distill a multi-message discussion about ONE storyboard ${target} (#${index}) into a SINGLE concise revision brief.`,
    '',
    '## Discussion notes (in arrival order)',
    notes === '' ? '(none)' : notes,
    '',
    '## Your task',
    'Merge these notes into ONE coherent instruction for regenerating that single item. Resolve self-corrections so LATER notes win over earlier ones; drop anything the user retracted; keep every surviving concrete request. Reply with ONLY the brief itself — no preamble, no numbering, no JSON.',
    ...(language === undefined ? [] : [`OUTPUT LANGUAGE: write the brief in ${language}, regardless of the language the notes are written in.`]),
  ].join('\n')
}
