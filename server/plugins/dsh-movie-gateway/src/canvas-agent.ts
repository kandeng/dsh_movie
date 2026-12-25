/**
 * Real-LLM intent-to-op-script generator (Phase-3 P3-M3, design doc §5).
 *
 * Turns a natural-language canvas intent into a validated {@link CanvasScript}
 * using the DSH agent runtime (Bailian `qwen3.8-max` via `ctx.agents` +
 * `ctx.agentDefaultModel`), mirroring the per-room serialized driver in
 * `dsh-matrix-chat/src/agent-inbox.ts`. The model is prompted to emit ONLY a
 * strict JSON array over the constrained op catalog (never arbitrary JS); the
 * reply is parsed, validated by `op-script-validator.ts`, and wrapped in a fresh
 * `txnId`.
 *
 * This is the minimal "intent -> ops" slice of P3-M4 pulled into M3 to satisfy
 * the real-LLM fidelity choice. The intelligent observe/re-plan supervision loop
 * and the six director/step pipeline teams remain deferred to P3-M4.
 *
 * @module dsh-movie-gateway/canvas-agent
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
// Empty type-only imports pull the Context service-key merges used below.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-subagent'
import {
  CANVAS_OP_TYPES,
  MOVIE_NODES,
  type CanvasScript,
  type MatrixRoomId,
  type OpResult,
  type WorkflowGraph,
} from '@dsh-movie/protocol'
import { validateOps } from './op-script-validator.ts'
import { preferredModelFor } from './movie-executor/model-defaults.ts'
import type { PlanStepKind } from './movie-executor/workspace-memory.ts'

/** Minimal logger (matches `ctx.logger`). */
export interface CanvasAgentLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The host services the generator drives; injected once at plugin activation. */
export interface CanvasScriptAgentDeps {
  /** Core Agent registry (`ctx.agents`). */
  agents: Context['agents']
  /** Default model selection (`ctx.agentDefaultModel`). */
  agentDefaultModel: Context['agentDefaultModel']
  /** Session store, used to flush a turn's durable log (`ctx.sessions`). */
  sessions: Context['sessions']
  /** Optional subagent tree settlement (`ctx.subagents`). */
  subagents?: Context['subagents'] | undefined
  /** Working directory the per-room agents run in. */
  cwd: string
  /** Diagnostics sink. */
  logger: CanvasAgentLogger
}

/** Why a generation attempt failed (surfaced to the client for a clear message). */
export type CanvasGenerateCode = 'llm-unavailable' | 'bad-json' | 'bad-ops'

/** The result of one intent-to-script generation. */
export type CanvasGenerateResult =
  | { ok: true; script: CanvasScript }
  | { ok: false; code: CanvasGenerateCode; message: string }

/** A single planned step (content only; execution state lives in the plan record). */
export interface PlannedStep {
  /** What kind of work the step performs. */
  kind: PlanStepKind
  /** Free-form parameter describing the step (edit intent, commit message, ...). */
  param: string
}

/**
 * The validated output of one planner turn: either execute directly (op-script),
 * ask clarifying questions first, or a multi-step plan for complex intents.
 */
export type PlannerOutput =
  | { mode: 'direct'; script: CanvasScript }
  | { mode: 'clarify'; questions: string[] }
  | { mode: 'plan'; goal: string; steps: PlannedStep[] }

/** The result of one planner turn. */
export type PlannerTurnResult =
  | { ok: true; output: PlannerOutput }
  | { ok: false; code: CanvasGenerateCode | 'bad-plan'; message: string }

/** Step kinds the planner may emit, in catalog order. */
const PLAN_STEP_KINDS: readonly PlanStepKind[] = ['edit', 'commit', 'run', 'verify', 'ask', 'report']

/** Hard caps mirroring the memory-assembler budget discipline. */
const MAX_PLAN_STEPS = 8
const MAX_CLARIFY_QUESTIONS = 3

/**
 * Extract the first JSON value (object or array) from a model reply, tolerating
 * code fences and surrounding prose.
 * @param text - the raw assistant text.
 * @returns the parsed JSON value.
 * @throws when no bracketed value is present or it is not valid JSON.
 */
