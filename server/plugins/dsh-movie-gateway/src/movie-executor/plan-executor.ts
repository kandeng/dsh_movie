/**
 * The plan/todo execution engine for the conversational director (slice 3).
 *
 * A `plan`-mode planner output becomes a persisted {@link PlanRecord} (content +
 * live todo state machine). This module drives that record step-by-step under
 * host-only permission gates:
 *
 *  - Room policy (`actPolicy`) decides the DEFAULT gate: `auto` runs every step
 *    freely, `step` suspends before each step for host approval, `ask` posts the
 *    plan checklist + a mode question — the host's answer both approves the plan
 *    and picks the mode.
 *  - Only the room HOST may grant permission (mode answer, per-step approval,
 *    veto); every permission request `@`-mentions the host. A non-host attempt
 *    earns one notice line and leaves the gate open.
 *  - `ask` steps post a question any member may answer (`awaiting-answer`).
 *  - Every suspend point expires after {@link GATE_TTL_MS} (wall-clock,
 *    restart-safe via `plan.json`); a new act intent supersedes a pending gate.
 *  - A `run` step converts the committed HEAD workflow to a prompt graph, admits
 *    the run, and awaits its terminal frame via {@link PlanExecutor.notifyExec}.
 *
 * The executor owns its OWN per-room queue: gate answers arrive as routed
 * messages through the director queue, so plan execution must never block that
 * queue or approvals would deadlock.
 *
 * @module dsh-movie-gateway/movie-executor/plan-executor
 */

import type { ExecMessage, MatrixUserId, PromptGraph } from '@dsh-movie/protocol'
import type { WorkspaceStore } from '../workspace-store.ts'
import type { CanvasScriptAgent } from '../canvas-agent.ts'
import { workflowToPrompt } from './workflow-to-prompt.ts'
import { t } from './bot-i18n.ts'
import type { RoomNotifier } from './room-notifier.ts'
import type {
  ActPolicy,
  PlanGateState,
  PlanMode,
  PlanRecord,
  PlanStep,
  WorkspaceMemory,
} from './workspace-memory.ts'

/** Every suspend point expires after 6h (wall-clock, restart-safe). */
export const GATE_TTL_MS = 6 * 60 * 60 * 1000

/** A `run` step awaits its terminal frame for at most 45 minutes. */
export const RUN_STEP_TIMEOUT_MS = 45 * 60 * 1000

/** An `edit` step re-attempts (regenerates against fresh HEAD) at most twice. */
const MAX_EDIT_ATTEMPTS = 2

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface PlanExecutorLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The terminal outcome of an admitted `run` step. */
type RunOutcome = 'success' | 'error' | 'interrupted' | 'timeout'

/** A pending run-step terminal wait, resolved by {@link PlanExecutor.notifyExec}. */
interface RunWait {
  resolve(outcome: RunOutcome): void
  timer: ReturnType<typeof setTimeout>
}

/** The host services the executor drives; injected once at gateway activation. */
export interface PlanExecutorDeps {
  /** Per-room workspace memory (plan/todo persistence + narration log). */
  memory: WorkspaceMemory
  /** The room-facing message seam (checklist, approvals, reports). */
  notifier: RoomNotifier
  /** The host-owned workspace store (HEAD graph for `run`/`commit` steps). */
  store: WorkspaceStore
  /** The canvas op-script generator, reused by `edit` steps. */
  canvasAgent: CanvasScriptAgent | undefined
  /** Diagnostics sink. */
  logger: PlanExecutorLogger
  /** Resolve the room's host mxid (permission authority), or null when none. */
  roomHost(roomId: string): Promise<MatrixUserId | null>
  /**
   * Apply one canvas edit intent end-to-end (generate → apply → commit →
   * broadcast → narrate). Reuses the gateway's shared ACT pipeline so edit steps
   * behave exactly like a direct act.
   * @returns whether the edit committed and the new revision.
   */
  editCanvas(roomId: string, author: MatrixUserId, intent: string, label: string): Promise<{ committed: boolean; rev: number | undefined }>
  /**
   * Admit one prompt run for a room.
   * @returns the admitted prompt id, or a rejection message.
   */
  admitRun(prompt: PromptGraph, roomId: string): Promise<{ ok: true; promptId: string } | { ok: false; message: string }>
}

