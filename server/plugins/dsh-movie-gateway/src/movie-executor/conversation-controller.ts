/**
 * The shared conversation seams for the unified per-room
 * {@link import('./movie-agent.ts').MovieAgent} hierarchical state machine.
 *
 * This module used to house the standalone `ConversationController` ECA
 * orchestrator (Phase-9 D1/D2/D7/D10). That class — together with the
 * belief-card `ClarifyController` and the director/D7 room-message fallbacks —
 * was folded into the single `MovieAgent` HSM and deleted. What remains here
 * are the *stable, reusable* pieces that both the agent and the gateway still
 * depend on:
 *  - the event / graph vocabulary ({@link ControllerEvent}, {@link GraphEvent},
 *    {@link graphEventFromExec});
 *  - the classifier seam types ({@link TurnKind}, {@link TurnClassification},
 *    {@link ClassifyContext});
 *  - the narrow effect interfaces the real services satisfy structurally
 *    ({@link ControllerNotifier}, {@link ControllerExecutor},
 *    {@link ControllerCommitter}, {@link ControllerLogger});
 *  - the shared heartbeat constant ({@link HEARTBEAT_MS}) and the no-fit menu
 *    composer ({@link menuQuestion}).
 *
 * @module dsh-movie-gateway/movie-executor/conversation-controller
 */

import type { ExecMessage, MatrixUserId, WorkflowGraph } from '@dsh-movie/protocol'
import type { PlanBlueprint } from './plan-executor.ts'
import { t } from './bot-i18n.ts'
import type { ActPolicy, DialogueState, PlanGateState } from './workspace-memory.ts'
import { TEMPLATES, type Template } from './template.ts'

/** Post a "still working" heartbeat once a run has been quiet this long (D7). */
export const HEARTBEAT_MS = 90_000

/* -------------------------------------------------------------------------- */
/* Events (D1: message | timer | graph).                                       */
/* -------------------------------------------------------------------------- */

/**
 * A graph (node/run) lifecycle event, distilled from an {@link ExecMessage} by
 * {@link graphEventFromExec}. `node-complete`/`node-error` carry the prompt-graph
 * node id; the gateway resolves the workflow-node `title` from HEAD so a declared
 * checkpoint can be matched (the raw exec frame carries only the id, never the
 * title).
 */
export type GraphEvent =
  | { type: 'node-complete'; nodeId: string; title?: string; classType?: string; output?: Record<string, unknown> }
  | { type: 'node-error'; nodeId: string; classType?: string; message: string }
  | { type: 'progress'; nodeId: string }
  | { type: 'run-success' }
  | { type: 'run-error'; message: string }

/**
 * One agent turn: an inbound message, a timer sweep, or a graph event.
 *
 * Film addressing: a `message` binds to the room's ACTIVE film (the agent
 * resolves it, and may park+mint a fresh one for a new goal), and a `timer` fans
 * out over every live film, so neither carries a `filmId`. A `graph` event DOES
 * carry one: a run belongs to the exact film that committed it, so the gateway's
 * live-run registry resolves the `filmId` when it routes the terminal frame.
 */
export type ControllerEvent =
  | { kind: 'message'; roomId: string; senderId: MatrixUserId; body: string; utterance: string; quote?: { eventId: string; senderName: string; body: string; mxc?: string } | undefined }
  | { kind: 'timer'; roomId: string }
  | { kind: 'graph'; roomId: string; filmId: string; event: GraphEvent }

/* -------------------------------------------------------------------------- */
/* Classification seam (the LLM only classifies + extracts slots).             */
/* -------------------------------------------------------------------------- */

/**
 * The message classes the classifier may return. `chatter` -> SILENT,
 * `question` -> ANSWER, `intent` -> select/capture, `answer` -> fill the open
 * slot, `approve`/`reject` -> resolve a pending checkpoint or host gate.
 */
export type TurnKind = 'chatter' | 'question' | 'intent' | 'answer' | 'approve' | 'reject'

/** The classifier's structured verdict for one utterance. */
export interface TurnClassification {
  /** The message class. */
  kind: TurnKind
  /** The distilled intent (for `intent`), used to select a template. */
  intent?: string
  /** Slot values extracted from the message (slot name -> value). */
  slotValues?: Record<string, unknown>
  /** A direct reply (for `question`). */
  reply?: string
}

/** The dialogue context handed to the classifier so it can extract slots. */
export interface ClassifyContext {
  /** The current dialogue state. */
  dialogue: DialogueState
  /** The selected template id (`''` when none). */
  templateId: string
  /** The bounded memory blob (`WorkspaceMemory.assemble`). */
  memoryContext: string
  /** Whether a host plan gate (mode/step) is awaiting a decision. */
  gateActive: boolean
  /** Whether a checkpoint review is awaiting the user's approval. */
  awaitingReview: boolean
  /**
   * The room's bot locale (Phase-10 step 1, client `Locale` id). When set, the
   * classifier must write any free `reply` in THAT language regardless of the
   * language the message itself is written in.
   */
  locale?: string
}

/* -------------------------------------------------------------------------- */
/* Pure helpers.                                                               */
/* -------------------------------------------------------------------------- */

