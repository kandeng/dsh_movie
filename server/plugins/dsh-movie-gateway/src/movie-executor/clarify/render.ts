/**
 * The clarify controller's voice (Tasks 4 + 6 + 7 rendering).
 *
 * Every outbound line is a pure function of the card/schema/action, localized
 * through `bot-i18n.t(locale, key, ...args)` with canonical-English keys. The
 * en catalog is the identity mapping with per-key English fallback, so these
 * keys need ZERO catalog edits for P0 — other locales fall back to English per
 * key until translated.
 *
 * Question labels and option ids coming from the family schema are themselves
 * canonical-English keys and go through `t()` too, so a translated catalog can
 * localize the whole questionnaire without touching the schema files.
 *
 * @module dsh-movie-gateway/movie-executor/clarify/render
 */

import { t } from '../bot-i18n.ts'
import { defaultPlaybook, playbookLine } from '../playbook.ts'
import type { BeliefCard, CommitResult } from './belief.ts'
import { commitAnswers } from './belief.ts'
import { diagnoseFailure } from './diagnose.ts'
import type { FamilySchema, RequiredModality } from './family-schema.ts'
import { optionsOf } from './policy.ts'

/** Render a numbered option list (1-based) under a question line. */
function numbered(question: string, options: readonly string[], locale: string): string {
  return [question, ...options.map((option, index): string => `${index + 1}. ${t(locale, option)}`)].join('\n')
}

/**
 * The forced-choice ask (Task 4): the question plus every live option
 * numbered, inviting a bare number reply.
 * @param schema - the active family schema.
 * @param questionId - the axis being asked.
 * @param options - the live option list (schema + custom).
 * @param locale - the room locale.
 * @returns the ask text.
 */
export function renderChoiceAsk(schema: FamilySchema, questionId: string, options: readonly string[], locale: string): string {
  const question = schema.questions.find((candidate): boolean => candidate.id === questionId)
  const label = t(locale, question?.ask ?? question?.label ?? questionId)
  return numbered(label, options, locale)
}

/**
 * The contrastive-preview ask (Task 4): two stills are posted right after this
 * line, so the text only frames the choice ("1 = …, 2 = …").
 * @param schema - the active family schema.
 * @param questionId - the axis being asked.
 * @param options - the two contrasted options.
 * @param locale - the room locale.
 * @returns the caption text.
 */
export function renderContrastAsk(schema: FamilySchema, questionId: string, options: readonly [string, string], locale: string): string {
  void schema
  void questionId
  return [
    t(locale, 'I made two quick previews so you can just look:'),
    `1. ${t(locale, options[0])}`,
    `2. ${t(locale, options[1])}`,
    t(locale, 'Which one feels right — 1 or 2? (reply with a number)'),
  ].join('\n')
}

/**
 * The text-only fallback caption when still generation failed: the contrast is
 * described in words instead of shown.
 * @param schema - the active family schema.
 * @param questionId - the axis being asked.
 * @param options - the two contrasted options.
 * @param locale - the room locale.
 * @returns the degraded ask text.
 */
export function renderContrastFallback(schema: FamilySchema, questionId: string, options: readonly [string, string], locale: string): string {
  return renderChoiceAsk(schema, questionId, options, locale)
}

/**
 * The open-axis ask (Task 4): one short, easy-to-answer invitation.
 * @param schema - the active family schema.
 * @param questionId - the axis being asked.
 * @param locale - the room locale.
 * @returns the ask text.
 */
export function renderOpenAsk(schema: FamilySchema, questionId: string, locale: string): string {
  const question = schema.questions.find((candidate): boolean => candidate.id === questionId)
  const label = t(locale, question?.ask ?? question?.label ?? questionId)
  // The hint line delegates to the playbook and is family-parameterized (Task 15):
  // a family may override it for itself only via its inline `playbook` entries.
  const hint = playbookLine(
    defaultPlaybook(),
    'talking.await-reply',
    'open-ask-hint',
    locale,
    [],
    t(locale, 'A sentence or two is plenty — I will take it from there.'),
    schema.playbook,
  )
  return `${label}\n${hint}`
}

/**
 * The planned-silence note appended to every ask: the room is told UP FRONT
 * that the bot now waits on purpose, and exactly what the silence ladder does
 * if no reply comes (one check-in, then a forced step-mode commit that still
 * needs host approval). Silence the user understands is not a stuck bot.
 * @param locale - the room locale.
 * @returns the note text.
 */
