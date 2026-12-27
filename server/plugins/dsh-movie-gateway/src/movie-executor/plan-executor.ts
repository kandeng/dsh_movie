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
 * FILM ADDRESSING: a plan record is FILM-scoped (`films/<filmId>/plan.json`), so
 * every method takes `(roomId, filmId)`. The executor owns its OWN queue, keyed
 * by the COMPOSITE `${roomId}#${filmId}` so two films in one room can each drive
 * a long `run` step without blocking the other (contrast the agent, whose queue
 * stays per-room). The executor still owns a queue per film because gate answers
 * arrive as routed messages through the director queue, so plan execution must
 * never block that queue or approvals would deadlock.
 *
 * @module dsh-movie-gateway/movie-executor/plan-executor
 */

import type { ExecMessage, MatrixUserId, PromptGraph, WorkflowGraph } from '@dsh-movie/protocol'
import type { WorkspaceStore } from '../workspace-store.ts'
import type { CanvasScriptAgent } from '../canvas-agent.ts'
import { workflowToPrompt } from './workflow-to-prompt.ts'
import {
  buildClipRegenGraph,
  buildFrameRegenGraph,
  buildMontageRefreshGraph,
  cardImageRef,
  cardShotText,
  clipPieces,
  contentRefUri,
  copyImageWidgets,
  copyVideoWidgets,
  findCacheNode,
  framePieces,
  mergeInstruction,
  parseRegenParam,
  swapCacheCard,
  type RegenRequest,
} from './regen.ts'
import { t } from './bot-i18n.ts'
import { diagnoseFailure } from './clarify/diagnose.ts'
import { defaultPlaybook, playbookLine } from './playbook.ts'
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

/**
 * Describe a workflow graph as topological STAGES for chat presentation.
 *
 * A workflow is a DAG, not a list: one node can feed several consumers, so a
 * flat numbered list of node names would silently invent an order the canvas
 * does not have. The text form therefore groups nodes by their LONGEST-PATH
 * level (a node's level = 1 + the maximum level of its predecessors): every
 * stage lists exactly the nodes that may run once all earlier stages are
 * done, so parallel branches share ONE stage line, and the stage sequence is
 * a valid topological order of the graph. A linear pipeline degenerates to
 * one node per stage, i.e. the familiar numbered chain. Cycles (defensive;
 * editor graphs are DAGs) degrade a node to level 0 instead of recursing.
 *
 * @param graph - the committed HEAD workflow.
 * @returns one label array per stage, in topological order; a label is the
 *   node's canvas title (falling back to its class type), in node order.
 */
export function workflowStages(graph: WorkflowGraph): string[][] {
  const preds = new Map<number, number[]>()
  for (const node of graph.nodes) preds.set(node.id, [])
  for (const link of graph.links ?? []) {
    const from = link[1]
    const to = link[3]
    if (typeof from !== 'number' || typeof to !== 'number' || from === to) continue
    const list = preds.get(to)
    if (list === undefined || !preds.has(from)) continue
    list.push(from)
  }
  const level = new Map<number, number>()
  const levelOf = (id: number, seen: Set<number>): number => {
    const cached = level.get(id)
    if (cached !== undefined) return cached
    if (seen.has(id)) return 0 // cycle guard
    seen.add(id)
    const before = preds.get(id) ?? []
    const value = before.length === 0 ? 0 : 1 + Math.max(...before.map((pred): number => levelOf(pred, seen)))
    seen.delete(id)
    level.set(id, value)
    return value
  }
  const stages: string[][] = []
  for (const node of graph.nodes) {
    const at = levelOf(node.id, new Set<number>())
    while (stages.length <= at) stages.push([])
    const title = (node.title ?? '').trim()
    const label = title === '' ? node.type : title
    const bucket = stages[at]
    if (bucket === undefined) stages[at] = [label]
    else bucket.push(label)
  }
  // A cycle can leave a low level empty (no true source node); drop empty
  // stages so the checklist never prints a blank numbered line.
  return stages.filter((labels): boolean => labels.length > 0)
}

/**
 * Reduce a committed graph to the RESIDUAL work a REUSED run still owes
 * (interrupted-run resume). Drop every node that is a strict ancestor of a
 * Cache node already holding cards AND whose downstream consumers are all
 * either dropped or such a Cache (fixpoint). A dropped node's inbound links go
 * with it, so a populated Frames cache becomes a replay SOURCE (df19): the run
 * skips Script / Shot-plan / Storyboard entirely and replays the stored frames
 * instead of regenerating (billable) them.
 *
 * Media generators that must be able to TOP-UP a PARTIAL cache (`VideoGenerator`,
 * which produces the clips) are PROTECTED from the drop, so their per-item memo
 * can reuse the cached clips while generating only the missing ones — dropping
 * them would silently truncate a partially-rendered reel to the cached prefix.
 * Diamond-safe: a node with any consumer outside the dropped/cached set stays.
 *
 * @param graph - the committed HEAD workflow graph.
 * @param cachedNodeIds - prompt ids of the Cache nodes that already hold cards.
 * @returns a NEW graph with the droppable ancestors removed (the input unchanged
 *   when nothing is cached or nothing drops).
 */
