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
export type VerdictKind = 'goal' | 'answer' | 'chatter' | 'approve' | 'reject'

/** The validated classifier verdict (the `BeliefUpdate` superset). */
export interface ClarifyVerdict {
  /** The message's move kind. */
  kind: VerdictKind
  /** Family hint when `kind === 'goal'` (the controller re-checks it). */
  family?: string | undefined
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
}

const VERDICT_KINDS: readonly VerdictKind[] = ['goal', 'answer', 'chatter', 'approve', 'reject']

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

/** The card-state block folded into every classifier prompt. */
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
  if (card.pendingAsk !== '') lines.push(`A question is PENDING (id: ${card.pendingAsk}) — the user's message is likely its answer.`)
  return lines.join('\n')
}

/**
 * Build the belief-update classifier prompt for one inbound message.
 * @param schema - the active family schema.
 * @param card - the live card (null before the card exists).
 * @param utterance - the user's message.
 * @returns the full prompt.
 */
export function buildBeliefPrompt(schema: FamilySchema, card: BeliefCard | null, utterance: string, locale?: string): string {
  const language = locale === undefined ? undefined : botLanguageName(locale)
  const questionBlock = schema.questions
    .map((question): string =>
      question.kind === 'choice'
        ? `- ${question.id}: ${question.label} (choice; options: ${question.options.join(', ')}; default ${question.default})`
        : `- ${question.id}: ${question.label} (open text)`,
    )
    .join('\n')
  return [
    'You are the belief-update classifier of a clarification controller for a creative automation bot.',
    `Job family: "${schema.displayName}" — ${schema.description}`,
    '',
    '## Family guidance',
    schema.guidance,
    '',
    '## Questionnaire axes',
    questionBlock,
    '',
    '## Current card state',
    renderCardState(schema, card),
    '',
    '## User message',
    JSON.stringify(utterance),
    '',
    '## Your task',
    'Classify the message and extract EVERY belief movement it carries. FIRST reason step by step about what the message reveals, what is still uncertain, and what you will do next; THEN summarise that reasoning in one sentence for the user. Reply with ONE JSON object and nothing else:',
    '{',
    '  "reasoning": "<your step-by-step chain of thought — at most ~120 words>",',
    '  "reasoningCompact": "<ONE sentence (<= 25 words) user-facing summary of the reasoning above>",',
    '  "kind": "goal" | "answer" | "chatter" | "approve" | "reject",',
    '  "family": "<family id, only when kind=goal and the message names a NEW goal>",',
    '  "axisUpdates": { "<questionId>": { "<option>": <weight 0..1> } },',
    '  "freeText": { "<questionId>": "<verbatim text the user stated>" },',
    '  "constraints": ["<each new hard constraint, verbatim>"],',
    '  "customOptions": { "<questionId>": ["<option label the user invented>"] },',
    '  "outlineChoice": <0-based index when the user picks a drafted outline, else omit>',
    '}',
    'Rules: kind=goal for a fresh creation request; kind=answer when it responds to a pending question or supplies axis information; kind=approve/reject only for an explicit yes/no on a proposed plan; kind=chatter otherwise.',
    'Use the weights to express confidence (1 = the user stated it outright). Do NOT invent information the message does not carry. Empty objects/arrays are fine.',
    ...(language === undefined ? [] : [`OUTPUT LANGUAGE: write "reasoning" and "reasoningCompact" in ${language} (the user's chosen interface language), regardless of the language the message is written in; keep axis ids, option ids and any verbatim user text exactly as they are.`]),
  ].join('\n')
}

/**
 * Build the outline-drafting prompt (the draft-plan action): 2–3 short beat
 * outlines consistent with the card's story text and constraints.
 * @param schema - the active family schema.
 * @param card - the live card (must carry story free text).
 * @param locale - the room locale; pins the OUTPUT LANGUAGE of the outlines.
 * @returns the full prompt.
 */
export function buildDraftPrompt(schema: FamilySchema, card: BeliefCard, locale?: string): string {
  const style = axisOf(card, 'style')
  const stylePick = style === undefined ? '' : Object.entries(style.probs).sort((a, b): number => b[1] - a[1])[0]?.[0] ?? ''
  const language = locale === undefined ? undefined : botLanguageName(locale)
  return [
    'You draft story outlines for a short-film automation pipeline.',
    '',
    '## Family guidance',
    schema.guidance,
    '',
    `Story idea (verbatim): ${JSON.stringify(card.freeText['story'] ?? '')}`,
    `Preferred style: ${stylePick === '' ? 'unspecified' : stylePick}`,
    card.constraints.length > 0 ? `Hard constraints: ${card.constraints.map((entry): string => JSON.stringify(entry)).join(', ')}` : 'Hard constraints: none',
    '',
    'Draft exactly 3 DISTINCT beat outlines for this story. Each outline is 3-6 short beats on one line, beats separated by " -> ". The outlines must differ meaningfully (different arc, tone, or ending), respect every hard constraint, and be filmable as short generated scenes.',
    ...(language === undefined ? [] : [`OUTPUT LANGUAGE: write every outline and every beat in ${language} (the user's chosen interface language), regardless of the language the story idea is written in; keep proper nouns and the " -> " beat separator exactly as they are.`]),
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
