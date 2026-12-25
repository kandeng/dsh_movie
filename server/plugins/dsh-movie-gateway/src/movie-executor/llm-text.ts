/**
 * Phase-5 D4/M2 real Bailian text seam for the Leg B executor.
 *
 * Generalizes the director's six-step text path (`movie-team/director.ts`) and
 * the canvas planner's turn loop (`canvas-agent.ts`) into the model seam the
 * functional adapters consume:
 *  - {@link LlmTextAgent.text} — the `generator/text` seam: one Bailian LLM turn
 *    (`qwen3.8-max` via `ctx.agents` + `ctx.agentDefaultModel`) that writes the
 *    text a `TextGenerator` node describes, folding its resolved upstream
 *    sections + prompt widget into the instruction.
 *
 * Each room gets its OWN dedicated durable executor session (keyed by a stable
 * sha1 digest of the room id, mirroring the canvas-script / movie-director
 * convention), so one room's LLM context can never pollute or saturate another's
 * and `/clear` forgets exactly one room's history. A room-less caller (warm-up,
 * an offline run) falls back to the shared global scope. Every turn is still
 * serialized behind one queue — concurrent runs never interleave a turn. When the
 * agent runtime is unavailable the gateway simply does not inject these seams and
 * the adapters fall back to their canned paths (unchanged behavior).
 *
 * @module dsh-movie-gateway/movie-executor/llm-text
 */

import { createHash } from 'node:crypto'
import { readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentOptions } from '@deepseek-ai/dsh-agent'
import { admitEncodedImages, type AttachmentStore, type ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, type ImageBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
// Empty type-only imports pull the Context service-key merges used below.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-subagent'
// Phase-9 consumer classifier: the template catalog supplies slot names for
// extraction, and the controller owns the classification vocabulary. The
// controller injects `classifyTurn` as its `TurnClassifier` seam, so this
// type-only back-reference creates no runtime import cycle.
import { templateById } from './template.ts'
import { botLanguageName } from './bot-i18n.ts'
import { preferredModelFor } from './model-defaults.ts'
import type { ClassifyContext, TurnClassification } from './conversation-controller.ts'

/** Minimal logger (matches `ctx.logger`). */
export interface LlmTextLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The host services the text seam drives; injected once at activation. */
export interface LlmTextDeps {
  /** Core Agent registry (`ctx.agents`). */
  agents: Context['agents']
  /** Default model selection (`ctx.agentDefaultModel`). */
  agentDefaultModel: Context['agentDefaultModel']
  /** Session store, used to flush a turn's durable log (`ctx.sessions`). */
  sessions: Context['sessions']
  /** Optional subagent tree settlement (`ctx.subagents`). */
  subagents?: Context['subagents'] | undefined
  /**
   * Phase-2 vision: the attachment store linked image bytes are admitted into
   * (durable ImageBlocks for the user message). Omitted = linked images degrade
   * to an honest prompt note instead of failing the turn.
   */
  attachments?: AttachmentStore | undefined
  /** Working directory the executor agent runs in. */
  cwd: string
  /** Diagnostics sink. */
  logger: LlmTextLogger
}

/**
 * The literal id prefix shared by every durable executor session: the global
 * base id, every per-room `-<digest>` id, and all `:model` / `~genN` variants.
 * The storage backend escapes `:` and `~` in the on-disk directory name but never
 * this leading literal (nor the hex room digest), so it is a safe prefix match
 * for reclaiming executor logs — workspace-wide, or one room's via its digest.
 */
const EXECUTOR_SESSION_PREFIX = 'movie-executor-text'

/** Separator for the composite (scope, model) in-memory cache key. A NUL byte
 *  never occurs in a Matrix room id or a model id, so the split is unambiguous. */
const SCOPE_KEY_SEP = '\u0000'

/** The composite in-memory cache key for one (scope, model) executor route. */
function scopeKey(scope: string, model: string): string {
  return `${scope}${SCOPE_KEY_SEP}${model}`
}

/**
 * The stable 32-hex digest that namespaces one room's executor session id. It
 * mirrors the room-scoped convention already used by `canvas-agent.ts`
 * (`canvas-script-<digest>`) and `movie-team/director.ts`
 * (`movie-director-<digest>`): filesystem-safe, fixed-length, and deterministic
 * across restarts.
 * @param scope - the room id (non-empty).
 * @returns the hex digest suffix.
 */
function executorScopeDigest(scope: string): string {
  return createHash('sha1').update(`${EXECUTOR_SESSION_PREFIX}-${scope}`).digest('hex').slice(0, 32)
}

/**
 * The base durable session id for one scope. `scope === ''` selects the shared
 * global/default agent (warm-up, room-less offline runs); a roomId selects that
 * room's DEDICATED session, so its turns never share a log with any other room.
 * @param scope - the room id, or `''` for the global scope.
 * @returns the branded base session id for that scope.
 */
function executorScopeSession(scope: string): SessionId {
  return scope === ''
    ? brandString<SessionId>(EXECUTOR_SESSION_PREFIX)
    : brandString<SessionId>(`${EXECUTOR_SESSION_PREFIX}-${executorScopeDigest(scope)}`)
}

/**
 * Delete durable executor-session log directories on disk. With no `scope` it
 * reclaims EVERY executor log (the global base id and all per-room `-<digest>`
 * ids, plus their `:model` / `~genN` variants — all share the literal
 * {@link EXECUTOR_SESSION_PREFIX}); with a roomId it reclaims ONLY that room's
 * logs (base + variants all share its `-<digest>` prefix, which never matches the
 * global base or another room). The session store exposes no delete API, so the
 * room-clear path reclaims the on-disk history directly: afterwards the next
 * turn's `create` starts an EMPTY log, and a host restart can no longer resume the
 * stale (possibly context-saturated) history. Degrades to 0 removed when the
 * sessions root is absent or unreadable.
 * @param cwd - the executor's working directory (fallback for the `.dsh` home).
 * @param scope - the room id to reclaim, or `undefined`/`''` for all rooms.
 * @returns the number of session log directories removed.
 */
function deleteExecutorSessionLogs(cwd: string, scope?: string): number {
  const home = process.env.DSH_HOME
  const root = resolve(home !== undefined && home !== '' ? home : join(cwd, '.dsh'), 'sessions')
  const matchPrefix = scope === undefined || scope === ''
    ? EXECUTOR_SESSION_PREFIX
    : `${EXECUTOR_SESSION_PREFIX}-${executorScopeDigest(scope)}`
  let workspaces: string[]
  try {
    workspaces = readdirSync(root)
  } catch {
    return 0
  }
  let removed = 0
  for (const workspace of workspaces) {
    const workspaceDir = join(root, workspace)
    let entries: string[]
    try {
      entries = readdirSync(workspaceDir)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.startsWith(matchPrefix)) continue
      try {
        rmSync(join(workspaceDir, entry), { recursive: true, force: true })
        removed += 1
      } catch {
        // Degrade-safe: an unremovable log never throws into the room-clear path.
      }
    }
  }
  return removed
}