function extractJsonValue(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const body = fenced?.[1] ?? text
  const objStart = body.indexOf('{')
  const arrStart = body.indexOf('[')
  let start: number
  let end: number
  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    start = arrStart
    end = body.lastIndexOf(']')
  } else {
    start = objStart
    end = body.lastIndexOf('}')
  }
  if (start === -1 || end === -1 || end < start) {
    throw new Error('no JSON value found in model output')
  }
  return JSON.parse(body.slice(start, end + 1)) as unknown
}

/**
 * Validate one planned step object.
 * @param raw - the candidate step value.
 * @returns the validated step, or null when malformed.
 */
function validatePlannedStep(raw: unknown): PlannedStep | null {
  if (typeof raw !== 'object' || raw === null) return null
  const step = raw as Record<string, unknown>
  if (typeof step.kind !== 'string') return null
  const kind = step.kind as PlanStepKind
  if (!PLAN_STEP_KINDS.includes(kind)) return null
  if (typeof step.param !== 'string') return null
  const param = step.param.trim()
  if (param === '') return null
  return { kind, param }
}

/**
 * Validate a planner reply object into a {@link PlannerOutput}. Mirrors the
 * `validateOps` discipline: strict shapes, explicit rejection reasons.
 * @param raw - the parsed JSON reply from the planner model.
 * @returns the validated output, or a rejection with a message.
 */
export function validatePlannerOutput(raw: unknown): { ok: true; output: PlannerOutput } | { ok: false; message: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, message: 'planner reply must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.mode !== 'direct' && obj.mode !== 'clarify' && obj.mode !== 'plan') {
    return { ok: false, message: `planner mode must be direct|clarify|plan, got ${JSON.stringify(obj.mode)}` }
  }

  if (obj.mode === 'direct') {
    const opsValidation = validateOps(obj.ops)
    if (!opsValidation.ok) return { ok: false, message: `direct.ops: ${opsValidation.message}` }
    return { ok: true, output: { mode: 'direct', script: { txnId: randomUUID(), ops: opsValidation.ops } } }
  }

  if (obj.mode === 'clarify') {
    if (!Array.isArray(obj.questions)) return { ok: false, message: 'clarify.questions must be an array' }
    const questions = obj.questions
      .filter((question): question is string => typeof question === 'string')
      .map((question): string => question.trim())
      .filter((question): boolean => question !== '')
    if (questions.length === 0) return { ok: false, message: 'clarify.questions must contain at least one question' }
    if (questions.length > MAX_CLARIFY_QUESTIONS) {
      return { ok: false, message: `clarify.questions exceeds the cap of ${MAX_CLARIFY_QUESTIONS}` }
    }
    return { ok: true, output: { mode: 'clarify', questions } }
  }

  // mode === 'plan'
  if (typeof obj.goal !== 'string' || obj.goal.trim() === '') {
    return { ok: false, message: 'plan.goal must be a non-empty string' }
  }
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    return { ok: false, message: 'plan.steps must be a non-empty array' }
  }
  if (obj.steps.length > MAX_PLAN_STEPS) {
    return { ok: false, message: `plan.steps exceeds the cap of ${MAX_PLAN_STEPS}` }
  }
  const steps: PlannedStep[] = []
  for (const [index, rawStep] of obj.steps.entries()) {
    const step = validatePlannedStep(rawStep)
    if (step === null) return { ok: false, message: `plan.steps[${index}] is malformed (need {kind: ${PLAN_STEP_KINDS.join('|')}, param: string})` }
    steps.push(step)
  }
  // A `run` step executes HEAD, so it requires a prior commit step OR an
  // existing HEAD (checked by the caller via hasHead).
  return { ok: true, output: { mode: 'plan', goal: obj.goal.trim(), steps } }
}

/**
 * Validate that a plan's `run` steps are satisfiable: each must be preceded by a
 * `commit` step, unless the room already has a committed HEAD.
 * @param steps - the planned steps.
 * @param hasHead - whether the room's workflow store already has a HEAD commit.
 * @returns null when satisfiable, otherwise a rejection message.
 */
export function validatePlanRunPrecondition(steps: readonly PlannedStep[], hasHead: boolean): string | null {
  let committed = hasHead
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'commit') committed = true
    if (step.kind === 'run' && !committed) {
      return `plan.steps[${index}] is a run step with no prior commit step and no existing HEAD`
    }
  }
  return null
}

/** Derive a stable, filesystem-safe session id for a room's canvas planner. */
function sessionForRoom(roomId: MatrixRoomId): SessionId {
  const digest = createHash('sha1').update(`canvas-${roomId}`).digest('hex').slice(0, 32)
  return brandString<SessionId>(`canvas-script-${digest}`)
}