/** The no-fit menu question: a numbered list of what the agent can make (D4). */
export function menuQuestion(catalog: readonly Template[] = TEMPLATES, locale = 'en'): string {
  const lines = catalog.map((template, index): string => `${index + 1}. ${t(locale, template.displayName)} — ${t(locale, template.description)}`)
  return [t(locale, 'Here is what I can make for you:'), ...lines, t(locale, 'Which would you like?')].join('\n')
}

/**
 * Distill one {@link ExecMessage} into a {@link GraphEvent} (or null when the
 * frame carries no agent-relevant lifecycle signal). The gateway's
 * `broadcastExec` fan-out calls this per frame and, for `node-complete`, resolves
 * the workflow-node `title` from HEAD before injecting the graph turn.
 * @param message - the exec lifecycle frame.
 * @returns the graph event, or null.
 */
export function graphEventFromExec(message: ExecMessage): GraphEvent | null {
  switch (message.type) {
    case 'executed':
      return { type: 'node-complete', nodeId: message.data.node, output: message.data.output }
    case 'progress':
      return { type: 'progress', nodeId: message.data.node }
    case 'execution_success':
      return { type: 'run-success' }
    case 'execution_error':
      return { type: 'node-error', nodeId: message.data.node_id, classType: message.data.node_type, message: message.data.exception_message }
    case 'execution_interrupted':
      return { type: 'run-error', message: 'the run was interrupted' }
    default:
      return null
  }
}

/* -------------------------------------------------------------------------- */
/* Effect seams (narrow interfaces the real services satisfy structurally).    */
/* -------------------------------------------------------------------------- */

/** The room-facing narration seam (`RoomNotifier` satisfies this). */
export interface ControllerNotifier {
  /** Post a plain narration line into the room. */
  postText(roomId: string, body: string): Promise<void>
}

/**
 * The plan-executor seam ({@link import('./plan-executor.ts').PlanExecutor} satisfies this).
 * Every method is FILM-scoped: a plan record lives in one film's directory, so
 * `(roomId, filmId)` addresses it. `pause`/`unpause` back the host `/stop` and
 * `/resume` commands (suspend the live plan without cancelling it).
 */
export interface ControllerExecutor {
  /** The gate a film's live plan is suspended on (or null). */
  pendingGate(roomId: string, filmId: string): PlanGateState
  /** Persist + start a film's plan under a policy (its OWN queue; D10). */
  startPlan(roomId: string, filmId: string, author: MatrixUserId, blueprint: PlanBlueprint, policy: ActPolicy): Promise<void>
  /** Record a member's answer to a film's `ask` step and resume. */
  answerQuestion(roomId: string, filmId: string, senderId: MatrixUserId, body: string): Promise<void>
  /** Handle a host approve/veto gate decision on a film's plan. */
  onGateDecision(roomId: string, filmId: string, senderId: MatrixUserId, decision: { action: 'approve'; choice?: 'auto' | 'step'; restAuto?: boolean; reuse?: boolean } | { action: 'veto' }): Promise<void>
  /** Cancel a film's live plan (a new act intent supersedes a pending gate). */
  supersede(roomId: string, filmId: string, reason: string): void
  /** Lazily expire a zombie gate on a film's plan. */
  sweepExpired(roomId: string, filmId: string): void
  /** Park a crash-interrupted (`active` + `running`, no live job) plan as resumable + notify. */
  sweepInterrupted(roomId: string, filmId: string): void
  /** Suspend a film's live plan for `/stop` (keep steps + stepIndex for resume). */
  pause(roomId: string, filmId: string): void
  /** Resume a film's `/stop`-suspended plan (re-open its gate or continue). */
  unpause(roomId: string, filmId: string): void
  /** Whether a film's plan is parked in `failed` (resumable from its failed step). */
  hasFailedPlan(roomId: string, filmId: string): boolean
  /** Retry a film's `failed` plan from exactly the step that failed. */
  retryFailed(roomId: string, filmId: string): Promise<void>
  /**
   * df19 per-item regeneration probe: whether the room's committed HEAD carries a
   * Frames/Clips cache with an item at the 1-based `index` for `target`, so a
   * `revise` intent can regenerate ONE item in place. Optional — an executor
   * without it (or a room with no cache cards) simply declines, and the agent
   * falls back to the normal belief/park-mint path.
   */
  canRegenerate?(roomId: string, target: 'frame' | 'clip', index: number): boolean
  /**
   * df20 quote-anchor probe: resolve a quoted media message's Matrix `event_id`
   * back to the produced frame/clip it shows (its 1-based render `index`,
   * `kind`, and best-effort `filmId`), so a discussion can be anchored to the
   * exact item the user quoted. Optional — an executor without it (or an unknown
   * event id) returns null and the agent treats the turn as unanchored.
   */
  resolveFrameByEventId?(roomId: string, eventId: string): { index: number; kind: 'frame' | 'clip'; nodeId: string; filmId?: string | undefined } | null
}

/** The graph-commit seam (the gateway wraps `putGraph` + `broadcastWatch`). */
export interface ControllerCommitter {
  /** Commit a built graph to the room HEAD; returns whether it committed. */
  commitGraph(roomId: string, author: MatrixUserId, graph: WorkflowGraph, message: string): Promise<{ committed: boolean; rev: number | undefined }>
}

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface ControllerLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}