/** Coerce one value to a display string. */
function display(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '')
}

/** Ordered http(s) image URLs linked into a text generator's `image` slot. */
function imageURLs(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value]
  return list
    .map((entry): string => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((url): boolean => url.startsWith('http://') || url.startsWith('https://'))
}

/** Hard cap of image blocks per turn (well inside the SDK per-message budget). */
const MAX_TURN_IMAGES = 4

/** The raster media types the version-one attachment path admits. */
const IMAGE_MEDIA_TYPES: readonly ImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/**
 * Phase-2 vision: fetch each linked image and admit its bytes into the
 * attachment store, yielding durable ImageBlocks for the user message. A
 * failed fetch/admit is logged and skipped so the turn still runs text-only.
 * @param attachments - the store owning batch admission policy.
 * @param urls - resolved upstream image URLs, in link order.
 * @param logger - diagnostics sink.
 * @returns the admitted image blocks, in url order.
 */
async function admitImageBlocks(attachments: AttachmentStore, urls: string[], logger: LlmTextLogger): Promise<ImageBlock[]> {
  const blocks: ImageBlock[] = []
  for (const url of urls.slice(0, MAX_TURN_IMAGES)) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
      if (!response.ok) {
        logger.warn('[movie-executor] image fetch %s -> %s', url, String(response.status))
        continue
      }
      // The attachment path admits exactly four raster types; anything else
      // (svg, html error page, ...) is skipped honestly rather than coerced.
      const headerType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim()
      const mediaType = IMAGE_MEDIA_TYPES.find((entry): boolean => entry === headerType)
      if (mediaType === undefined) {
        logger.warn('[movie-executor] image %s has unsupported media type %s', url, headerType === '' ? '(none)' : headerType)
        continue
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      const ref = (await admitEncodedImages(attachments, [{ data: bytes.toString('base64'), mediaType }]))[0]
      if (ref !== undefined) blocks.push({ type: 'image', attachment: ref })
    } catch (error) {
      logger.warn('[movie-executor] image admit failed for %s: %s', url, error instanceof Error ? error.message : String(error))
    }
  }
  return blocks
}

/**
 * Whether any turn since `firstSeq` ended with the `max-tokens` reason: the
 * context window ran out mid-reply. Combined with "no assistant text and no
 * error" this identifies a SATURATED durable session (history grown into the
 * model's context window), which otherwise looks like an opaque provider
 * outage: every turn dies at 1 reasoning token and the seam degrades to ''.
 * @param session - the agent's durable session.
 * @param firstSeq - the log offset captured before the turn was submitted.
 */
function turnHitMaxTokens(session: Session, firstSeq: number): boolean {
  const length = Number(session.seq)
  for (let seq = firstSeq; seq < length; seq++) {
    const event = session.eventAt(SessionSeq(seq)) as
      | { type: string; data?: { reason?: { kind?: string } } }
      | undefined
    if (event === undefined) break
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'max-tokens') return true
  }
  return false
}

/**
 * Read the first turn-level failure recorded since `firstSeq` on a session log
 * (`turn/end` with an error reason: upstream 403s, `UNKNOWN_MODEL` pins, ...).
 * Used to surface the REAL cause when a turn leaves no assistant text instead
 * of the opaque "produced no text".
 * @param session - the agent's durable session.
 * @param firstSeq - the log offset captured before the turn was submitted.
 * @returns the failure message, or `null` when the turn log shows no error.
 */
function turnFailure(session: Session, firstSeq: number): string | null {
  const length = Number(session.seq)
  for (let seq = firstSeq; seq < length; seq++) {
    const event = session.eventAt(SessionSeq(seq)) as
      | { type: string; data?: { reason?: { kind?: string; error?: { message?: string } } } }
      | undefined
    if (event === undefined) break
    if (event.type !== 'turn/end') continue
    const reason = event.data?.reason
    if (reason?.kind === 'error') return reason.error?.message ?? 'unknown turn error'
  }
  return null
}

/** The resolved upstream text sections the adapter folded into `inputs.resolved`. */
function resolvedSections(inputs: Record<string, unknown>): string[] {
  const resolved = inputs['resolved']
  if (!Array.isArray(resolved)) return []
  return resolved.map((entry): string => display(entry)).filter((entry): boolean => entry !== '')
}

/**
 * Per-`kind` TASK lines for the Text Generator's output-kind selector (Option-1
 * design: the kind names the OUTPUT shape; the upstream input is whatever is
 * linked, so each template is input-tolerant but output-strict). `general`
 * carries no task block and keeps the historical free-form behavior. Scaffolding
 * stays English; only the produced text is localized (see LANGUAGE_NAME_BY_ID).
 */
const KIND_TASK_BY_ID: Record<string, readonly string[]> = {
  script: [
    'TASK: Write a literary movie script — ordered scenes with brief action and dialogue.',
    'Dramatize the source into a self-contained screenplay; keep scene headings short.',
  ],
  shotplan: [
    'TASK: Produce a concise numbered shot plan from the source.',
    'For each shot give the framing, the action, and a duration in seconds.',
  ],
  narration: [
    'TASK: Reduce the source to clean speakable narration / voice-over lines.',
    'No scene headings, no action lines, no speaker tags — only the words a voice reads.',
  ],
  'image-prompt': [
    'TASK: Produce one dense text-to-image prompt per shot/scene in the source, one per line.',
    'Each prompt states subject, composition, lighting, and lens; no numbering, no prose.',
  ],
  'video-prompt': [
    'TASK: Produce one text-to-video prompt per shot/scene in the source, one per line.',
    'Each prompt states the visual, the camera move, and the duration in seconds; no numbering, no prose.',
  ],
}