/** A validated planner `plan` output handed to {@link PlanExecutor.startPlan}. */
export interface PlanBlueprint {
  /** The one-line goal. */
  goal: string
  /** The ordered planned steps (content only). */
  steps: { kind: PlanStep['kind']; param: string }[]
}

/**
 * The plan/todo execution engine. One instance is created per gateway; it
 * serializes work per room and persists every transition to `plan.json`.
 */
export class PlanExecutor {
  private readonly deps: PlanExecutorDeps
  private readonly queues = new Map<string, Promise<void>>()
  private readonly runWaits = new Map<string, RunWait>()
  private closed = false

  /**
   * @param deps - the injected host services.
   */
  constructor(deps: PlanExecutorDeps) {
    this.deps = deps
  }

  /**
   * The gate a room's live plan is suspended on, or null when running freely /
   * no plan. The gateway uses this to route inbound messages to the executor.
   * @param roomId - the room to inspect.
   * @returns the pending gate state (or null).
   */
  pendingGate(roomId: string): PlanGateState {
    const record = this.deps.memory.readPlan(roomId)
    if (record === null) return null
    if (record.state !== 'active' && record.state !== 'suspended') return null
    return record.gateState
  }

  /** The room's bot locale (Phase-10 step 3); absent = English. */
  private roomLocale(roomId: string): string {
    return this.deps.memory.getState(roomId).locale ?? 'en'
  }