export function renderWaitNote(locale: string): string {
  return playbookLine(
    defaultPlaybook(),
    'talking.await-reply',
    'ask-wait-note',
    locale,
    [],
    t(locale, 'I will wait quietly for your reply now — if I hear nothing for about four minutes I will check in once, and if it is still quiet I will prepare everything with my own choices for your approval. Nothing runs until you approve it.'),
  )
}

/**
 * The draft-plan packet (Task 4): the drafted outlines numbered for a bare
 * number pick, plus the escape hatch to refine instead.
 * @param outlines - the drafted outline candidates (1–3).
 * @param locale - the room locale.
 * @returns the packet text.
 */
export function renderOutlinePacket(outlines: readonly string[], locale: string): string {
  return numbered(t(locale, 'Here is your story sketched out — which version should I film?'), outlines, locale) +
    `\n${t(locale, 'Or tell me what to change and I will redraft.')}`
}

/**
 * The outline draft-failure line: keep the conversation moving with the plain
 * open ask instead of stalling on a silent LLM failure.
 * @param locale - the room locale.
 * @returns the fallback text.
 */
export function renderDraftFailed(locale: string): string {
  return playbookLine(
    defaultPlaybook(),
    'talking',
    'draft-failed',
    locale,
    [],
    t(locale, 'I could not sketch your story just now — tell me a bit more about it and I will try again.'),
  )
}

/**
 * The honest decline (Task 5): a missing capability is named plainly, followed
 * by the capability menu.
 * @param missing - the unavailable modalities.
 * @param menu - the pre-rendered capability menu (menuQuestion).
 * @param locale - the room locale.
 * @returns the decline text.
 */
export function renderDecline(missing: readonly RequiredModality[], menu: string, locale: string): string {
  const named = missing.map((modality): string => t(locale, modality)).join(', ')
  return `${t(locale, 'I cannot make that yet — the {0} capability is not available right now.', named)}\n${menu}`
}

/**
 * The universal-family decline (no pipeline for this goal kind): honest +
 * menu, with no assumption manifest (nothing was ever going to run).
 * @param menu - the pre-rendered capability menu.
 * @param locale - the room locale.
 * @returns the decline text.
 */
export function renderUniversalDecline(menu: string, locale: string): string {
  return `${t(locale, 'I understand what you are after, but I cannot make that kind of thing yet.')}\n${menu}`
}

/**
 * The commit message (Task 6): the assumption manifest in the open — every
 * answer, the agent-assumed subset flagged with "tell me if that is wrong",
 * then the hand-off to the host-gated plan approval.
 * @param schema - the active family schema.
 * @param commit - the collapsed card.
 * @param mode - the recommended execution mode.
 * @param locale - the room locale.
 * @returns the manifest text.
 */
export function renderCommitManifest(schema: FamilySchema, commit: CommitResult, mode: 'auto' | 'step', locale: string): string {
  void schema
  const lines: string[] = [t(locale, 'Here is what I understood — tell me if anything is wrong:')]
  for (const answer of commit.answers) {
    const label = t(locale, answer.label)
    const value = answer.value === '' ? t(locale, '(left open)') : t(locale, answer.value)
    const mark = answer.route === 'agent' && answer.value !== '' ? ` ${t(locale, '(my guess)')}` : ''
    lines.push(`- ${label}: ${value}${mark}`)
  }
  if (commit.assumptions.length === 0) {
    lines.push(t(locale, 'Everything above came from you.'))
  } else {
    lines.push(
      t(
        locale,
        'I filled the items marked "(my guess)" myself — say the word and I will change any of them.',
      ),
    )
  }
  lines.push(
    mode === 'auto'
      ? t(locale, 'I am confident enough to run this start to finish on my own. Approve below and I will begin.')
      : t(locale, 'I will check with you at each step. Approve below and I will begin.'),
  )
  return lines.join('\n')
}

/**
 * The commit line for the universal family: no manifest (nothing ran), just
 * the honest decline + menu.
 * @param menu - the pre-rendered capability menu.
 * @param locale - the room locale.
 * @returns the text.
 */
export function renderUniversalCommit(menu: string, locale: string): string {
  return renderUniversalDecline(menu, locale)
}

/**
 * The silence nudge (Task 7): one gentle re-ask of the pending question.
 * Delegates to the playbook (`talking.await-reply` / `silence-nudge`); the
 * literal below is the degrade-safe fallback when no entry is authored.
 * @param locale - the room locale.
 * @returns the nudge text.
 */