/** Output-language id → English language name for the localization directive. */
const LANGUAGE_NAME_BY_ID: Record<string, string> = {
  zh: 'Chinese', en: 'English', ja: 'Japanese', ko: 'Korean', fr: 'French', de: 'German',
  ru: 'Russian', es: 'Spanish', it: 'Italian', ar: 'Arabic', pt: 'Portuguese', th: 'Thai',
  id: 'Indonesian', vi: 'Vietnamese',
}

/**
 * Compose the instruction prompt for one text-generator node.
 *
 * This is the SINGLE seam both the legacy `MovieScript`/`MovieShotPlan` steps
 * (via `deps.stepText`) and the functional `TextGenerator` adapter (via
 * `ctx.text`) route through, so folding the Phase-7 D12 `inputs.skills` section
 * here makes the two consume an imported skill identically. Exported so the
 * download verifier can assert that identity deterministically (key-free).
 * @param classType - the node class (named in the header).
 * @param inputs - the node's resolved inputs (`prompt`, `resolved`, `skills`).
 * @param roomLocale - the room's bot locale; the `auto` language fallback so
 *   generated text follows a mid-conversation language switch.
 * @returns the composed prompt.
 */
export function buildTextPrompt(classType: string, inputs: Record<string, unknown>, roomLocale?: string): string {
  const instruction = display(inputs['prompt'])
  const sections = resolvedSections(inputs)
  // The composed, framed `## Craft skills` section (already bounded and wrapped
  // as quoted untrusted material by `skill-import.composeSkillSection`); appended
  // verbatim so the frame the model is given is exactly the one the bridge built.
  const skills = display(inputs['skills'])
  // Output-kind selector (Text Generator). Absent (legacy MovieScript /
  // MovieShotPlan steps, or graphs saved before the widget) → `general`, which
  // emits NO task block so those paths stay byte-identical to before.
  const kind = display(inputs['kind']) || 'general'
  const language = display(inputs['language']) || 'auto'
  const lines: string[] = [
    `You are the dsh_movie "${classType}" text generator.`,
    'Write the text described below. Reply with ONLY the text — no prose, no markdown fences, no tool calls.',
    '',
  ]
  const task = KIND_TASK_BY_ID[kind]
  if (task !== undefined) lines.push(...task, '')
  const languageName = LANGUAGE_NAME_BY_ID[language]
    ?? (language === 'auto' && roomLocale !== undefined ? botLanguageName(roomLocale) : undefined)
  if (languageName !== undefined) lines.push(`OUTPUT LANGUAGE: write the produced text in ${languageName}.`, '')
  if (instruction !== '') lines.push(`INSTRUCTION: ${instruction}`, '')
  if (sections.length > 0) lines.push('CONTEXT (linked upstream sections, in order):', ...sections, '')
  if (skills !== '') lines.push(skills, '')
  if (instruction === '' && sections.length === 0 && skills === '') lines.push('No instruction or context was supplied; produce a short, sensible default for this node.', '')
  return lines.join('\n').trim()
}

/**
 * Compose the D7 intent-router prompt: a CHEAP classification turn that decides
 * whether one room utterance asks to edit the canvas graph, and if so distills it
 * into a single imperative intent the canvas planner can act on. Ordinary content
 * discussion (story talk, feedback, questions) must classify as `NONE` so it never
 * triggers ops (design doc D7/R5).
 * @param utterance - the inbound human message body.
 * @returns the router instruction prompt.
 */
function buildIntentRouterPrompt(utterance: string): string {
  return [
    'You are the dsh_movie canvas intent router.',
    'Decide whether the user message asks to EDIT the movie canvas GRAPH.',
    '',
    'A graph edit means: add/remove a node, connect or reconnect nodes (edges),',
    'change a node widget/parameter value, rename a node title, move a node,',
    'or create/collapse a group box.',
    'Ordinary content discussion (the story, creative feedback, questions, chat) is NOT a graph edit.',
    '',
    'Reply with EXACTLY one line and nothing else:',
    '- if it is NOT a graph-edit request, reply: NONE',
    '- if it IS a graph-edit request, reply with one concise imperative instruction',
    '  describing the edit, e.g. "Add an ImageGenerator and connect the script node output to it".',
    '',
    'MESSAGE:',
    utterance,
  ].join('\n')
}

/**
 * Parse the intent-router reply into a distilled intent, or `null` when the
 * utterance was classified as ordinary content (`NONE`/empty).
 * @param reply - the raw router model output.
 * @returns the one-line intent, or `null` when no graph edit was requested.
 */
function parseIntentRouterReply(reply: string): string | null {
  const firstLine = reply.split('\n').map((line): string => line.trim()).find((line): boolean => line !== '') ?? ''
  if (firstLine === '') return null
  if (firstLine.toUpperCase().startsWith('NONE')) return null
  return firstLine
}

/**
 * The conversational director's decision for ONE inbound room message (slice 2).
 * Exactly one `action` is chosen; the matching optional field carries its
 * payload. `act` reuses the D7 canvas planner via `intent`; `answer`/`ask` post
 * `reply`/`question` back to the room; `silent` posts nothing.
 *
 * `approve`/`veto` are GATE-ONLY decisions: they are meaningful solely while a
 * plan suspend point (mode question or per-step approval) is awaiting the host.
 * When no gate is pending the gateway degrades them to `silent`.
 * - `approve.choice` picks the execution mode when answering the mode question
 *   (`auto` = run all remaining steps, `step` = approve each step).
 * - `approve.restAuto` is set when the host switches a running STEP-mode plan to
 *   automatic mid-flight ("do the rest automatically").
 */
export type DirectorDecision =
  | { action: 'silent' }
  | { action: 'answer'; reply: string }
  | { action: 'ask'; question: string }
  | { action: 'act'; intent: string }
  | { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean }
  | { action: 'veto' }

/**
 * Result of one director routing turn. `reachable` is false when the model could
 * NOT be reached (provider down, or the turn hit `ROUTER_TURN_TIMEOUT_MS`) — this
 * is distinct from a genuine `silent` decision, and lets the gateway reactively
 * report the AI-connection status to the room instead of staying silently
 * unresponsive. No polling: the signal comes from the turn the message triggered.
 */
export interface DirectorRouteResult {
  decision: DirectorDecision
  reachable: boolean
}