export function residualGraph(graph: WorkflowGraph, cachedNodeIds: ReadonlySet<string>, injectShotPlan?: string): WorkflowGraph {
  if (cachedNodeIds.size === 0) return graph
  const PROTECTED = new Set<string>(['VideoGenerator'])
  const storyboardId = injectShotPlan === undefined
    ? undefined
    : (() => {
        const node = graph.nodes.find((entry): boolean => entry.type === 'Storyboard')
        return node === undefined ? undefined : String(node.id)
      })()
  // A PARTIAL Frames cache keeps the Storyboard ALIVE (its per-item frame memo
  // reuses the cached frames and generates only the missing ones); only a
  // COMPLETE cache may drop it and replay the Frames cache as a source.
  if (storyboardId !== undefined) PROTECTED.add('Storyboard')
  const consumers = new Map<string, Set<string>>()
  const producers = new Map<string, Set<string>>()
  for (const link of graph.links ?? []) {
    const from = String(link[1])
    const to = String(link[3])
    if (from === to) continue
    const cons = consumers.get(from)
    if (cons === undefined) consumers.set(from, new Set<string>([to]))
    else cons.add(to)
    const prod = producers.get(to)
    if (prod === undefined) producers.set(to, new Set<string>([from]))
    else prod.add(from)
  }
  const drop = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const node of graph.nodes) {
      const id = String(node.id)
      if (drop.has(id) || cachedNodeIds.has(id) || PROTECTED.has(node.type)) continue
      const cons = consumers.get(id)
      // A sink (no consumers) is never a strict ancestor of a Cache → keep it
      // (MediaConcat / SaveOutput re-run locally to re-cut the reused media).
      if (cons === undefined || cons.size === 0) continue
      let droppable = true
      for (const consumer of cons) {
        if (!drop.has(consumer) && !cachedNodeIds.has(consumer)) { droppable = false; break }
      }
      if (droppable) { drop.add(id); changed = true }
    }
  }
  // Frame top-up: drop the kept-Storyboard's text legs (Script / Shot-plan) —
  // their output is superseded by the persisted shot plan injected below.
  let shotPlanSlot: number | string = 0
  let haveShotPlanLink = false
  if (storyboardId !== undefined) {
    const stack = [storyboardId]
    while (stack.length > 0) {
      const current = stack.pop() as string
      for (const producer of producers.get(current) ?? []) {
        if (producer === storyboardId || cachedNodeIds.has(producer) || drop.has(producer)) continue
        const producerNode = graph.nodes.find((entry): boolean => String(entry.id) === producer)
        if (producerNode === undefined || producerNode.type === 'Cache') continue
        drop.add(producer)
        stack.push(producer)
      }
    }
    for (const link of graph.links ?? []) {
      if (String(link[3]) === storyboardId && drop.has(String(link[1]))) {
        shotPlanSlot = link[4]
        haveShotPlanLink = true
      }
    }
  }
  if (drop.size === 0) return graph
  let nodes = graph.nodes.filter((node): boolean => !drop.has(String(node.id)))
  let links = (graph.links ?? []).filter((link): boolean => !drop.has(String(link[1])) && !drop.has(String(link[3])))
  // Rewire the kept Storyboard's input to a synthetic TextInput carrying the
  // persisted shot plan, so the frame memo sees the EXACT original lines.
  if (storyboardId !== undefined && injectShotPlan !== undefined && haveShotPlanLink) {
    const maxNode = nodes.reduce((max, node): number => Math.max(max, Number(node.id) || 0), 0)
    const maxLink = links.reduce((max, link): number => Math.max(max, Number(link[0]) || 0), 0)
    const synthId = maxNode + 1
    nodes = [...nodes, { id: synthId, type: 'TextInput', pos: [0, 0], size: [220, 90], flags: 0, order: 0, mode: 0, title: 'Resume shot plan', widgets_values: [injectShotPlan] }]
    links = [...links, [maxLink + 1, synthId, 0, Number(storyboardId), shotPlanSlot]]
  }
  return { ...graph, nodes, links }
}

/**
 * Deterministic retry/continue intent signature (multi-locale). Only consulted
 * when the film's plan is in `failed`, so a free-text "you can retry now"
 * re-drives the pipeline from the failed step instead of being read as
 * clarification chatter. Model-free, mirroring the `diagnose.ts` taxonomy.
 * @param body - the raw inbound message body.
 * @returns true when the body is an explicit retry/continue instruction.
 */
export function isRetryIntent(body: string): boolean {
  return /retry|try again|re-?run|run (?:it|that|the step) again|continue|proceed|resume|go ahead|重试|再试|再来|继续|恢复|重新|重跑|再開|再試行|계속|재시도|reintenta|continuar|reanudar|réessayer|reprendre|continuer|erneut|fortsetzen|wiederholen|повтори|продолж|возобнови/i.test(body)
}

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface PlanExecutorLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The terminal outcome of an admitted `run` step. */
type RunOutcome = 'success' | 'error' | 'interrupted' | 'timeout'

/**
 * The resolved terminal of an admitted run: its outcome plus (on success) the
 * persisted artifact `contentRef` captured from the last `executed` frame. df19
 * per-item regeneration reads that URI to swap the regenerated card.
 */
export interface RunTerminal {
  /** How the run ended. */
  outcome: RunOutcome
  /** The last generated frame's `contentRef` (`{origin,uri,mime?,name?}`), if any. */
  contentRef?: Record<string, unknown> | undefined
}

/** A pending run-step terminal wait, resolved by {@link PlanExecutor.notifyExec}. */
interface RunWait {
  resolve(terminal: RunTerminal): void
  timer: ReturnType<typeof setTimeout>
  /** Mutable: the last `executed` frame's `contentRef` seen for this prompt id. */
  contentRef?: Record<string, unknown> | undefined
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
   * Admit one prompt run for a film. The `filmId` lets the gateway's live-run
   * registry scope the run so a host `/stop` can kill exactly this film's jobs.
   * @returns the admitted prompt id, or a rejection message.
   */
  admitRun(prompt: PromptGraph, roomId: string, filmId: string, options?: { reuseCache?: boolean }): Promise<{ ok: true; promptId: string } | { ok: false; message: string }>
}

/** A validated planner `plan` output handed to {@link PlanExecutor.startPlan}. */
export interface PlanBlueprint {
  /** The one-line goal. */
  goal: string
  /** The ordered planned steps (content only). */
  steps: { kind: PlanStep['kind']; param: string }[]
}

/**
 * The failure-point report {@link PlanExecutor.diagnoseInterrupted} produces for
 * an interrupted `run` step: WHICH step died and, when it died mid-fan-out, the
 * exact storyboard frame / video clip index it stopped at, so `/resume` can
 * report the failure point and top up only the missing items.
 */
export interface InterruptDiagnosis {
  /** The 0-based index of the interrupted `run` step. */
  stepIndex: number
  /** The interrupted step's kind (always `run` for a diagnosed interruption). */
  kind: PlanStep['kind']
  /** The one-line plan goal (the report's step label). */
  goal: string
  /**
   * Where in the run the failure landed: `pre` (no media yet), `frame` (died
   * mid storyboard fan-out), `clip` (died mid video fan-out), or `assembly`
   * (all frames + clips generated; died during the final cut/concat).
   */
  stage: 'pre' | 'frame' | 'clip' | 'assembly'
  /** The 1-based item that failed within `stage` (0 for `pre`/`assembly`). */
  failedIndex: number
  /**
   * The total items in the failing fan-out: the persisted shot-plan length for
   * the `frame` stage, or the frame count for the `clip` stage (one clip per
   * storyboard frame — the shot plan may be empty for a legacy run).
   */
  total: number
  /** The cached storyboard-frame count already generated. */
  frames: number
  /** The cached clip count already generated. */
  clips: number
}

/**
 * The plan/todo execution engine. One instance is created per gateway; it
 * serializes work per FILM and persists every transition to `plan.json`.
 */
export class PlanExecutor {
  private readonly deps: PlanExecutorDeps
  /** Per-FILM serialization queues, keyed by the composite `${roomId}#${filmId}`. */
  private readonly queues = new Map<string, Promise<void>>()
  private readonly runWaits = new Map<string, RunWait>()
  /**
   * In-memory registry of run steps this executor CURRENTLY awaits, keyed by
   * the composite `${roomId}#${filmId}`. Empty after a gateway restart, which
   * is exactly the probe {@link sweepInterrupted} needs: a plan record left
   * `active` on a `running` step with no entry here is a zombie (its backend
   * job died with the old process) rather than a legitimately in-flight step.
   */
  private readonly liveRuns = new Map<string, string>()
  private closed = false