/** A compact, bounded text description of the op catalog for the prompt. */
function opCatalogText(): string {
  return [
    'Emit a JSON array. Each element is exactly {"op": <name>, "payload": {...}}.',
    `Allowed op names: ${CANVAS_OP_TYPES.join(', ')}.`,
    '- node.add    payload {"nodeType": string, "pos": [x, y], "id"?: number, "props"?: {widgetName: value}}',
    '- node.remove payload {"id": number}',
    '- node.move   payload {"id": number, "x": number, "y": number}',
    '- node.setWidget payload {"id": number, "key": string, "value": any}',
    '- node.setStatus payload {"id": number, "status": "idle"|"queued"|"running"|"progress"|"success"|"error"}',
    '- edge.add    payload {"fromId": number, "fromSlot": number, "toId": number, "toSlot": number} (slots are 0-based indices)',
    '- edge.remove payload {"id": number}',
    '- group.collapse payload {"title": string, "collapsed": boolean}',
    '- view.fit    payload {"ids"?: number[]}',
  ].join('\n')
}

/** A compact description of the movie node types + their slots/widgets. */
function nodeCatalogText(): string {
  return MOVIE_NODES.map((node) => {
    const inputs = node.inputs.map((slot): string => `${slot.name}:${slot.type}`).join(', ') || 'none'
    const outputs = node.outputs.map((slot): string => `${slot.name}:${slot.type}`).join(', ') || 'none'
    const widgets = node.widgets.map((widget): string => `${widget.name}:${widget.type}`).join(', ') || 'none'
    return `- ${node.classType} (step ${node.step}) inputs[${inputs}] outputs[${outputs}] widgets[${widgets}]`
  }).join('\n')
}

/** Project a workflow graph to a small, bounded context blob for the prompt. */
function graphContextText(graph: WorkflowGraph | null | undefined): string {
  if (graph === null || graph === undefined) return 'The canvas is empty.'
  const nodes = (graph.nodes ?? []).map((node): string => {
    const widgets = Array.isArray(node.widgets_values) ? JSON.stringify(node.widgets_values) : '[]'
    return `  {id:${node.id}, type:"${node.type}"${node.title !== undefined ? `, title:"${node.title}"` : ''}, widgets:${widgets}}`
  })
  const links = (graph.links ?? []).map((link): string => `  [${link.join(', ')}]`)
  return [
    'Current graph nodes:',
    nodes.length > 0 ? nodes.join('\n') : '  (none)',
    'Current graph links [linkId, fromNode, fromSlot, toNode, toSlot]:',
    links.length > 0 ? links.join('\n') : '  (none)',
  ].join('\n')
}

/** Compose the single-shot planner prompt for one intent. */
function buildPrompt(intent: string, graph: WorkflowGraph | null | undefined): string {
  return [
    'You are the dsh_movie canvas planner. Convert the user intent into a minimal,',
    'ordered array of canvas operations that edit the workflow graph.',
    '',
    'MOVIE NODE TYPES:',
    nodeCatalogText(),
    '',
    'OP CATALOG:',
    opCatalogText(),
    '',
    'CURRENT GRAPH:',
    graphContextText(graph),
    '',
    'RULES:',
    '1. Reuse existing node ids from the current graph; do not recreate nodes that already exist.',
    '2. Connect an upstream node output slot to a downstream node input slot with edge.add, matching artifact types (e.g. SCRIPT -> SCRIPT). Slot indices are 0-based.',
    '3. For node.add, omit "id" to let the client allocate one; set "pos" to lay nodes left-to-right by step (x ~ step*260, y ~ 80).',
    '4. Emit only the ops the intent actually requires. Prefer the fewest ops.',
    '5. Reply with ONLY the raw JSON array. No prose, no markdown fences, no tool calls, no explanations.',
    '',
    `USER INTENT: ${intent}`,
  ].join('\n')
}

/**
 * Compose the planner-turn prompt: one turn that decides direct vs clarify vs
 * plan for an act intent, given the graph projection and assembled memory.
 * @param intent - the natural-language act intent.
 * @param graph - the room's current persisted graph.
 * @param memoryContext - the assembled workspace-memory context blob.
 * @param hasHead - whether the room already has a committed HEAD workflow.
 * @returns the planner prompt.
 */