/**
 * Compose the slice-2 director-router prompt: a CHEAP classification turn that
 * picks one of silent/answer/ask/act for a message, grounded in the assembled
 * per-room memory context. Degrades to `silent` on any parse failure (see
 * {@link parseDirectorRouterReply}) so routing never throws into the relay path.
 * @param utterance - the inbound human message body.
 * @param memoryContext - the bounded blob from `WorkspaceMemory.assemble`.
 * @returns the router instruction prompt.
 */
export function buildDirectorRouterPrompt(utterance: string, memoryContext: string, gateActive = false): string {
  const gateLines = gateActive
    ? [
        '- "approve": the host is granting permission for the pending plan/step. Optionally provide "choice":"auto"|"step" (answering the execution-mode question) or "restAuto":true (switching a running step-by-step plan to automatic for the remaining steps).',
        '- "veto": the host is refusing or cancelling the pending plan/step. Provide nothing else.',
      ]
    : []
  const gateSchema = gateActive
    ? ' | {"action":"approve","choice":"auto"|"step"} | {"action":"approve","restAuto":true} | {"action":"veto"}'
    : ''
  return [
    'You are the dsh_movie conversational director. Decide the SINGLE next action',
    'for one inbound room message, using the memory context below.',
    '',
    'Choose exactly one action:',
    '- "silent": no bot response is needed (small talk, users talking among themselves, thinking aloud).',
    '- "answer": the message asks something you can answer or give feedback on directly. Provide "reply".',
    '- "ask": you need clarification or confirmation before acting (ambiguous intent, missing detail, or an action needing permission). Provide "question".',
    '- "act": the message asks to build or edit the movie (create/modify the workflow graph, generate a drama, change shots/style). Provide "intent": one concise imperative instruction for the canvas planner.',
    ...gateLines,
    '',
    'RULES:',
    '1. Prefer "ask" over "act" when the request is ambiguous or destructive; prefer "silent" over "answer" for chatter not aimed at the bot.',
    '2. Do not re-ask something the memory context already answers; do not re-run a stage already marked done.',
    '3. Keep reply/question short and in the user language.',
    ...(gateActive
      ? ['4. A plan gate is PENDING (see PENDING PLAN in memory context). Interpret an affirmative/permission-granting host message as "approve" and a refusal/cancellation as "veto"; anything unrelated stays "silent"/"answer"/"ask"/"act".']
      : []),
    `${gateActive ? '5' : '4'}. Reply with EXACTLY one JSON object and nothing else (no prose, no markdown fences):`,
    `   {"action":"silent"} | {"action":"answer","reply":"..."} | {"action":"ask","question":"..."} | {"action":"act","intent":"..."}${gateSchema}`,
    '',
    'MEMORY CONTEXT:',
    memoryContext.trim() === '' ? '(none)' : memoryContext.trim(),
    '',
    'MESSAGE:',
    utterance,
  ].join('\n')
}

/**
 * Parse the director-router reply into a {@link DirectorDecision}. Tolerates code
 * fences and surrounding prose; ANY malformed/empty/unknown reply, or a payload
 * action missing its text (an `act` with no intent, an `answer` with no reply),
 * degrades to `{ action: 'silent' }` so the director stays quiet rather than
 * posting a broken turn.
 * @param text - the raw router model output.
 * @returns the parsed decision.
 */
export function parseDirectorRouterReply(text: string): DirectorDecision {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const body = fenced?.[1] ?? text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end === -1 || end < start) return { action: 'silent' }
  let raw: unknown
  try {
    raw = JSON.parse(body.slice(start, end + 1))
  } catch {
    return { action: 'silent' }
  }
  if (typeof raw !== 'object' || raw === null) return { action: 'silent' }
  const obj = raw as Record<string, unknown>
  const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  switch (obj['action']) {
    case 'silent':
      return { action: 'silent' }
    case 'answer': {
      const reply = str(obj['reply'])
      return reply === '' ? { action: 'silent' } : { action: 'answer', reply }
    }
    case 'ask': {
      const question = str(obj['question'])
      return question === '' ? { action: 'silent' } : { action: 'ask', question }
    }
    case 'act': {
      const intent = str(obj['intent'])
      return intent === '' ? { action: 'silent' } : { action: 'act', intent }
    }
    case 'approve': {
      const rawChoice = str(obj['choice'])
      const choice = rawChoice === 'auto' || rawChoice === 'step' ? rawChoice : undefined
      const restAuto = obj['restAuto'] === true ? true : undefined
      const decision: DirectorDecision = { action: 'approve' }
      if (choice !== undefined) decision.choice = choice
      if (restAuto !== undefined) decision.restAuto = restAuto
      return decision
    }
    case 'veto':
      return { action: 'veto' }
    default:
      return { action: 'silent' }
  }
}

/**
 * Coerce a parsed `slotValues` payload into a plain record, or `undefined` when
 * it is absent/empty/not an object. Only real, non-array objects survive so the
 * ECA rule table never merges a bogus valuation.
 * @param value - the raw `slotValues` field from the classifier reply.
 * @returns a non-empty slot record, or `undefined`.
 */
function slotValuesFrom(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries)
}

/**
 * Compose the Phase-9 consumer-classifier prompt: a CHEAP classification turn
 * that maps one phone-chat utterance onto the controller's {@link TurnKind}
 * vocabulary and extracts any slot values, grounded in the current dialogue
 * state. Unlike the operator {@link buildDirectorRouterPrompt} (which chooses
 * the ACTION), this only classifies the MESSAGE — the ECA rule table in
 * `conversation-controller.ts` decides what to do ("LLM proposes, template state
 * disposes", D2). The selected template's slot names are listed so extraction
 * keys match `slotValuation` exactly. Degrades to `{ kind: 'chatter' }` on any
 * parse failure (see {@link parseConsumerClassifierReply}).
 * @param utterance - the inbound human message body.
 * @param context - the dialogue/gate/review state the classifier must respect.
 * @returns the classifier instruction prompt.
 */