  /**
   * Lazily expire a room's pending gate (called on room activity; the stores
   * have no room enumeration, so expiry is swept per room as messages arrive).
   * @param roomId - the room to sweep.
   */
  sweepExpired(roomId: string): void {
    const record = this.deps.memory.readPlan(roomId)
    if (record === null) return
    if (record.state !== 'active' && record.state !== 'suspended') return
    if (record.gateState === null || record.gateExpiresAt === 0) return
    if (Date.now() <= record.gateExpiresAt) return
    record.state = 'expired'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" expired at its gate (rev ${record.rev}).`)
    void this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'The pending plan "{0}" expired before a decision was made. Ask me again to restart it.', record.goal))
    this.deps.memory.clearPlan(roomId)
  }

  /**
   * Cancel any live plan for a room (a new act intent supersedes a pending gate).
   * @param roomId - the room whose plan is superseded.
   * @param reason - the human-readable supersede reason.
   */
  supersede(roomId: string, reason: string): void {
    const record = this.deps.memory.readPlan(roomId)
    if (record === null) return
    if (record.state !== 'active' && record.state !== 'suspended') return
    record.state = 'cancelled'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" cancelled: ${reason}.`)
    void this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Cancelling the pending plan "{0}" ({1}).', record.goal, reason))
    this.deps.memory.clearPlan(roomId)
  }

  /**
   * Persist a fresh plan record and open its first gate (or start immediately,
   * per the room policy). Serialized on the room's own queue.
   * @param roomId - the room the plan runs in.
   * @param author - the initiating mxid (edit-step commit attribution).
   * @param blueprint - the validated planner `plan` output.
   * @param policy - the room's act policy (default gate behaviour).
   */
  startPlan(roomId: string, author: MatrixUserId, blueprint: PlanBlueprint, policy: ActPolicy): Promise<void> {
    return this.enqueue(roomId, async (): Promise<void> => {
      // A new plan supersedes any live one (cancel + report), then start fresh.
      this.supersede(roomId, 'superseded by a new plan')
      const now = Date.now()
      const prior = this.deps.memory.readPlan(roomId)
      const steps: PlanStep[] = blueprint.steps.map((step): PlanStep => ({ kind: step.kind, param: step.param, status: 'pending' }))
      const record: PlanRecord = {
        rev: (prior?.rev ?? 0) + 1,
        goal: blueprint.goal,
        author,
        steps,
        mode: policy === 'ask' ? null : policy,
        gateState: null,
        gateExpiresAt: 0,
        stepIndex: 0,
        state: 'active',
        createdAt: now,
        updatedAt: now,
      }
      this.deps.memory.writePlan(roomId, record)
      this.deps.memory.appendConclusion(roomId, `Planned "${blueprint.goal}" (rev ${record.rev}, ${steps.length} step(s), policy ${policy}).`)
      console.log('[movie-gateway] plan started room=%s rev=%d steps=%d policy=%s', roomId, record.rev, steps.length, policy)

      if (policy === 'ask') {
        // Post the checklist + mode question; the host's answer approves AND picks the mode.
        await this.openModeGate(roomId, record)
        return
      }
      // policy 'auto' runs every step freely; policy 'step' suspends before the
      // first step (advance opens the per-step gate in step mode).
      await this.advance(roomId)
    })
  }

  /**
   * Handle a host gate decision (approve/veto) for a room's pending gate.
   * Non-host senders earn one notice line and leave the gate open.
   * @param roomId - the room whose gate is answered.
   * @param senderId - the answering mxid.
   * @param decision - the router's approve/veto decision payload.
   */
  onGateDecision(
    roomId: string,
    senderId: MatrixUserId,
    decision: { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean } | { action: 'veto' },
  ): Promise<void> {
    return this.enqueue(roomId, async (): Promise<void> => {
      const record = this.deps.memory.readPlan(roomId)
      if (record === null || (record.state !== 'active' && record.state !== 'suspended') || record.gateState === null) return
      const host = await this.deps.roomHost(roomId)
      if (host === null || host !== senderId) {
        await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Only the room host{0} can grant plan permission; the request stays open.', host === null ? '' : ` (${host})`))
        return
      }
      // An `ask` step's answer is captured by answerQuestion, not here.
      if (record.gateState === 'awaiting-answer') return

      if (decision.action === 'veto') {
        record.state = 'cancelled'
        record.gateState = null
        record.gateExpiresAt = 0
        record.updatedAt = Date.now()
        this.deps.memory.writePlan(roomId, record)
        this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" vetoed by the host.`)
        await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Understood — cancelling the plan "{0}".', record.goal))
        this.deps.memory.clearPlan(roomId)
        return
      }

      // approve
      if (record.gateState === 'awaiting-mode') {
        record.mode = decision.choice ?? 'auto'
        record.gateState = null
        record.gateExpiresAt = 0
        record.state = 'active'
        record.updatedAt = Date.now()
        this.deps.memory.writePlan(roomId, record)
        await this.deps.notifier.postText(roomId, record.mode === 'auto'
          ? t(this.roomLocale(roomId), 'Approved — running all {0} step(s) automatically.', record.steps.length)
          : t(this.roomLocale(roomId), 'Approved — I will ask before each step.'))
        await this.advance(roomId)
        return
      }

      // awaiting-step: the host approved running the step at stepIndex.
      record.gateState = null
      record.gateExpiresAt = 0
      record.state = 'active'
      record.updatedAt = Date.now()
      if (decision.restAuto === true) {
        // Switch the whole remaining plan to automatic and let advance() run it.
        record.mode = 'auto'
        this.deps.memory.writePlan(roomId, record)
        await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Switching the remaining steps to automatic.'))
        await this.advance(roomId)
        return
      }
      this.deps.memory.writePlan(roomId, record)
      const index = record.stepIndex
      const ok = await this.runStep(roomId, record, index)
      const fresh = this.deps.memory.readPlan(roomId) ?? record
      // A failed step halts the plan; an `ask` step re-suspends on its own gate.
      if (!ok || fresh.state !== 'active') return
      fresh.stepIndex += 1
      fresh.updatedAt = Date.now()
      this.deps.memory.writePlan(roomId, fresh)
      if (fresh.stepIndex >= fresh.steps.length) {
        await this.finalize(roomId, fresh)
        return
      }
      // STEP mode: suspend before the next step.
      await this.advance(roomId)
    })
  }

  /**
   * Record a member's answer to an `ask` step (any member may answer) and resume.
   * @param roomId - the room whose ask step is answered.
   * @param senderId - the answering mxid.
   * @param body - the raw answer text.
   */
  answerQuestion(roomId: string, senderId: MatrixUserId, body: string): Promise<void> {
    return this.enqueue(roomId, async (): Promise<void> => {
      const record = this.deps.memory.readPlan(roomId)
      if (record === null || record.gateState !== 'awaiting-answer') return
      const step = record.steps[record.stepIndex]
      this.deps.memory.append(roomId, { kind: 'inbound', text: body, by: senderId })
      this.deps.memory.appendConclusion(roomId, `Plan step answer (${step?.kind ?? 'ask'}): ${body}`)
      if (step !== undefined) {
        step.status = 'done'
        step.note = `answered by ${senderId}: ${body.slice(0, 120)}`
      }
      record.stepIndex += 1
      record.gateState = null
      record.gateExpiresAt = 0
      record.state = 'active'
      record.updatedAt = Date.now()
      this.deps.memory.writePlan(roomId, record)
      await this.advance(roomId)
    })
  }

  /**
   * Tap an execution lifecycle broadcast to resolve a pending `run` step. Called
   * from the gateway's `broadcastExec` fan-out.
   * @param messages - the lifecycle messages just broadcast.
   */
  notifyExec(messages: readonly ExecMessage[]): void {
    if (this.runWaits.size === 0) return
    for (const message of messages) {
      const promptId = (message.data as { prompt_id?: string }).prompt_id
      if (promptId === undefined) continue
      const wait = this.runWaits.get(promptId)
      if (wait === undefined) continue
      if (message.type === 'execution_success') {
        this.settleRun(promptId, wait, 'success')
      } else if (message.type === 'execution_error') {
        this.settleRun(promptId, wait, 'error')
      } else if (message.type === 'execution_interrupted') {
        this.settleRun(promptId, wait, 'interrupted')
      }
    }
  }

  /** Drop all pending waits and reject further work (plugin disposal). */
  dispose(): void {
    this.closed = true
    for (const [promptId, wait] of this.runWaits) {
      clearTimeout(wait.timer)
      wait.resolve('interrupted')
      this.runWaits.delete(promptId)
    }
    this.queues.clear()
  }

  /* --- internals --- */

  /** Resolve and remove one run wait. */
  private settleRun(promptId: string, wait: RunWait, outcome: RunOutcome): void {
    this.runWaits.delete(promptId)
    clearTimeout(wait.timer)
    wait.resolve(outcome)
  }

  /** Serialize one executor task behind the room's prior task. */
  private enqueue(roomId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    const next = previous.then(task, task)
    this.queues.set(roomId, next.then((): void => undefined, (): void => undefined))
    return next.catch((error: unknown): void => {
      console.log('[movie-gateway] plan executor failed room=%s: %s', roomId, error instanceof Error ? (error.stack ?? error.message) : String(error))
      this.deps.logger.warn('[movie-gateway] plan executor failed room=%s: %s', roomId, String(error))
    })
  }

  /** Open the `awaiting-mode` gate: post the checklist + mode question, @host. */
  private async openModeGate(roomId: string, record: PlanRecord): Promise<void> {
    const host = await this.deps.roomHost(roomId)
    record.gateState = 'awaiting-mode'
    record.gateExpiresAt = Date.now() + GATE_TTL_MS
    record.state = 'suspended'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, record)
    const locale = this.roomLocale(roomId)
    const body = [
      t(locale, 'Plan (rev {0}): {1}', record.rev, record.goal),
      t(locale, 'Steps:'),
      ...record.steps.map((step, index): string => t(locale, ' {0}. {1}: {2}', index + 1, step.kind, t(locale, step.param))),
      '',
      t(locale, 'How should I run this? Reply "auto" to run every step automatically, or "step" to approve each step before it runs. (This request expires in 6 hours.)'),
    ].join('\n')
    await this.deps.notifier.postMention(roomId, body, host === null ? [] : [host])
  }

  /** Open the `awaiting-step` gate for the step at `stepIndex`, @host. */
  private async openStepGate(roomId: string, record: PlanRecord): Promise<void> {
    const host = await this.deps.roomHost(roomId)
    const step = record.steps[record.stepIndex]
    record.gateState = 'awaiting-step'
    record.gateExpiresAt = Date.now() + GATE_TTL_MS
    record.state = 'suspended'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, record)
    if (step === undefined) {
      await this.finalize(roomId, record)
      return
    }
    const locale = this.roomLocale(roomId)
    const body = [
      t(locale, 'Step {0}/{1} — {2}: {3}', record.stepIndex + 1, record.steps.length, step.kind, t(locale, step.param)),
      t(locale, 'Approve this step? Reply "yes" to run it, "rest automatic" to switch the remaining steps to automatic, or "no" to cancel the plan. (This request expires in 6 hours.)'),
    ].join('\n')
    await this.deps.notifier.postMention(roomId, body, host === null ? [] : [host])
  }

  /**
   * The execution loop: run steps according to the record's mode, opening gates
   * and suspending as needed. Assumes the record is `active` with no open gate.
   * @param roomId - the room whose plan advances.
   */
  private async advance(roomId: string): Promise<void> {
    if (this.closed) return
    let record = this.deps.memory.readPlan(roomId)
    if (record === null || (record.state !== 'active' && record.state !== 'suspended')) return
    if (record.gateState !== null) return // suspended; a host answer resumes.
    const mode: PlanMode | null = record.mode
    if (mode === null) return // safety: mode must be set before executing.

    if (mode === 'step') {
      // STEP mode suspends BEFORE each step (milestone), never per op.
      if (record.stepIndex >= record.steps.length) {
        await this.finalize(roomId, record)
        return
      }
      await this.openStepGate(roomId, record)
      return
    }

    // mode === 'auto': run every remaining step freely.
    while (record.stepIndex < record.steps.length) {
      const index = record.stepIndex
      const ok = await this.runStep(roomId, record, index)
      record = this.deps.memory.readPlan(roomId) ?? record
      if (!ok || record.state !== 'active') return
      record.stepIndex += 1
      record.updatedAt = Date.now()
      this.deps.memory.writePlan(roomId, record)
    }
    await this.finalize(roomId, record)
  }

  /**
   * Run one step, persisting its status transition.
   * @returns true when the step succeeded (or was a no-op) and the plan may continue.
   */
  private async runStep(roomId: string, record: PlanRecord, index: number): Promise<boolean> {
    const step = record.steps[index]
    if (step === undefined) return false
    step.status = 'running'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, record)
    console.log('[movie-gateway] plan step room=%s rev=%d #%d %s start', roomId, record.rev, index, step.kind)

    let ok = false
    let note = ''
    switch (step.kind) {
      case 'edit':
        ({ ok, note } = await this.runEditStep(roomId, record, step.param))
        break
      case 'commit':
        ({ ok, note } = this.runCommitStep(roomId))
        break
      case 'run':
        ({ ok, note } = await this.runRunStep(roomId, step.param))
        break
      case 'verify':
        ({ ok, note } = this.runVerifyStep(roomId, step.param))
        break
      case 'ask':
        // Suspend for a member answer; do NOT mark done here.
        await this.openAskGate(roomId, record, step.param)
        return false
      case 'report':
        await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), step.param))
        ok = true
        note = 'reported'
        break
      default:
        ok = false
        note = `unknown step kind`
    }

    const fresh = this.deps.memory.readPlan(roomId) ?? record
    const freshStep = fresh.steps[index]
    if (freshStep !== undefined) {
      freshStep.status = ok ? 'done' : 'failed'
      freshStep.note = note
    }
    fresh.updatedAt = Date.now()
    if (!ok) {
      fresh.state = 'failed'
      fresh.gateState = null
      fresh.gateExpiresAt = 0
    }
    this.deps.memory.writePlan(roomId, fresh)
    if (!ok) {
      this.deps.memory.appendConclusion(roomId, `Plan step ${index + 1} (${step.kind}) failed: ${note}`)
      await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Step {0} ({1}) failed: {2}. Stopping the plan "{3}".', index + 1, step.kind, note, fresh.goal))
      this.deps.memory.clearPlan(roomId)
    }
    return ok
  }

  /** Run an `edit` step via the shared ACT pipeline, retrying on conflict. */
  private async runEditStep(roomId: string, record: PlanRecord, intent: string): Promise<{ ok: boolean; note: string }> {
    if (this.deps.canvasAgent === undefined) return { ok: false, note: 'canvas planner unavailable' }
    const author = (record.author === '' ? await this.deps.roomHost(roomId) : record.author) as MatrixUserId | null
    if (author === null) return { ok: false, note: 'no host to attribute the edit' }
    for (let attempt = 1; attempt <= MAX_EDIT_ATTEMPTS; attempt += 1) {
      const result = await this.deps.editCanvas(roomId, author, intent, `plan rev ${record.rev}`)
      if (result.committed) return { ok: true, note: `committed rev ${result.rev ?? '?'}` }
      if (attempt < MAX_EDIT_ATTEMPTS) {
        this.deps.logger.warn('[movie-gateway] plan edit step retry room=%s attempt=%d', roomId, attempt)
      }
    }
    return { ok: false, note: 'the canvas edit did not commit after retries' }
  }

  /** Run a `commit` publication checkpoint: verify a committed HEAD exists. */
  private runCommitStep(roomId: string): { ok: boolean; note: string } {
    const head = this.deps.store.getHead(roomId)
    if (head === null) return { ok: false, note: 'no committed HEAD to publish' }
    return { ok: true, note: `HEAD at rev ${head.rev}` }
  }

  /** Run a `run` step: convert HEAD → prompt, admit, await the terminal frame. */
  private async runRunStep(roomId: string, param: string): Promise<{ ok: boolean; note: string }> {
    const head = this.deps.store.getHead(roomId)
    if (head === null) return { ok: false, note: 'no committed HEAD to run' }
    const prompt = workflowToPrompt(head.graph)
    const admitted = await this.deps.admitRun(prompt, roomId)
    if (!admitted.ok) return { ok: false, note: `run rejected: ${admitted.message}` }
    await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Running the committed workflow ({0}).', param))
    const outcome = await this.awaitTerminal(admitted.promptId)
    if (outcome === 'success') return { ok: true, note: 'run complete' }
    return { ok: false, note: `run ${outcome}` }
  }

  /** Run a `verify` step: HEAD exists and (if a run was attempted) it succeeded. */
  private runVerifyStep(roomId: string, param: string): { ok: boolean; note: string } {
    const head = this.deps.store.getHead(roomId)
    if (head === null) return { ok: false, note: `verify failed (${param}): no committed HEAD` }
    return { ok: true, note: `verified (${param}) at rev ${head.rev}` }
  }

  /** Open the `awaiting-answer` gate for an `ask` step (any member may answer). */
  private async openAskGate(roomId: string, record: PlanRecord, question: string): Promise<void> {
    record.gateState = 'awaiting-answer'
    record.gateExpiresAt = Date.now() + GATE_TTL_MS
    record.state = 'suspended'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, record)
    this.deps.memory.openQuestion(roomId, question)
    await this.deps.notifier.postText(roomId, question)
  }

  /** Finalize a fully-executed plan: mark done, report, and clear the record. */
  private async finalize(roomId: string, record: PlanRecord): Promise<void> {
    record.state = 'done'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" completed (${record.steps.length} step(s)).`)
    await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Plan complete — "{0}".', record.goal))
    this.deps.memory.clearPlan(roomId)
  }

  /** Await a run's terminal frame, resolving `timeout` after the run-step TTL. */
  private awaitTerminal(promptId: string): Promise<RunOutcome> {
    return new Promise<RunOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.runWaits.delete(promptId)
        resolve('timeout')
      }, RUN_STEP_TIMEOUT_MS)
      this.runWaits.set(promptId, { resolve, timer })
    })
  }
}