function buildPlanTurnPrompt(intent: string, graph: WorkflowGraph | null | undefined, memoryContext: string, hasHead: boolean): string {
  return [
    'You are the dsh_movie director planner. Decide how to fulfil the user intent below.',
    'Choose EXACTLY ONE of three modes and reply with a single JSON object.',
    '',
    'MODE "direct" - the intent is a simple canvas edit achievable in one op-script.',
    '  Reply: {"mode":"direct","ops":[...]} where ops follow the OP CATALOG below.',
    '',
    'MODE "clarify" - critical information is missing and you cannot proceed sensibly.',
    `  Reply: {"mode":"clarify","questions":["...",...]} (at most ${MAX_CLARIFY_QUESTIONS} questions, one message).`,
    '',
    'MODE "plan" - the intent is complex (multiple edits, a workflow run, verification,',
    '  or user-facing reporting). Reply: {"mode":"plan","goal":"...","steps":[{"kind":"...","param":"..."},...]}',
    `  Step kinds: ${PLAN_STEP_KINDS.join(', ')} (at most ${MAX_PLAN_STEPS} steps):`,
    '  - edit   param = a self-contained canvas edit intent (executed as one op-script commit).',
    '  - commit param = publication checkpoint message (verifies the edited graph is committed).',
    '  - run    param = what to run/execute (runs the committed HEAD workflow; REQUIRES a prior commit step',
    `           or an existing HEAD${hasHead ? ' - the room HAS a committed HEAD, so a leading run step is allowed' : ' - the room has NO committed HEAD yet'}).`,
    '  - verify param = what outcome to check after a run (e.g. expected artifacts).',
    '  - ask    param = the question to post to the room mid-plan (any member may answer).',
    '  - report param = the summary message to post to the room at the end.',
    '',
    'MOVIE NODE TYPES:',
    nodeCatalogText(),
    '',
    'OP CATALOG (for direct mode and edit steps):',
    opCatalogText(),
    '',
    'CURRENT GRAPH:',
    graphContextText(graph),
    '',
    'MEMORY CONTEXT:',
    memoryContext.trim() === '' ? '(none)' : memoryContext.trim(),
    '',
    'RULES:',
    '1. Prefer "direct" for anything a single minimal op-script can achieve.',
    '2. Use "clarify" sparingly: only when the intent is genuinely ambiguous or missing a required parameter.',
    '3. In "plan" mode keep steps coarse (milestones), never one step per op. An edit step may bundle many ops.',
    '4. A run step must be preceded by a commit step unless the room already has a committed HEAD.',
    '5. Reuse existing node ids from the current graph; match artifact types on edges; slot indices are 0-based.',
    '6. Reply with ONLY the raw JSON object. No prose, no markdown fences, no tool calls, no explanations.',
    '',
    `USER INTENT: ${intent}`,
  ].join('\n')
}

/** Render the failed operations of a rolled-back transaction for the re-plan prompt. */
function failedOpsText(failedOps: readonly OpResult[]): string {
  if (failedOps.length === 0) return '  (the transaction rolled back; no per-op detail was reported)'
  return failedOps
    .map((result): string => `  ${String(result.index)}: ${result.op.op} ${JSON.stringify(result.op.payload)} -> ${result.error ?? 'failed postcondition'}`)
    .join('\n')
}

/**
 * Compose the corrective re-plan prompt (Phase-3 P3-M4, design doc §5): the same
 * constrained op catalog, but seeded with the prior transaction's failed ops so
 * the model diagnoses and repairs rather than re-planning from scratch.
 * @param intent - the original natural-language intent.
 * @param failedOps - the ops that did not apply/commit.
 * @param graph - the room's current persisted graph.
 * @returns the corrective planner prompt.
 */