export function buildConsumerClassifierPrompt(utterance: string, context: ClassifyContext): string {
  const dialogue = context.dialogue
  const stateLines: string[] = [`- Dialogue phase: ${dialogue.phase}.`]
  if (context.templateId !== '') stateLines.push(`- Selected template: ${context.templateId}.`)
  if (context.gateActive) stateLines.push('- A plan gate is PENDING (execution mode or per-step approval).')
  if (context.awaitingReview || dialogue.pendingCheckpoint !== '') {
    stateLines.push(dialogue.pendingCheckpoint !== ''
      ? `- A checkpoint review is PENDING: the user must approve or reject the "${dialogue.pendingCheckpoint}" artifact.`
      : '- A checkpoint review is PENDING: the user must approve or reject a finished artifact.')
  }
  if (dialogue.openQuestion !== '') {
    stateLines.push(dialogue.openQuestionSlot !== ''
      ? `- The bot last asked: "${dialogue.openQuestion}" (it wants the "${dialogue.openQuestionSlot}" value).`
      : `- The bot last asked: "${dialogue.openQuestion}".`)
  }

  const slotLines: string[] = []
  const template = context.templateId === '' ? undefined : templateById(context.templateId)
  if (template !== undefined) {
    for (const slot of [...template.requiredSlots, ...template.optionalSlots]) {
      const bits: string[] = [slot.label, slot.kind]
      if (slot.required) bits.push('required')
      const options = slot.options
      if (options !== undefined && options.length > 0) bits.push(`one of: ${options.join(' | ')}`)
      slotLines.push(`- "${slot.name}" (${bits.join(', ')})`)
    }
  }

  const lines: string[] = [
    'You are the dsh_movie conversation classifier. A casual, NON-PROFESSIONAL user is',
    'chatting from a phone (WeChat/Telegram style) and rarely sees the canvas graph.',
    'Classify the ONE message below into exactly one kind. You ONLY classify the message;',
    'a separate rule engine decides what to do, so do not try to solve the task yourself.',
    '',
    'Kinds:',
    '- "chatter": greetings, small talk, thanks, or messages not aimed at making or answering anything.',
    '- "question": a factual question (about the bot, the movie, how something works) that deserves a direct reply. Provide "reply".',
    '- "intent": the user wants to make/create something new. Provide "intent" (one concise phrase naming what to make) and optionally "slotValues".',
    '- "answer": the user is supplying information the bot asked for, or details for the selected template. Provide "slotValues".',
    '- "approve": the user approves/confirms the pending checkpoint or gate (yes, looks good, go ahead, save it).',
    '- "reject": the user rejects/refuses the pending checkpoint or gate, or asks to redo/change it (no, redo, not that).',
    '',
    'RULES:',
    '1. If a checkpoint review or plan gate is PENDING, an affirmative message is "approve" and a refusal/change request is "reject".',
    '2. If the bot asked an open question, a message that supplies the requested information is "answer", not "intent".',
    '3. Only "intent" or "answer" may carry "slotValues". Use the EXACT slot names listed below as keys; include only slots the message actually provides; never invent values.',
    context.locale === undefined || botLanguageName(context.locale) === undefined
      ? '4. Keep any "reply" short and in the user language.'
      : `4. Keep any "reply" short. OUTPUT LANGUAGE: write the "reply" in ${botLanguageName(context.locale)} (the user's chosen interface language), regardless of the language the message itself is written in; when a technical term has no natural equivalent, keep the term in English.`,
    '',
    'CURRENT STATE:',
    ...stateLines,
    '',
  ]
  if (slotLines.length > 0) lines.push('TEMPLATE SLOTS (use these exact names as slotValues keys):', ...slotLines, '')
  lines.push(
    'Reply with EXACTLY one JSON object and nothing else (no prose, no markdown fences):',
    '   {"kind":"chatter"} | {"kind":"question","reply":"..."} | {"kind":"intent","intent":"...","slotValues":{...}} | {"kind":"answer","slotValues":{...}} | {"kind":"approve"} | {"kind":"reject"}',
    '',
    'MEMORY CONTEXT:',
    context.memoryContext.trim() === '' ? '(none)' : context.memoryContext.trim(),
    '',
    'MESSAGE:',
    utterance,
  )
  return lines.join('\n')
}

/**
 * Parse the consumer-classifier reply into a {@link TurnClassification}. Tolerates
 * code fences and surrounding prose; ANY malformed/empty/unknown reply, a
 * `question` with no reply, or an `intent` with no intent degrades to
 * `{ kind: 'chatter' }` so the controller stays quiet rather than acting on a
 * broken classification (mirrors {@link parseDirectorRouterReply}).
 * @param text - the raw classifier model output.
 * @returns the parsed classification.
 */
export function parseConsumerClassifierReply(text: string): TurnClassification {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const body = fenced?.[1] ?? text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end === -1 || end < start) return { kind: 'chatter' }
  let raw: unknown
  try {
    raw = JSON.parse(body.slice(start, end + 1))
  } catch {
    return { kind: 'chatter' }
  }
  if (typeof raw !== 'object' || raw === null) return { kind: 'chatter' }
  const obj = raw as Record<string, unknown>
  const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  const slots = slotValuesFrom(obj['slotValues'])
  switch (str(obj['kind'])) {
    case 'chatter':
      return { kind: 'chatter' }
    case 'approve':
      return { kind: 'approve' }
    case 'reject':
      return { kind: 'reject' }
    case 'question': {
      const reply = str(obj['reply'])
      return reply === '' ? { kind: 'chatter' } : { kind: 'question', reply }
    }
    case 'intent': {
      const intent = str(obj['intent'])
      if (intent === '') return { kind: 'chatter' }
      const result: TurnClassification = { kind: 'intent', intent }
      if (slots !== undefined) result.slotValues = slots
      return result
    }
    case 'answer': {
      const result: TurnClassification = { kind: 'answer' }
      if (slots !== undefined) result.slotValues = slots
      return result
    }
    default:
      return { kind: 'chatter' }
  }
}

/**
 * Compose the memory-summarizer prompt: fold a recent conversation window into
 * concise key points, merging the prior summary (keep still-relevant facts,
 * supersede anything contradicted).
 * @param windowText - the recent log lines to compress.
 * @param priorSummary - the existing summary text (may be empty).
 * @returns the summarizer instruction prompt.
 */
function buildSummaryPrompt(windowText: string, priorSummary: string): string {
  return [
    'You are the dsh_movie memory summarizer. Compress the conversation window below',
    'into concise key points to remember for directing a short movie. Fold in the',
    'PRIOR SUMMARY: keep still-relevant facts and supersede anything contradicted.',
    'Reply with ONLY the compressed bullet points - no prose, no markdown fences.',
    '',
    'PRIOR SUMMARY:',
    priorSummary.trim() === '' ? '(none)' : priorSummary.trim(),
    '',
    'NEW MESSAGES:',
    windowText.trim() === '' ? '(none)' : windowText.trim(),
  ].join('\n')
}