export function renderNudge(locale: string): string {
  return playbookLine(
    defaultPlaybook(),
    'talking.await-reply',
    'silence-nudge',
    locale,
    [],
    t(locale, 'Still there? Just reply with a number or a word — or say "skip" and I will decide for you.'),
  )
}

/**
 * The force-commit line (Task 7): after a second silence the bot stops asking
 * and hands a step-mode plan to the host instead of looping. Delegates to the
 * playbook (`talking.await-reply` / `silence-force-commit`).
 * @param locale - the room locale.
 * @returns the text.
 */
export function renderForceCommit(locale: string): string {
  return playbookLine(
    defaultPlaybook(),
    'talking.await-reply',
    'silence-force-commit',
    locale,
    [],
    t(locale, 'No reply for a while, so I prepared everything with my own choices — nothing will run until you approve it below.'),
  )
}

/** The execution heartbeat line while a committed plan runs. */
export function renderHeartbeat(locale: string): string {
  return playbookLine(
    defaultPlaybook(),
    'executing',
    'heartbeat',
    locale,
    [],
    t(locale, 'Still working on it — I will let you know the moment there is something to show.'),
  )
}

/** The all-done line when the committed run succeeds. */
export function renderDone(locale: string): string {
  return playbookLine(
    defaultPlaybook(),
    'executing',
    'run-done',
    locale,
    [],
    t(locale, 'All done — your work is posted above.'),
  )
}

/**
 * The two localized diagnosis lines (root cause + suggested fix) for one raw
 * failure message. Appended to every failure report so the host always learns
 * WHY a step failed and WHAT to do about it, not just the raw error string.
 * @param message - the raw error string from the runner / node.
 * @param locale - the room locale.
 * @returns the two-line diagnosis.
 */
export function renderFailureDiagnosis(message: string, locale: string): string {
  const diag = diagnoseFailure(message)
  return `${t(locale, diag.cause)}\n${t(locale, diag.fix)}`
}

/** The node-error report line (mirrors the classic controller's recovery voice). */
export function renderNodeError(nodeLabel: string, message: string, locale: string): string {
  return (
    playbookLine(
      defaultPlaybook(),
      'executing',
      'node-error',
      locale,
      [nodeLabel, message],
      t(locale, 'Something went wrong while making "{0}" ({1}). I will pick it back up — tell me if you want changes.', nodeLabel, message),
    ) + `\n${renderFailureDiagnosis(message, locale)}`
  )
}

/** The run-error report line. */
export function renderRunError(message: string, locale: string): string {
  return (
    playbookLine(
      defaultPlaybook(),
      'executing',
      'run-error',
      locale,
      [message],
      t(locale, 'The run stopped: {0}. Ask me to try again when you are ready.', message),
    ) + `\n${renderFailureDiagnosis(message, locale)}`
  )
}

/**
 * The stateless card-info reply (a `kind=question` verdict): the asked-for
 * slice of the belief, rendered from the card alone. `story` re-posts the
 * drafted outline packet when candidates exist (the user's "what is the
 * storyline?" earns the candidates, not silence); a known axis echoes its
 * current pick plus the live option list; anything else (including `plan`)
 * echoes the whole brief manifest-style, without the approval tail.
 * @param card - the live card (never mutated by this reply).
 * @param schema - the active family schema.
 * @param topic - the asked-about axis id, or 'plan' / '' for the whole brief.
 * @param locale - the room locale.
 * @returns the reply text.
 */