function buildReplanPrompt(intent: string, failedOps: readonly OpResult[], graph: WorkflowGraph | null | undefined): string {
  return [
    'You are the dsh_movie canvas planner performing a CORRECTIVE re-plan.',
    'A previous op-script for the intent below did not fully commit. Repair it.',
    '',
    'MOVIE NODE TYPES:',
    nodeCatalogText(),
    '',
    'OP CATALOG:',
    opCatalogText(),
    '',
    'CURRENT GRAPH:',
    graphContextText(graph),
    '',
    'FAILED OPERATIONS (index: op payload -> error):',
    failedOpsText(failedOps),
    '',
    'RULES:',
    '1. Diagnose why each failed op did not apply (e.g. an edge referencing a missing node or a mismatched/out-of-range slot, a node id that does not exist, a wrong artifact type).',
    '2. Emit a minimal corrective op-script against the CURRENT graph that still achieves the original intent.',
    '3. Reuse existing node ids; only add what is genuinely missing. Match artifact types on edges; slot indices are 0-based.',
    '4. Prefer the fewest ops. Do not repeat an op that already succeeded.',
    '5. Reply with ONLY the raw JSON array. No prose, no markdown fences, no tool calls, no explanations.',
    '',
    `ORIGINAL INTENT: ${intent}`,
  ].join('\n')
}

/**
 * Parse a raw op-script reply (generate/replan turns) into a
 * {@link CanvasGenerateResult}. An empty reply means the agent was unavailable.
 * @param text - the raw assistant text.
 * @returns the parsed and validated result.
 */
function parseGenerateReply(text: string): CanvasGenerateResult {
  if (text === '') return { ok: false, code: 'llm-unavailable', message: 'canvas planner unavailable or disposed' }
  let raw: unknown
  try {
    raw = extractJsonValue(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, code: 'bad-json', message: `${message}; raw: ${text.slice(0, 200)}` }
  }
  const validation = validateOps(raw)
  if (!validation.ok) return { ok: false, code: 'bad-ops', message: validation.message }
  return { ok: true, script: { txnId: randomUUID(), ops: validation.ops } }
}

/**
 * Parse a raw planner-turn reply into a {@link PlannerTurnResult}, enforcing the
 * run-after-commit precondition against the room's HEAD state.
 * @param text - the raw assistant text.
 * @param hasHead - whether the room already has a committed HEAD workflow.
 * @returns the parsed and validated planner output.
 */