/**
 * Read the final assistant text produced since `firstSeq` on a session log.
 * Only the last `assistant/message` after the most recent `turn/start` counts.
 * @param session - the agent's durable session.
 * @param firstSeq - the log offset captured before the turn was submitted.
 * @returns the aggregated final assistant text (possibly empty).
 */
function finalAssistantText(session: Session, firstSeq: number): string {
  let started = false
  let text = ''
  const length = Number(session.seq)
  for (let seq = firstSeq; seq < length; seq++) {
    // oxlint-disable-next-line typescript/no-deprecated -- mirrors the canvas planner's durable-log read.
    const event = session.eventAt(SessionSeq(seq)) as
      | { type: string; data?: { message?: { content?: Array<{ type: string; text?: string }> } } }
      | undefined
    if (event === undefined) break
    if (event.type === 'turn/start') {
      started = true
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) {
        const joined = content.filter((block): boolean => block.type === 'text').map((block): string => block.text ?? '').join('')
        if (joined !== '') text = joined
      }
    }
  }
  return text
}

/**
 * Bound for the CHEAP router/summarizer turns (silent/answer/ask/act routing and
 * memory compression). These are single-JSON-object classification calls, so a
 * turn that has not settled in this long is treated as hung and rejected — the
 * callers degrade (route → silent, summarize → prior summary) instead of wedging
 * the serialized queue forever. Long text-GENERATION turns stay unbounded.
 */
const ROUTER_TURN_TIMEOUT_MS = 120_000

/**
 * The shared executor LLM agent: one lazily-created Bailian agent driving
 * serialized text-generation turns for the Leg B `/prompt` path.
 */
export class LlmTextAgent {
  /** Per-(scope, model) agent cache keyed by {@link scopeKey} ('' scope = the
   *  shared global agent; a roomId scope = that room's dedicated agent). */
  private readonly agents = new Map<string, Agent>()
  /**
   * Per-(scope, model) session rotation generation (0 = the stable base id).
   * Bumped when a turn proves the durable session's context saturated
   * (max-tokens end with no text), so the retry — and every later turn in this
   * process — opens a fresh `~genN` session instead of re-poisoning the saturated
   * one. Scoped per room so one room's saturation never rotates another's.
   */
  private readonly sessionGen = new Map<string, number>()
  private queue: Promise<void> = Promise.resolve()
  private readonly deps: LlmTextDeps
  private closed = false

  /**
   * @param deps - the injected agent runtime services.
   */
  constructor(deps: LlmTextDeps) {
    this.deps = deps
  }

  /**
   * Generate the text artifact for one `generator/text` node.
   * @param classType - the node class (e.g. `TextGenerator`).
   * @param inputs - the node's resolved inputs (`prompt` widget + `resolved` sections).
   * @param roomId - the room this node runs in (its dedicated session scope; '' = global).
   * @param roomLocale - the room's bot locale (the `auto` language fallback).
   * @returns the generated text.
   */
  text(classType: string, inputs: Record<string, unknown>, roomId = '', roomLocale?: string): Promise<string> {
    // Phase-1 model selector: a node's `model` widget (forwarded through the
    // adapter's resolved inputs) pins the LLM route for THIS turn. Empty = the
    // executor's default-model agent (unchanged behavior).
    const model = display(inputs['model']).trim()
    // Phase-2 vision: linked IMAGE refs (ordered array from the adapter) become
    // image blocks beside the prompt; a vision model route (e.g. qwen-vl-max,
    // pinned via the Phase-1 selector) then reads them.
    const urls = imageURLs(inputs['image'])
    return this.enqueue(async (): Promise<string> => {
      let prompt = buildTextPrompt(classType, inputs, roomLocale)
      let images: ImageBlock[] = []
      if (urls.length > 0) {
        const attachments = this.deps.attachments
        if (attachments === undefined) {
          prompt += `\n\n(NOTE: ${urls.length} linked image(s) are NOT attached — no attachment store is mounted; answer from the text alone.)`
        } else {
          images = await admitImageBlocks(attachments, urls, this.deps.logger)
          prompt += images.length > 0
            ? `\n\n(The ${images.length} attached image(s) accompany this message; use their content as the task requires.)`
            : `\n\n(NOTE: ${urls.length} linked image(s) failed to load; answer from the text alone.)`
        }
      }
      return this.runTurn(prompt, `text:${classType}`, model, images, undefined, roomId)
    })
  }

  /**
   * D7 intent router: decide whether one room utterance asks to edit the canvas
   * graph, and if so distill it into a single imperative intent for the planner.
   * Ordinary content discussion resolves to `null` (no ops). A model failure or
   * an empty turn also resolves to `null` so mining never throws into the chat
   * relay path.
   * @param utterance - the inbound human message body.
   * @returns the distilled graph-edit intent, or `null` when none was requested.
   */
  mineIntent(utterance: string, roomId = ''): Promise<string | null> {
    return this.enqueue(async (): Promise<string | null> => {
      try {
        const reply = await this.runTurn(buildIntentRouterPrompt(utterance), 'intent-router', '', [], undefined, roomId)
        return parseIntentRouterReply(reply)
      } catch {
        return null
      }
    })
  }

  /**
   * Slice-2 conversational director router: decide silent/answer/ask/act for one
   * inbound room message, grounded in the assembled per-room memory context. A
   * model failure or timeout returns `{ decision: { action: 'silent' },
   * reachable: false }` so routing never throws into the chat relay path AND the
   * caller can tell "the model chose silence" apart from "the model is down".
   * @param utterance - the inbound human message body.
   * @param memoryContext - the bounded blob from `WorkspaceMemory.assemble`.
   * @param gateActive - whether a plan suspend point is awaiting the host, which
   *   unlocks the gate-only `approve`/`veto` decisions in the prompt.
   * @returns the decision plus whether the model was reachable.
   */
  routeTurn(utterance: string, memoryContext: string, gateActive = false, roomId = ''): Promise<DirectorRouteResult> {
    return this.enqueue(async (): Promise<DirectorRouteResult> => {
      try {
        const reply = await this.runTurn(buildDirectorRouterPrompt(utterance, memoryContext, gateActive), 'director-router', '', [], ROUTER_TURN_TIMEOUT_MS, roomId)
        return { decision: parseDirectorRouterReply(reply), reachable: true }
      } catch {
        return { decision: { action: 'silent' }, reachable: false }
      }
    })
  }