  /**
   * @param deps - the injected host services.
   */
  constructor(deps: PlanExecutorDeps) {
    this.deps = deps
  }

  /** The composite queue key addressing one film's plan. */
  private key(roomId: string, filmId: string): string {
    return `${roomId}#${filmId}`
  }

  /**
   * The gate a film's live plan is suspended on, or null when running freely /
   * no plan. The gateway uses this to route inbound messages to the executor.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is inspected.
   * @returns the pending gate state (or null).
   */
  pendingGate(roomId: string, filmId: string): PlanGateState {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null) return null
    if (record.state !== 'active' && record.state !== 'suspended') return null
    return record.gateState
  }

  /** The room's bot locale (Phase-10 step 3); absent = English. */
  private roomLocale(roomId: string): string {
    return this.deps.memory.getState(roomId).locale ?? 'en'
  }

  /**
   * Lazily expire a film's pending gate (called on room activity; the stores
   * have no room enumeration, so expiry is swept per film as messages arrive).
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose gate is swept.
   */
  sweepExpired(roomId: string, filmId: string): void {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null) return
    if (record.state !== 'active' && record.state !== 'suspended') return
    if (record.gateState === null || record.gateExpiresAt === 0) return
    if (Date.now() <= record.gateExpiresAt) return
    record.state = 'expired'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" expired at its gate (rev ${record.rev}).`)
    void this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'The pending plan "{0}" expired before a decision was made. Ask me again to restart it.', record.goal))
    this.deps.memory.clearPlan(roomId, filmId)
  }

  /**
   * Whether this executor is CURRENTLY awaiting a run step for the film (an
   * in-memory registration that never survives a restart).
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose run step is probed.
   * @returns true while a run step of this film is in flight in THIS process.
   */
  hasLiveRun(roomId: string, filmId: string): boolean {
    return this.liveRuns.has(this.key(roomId, filmId))
  }

  /**
   * Park a crash-interrupted plan as resumable (called beside
   * {@link sweepExpired} on room activity, so a returning user is met with the
   * notice on their first message). A record left `active` on a `running` step
   * with NO in-memory run registration is a zombie: the gateway died mid-step
   * (restart or lost connection), so the step can never settle. Fail it exactly
   * like {@link runStep} would (`state='failed'`, step `failed` + note), which
   * routes it into the existing `/resume` / "retry" recovery path, and post ONE
   * welcome-back notice (the state flip is the once-only guard).
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is swept.
   */
  sweepInterrupted(roomId: string, filmId: string): void {
    if (!this.parkInterrupted(roomId, filmId)) return
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null) return
    void this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Welcome back — your run stopped at step {0} ({1}). The plan is paused there; reply "retry" (or /resume) and I will continue, reusing what is already cached.', record.stepIndex + 1, record.goal))
  }

  /**
   * Park a crash-interrupted zombie (state `active` + step `running` + no live
   * run) as `failed` WITHOUT posting the welcome-back notice. Factored out of
   * {@link sweepInterrupted} so {@link diagnoseInterrupted} can flip the same
   * zombie silently (the `/resume` flow posts its own detect→report→ask trio
   * instead of the generic welcome-back line). The state flip is the once guard.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is swept.
   * @returns true when a zombie was parked as `failed`.
   */
  private parkInterrupted(roomId: string, filmId: string): boolean {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null || record.state !== 'active') return false
    const step = record.steps[record.stepIndex]
    if (step === undefined || step.status !== 'running') return false
    if (this.hasLiveRun(roomId, filmId)) return false
    step.status = 'failed'
    step.note = 'interrupted (gateway restart or lost connection)'
    record.state = 'failed'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" was interrupted mid-step ${record.stepIndex + 1} (rev ${record.rev}); parked as resumable.`)
    return true
  }

  /**
   * Diagnose an interrupted run for the `/resume` failure-point report: silently
   * park a crash zombie (no welcome-back notice), then locate WHERE the run died
   * — which step, and (when it died mid-fan-out) the exact storyboard frame or
   * video clip index — by comparing the room's cached frames/clips against the
   * persisted shot plan. Returns null when there is no resumable interrupted
   * `run` step (so `/resume` falls back to its plain acknowledgement).
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose interrupted run is diagnosed.
   * @returns the failure-point diagnosis, or null when nothing is resumable.
   */
  diagnoseInterrupted(roomId: string, filmId: string): InterruptDiagnosis | null {
    this.parkInterrupted(roomId, filmId)
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null || record.state !== 'failed') return null
    const step = record.steps[record.stepIndex]
    if (step === undefined || step.kind !== 'run') return null
    const head = this.deps.store.getHead(roomId)
    if (head === null) return null
    const cached = this.cachedRunOutputs(roomId, head.graph)
    const frames = cached.frames
    const clips = cached.clips
    const shotTotal = this.deps.store.getShotPlan(roomId).length
    let stage: InterruptDiagnosis['stage']
    let failedIndex = 0
    let total = shotTotal
    if (frames === 0) {
      stage = 'pre'
    } else if (shotTotal > 0 && frames < shotTotal) {
      stage = 'frame'
      failedIndex = frames + 1
      total = shotTotal
    } else if (clips < frames) {
      // One clip per storyboard frame, so the clip fan-out's total is the frame
      // count — not the shot plan (which can be empty for a legacy run).
      stage = 'clip'
      failedIndex = clips + 1
      total = frames
    } else {
      stage = 'assembly'
      total = frames
    }
    return { stepIndex: record.stepIndex, kind: step.kind, goal: record.goal, stage, failedIndex, total, frames, clips }
  }

  /**
   * Cancel a film's live plan (a new act intent supersedes a pending gate).
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is superseded.
   * @param reason - the human-readable supersede reason.
   */
  supersede(roomId: string, filmId: string, reason: string): void {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null) return
    if (record.state !== 'active' && record.state !== 'suspended') return
    record.state = 'cancelled'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" cancelled: ${reason}.`)
    void this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Cancelling the pending plan "{0}" ({1}).', record.goal, reason))
    this.deps.memory.clearPlan(roomId, filmId)
  }

  /**
   * Suspend a film's live plan for a host `/stop`: drop any open gate and mark
   * the record `suspended`, but KEEP its steps and `stepIndex` so `/resume` can
   * continue exactly where it paused (unlike {@link supersede}, which cancels +
   * clears). A `run` step already in flight is stopped by the gateway killing
   * its job; {@link runStep} then sees the suspension and preserves the record.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is paused.
   */
  pause(roomId: string, filmId: string): void {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null) return
    if (record.state !== 'active' && record.state !== 'suspended') return
    record.state = 'suspended'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" paused by the host (rev ${record.rev}, step ${record.stepIndex + 1}/${record.steps.length}).`)
  }

  /**
   * Resume a film's `/stop`-suspended plan: restore it to `active` and continue
   * from the paused `stepIndex`. A plan that was never approved (no mode yet)
   * re-opens its mode gate; otherwise the execution loop carries on. Serialized
   * on the film's own queue.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is resumed.
   */
  unpause(roomId: string, filmId: string): void {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null || (record.state !== 'suspended' && record.state !== 'failed')) return
    void this.enqueue(roomId, filmId, async (): Promise<void> => {
      const fresh = this.deps.memory.readPlan(roomId, filmId)
      if (fresh === null || (fresh.state !== 'suspended' && fresh.state !== 'failed')) return
      // A FAILED plan resumes from exactly the step that failed.
      if (fresh.state === 'failed') {
        await this.revive(roomId, filmId)
        return
      }
      fresh.updatedAt = Date.now()
      if (fresh.mode === null) {
        // Never approved before the pause: re-open the mode gate.
        await this.openModeGate(roomId, filmId, fresh)
        return
      }
      fresh.state = 'active'
      this.deps.memory.writePlan(roomId, filmId, fresh)
      await this.advance(roomId, filmId)
    })
  }

  /**
   * Whether a film's plan is parked in `failed` (a step errored and the record
   * was kept so it can be retried). The gateway/agent use this to recognise a
   * retry intent against a resumable plan.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is inspected.
   */
  hasFailedPlan(roomId: string, filmId: string): boolean {
    const record = this.deps.memory.readPlan(roomId, filmId)
    return record !== null && record.state === 'failed'
  }

  /**
   * df19 per-item regeneration probe: whether the room HEAD carries a
   * Frames/Clips cache with an item at the 1-based `index`. Room-scoped (the
   * workspace store keys HEAD + cache cards by room, exactly like a `run` step).
   * @param roomId - the room the film lives in.
   * @param target - a storyboard `frame` or a rendered `clip`.
   * @param index - the 1-based item number the user asked to change.
   * @returns true when a `regen` step could address that item.
   */
  canRegenerate(roomId: string, target: 'frame' | 'clip', index: number): boolean {
    if (!Number.isInteger(index) || index < 1) return false
    const head = this.deps.store.getHead(roomId)
    if (head === null) return false
    const cacheNode = findCacheNode(head.graph, target === 'clip' ? 'VideoGenerator' : 'Storyboard')
    if (cacheNode === undefined) return false
    return index <= this.deps.store.getCacheCards(roomId, cacheNode).length
  }

  /**
   * df20 quote-anchor probe: resolve a quoted media message's Matrix `event_id`
   * back to the produced frame/clip it shows, by reading the room's posted-frame
   * stamps (`workspace-store`). Room-scoped, exactly like {@link canRegenerate}.
   * @param roomId - the room the quoted media was posted in.
   * @param eventId - the quoted message's Matrix `event_id`.
   * @returns the anchor (1-based index, kind, node, best-effort film) or null.
   */
  resolveFrameByEventId(roomId: string, eventId: string): { index: number; kind: 'frame' | 'clip'; nodeId: string; filmId?: string | undefined } | null {
    const stamp = this.deps.store.resolveFrameByEventId(roomId, eventId)
    if (stamp === null) return null
    return { index: stamp.index, kind: stamp.kind, nodeId: stamp.nodeId, ...(stamp.filmId === undefined ? {} : { filmId: stamp.filmId }) }
  }

  /**
   * Retry a film's `failed` plan: continue from exactly the step that failed.
   * Serialized on the film's own queue. A no-op when the plan is not `failed`.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose failed plan is retried.
   */
  retryFailed(roomId: string, filmId: string): Promise<void> {
    return this.enqueue(roomId, filmId, (): Promise<void> => this.revive(roomId, filmId))
  }

  /**
   * Revive a `failed` plan: reset the failed step to `pending`, restore `active`,
   * and re-enter the execution loop at the same `stepIndex`.
   */
  private async revive(roomId: string, filmId: string): Promise<void> {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null || record.state !== 'failed') return
    const step = record.steps[record.stepIndex]
    if (step !== undefined) {
      step.status = 'pending'
      step.note = ''
    }
    // Interrupted-run resume (reuse checkpoint): a `run` step revived while the
    // room caches already hold frames/clips asks the host whether to REUSE them
    // (generate only the missing parts) or REGENERATE the whole run, instead of
    // silently re-firing the full graph (billable). No cached outputs → no gate.
    if (step !== undefined && step.kind === 'run') {
      const head = this.deps.store.getHead(roomId)
      if (head !== null) {
        const cached = this.cachedRunOutputs(roomId, head.graph)
        if (cached.frames > 0 || cached.clips > 0) {
          this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" resumed at run step ${record.stepIndex + 1} (rev ${record.rev}); reuse checkpoint opened (${cached.frames} frame(s), ${cached.clips} clip(s) cached).`)
          await this.openReuseGate(roomId, filmId, record, cached.frames, cached.clips)
          return
        }
      }
    }
    record.state = 'active'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" resumed from failed step ${record.stepIndex + 1} (rev ${record.rev}).`)
    await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Resuming the plan "{0}" from step {1}.', record.goal, record.stepIndex + 1))
    await this.advance(roomId, filmId)
  }

  /**
   * Persist a fresh plan record and open its first gate (or start immediately,
   * per the room policy). Serialized on the film's own queue.
   * @param roomId - the room the film lives in.
   * @param filmId - the film the plan runs for.
   * @param author - the initiating mxid (edit-step commit attribution).
   * @param blueprint - the validated planner `plan` output.
   * @param policy - the room's act policy (default gate behaviour).
   */
  startPlan(roomId: string, filmId: string, author: MatrixUserId, blueprint: PlanBlueprint, policy: ActPolicy): Promise<void> {
    return this.enqueue(roomId, filmId, async (): Promise<void> => {
      // A new plan supersedes any live one (cancel + report), then start fresh.
      this.supersede(roomId, filmId, 'superseded by a new plan')
      const now = Date.now()
      const prior = this.deps.memory.readPlan(roomId, filmId)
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
      this.deps.memory.writePlan(roomId, filmId, record)
      this.deps.memory.appendConclusion(roomId, `Planned "${blueprint.goal}" (rev ${record.rev}, ${steps.length} step(s), policy ${policy}).`)
      console.log('[movie-gateway] plan started room=%s film=%s rev=%d steps=%d policy=%s', roomId, filmId, record.rev, steps.length, policy)

      if (policy === 'ask') {
        // Post the checklist + mode question; the host's answer approves AND picks the mode.
        await this.openModeGate(roomId, filmId, record)
        return
      }
      // policy 'auto' runs every step freely; policy 'step' suspends before the
      // first step (advance opens the per-step gate in step mode).
      await this.advance(roomId, filmId)
    })
  }

  /**
   * Handle a host gate decision (approve/veto) for a film's pending gate.
   * Non-host senders earn one notice line and leave the gate open.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose gate is answered.
   * @param senderId - the answering mxid.
   * @param decision - the router's approve/veto decision payload.
   */
  onGateDecision(
    roomId: string,
    filmId: string,
    senderId: MatrixUserId,
    decision: { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean; reuse?: boolean } | { action: 'veto' },
  ): Promise<void> {
    return this.enqueue(roomId, filmId, async (): Promise<void> => {
      const record = this.deps.memory.readPlan(roomId, filmId)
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
        this.deps.memory.writePlan(roomId, filmId, record)
        this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" vetoed by the host.`)
        await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Understood — cancelling the plan "{0}".', record.goal))
        this.deps.memory.clearPlan(roomId, filmId)
        return
      }

      // approve
      if (record.gateState === 'awaiting-mode') {
        record.mode = decision.choice ?? 'auto'
        record.gateState = null
        record.gateExpiresAt = 0
        record.state = 'active'
        record.updatedAt = Date.now()
        this.deps.memory.writePlan(roomId, filmId, record)
        await this.deps.notifier.postText(roomId, record.mode === 'auto'
          ? t(this.roomLocale(roomId), 'Approved — running all {0} step(s) automatically.', record.steps.length)
          : t(this.roomLocale(roomId), 'Approved — I will ask before each step.'))
        await this.advance(roomId, filmId)
        return
      }

      // awaiting-reuse: the host chose reuse-vs-regenerate for a revived `run`
      // step. Store the verdict on the record (the run-admit seam reads it to
      // skip cached stages/items) and re-enter the loop at the same stepIndex.
      if (record.gateState === 'awaiting-reuse') {
        record.reuseCache = decision.reuse === true
        record.gateState = null
        record.gateExpiresAt = 0
        record.state = 'active'
        record.updatedAt = Date.now()
        this.deps.memory.writePlan(roomId, filmId, record)
        await this.deps.notifier.postText(roomId, record.reuseCache
          ? t(this.roomLocale(roomId), 'Reusing the cached frames and clips — generating only what is missing.')
          : t(this.roomLocale(roomId), 'Regenerating the run from scratch.'))
        await this.advance(roomId, filmId)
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
        this.deps.memory.writePlan(roomId, filmId, record)
        await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Switching the remaining steps to automatic.'))
        await this.advance(roomId, filmId)
        return
      }
      this.deps.memory.writePlan(roomId, filmId, record)
      const index = record.stepIndex
      const ok = await this.runStep(roomId, filmId, record, index)
      const fresh = this.deps.memory.readPlan(roomId, filmId) ?? record
      // A failed step halts the plan; an `ask` step re-suspends on its own gate.
      if (!ok || fresh.state !== 'active') return
      fresh.stepIndex += 1
      fresh.updatedAt = Date.now()
      this.deps.memory.writePlan(roomId, filmId, fresh)
      if (fresh.stepIndex >= fresh.steps.length) {
        await this.finalize(roomId, filmId, fresh)
        return
      }
      // STEP mode: suspend before the next step.
      await this.advance(roomId, filmId)
    })
  }

  /**
   * Record a member's answer to a film's `ask` step (any member may answer) and resume.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose ask step is answered.
   * @param senderId - the answering mxid.
   * @param body - the raw answer text.
   */
  answerQuestion(roomId: string, filmId: string, senderId: MatrixUserId, body: string): Promise<void> {
    return this.enqueue(roomId, filmId, async (): Promise<void> => {
      const record = this.deps.memory.readPlan(roomId, filmId)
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
      this.deps.memory.writePlan(roomId, filmId, record)
      await this.advance(roomId, filmId)
    })
  }

  /**
   * Tap an execution lifecycle broadcast to resolve a pending `run` step. Called
   * from the gateway's `broadcastExec` fan-out. Run waits are keyed by the
   * globally-unique prompt id, so no film scoping is needed here.
   * @param messages - the lifecycle messages just broadcast.
   */
  notifyExec(messages: readonly ExecMessage[]): void {
    if (this.runWaits.size === 0) return
    for (const message of messages) {
      const promptId = (message.data as { prompt_id?: string }).prompt_id
      if (promptId === undefined) continue
      const wait = this.runWaits.get(promptId)
      if (wait === undefined) continue
      if (message.type === 'executed') {
        // df19 regen: capture the persisted artifact URI off the generated
        // frame's `contentRef` (last executed frame wins) WITHOUT settling —
        // the run's terminal `execution_*` frame still decides the outcome.
        const output = (message.data as { output?: { contentRef?: Record<string, unknown> } }).output
        if (output?.contentRef !== undefined) wait.contentRef = output.contentRef
        continue
      }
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
      wait.resolve({ outcome: 'interrupted' })
      this.runWaits.delete(promptId)
    }
    this.queues.clear()
  }

  /* --- internals --- */

  /** Resolve and remove one run wait, threading the captured `contentRef`. */
  private settleRun(promptId: string, wait: RunWait, outcome: RunOutcome): void {
    this.runWaits.delete(promptId)
    clearTimeout(wait.timer)
    wait.resolve({ outcome, ...(wait.contentRef === undefined ? {} : { contentRef: wait.contentRef }) })
  }

  /** Serialize one executor task behind the FILM's prior task. */
  private enqueue(roomId: string, filmId: string, task: () => Promise<void>): Promise<void> {
    const key = this.key(roomId, filmId)
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    this.queues.set(key, next.then((): void => undefined, (): void => undefined))
    return next.catch((error: unknown): void => {
      console.log('[movie-gateway] plan executor failed room=%s film=%s: %s', roomId, filmId, error instanceof Error ? (error.stack ?? error.message) : String(error))
      this.deps.logger.warn('[movie-gateway] plan executor failed room=%s film=%s: %s', roomId, filmId, String(error))
    })
  }

  /** Open the `awaiting-mode` gate: post the checklist + mode question, @host. */
  private async openModeGate(roomId: string, filmId: string, record: PlanRecord): Promise<void> {
    const host = await this.deps.roomHost(roomId)
    record.gateState = 'awaiting-mode'
    record.gateExpiresAt = Date.now() + GATE_TTL_MS
    record.state = 'suspended'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    const locale = this.roomLocale(roomId)
    // The checklist describes the WORKFLOW THE CANVAS SHOWS, not the executor's
    // internal step kinds: when the plan runs what is committed right now (a
    // `run` step, no canvas `edit` before it that would stale the picture),
    // render the HEAD graph as topological stages (parallel branches share a
    // line). Otherwise fall back to the step list.
    const head = this.deps.store.getHead(roomId)
    const runsCanvas = record.steps.some((step): boolean => step.kind === 'run') && !record.steps.some((step): boolean => step.kind === 'edit')
    const stages = head !== null && runsCanvas ? workflowStages(head.graph) : []
    const body = [
      t(locale, 'Plan (rev {0}): {1}', record.rev, record.goal),
      ...(stages.length > 0
        ? [
            t(locale, 'Workflow on the canvas:'),
            ...stages.map((labels, index): string => (labels.length > 1
              ? t(locale, ' {0}. {1} (in parallel)', index + 1, labels.join(' + '))
              : t(locale, ' {0}. {1}', index + 1, labels[0] ?? ''))),
          ]
        : [
            t(locale, 'Steps:'),
            ...record.steps.map((step, index): string => t(locale, ' {0}. {1}: {2}', index + 1, step.kind, t(locale, step.param))),
          ]),
      '',
      playbookLine(
        defaultPlaybook(),
        'executing.host-gate',
        'awaiting-mode',
        locale,
        [],
        t(locale, 'How should I run this? Reply "auto" to run every step automatically, or "step" to approve each step before it runs. (This request expires in 6 hours.)'),
      ),
    ].join('\n')
    await this.deps.notifier.postMention(roomId, body, host === null ? [] : [host])
  }

  /** Open the `awaiting-step` gate for the step at `stepIndex`, @host. */
  private async openStepGate(roomId: string, filmId: string, record: PlanRecord): Promise<void> {
    const host = await this.deps.roomHost(roomId)
    const step = record.steps[record.stepIndex]
    record.gateState = 'awaiting-step'
    record.gateExpiresAt = Date.now() + GATE_TTL_MS
    record.state = 'suspended'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    if (step === undefined) {
      await this.finalize(roomId, filmId, record)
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
   * Count the room's ALREADY-GENERATED run outputs for a graph: storyboard
   * frames (Frames-cache cards carrying an image) and clips (Clips-cache cards
   * carrying a video). Drives the interrupted-run reuse checkpoint: a non-zero
   * count means the interrupted run left reusable media behind.
   * @param roomId - the room whose cache cards are read.
   * @param graph - the committed HEAD graph the caches belong to.
   * @returns the cached frame + clip counts.
   */
  private cachedRunOutputs(roomId: string, graph: WorkflowGraph): { frames: number; clips: number } {
    const frameNode = findCacheNode(graph, 'Storyboard')
    const clipNode = findCacheNode(graph, 'VideoGenerator')
    const frames = frameNode === undefined
      ? 0
      : this.deps.store.getCacheCards(roomId, frameNode).filter((card): boolean => cardImageRef(card) !== '').length
    const clips = clipNode === undefined
      ? 0
      : this.deps.store.getCacheCards(roomId, clipNode).filter((card): boolean => card.pieces.some((piece): boolean => {
          const kind = (piece.sourceType ?? '').toUpperCase()
          return kind === 'VIDEO' || kind === 'CLIP'
        })).length
    return { frames, clips }
  }

  /**
   * Prepare the `awaiting-reuse` gate for a diagnosed interrupted `run` step and
   * RETURN the caller's question text WITHOUT posting it. The `/resume` flow
   * posts its own detect→report trio, then delivers this question as the slash
   * reply (so the three messages land in order). Resets the failed step to
   * `pending` so the host's `reuse`/`regenerate` verdict re-drives it in place.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose interrupted plan is gated.
   * @param question - the localized permission question to hand back.
   * @returns the question text, or null when there is no resumable `run` plan.
   */
  prepareReuseGate(roomId: string, filmId: string, question: string): string | null {
    const record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null || record.state !== 'failed') return null
    const step = record.steps[record.stepIndex]
    if (step === undefined || step.kind !== 'run') return null
    step.status = 'pending'
    step.note = ''
    this.setReuseGate(roomId, filmId, record)
    return question
  }

  /**
   * Set the `awaiting-reuse` gate state on a record (TTL + suspend + persist).
   * Shared by {@link openReuseGate} (revive, posts @host) and
   * {@link prepareReuseGate} (`/resume`, returns the question for the caller to
   * deliver) so both open an identical gate.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is gated.
   * @param record - the plan record to suspend on the reuse gate.
   */
  private setReuseGate(roomId: string, filmId: string, record: PlanRecord): void {
    record.gateState = 'awaiting-reuse'
    record.gateExpiresAt = Date.now() + GATE_TTL_MS
    record.state = 'suspended'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
  }

  /**
   * Open the `awaiting-reuse` host gate for a revived `run` step whose room
   * caches already hold outputs. Mirrors {@link openStepGate} (gate state, TTL,
   * suspend, @host) but asks reuse-vs-regenerate instead of approve/veto.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan is gated.
   * @param record - the plan record (its failed run step already reset to pending).
   * @param frames - the cached storyboard-frame count.
   * @param clips - the cached clip count.
   */
  private async openReuseGate(roomId: string, filmId: string, record: PlanRecord, frames: number, clips: number): Promise<void> {
    const host = await this.deps.roomHost(roomId)
    this.setReuseGate(roomId, filmId, record)
    const locale = this.roomLocale(roomId)
    const body = t(locale, 'Found {0} cached frame(s) and {1} cached clip(s) from the interrupted run. Reply "reuse" to generate only the missing parts, or "regenerate" to start the run fresh. (This request expires in 6 hours.)', frames, clips)
    await this.deps.notifier.postMention(roomId, body, host === null ? [] : [host])
  }

  /**
   * The execution loop: run steps according to the record's mode, opening gates
   * and suspending as needed. Assumes the record is `active` with no open gate.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose plan advances.
   */
  private async advance(roomId: string, filmId: string): Promise<void> {
    if (this.closed) return
    let record = this.deps.memory.readPlan(roomId, filmId)
    if (record === null || (record.state !== 'active' && record.state !== 'suspended')) return
    if (record.gateState !== null) return // suspended; a host answer resumes.
    const mode: PlanMode | null = record.mode
    if (mode === null) return // safety: mode must be set before executing.

    if (mode === 'step') {
      // STEP mode suspends BEFORE each step (milestone), never per op — EXCEPT
      // the FIRST step, which runs immediately. The host already answered
      // "step" (or the room policy is 'step'), so gating step 1 again is a
      // redundant confirmation; we run it, then pause for approval before every
      // later step.
      if (record.stepIndex >= record.steps.length) {
        await this.finalize(roomId, filmId, record)
        return
      }
      if (record.stepIndex === 0) {
        const ok = await this.runStep(roomId, filmId, record, 0)
        const fresh = this.deps.memory.readPlan(roomId, filmId) ?? record
        // A failed step halts the plan; an `ask` step re-suspends on its own
        // gate; a `/stop` mid-run leaves it suspended. In every case stop here.
        if (!ok || fresh.state !== 'active') return
        fresh.stepIndex += 1
        fresh.updatedAt = Date.now()
        this.deps.memory.writePlan(roomId, filmId, fresh)
        await this.advance(roomId, filmId)
        return
      }
      await this.openStepGate(roomId, filmId, record)
      return
    }

    // mode === 'auto': run every remaining step freely.
    while (record.stepIndex < record.steps.length) {
      const index = record.stepIndex
      const ok = await this.runStep(roomId, filmId, record, index)
      record = this.deps.memory.readPlan(roomId, filmId) ?? record
      // A `/stop` mid-run leaves the record `suspended`: stop the loop quietly.
      if (!ok || record.state !== 'active') return
      record.stepIndex += 1
      record.updatedAt = Date.now()
      this.deps.memory.writePlan(roomId, filmId, record)
    }
    await this.finalize(roomId, filmId, record)
  }

  /**
   * Run one step, persisting its status transition.
   * @returns true when the step succeeded (or was a no-op) and the plan may continue.
   */
  private async runStep(roomId: string, filmId: string, record: PlanRecord, index: number): Promise<boolean> {
    const step = record.steps[index]
    if (step === undefined) return false
    step.status = 'running'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    console.log('[movie-gateway] plan step room=%s film=%s rev=%d #%d %s start', roomId, filmId, record.rev, index, step.kind)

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
        ({ ok, note } = await this.runRunStep(roomId, filmId, step.param, record.reuseCache === true))
        break
      case 'regen':
        ({ ok, note } = await this.runRegenStep(roomId, filmId, step.param))
        break
      case 'verify':
        ({ ok, note } = this.runVerifyStep(roomId, step.param))
        break
      case 'ask':
        // Suspend for a member answer; do NOT mark done here.
        await this.openAskGate(roomId, filmId, record, step.param)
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

    const fresh = this.deps.memory.readPlan(roomId, filmId) ?? record
    // A host `/stop` that suspended the plan WHILE this step ran (typically a
    // `run` step whose job was killed → `interrupted`) wins over the step's
    // failure: keep the record suspended with its steps + stepIndex intact so
    // `/resume` continues, instead of marking it failed and clearing it.
    if (!ok && fresh.state === 'suspended') {
      this.deps.memory.writePlan(roomId, filmId, fresh)
      return false
    }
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
    this.deps.memory.writePlan(roomId, filmId, fresh)
    if (!ok) {
      this.deps.memory.appendConclusion(roomId, `Plan step ${index + 1} (${step.kind}) failed: ${note}`)
      const locale = this.roomLocale(roomId)
      const diag = diagnoseFailure(note)
      await this.deps.notifier.postText(
        roomId,
        `${t(locale, 'Step {0} ({1}) failed: {2}. The plan "{3}" is paused at this step.', index + 1, step.kind, note, fresh.goal)}\n${t(locale, diag.cause)}\n${t(locale, diag.fix)}\n${t(locale, 'Once the problem is fixed, reply "retry" (or /resume) and I will continue from this step.')}`,
      )
      // KEEP the record (state='failed', stepIndex still on the failed step) so
      // a later retry (/resume or a free-text retry intent) continues from
      // exactly this step. The old behavior cleared the plan here, destroying
      // the only pointer to the failed step and making resume impossible.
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
  private async runRunStep(roomId: string, filmId: string, param: string, reuseCache: boolean): Promise<{ ok: boolean; note: string }> {
    const head = this.deps.store.getHead(roomId)
    if (head === null) return { ok: false, note: 'no committed HEAD to run' }
    // Interrupted-run resume: a reused run admits the RESIDUAL graph (cached
    // upstream stages dropped, their Cache nodes replayed as sources) so cached
    // frames/clips are never regenerated (billable). A regenerate verdict — or a
    // room with no cached outputs — admits the full HEAD graph as before.
    let graph = head.graph
    if (reuseCache) {
      const cachedNodeIds = this.cachedCacheNodeIds(roomId, graph)
      if (cachedNodeIds.size > 0) {
        // Frame top-up: when the Frames cache is PARTIAL against the persisted
        // shot plan, hand residualGraph the plan so it keeps the Storyboard and
        // injects it as a synthetic source (generate only the missing frames).
        let inject: string | undefined
        const stored = this.deps.store.getShotPlan(roomId)
        if (stored.length > 0) {
          const frameNode = findCacheNode(graph, 'Storyboard')
          const frames = frameNode === undefined ? 0 : this.deps.store.getCacheCards(roomId, frameNode).length
          if (frames > 0 && frames < stored.length) inject = stored.join('\n')
        }
        graph = residualGraph(graph, cachedNodeIds, inject)
      }
    }
    const prompt = workflowToPrompt(graph)
    const admitted = await this.deps.admitRun(prompt, roomId, filmId, { reuseCache })
    if (!admitted.ok) return { ok: false, note: `run rejected: ${admitted.message}` }
    await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Running the committed workflow ({0}).', param))
    // Register the in-flight run so sweepInterrupted never mistakes THIS step
    // for a crash zombie; the entry dies with the process (by design).
    this.liveRuns.set(this.key(roomId, filmId), admitted.promptId)
    try {
      const terminal = await this.awaitTerminal(admitted.promptId)
      if (terminal.outcome === 'success') return { ok: true, note: 'run complete' }
      return { ok: false, note: `run ${terminal.outcome}` }
    } finally {
      this.liveRuns.delete(this.key(roomId, filmId))
    }
  }

  /**
   * The prompt ids of the HEAD graph's Cache nodes that ALREADY hold cards (the
   * Frames cache and the Clips cache). Feeds {@link residualGraph}: a populated
   * cache is a replay source, so its upstream generators can be dropped.
   * @param roomId - the room whose cache cards are read.
   * @param graph - the committed HEAD graph.
   * @returns the set of card-holding Cache node ids (empty when none).
   */
  private cachedCacheNodeIds(roomId: string, graph: WorkflowGraph): Set<string> {
    const ids = new Set<string>()
    const frameNode = findCacheNode(graph, 'Storyboard')
    if (frameNode !== undefined && this.deps.store.getCacheCards(roomId, frameNode).length > 0) ids.add(frameNode)
    const clipNode = findCacheNode(graph, 'VideoGenerator')
    if (clipNode !== undefined && this.deps.store.getCacheCards(roomId, clipNode).length > 0) ids.add(clipNode)
    return ids
  }

  /**
   * Run a `regen` step (df19 per-item regeneration): regenerate ONE storyboard
   * frame or ONE clip via a one-shot sub-graph, then swap its cache card in
   * place so every other item stays byte-identical. The step param is the JSON
   * `{target,index,instruction}` the `revise` intent produced.
   */
  private async runRegenStep(roomId: string, filmId: string, param: string): Promise<{ ok: boolean; note: string }> {
    const request = parseRegenParam(param)
    if (request === null) return { ok: false, note: 'malformed regen parameter' }
    const head = this.deps.store.getHead(roomId)
    if (head === null) return { ok: false, note: 'no committed HEAD to regenerate from' }
    if (request.target === 'clip') return this.regenerateClip(roomId, filmId, head.graph, request)
    return this.regenerateFrame(roomId, filmId, head.graph, request)
  }

  /** Regenerate ONE storyboard frame and swap its Frames-cache card in place. */
  private async regenerateFrame(roomId: string, filmId: string, graph: WorkflowGraph, request: RegenRequest): Promise<{ ok: boolean; note: string }> {
    const locale = this.roomLocale(roomId)
    const cacheNode = findCacheNode(graph, 'Storyboard')
    if (cacheNode === undefined) return { ok: false, note: 'no frame cache node in HEAD' }
    const position = request.index - 1
    const card = this.deps.store.getCacheCards(roomId, cacheNode)[position]
    if (card === undefined) return { ok: false, note: `no storyboard frame at position ${request.index}` }
    const shotText = mergeInstruction(cardShotText(card), request.instruction)
    const prompt = buildFrameRegenGraph({ text: shotText, widgets: copyImageWidgets(graph) })
    const admitted = await this.deps.admitRun(prompt, roomId, filmId)
    if (!admitted.ok) return { ok: false, note: `frame regen rejected: ${admitted.message}` }
    await this.deps.notifier.postText(roomId, t(locale, 'Regenerating storyboard frame {0}…', request.index))
    const terminal = await this.awaitTerminal(admitted.promptId)
    if (terminal.outcome !== 'success') return { ok: false, note: `frame regen ${terminal.outcome}` }
    const uri = contentRefUri(terminal.contentRef)
    if (uri === undefined) return { ok: false, note: 'frame regen produced no persisted artifact' }
    const swapped = swapCacheCard(this.deps.store, roomId, cacheNode, position, card.sourceName, framePieces(shotText, uri, position))
    if (swapped === null) return { ok: false, note: 'frame card swap failed' }
    return { ok: true, note: `frame ${request.index} regenerated` }
  }

  /**
   * Regenerate ONE clip (conditioned on its UNCHANGED storyboard frame) and swap
   * its Clips-cache card, then re-cut the montage so the reel carries the new
   * clip and every other clip stays byte-identical.
   */
  private async regenerateClip(roomId: string, filmId: string, graph: WorkflowGraph, request: RegenRequest): Promise<{ ok: boolean; note: string }> {
    const locale = this.roomLocale(roomId)
    const clipNode = findCacheNode(graph, 'VideoGenerator')
    if (clipNode === undefined) return { ok: false, note: 'no clip cache node in HEAD' }
    const frameNode = findCacheNode(graph, 'Storyboard')
    if (frameNode === undefined) return { ok: false, note: 'no frame cache node in HEAD' }
    const position = request.index - 1
    const clipCard = this.deps.store.getCacheCards(roomId, clipNode)[position]
    if (clipCard === undefined) return { ok: false, note: `no clip at position ${request.index}` }
    const frameCard = this.deps.store.getCacheCards(roomId, frameNode)[position]
    if (frameCard === undefined) return { ok: false, note: `no storyboard frame at position ${request.index}` }
    const imageRef = cardImageRef(frameCard)
    if (imageRef === '') return { ok: false, note: `frame ${request.index} has no image to condition on` }
    const shotText = mergeInstruction(cardShotText(frameCard), request.instruction)
    const prompt = buildClipRegenGraph({ text: shotText, imageRef, widgets: copyVideoWidgets(graph) })
    const admitted = await this.deps.admitRun(prompt, roomId, filmId)
    if (!admitted.ok) return { ok: false, note: `clip regen rejected: ${admitted.message}` }
    await this.deps.notifier.postText(roomId, t(locale, 'Regenerating clip {0}…', request.index))
    const terminal = await this.awaitTerminal(admitted.promptId)
    if (terminal.outcome !== 'success') return { ok: false, note: `clip regen ${terminal.outcome}` }
    const uri = contentRefUri(terminal.contentRef)
    if (uri === undefined) return { ok: false, note: 'clip regen produced no persisted artifact' }
    const swapped = swapCacheCard(this.deps.store, roomId, clipNode, position, clipCard.sourceName, clipPieces(uri))
    if (swapped === null) return { ok: false, note: 'clip card swap failed' }
    // Re-cut the reel: a source Cache (no inbound link) replays every clip card
    // once → MediaConcat → SaveOutput, so only the swapped clip differs.
    const montage = buildMontageRefreshGraph({ cacheNodeId: clipNode })
    const montageAdmit = await this.deps.admitRun(montage, roomId, filmId)
    if (!montageAdmit.ok) return { ok: false, note: `montage refresh rejected: ${montageAdmit.message}` }
    await this.deps.notifier.postText(roomId, t(locale, 'Re-cutting the montage…'))
    const montageTerminal = await this.awaitTerminal(montageAdmit.promptId)
    if (montageTerminal.outcome !== 'success') return { ok: false, note: `montage refresh ${montageTerminal.outcome}` }
    return { ok: true, note: `clip ${request.index} regenerated` }
  }

  /** Run a `verify` step: HEAD exists and (if a run was attempted) it succeeded. */
  private runVerifyStep(roomId: string, param: string): { ok: boolean; note: string } {
    const head = this.deps.store.getHead(roomId)
    if (head === null) return { ok: false, note: `verify failed (${param}): no committed HEAD` }
    return { ok: true, note: `verified (${param}) at rev ${head.rev}` }
  }

  /** Open the `awaiting-answer` gate for an `ask` step (any member may answer). */
  private async openAskGate(roomId: string, filmId: string, record: PlanRecord, question: string): Promise<void> {
    record.gateState = 'awaiting-answer'
    record.gateExpiresAt = Date.now() + GATE_TTL_MS
    record.state = 'suspended'
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    this.deps.memory.openQuestion(roomId, question)
    await this.deps.notifier.postText(roomId, question)
  }

  /** Finalize a fully-executed plan: mark done, report, and clear the record. */
  private async finalize(roomId: string, filmId: string, record: PlanRecord): Promise<void> {
    record.state = 'done'
    record.gateState = null
    record.gateExpiresAt = 0
    record.updatedAt = Date.now()
    this.deps.memory.writePlan(roomId, filmId, record)
    this.deps.memory.appendConclusion(roomId, `Plan "${record.goal}" completed (${record.steps.length} step(s)).`)
    await this.deps.notifier.postText(roomId, t(this.roomLocale(roomId), 'Plan complete — "{0}".', record.goal))
    this.deps.memory.clearPlan(roomId, filmId)
  }

  /** Await a run's terminal frame, resolving `timeout` after the run-step TTL. */
  private awaitTerminal(promptId: string): Promise<RunTerminal> {
    return new Promise<RunTerminal>((resolve) => {
      const timer = setTimeout(() => {
        this.runWaits.delete(promptId)
        resolve({ outcome: 'timeout' })
      }, RUN_STEP_TIMEOUT_MS)
      this.runWaits.set(promptId, { resolve, timer })
    })
  }
}