function parsePlannerReply(text: string, hasHead: boolean): PlannerTurnResult {
  if (text === '') return { ok: false, code: 'llm-unavailable', message: 'canvas planner unavailable or disposed' }
  let raw: unknown
  try {
    raw = extractJsonValue(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, code: 'bad-json', message: `${message}; raw: ${text.slice(0, 200)}` }
  }
  const validation = validatePlannerOutput(raw)
  if (!validation.ok) return { ok: false, code: 'bad-plan', message: `${validation.message}; raw: ${text.slice(0, 200)}` }
  if (validation.output.mode === 'plan') {
    const precondition = validatePlanRunPrecondition(validation.output.steps, hasHead)
    if (precondition !== null) return { ok: false, code: 'bad-plan', message: precondition }
  }
  return { ok: true, output: validation.output }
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
    // oxlint-disable-next-line typescript/no-deprecated -- mirrors the headless driver's durable-log read.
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

/** Per-room serialized canvas-op-script generator. */
export class CanvasScriptAgent {
  private readonly agentsByRoom = new Map<MatrixRoomId, Agent>()
  private readonly queues = new Map<MatrixRoomId, Promise<void>>()
  private readonly deps: CanvasScriptAgentDeps
  private closed = false

  /**
   * @param deps - the injected agent runtime services.
   */
  constructor(deps: CanvasScriptAgentDeps) {
    this.deps = deps
  }

  /** Number of rooms with a live canvas-planner agent. */
  get roomCount(): number {
    return this.agentsByRoom.size
  }

  /**
   * Generate a validated op-script for one intent, serialized behind the room's
   * prior turn so concurrent requests for a room never interleave.
   * @param roomId - the room whose canvas is being edited.
   * @param intent - the natural-language canvas instruction.
   * @param graph - the room's current persisted graph (context for the model).
   * @returns the generated script, or a typed failure.
   */
  generate(roomId: MatrixRoomId, intent: string, graph: WorkflowGraph | null): Promise<CanvasGenerateResult> {
    return this.enqueue(roomId, buildPrompt(intent, graph), parseGenerateReply)
  }

  /**
   * Produce a corrective op-script after a transaction did not fully commit
   * (Phase-3 P3-M4 observe->re-plan loop). Serialized behind the room's prior
   * turns exactly like {@link generate}; the prompt is seeded with the failed
   * ops so the model repairs rather than re-plans from scratch.
   * @param roomId - the room whose canvas is being repaired.
   * @param intent - the original natural-language intent.
   * @param failedOps - the ops that did not apply/commit.
   * @param graph - the room's current persisted graph.
   * @returns the corrective script, or a typed failure.
   */
  replan(roomId: MatrixRoomId, intent: string, failedOps: readonly OpResult[], graph: WorkflowGraph | null): Promise<CanvasGenerateResult> {
    return this.enqueue(roomId, buildReplanPrompt(intent, failedOps, graph), parseGenerateReply)
  }

  /**
   * Run one planner turn deciding direct vs clarify vs plan for an act intent.
   * Serialized behind the room's prior turns exactly like {@link generate}.
   * @param roomId - the room whose canvas is being planned against.
   * @param intent - the natural-language act intent.
   * @param graph - the room's current persisted graph.
   * @param memoryContext - the assembled workspace-memory context blob.
   * @param hasHead - whether the room's workflow store already has a HEAD commit.
   * @returns the validated planner output, or a typed failure.
   */
  planTurn(roomId: MatrixRoomId, intent: string, graph: WorkflowGraph | null, memoryContext: string, hasHead: boolean): Promise<PlannerTurnResult> {
    return this.enqueue(roomId, buildPlanTurnPrompt(intent, graph, memoryContext, hasHead), (text): PlannerTurnResult => parsePlannerReply(text, hasHead))
  }

  /** Serialize one planner turn behind the room's prior turn. */
  private enqueue<T>(roomId: MatrixRoomId, prompt: string, parse: (text: string) => T): Promise<T> {
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    const turn = previous.then(() => this.runTurn(roomId, prompt, parse), () => this.runTurn(roomId, prompt, parse))
    // The queue tracks completion only; the caller receives the turn's result.
    this.queues.set(roomId, turn.then(() => undefined, () => undefined))
    return turn
  }

  /** Get the room's live planner agent, creating its session on first use. */
  private async ensureAgent(roomId: MatrixRoomId): Promise<Agent> {
    const existing = this.agentsByRoom.get(roomId)
    if (existing !== undefined) return existing
    const selection = this.deps.agentDefaultModel.currentSelection()
    // Config-driven default LLM (provider-registry.json `text` catalog), consistent
    // with the media legs; the host selection still supplies the provider route.
    const llm = preferredModelFor('text')
    const agentOptions: AgentOptions = llm === '' ? { ...selection } : { ...selection, model: llm }
    const sessionId = sessionForRoom(roomId)
    const setup = (agentCtx: Context): void => {
      installModelSelection(agentCtx)
    }
    // The planner session id is a STABLE per-room hash, so the session outlives a
    // plugin reload / host restart. Reuse a live agent already registered under
    // the id; otherwise create it; and when creation reports the session already
    // exists (a persisted log survived), resume it. Without this the second and
    // later lifecycles throw `session "…" already exists` and every D7 planner
    // turn degrades to `llm-unavailable`.
    const live = this.deps.agents.get(sessionId)
    let agent: Agent
    if (live !== undefined) {
      agent = live
    } else {
      try {
        agent = (await this.deps.agents.create({
          sessionId,
          meta: { cwd: this.deps.cwd },
          agentOptions,
          setup,
        })).agent
      } catch (error) {
        this.deps.logger.warn(
          '[movie-gateway] planner create on %s failed (%s); resuming the persisted session',
          sessionId,
          error instanceof Error ? error.message : String(error),
        )
        agent = (await this.deps.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })).agent
      }
    }
    await agent.whenIdle()
    this.agentsByRoom.set(roomId, agent)
    this.deps.logger.info('[movie-gateway] canvas planner opened for room %s', roomId)
    return agent
  }

  /** Drive one planner turn to quiescence and parse/validate its JSON output. */
  private async runTurn<T>(roomId: MatrixRoomId, prompt: string, parse: (text: string) => T): Promise<T> {
    if (this.closed) return parse('')
    let text: string
    try {
      const agent = await this.ensureAgent(roomId)
      const firstSeq = Number(agent.session.seq)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: prompt }],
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
      text = finalAssistantText(agent.session, firstSeq)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.logger.warn('[movie-gateway] canvas planner turn failed in %s: %s', roomId, message)
      return parse('')
    }
    return parse(text)
  }

  /** Drop all live agents and reject further work (plugin disposal). */
  dispose(): void {
    this.closed = true
    this.agentsByRoom.clear()
    this.queues.clear()
  }
}