  /**
   * Phase-9 consumer classifier: map one phone-chat utterance onto the
   * controller's {@link TurnKind} vocabulary and extract any slot values,
   * grounded in the current dialogue state. This satisfies the controller's
   * injected `TurnClassifier` seam, so the ECA rule table stays the decision core
   * and the model only classifies (D2). A model failure or timeout degrades to
   * `{ kind: 'chatter' }` so classification never throws into the chat relay path
   * and the controller stays quiet rather than acting on a broken read.
   * @param utterance - the inbound human message body.
   * @param context - the dialogue/gate/review state to respect.
   * @returns the structured classification.
   */
  classifyTurn(utterance: string, context: ClassifyContext, roomId = ''): Promise<TurnClassification> {
    return this.enqueue(async (): Promise<TurnClassification> => {
      try {
        const reply = await this.runTurn(buildConsumerClassifierPrompt(utterance, context), 'consumer-classifier', '', [], ROUTER_TURN_TIMEOUT_MS, roomId)
        return parseConsumerClassifierReply(reply)
      } catch {
        return { kind: 'chatter' }
      }
    })
  }

  /**
   * General clarification controller seam: run ONE pre-built clarify prompt
   * (belief-update classification or outline drafting) and return its raw text.
   * The caller owns prompt construction and JSON parsing, so this stays a thin,
   * bounded, serialized turn. A model failure or timeout degrades to `''` (never
   * throws), which the caller treats as an unusable reply and moves on.
   * @param prompt - the fully-built clarify prompt.
   * @param label - telemetry label.
   * @returns the raw reply text ('' on failure/timeout).
   */
  clarifyTurn(prompt: string, label: string, roomId = ''): Promise<string> {
    return this.enqueue(async (): Promise<string> => {
      try {
        return await this.runTurn(prompt, label, '', [], ROUTER_TURN_TIMEOUT_MS, roomId)
      } catch (error) {
        // Operator-visible: a failed clarify turn otherwise degrades to a
        // SILENT bot (the clarify controller treats '' as chatter), and
        // ctx.logger never reaches logs/gateway.log.
        console.log('[movie-gateway] clarify turn failed label=%s: %s', label, error instanceof Error ? error.message : String(error))
        return ''
      }
    })
  }

  /**
   * Slice-2 memory compression: fold a recent conversation window into concise
   * key points, merging the prior summary. On failure the prior summary is
   * returned unchanged so compression never loses what was already remembered.
   * @param windowText - the recent log lines to compress.
   * @param priorSummary - the existing summary text (may be empty).
   * @returns the compressed summary text.
   */
  summarize(windowText: string, priorSummary: string, roomId = ''): Promise<string> {
    return this.enqueue(async (): Promise<string> => {
      try {
        return await this.runTurn(buildSummaryPrompt(windowText, priorSummary), 'memory-summary', '', [], ROUTER_TURN_TIMEOUT_MS, roomId)
      } catch {
        return priorSummary
      }
    })
  }

  /**
   * Prime the default-model agent + session with one throwaway turn so the first
   * REAL router turn is warm. The slice-2 director's first chat message would
   * otherwise pay the full agent/session cold start (observed ~5 min), during
   * which the serialized room queue makes the bot look dead. Deliberately
   * un-timed so it can absorb the whole cold start. Never rejects.
   * @returns true when the warm-up turn succeeded (provider reachable), false on
   * any failure — the caller reports the connection as down rather than ready.
   */
  warmUp(): Promise<boolean> {
    return this.enqueue(async (): Promise<boolean> => {
      try {
        await this.runTurn('Reply with exactly: ok', 'warmup')
        return true
      } catch (error) {
        // Operator-visible: the warm-up result line in gateway.log says ONLY
        // failed/complete; this carries the upstream reason (403 entitlement,
        // UNKNOWN_MODEL, timeout, ...) that ctx.logger would hide.
        console.log('[movie-gateway] text/router warm-up turn failed: %s', error instanceof Error ? error.message : String(error))
        return false
      }
    })
  }