export function renderCardInfo(card: BeliefCard, schema: FamilySchema, topic: string, locale: string): string {
  if (topic === 'failure' || topic === 'error') {
    const fail = card.lastFailure
    if (fail === undefined) return t(locale, 'I have no failure recorded — every step so far succeeded.')
    const head = fail.nodeLabel === ''
      ? t(locale, 'The last run failed:')
      : t(locale, 'The last failure was in "{0}":', fail.nodeLabel)
    return `${head}\n${fail.message}\n${renderFailureDiagnosis(fail.message, locale)}`
  }
  if (topic === 'story') {
    if (card.outlineCandidates.length > 0) return renderOutlinePacket(card.outlineCandidates, locale)
    const storyQuestion = schema.questions.find((question): boolean => question.kind === 'open' && question.slot === 'story')
    const text = (card.freeText[storyQuestion?.id ?? 'story'] ?? '').trim()
    if (text !== '') return `${t(locale, 'Here is your story so far:')}\n${text}`
    return storyQuestion === undefined
      ? t(locale, 'I do not have a story yet — tell me what it should be about.')
      : renderOpenAsk(schema, storyQuestion.id, locale)
  }
  const question = schema.questions.find((candidate): boolean => candidate.id === topic)
  if (question !== undefined) {
    if (question.kind === 'open') {
      const text = (card.freeText[question.id] ?? '').trim()
      return text === ''
        ? t(locale, 'I do not have that yet — tell me and I will fold it in.')
        : `${t(locale, 'Here is what I have for {0}:', t(locale, question.label))}\n${text}`
    }
    const axis = card.axes.find((candidate): boolean => candidate.questionId === question.id)
    const top = Object.entries(axis?.probs ?? {}).sort((a, b): number => b[1] - a[1])[0]?.[0] ?? ''
    const current = top === '' ? t(locale, question.default) : t(locale, top)
    return `${t(locale, 'Current {0}: {1}', t(locale, question.label), current)}\n${numbered(t(locale, 'Options so far:'), optionsOf(question, card), locale)}`
  }
  const commit: CommitResult = commitAnswers(card, schema)
  const lines: string[] = [t(locale, 'Here is what I have so far — tell me what to change:')]
  for (const answer of commit.answers) {
    const value = answer.value === '' ? t(locale, '(left open)') : t(locale, answer.value)
    lines.push(`- ${t(locale, answer.label)}: ${value}`)
  }
  return lines.join('\n')
}

/**
 * The confirm-brief echo: the SELECTED storyline (the picked outline candidate,
 * already adapted to the settled preferences by the adapt round-trip) quoted
 * under its packet number, the settled choice-axis picks beneath it, and a
 * confirm-or-change tail. This is the reply the host expects after steering an
 * outlined brief ("option B, but oil-painting"): they see the exact storyline
 * that will be filmed BEFORE anything commits.
 * @param card - the live card (must carry a picked outline candidate).
 * @param schema - the active family schema.
 * @param locale - the room locale.
 * @returns the echo text.
 */
export function renderBriefConfirm(card: BeliefCard, schema: FamilySchema, locale: string): string {
  const picked = card.outlineCandidates[card.outlineChoice] ?? ''
  const lines: string[] = [t(locale, 'Here is the storyline I will film — tell me if anything is wrong:')]
  lines.push(`${card.outlineChoice + 1}. ${picked}`)
  for (const question of schema.questions) {
    if (question.kind !== 'choice') continue
    const axis = card.axes.find((candidate): boolean => candidate.questionId === question.id)
    const top = Object.entries(axis?.probs ?? {}).sort((a, b): number => b[1] - a[1])[0]?.[0] ?? ''
    if (top !== '') lines.push(`- ${t(locale, question.label)}: ${t(locale, top)}`)
  }
  lines.push(t(locale, 'Reply approve to film this version, or tell me what to change.'))
  return lines.join('\n')
}

/**
 * The next-intent tail: EVERY dead-end reply closes by telling the host what
 * the agent will do next (and, where the state waits on the host, asking for
 * the go-ahead). A reply that ends in silence reads as a stuck bot; a reply
 * that names its next move never does. Pure + localized like every other
 * render function.
 * @param card - the live card (null = no tail).
 * @param gate - the plan gate state coupled to the card.
 * @param locale - the room locale.
 * @returns the tail line ('' when the state needs no tail).
 */
export function renderNextIntent(card: BeliefCard | null, gate: string | null, locale: string): string {
  if (card === null) return ''
  if (card.status === 'declined' || card.status === 'stopped') return ''
  if (card.status === 'done') return t(locale, 'Nothing is pending — a new goal starts a new film.')
  if (gate === 'awaiting-mode') return t(locale, 'Next: I will keep waiting for your approval of the plan (reply auto or step).')
  if (gate === 'awaiting-step') return t(locale, 'Next: I will pause before each step and wait for your go-ahead.')
  if (gate === 'awaiting-answer') return t(locale, 'Next: I will wait for your answer to the plan question above.')
  if (card.status === 'review') return t(locale, 'Next: I will wait for your review of the last step.')
  if (card.status === 'executing') return t(locale, 'Next: I will run the plan and report progress here; interrupt me any time.')
  if (card.pendingAsk !== '') return t(locale, 'Next: I will wait for your reply to the question above.')
  return t(locale, 'Next: I will keep shaping the brief from your messages; say approve when it reads right.')
}