  /** Serialize one turn behind the prior turn so concurrent runs never interleave. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.queue
    const run = previous.then(task, task)
    this.queue = run.then((): void => undefined, (): void => undefined)
    return run
  }

  /** Get the executor agent for one (scope, model) route, reusing/resuming/creating
   *  its stable session. `scope === ''` selects the shared global agent; a roomId
   *  selects that room's dedicated agent. `model === ''` selects the default model. */
  private async ensureAgent(scope: string, model = ''): Promise<Agent> {
    const key = scopeKey(scope, model)
    const cached = this.agents.get(key)
    if (cached !== undefined) return cached
    const sessionId = this.sessionIdFor(scope, model)
    const selection = this.deps.agentDefaultModel.currentSelection()
    // The default LLM id is config-driven (provider-registry.json `text` catalog),
    // exactly like the media legs; a node's pinned model still wins over it. The
    // provider route + reasoning effort come from the host selection.
    const effective = model !== '' ? model : preferredModelFor('text')
    const agentOptions: AgentOptions = effective === '' ? { ...selection } : { ...selection, model: effective }
    const setup = (agentCtx: Context): void => {
      installModelSelection(agentCtx)
    }
    // The executor session id is a STABLE constant, so the session outlives a
    // plugin reload / host restart. Reuse a live agent when one is already
    // registered under the id; otherwise create it; and when creation reports
    // the session already exists (a persisted log survived), resume it. Without
    // this the second and later lifecycles throw `session "…" already exists`
    // and every text/review/intent turn fails.
    const live = this.deps.agents.get(sessionId)
    if (live !== undefined) {
      this.agents.set(key, live)
      return live
    }
    let agent: Agent
    try {
      agent = (await this.deps.agents.create({
        sessionId,
        meta: { cwd: this.deps.cwd },
        agentOptions,
        setup,
      })).agent
    } catch (error) {
      this.deps.logger.warn(
        '[movie-executor] create on %s failed (%s); resuming the persisted session',
        sessionId,
        error instanceof Error ? error.message : String(error),
      )
      agent = (await this.deps.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })).agent
    }
    await agent.whenIdle()
    this.agents.set(key, agent)
    this.deps.logger.info('[movie-executor] text agent opened (scope: %s, model: %s)', scope === '' ? 'global' : scope, model === '' ? 'default' : model)
    return agent
  }

  /** The durable session id for one (scope, model) route, honoring rotation. */
  private sessionIdFor(scope: string, model: string): SessionId {
    const base = executorScopeSession(scope)
    const withModel = model === '' ? base : brandString<SessionId>(`${base}:${model}`)
    const gen = this.sessionGen.get(scopeKey(scope, model)) ?? 0
    return gen === 0 ? withModel : brandString<SessionId>(`${withModel}~gen${gen}`)
  }

  /** Retire one (scope, model) saturated session: the next ensureAgent opens a
   *  fresh `~genN` one. Scoped so one room's saturation never rotates another's. */
  private rotateSession(scope: string, model: string): void {
    const key = scopeKey(scope, model)
    this.sessionGen.set(key, (this.sessionGen.get(key) ?? 0) + 1)
    this.agents.delete(key)
  }

  /**
   * Room-clear hook: forget ONE room's durable executor session history (or, with
   * no `roomId`, every room's). Each in-use model route for the scope is rotated
   * to a fresh `~genN` id (so the next turn opens an EMPTY context even though the
   * core registry still caches the prior live session under the old id), the
   * in-memory agents are dropped, and the scope's on-disk logs are deleted so a
   * host restart cannot resume the stale history either.
   *
   * Sessions are per-room (see the module header), so this resets ONLY the text/
   * router context of the room whose host ran `/clear` — other rooms are untouched.
   * Serialized behind the turn queue so it never interleaves an in-flight turn.
   * @param roomId - the room to forget, or `''` for every room (global reset).
   * @returns the number of on-disk session log directories removed.
   */
  clearSessions(roomId = ''): Promise<number> {
    return this.enqueue(async (): Promise<number> => {
      // Rotate every in-process route for this scope (all scopes when roomId is
      // ''), plus the scope's default-model route, so the next turn opens a
      // brand-new id with neither a live registry entry nor a durable log.
      const keys = new Set<string>()
      for (const key of this.agents.keys()) {
        if (roomId === '' || key.startsWith(`${roomId}${SCOPE_KEY_SEP}`)) keys.add(key)
      }
      keys.add(scopeKey(roomId, ''))
      for (const key of keys) {
        this.sessionGen.set(key, (this.sessionGen.get(key) ?? 0) + 1)
        this.agents.delete(key)
      }
      const removed = deleteExecutorSessionLogs(this.deps.cwd, roomId === '' ? undefined : roomId)
      // Operator-visible (ctx.logger never reaches logs/gateway.log).
      console.log('[movie-executor] session history cleared scope=%s (rotated %d route(s), removed %d durable log dir(s))', roomId === '' ? '<global>' : roomId, keys.size, removed)
      return removed
    })
  }

  /**
   * Drive one turn to quiescence and return its final assistant text. When
   * `timeoutMs` is set, the returned promise rejects if the turn does not settle
   * in time, so a slow/hung model call cannot wedge the serialized queue forever
   * (the cheap router turns pass a bound; long text-generation turns do not). The
   * underlying turn is not cancellable — on timeout it is simply abandoned (the
   * caller degrades) and may still warm the agent cache in the background.
   */
  private runTurn(prompt: string, label: string, model = '', images: readonly ImageBlock[] = [], timeoutMs?: number, scope = ''): Promise<string> {
    const inner = this.runTurnInner(prompt, label, model, images, false, scope)
    if (timeoutMs === undefined || timeoutMs <= 0) return inner
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout((): void => {
        reject(new Error(`${label} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      inner.then(
        (value: string): void => { clearTimeout(timer); resolve(value) },
        (error: unknown): void => { clearTimeout(timer); reject(error) },
      )
    })
  }

  /** The un-timed turn body: create/resume the agent, submit, drive to idle. */
  private async runTurnInner(prompt: string, label: string, model = '', images: readonly ImageBlock[] = [], retried = false, scope = ''): Promise<string> {
    if (this.closed) throw new Error('executor text agent disposed')
    const agent = await this.ensureAgent(scope, model)
    const firstSeq = Number(agent.session.seq)
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: prompt }, ...images],
      source: { kind: 'user' },
    }))
    const subagents = this.deps.subagents
    for (;;) {
      await agent.whenIdle()
      const idleSeq = Number(agent.session.seq)
      const treeBusy = subagents === undefined ? false : await subagents.waitForChildren(agent)
      if (!treeBusy && agent.status === 'idle' && Number(agent.session.seq) === idleSeq) break
    }
    await this.deps.sessions.flush(agent.session)
    const text = finalAssistantText(agent.session, firstSeq).trim()
    if (text === '') {
      // Surface the upstream turn failure (403 entitlement, UNKNOWN_MODEL pin,
      // ...) instead of the opaque "produced no text" — the node badge/tooltip
      // is the only place the operator sees why a text step failed.
      const failure = turnFailure(agent.session, firstSeq)
      const detail = failure === null ? '' : `: ${failure.slice(0, 300)}`
      // Context-saturation self-heal: a durable session whose history has grown
      // into the model's context window ends EVERY turn at max-tokens with no
      // text (indistinguishable from an outage upstream). Rotate to a fresh
      // session and retry ONCE; the rotated id persists for the process life.
      if (!retried && failure === null && turnHitMaxTokens(agent.session, firstSeq)) {
        console.log('[movie-executor] %s hit a saturated session context (max-tokens, no text); rotating session and retrying once', label)
        this.rotateSession(scope, model)
        return this.runTurnInner(prompt, label, model, images, true, scope)
      }
      this.deps.logger.warn('[movie-executor] %s produced no text%s', label, detail)
      // Operator-visible twin of the warn above (gateway.log never shows ctx.logger).
      console.log('[movie-executor] %s produced no text%s', label, detail)
      throw new Error(`${label} produced no text${detail}`)
    }
    return text
  }

  /** Drop the live agents and reject further work (plugin disposal). */
  dispose(): void {
    this.closed = true
    this.agents.clear()
    this.queue = Promise.resolve()
  }
}
