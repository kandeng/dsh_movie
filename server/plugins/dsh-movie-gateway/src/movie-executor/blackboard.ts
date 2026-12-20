/**
 * The per-film BLACKBOARD: a read-mostly, hierarchical shared-memory snapshot.
 *
 * GUARDRAIL (do not violate): the blackboard is NOT a canonical multi-writer
 * blackboard. It has ONE writer per `(roomId, filmId)` — the room's controller
 * dispatch inside {@link MovieAgent} — and every section is a PROJECTION of the
 * component that owns the underlying fact, EXCEPT `lifecycle`, which the
 * blackboard OWNS and appends to. The rule is "projected OR owned, never both":
 *   - `intent`      <- the belief card (`goal` / `schemaId` / `status`)
 *   - `preferences` <- `commitAnswers(card, schema)` (one value per question)
 *   - `uncertainties` <- `axisUncertainty(question, card)`, descending
 *   - `story`       <- the card's story free text / outline pick / constraints
 *   - `assets`      <- the film's artifact index (`WorkspaceMemory.getArtifacts`)
 *   - `plan`        <- the film's plan record (`WorkspaceMemory.readPlan`)
 *   - `progress`    <- a tally of the plan record's step statuses
 *   - `lifecycle`   <- OWNED here, append-only (created / stopped / resumed)
 *
 * `assembleBlackboard` (pure) and `BlackboardStore.write` (atomic) are the ONLY
 * write entry points. Do NOT add a second writer, and do NOT cache an owned fact
 * here that another component already owns — a projection can always be
 * recomputed from its owner, so the blackboard can never drift out of sync.
 *
 * Persistence mirrors `clarify/store.ts`: one `blackboard.json` sidecar inside
 * the film's directory (`<root>/room-<id>/memory/films/<filmId>/blackboard.json`),
 * written temp-then-rename, read degrade-safe (a corrupt snapshot costs the
 * projection, never a crash — it is rebuilt from the owners on the next turn).
 *
 * @module dsh-movie-gateway/movie-executor/blackboard
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { sanitizeRoom } from '../workspace-store.ts'
import { axisUncertainty, commitAnswers } from './clarify/belief.ts'
import type { BeliefCard, CardStatus } from './clarify/belief.ts'
import type { FamilySchema } from './clarify/family-schema.ts'
import { sanitizeFilm } from './film-store.ts'
import type {
  ArtifactRef,
  PlanGateState,
  PlanMode,
  PlanRecord,
  PlanStepKind,
  PlanStepStatus,
} from './workspace-memory.ts'

/** Maximum artifact refs projected into `assets` (newest kept). */
const ASSET_CAP = 32
/** Maximum lifecycle entries retained (append-only ring; newest kept). */
const LIFECYCLE_CAP = 32

/** The film's intent projection: what it is about and where it stands. */
export interface BlackboardIntent {
  /** The user's original goal utterance (card-owned). */
  goal: string
  /** The family schema id the card instantiates (card-owned). */
  family: string
  /** The card lifecycle status (card-owned; includes `'stopped'`). */
  status: CardStatus
}

/** One committed preference projected from `commitAnswers`. */
export interface BlackboardPreference {
  /** The schema question id. */
  questionId: string
  /** The committed value (argmax / free text / default). */
  value: string
  /** `user` = answered explicitly; `agent` = assumed by default/argmax. */
  route: 'user' | 'agent'
}

/** One axis's residual uncertainty, projected from `axisUncertainty`. */
export interface BlackboardUncertainty {
  /** The schema question id. */
  questionId: string
  /** The axis uncertainty in [0,1] (0 = resolved). */
  score: number
  /** Whether this axis is the card's currently pending ask. */
  pendingAsk: boolean
}

/** The story axis projection (verbatim text + outline pick + constraints). */
export interface BlackboardStory {
  /** The story free text (card-owned). */
  text: string
  /** The drafted outline candidates (card-owned). */
  outlineCandidates: string[]
  /** The user's outline pick (-1 = none yet; card-owned). */
  outlineChoice: number
  /** The open constraint list (card-owned). */
  constraints: string[]
}

/** One plan step projected lean (kind/param/status only; notes stay on the record). */
export interface BlackboardPlanStep {
  /** What the step does. */
  kind: PlanStepKind
  /** The step parameter. */
  param: string
  /** The live todo status. */
  status: PlanStepStatus
}

/** The plan projection: the live todo state machine's public face. */
export interface BlackboardPlan {
  /** The plan revision (record-owned). */
  rev: number
  /** The chosen execution mode, or null until approved/defaulted. */
  mode: PlanMode | null
  /** The suspend point the record waits on, or null when running freely. */
  gateState: PlanGateState
  /** The index of the next step to run (record-owned). */
  stepIndex: number
  /** The ordered steps, projected lean. */
  steps: BlackboardPlanStep[]
}

/** A tally of the plan's step statuses (projected from the record). */
export interface BlackboardProgress {
  /** Steps completed. */
  done: number
  /** Steps currently running. */
  running: number
  /** Steps that failed. */
  failed: number
  /** Steps not yet started. */
  pending: number
}

/** The lifecycle event kinds the blackboard OWNS (append-only). */
export type LifecycleKind = 'created' | 'stopped' | 'resumed'

/** One owned lifecycle marker (the only non-projected blackboard fact). */
export interface BlackboardLifecycleEntry {
  /** Epoch millis when the marker was appended. */
  at: number
  /** What happened to the film. */
  kind: LifecycleKind
  /** The mxid (or `'system'`) that caused it. */
  by: string
  /** A short human note (e.g. the prior status remembered on `'stopped'`). */
  note: string
}

/**
 * The per-film blackboard snapshot. Every field except `lifecycle` is a
 * projection recomputed from its owner on each {@link assembleBlackboard};
 * `lifecycle` is carried forward verbatim (append-only) from the prior snapshot.
 */
export interface Blackboard {
  /** Monotonic snapshot revision (bumped on every assembly). */
  rev: number
  /** Epoch millis of this assembly. */
  updatedAt: number
  /** The intent projection, or null when the film has no card yet. */
  intent: BlackboardIntent | null
  /** The committed preferences (card + schema projection). */
  preferences: BlackboardPreference[]
  /** The unresolved uncertainties, descending by score. */
  uncertainties: BlackboardUncertainty[]
  /** The story projection, or null when the film has no card yet. */
  story: BlackboardStory | null
  /** The indexed artifacts (newest last, capped). */
  assets: ArtifactRef[]
  /** The plan projection, or null when the film has no plan. */
  plan: BlackboardPlan | null
  /** The plan step-status tally. */
  progress: BlackboardProgress
  /** The OWNED, append-only lifecycle markers (newest last, capped). */
  lifecycle: BlackboardLifecycleEntry[]
}

/**
 * The projection inputs for one assembly. The caller (the single writer) gathers
 * these from the owners; {@link assembleBlackboard} itself performs no I/O, so it
 * is pure and offline-testable.
 */
export interface BlackboardSources {
  /** The film's belief card, or null when it has none yet. */
  card: BeliefCard | null
  /** The card's family schema (needed for commit/uncertainty), or null. */
  schema: FamilySchema | null
  /** The film's plan record, or null when it has none. */
  plan: PlanRecord | null
  /** The film's artifact index (already read from memory). */
  assets: ArtifactRef[]
  /** The prior snapshot, or null; ONLY its `lifecycle` is carried forward. */
  prior: Blackboard | null
  /** Epoch millis stamped as this snapshot's `updatedAt`. */
  now: number
}

/** Tally a plan record's step statuses (zeros when there is no plan). */
function projectProgress(plan: PlanRecord | null): BlackboardProgress {
  const progress: BlackboardProgress = { done: 0, running: 0, failed: 0, pending: 0 }
  if (plan === null) return progress
  for (const step of plan.steps) {
    if (step.status === 'done') progress.done += 1
    else if (step.status === 'running') progress.running += 1
    else if (step.status === 'failed') progress.failed += 1
    else if (step.status === 'pending') progress.pending += 1
  }
  return progress
}

/**
 * Assemble one blackboard snapshot by projecting the owners. PURE: it reads no
 * files and mutates nothing. `lifecycle` is carried forward verbatim from
 * `prior` (append-only — assembly never invents or drops a marker); use
 * {@link appendLifecycle} to record a created/stopped/resumed event.
 * @param sources - the projection inputs gathered from the owners.
 * @returns the assembled snapshot (rev bumped from `prior`).
 */
export function assembleBlackboard(sources: BlackboardSources): Blackboard {
  const { card, schema, plan, assets, prior, now } = sources

  const intent: BlackboardIntent | null = card === null
    ? null
    : { goal: card.goal, family: card.schemaId, status: card.status }

  const story: BlackboardStory | null = card === null
    ? null
    : {
      text: (card.freeText['story'] ?? '').trim(),
      outlineCandidates: [...card.outlineCandidates],
      outlineChoice: card.outlineChoice,
      constraints: [...card.constraints],
    }

  let preferences: BlackboardPreference[] = []
  let uncertainties: BlackboardUncertainty[] = []
  if (card !== null && schema !== null) {
    // Preferences: the collapsed commit form, dropping unfilled (empty) axes.
    preferences = commitAnswers(card, schema).answers
      .filter((answer): boolean => answer.value !== '')
      .map((answer): BlackboardPreference => ({ questionId: answer.questionId, value: answer.value, route: answer.route }))
    // Uncertainties: every still-open axis (or the pending ask), worst first.
    uncertainties = schema.questions
      .map((question): BlackboardUncertainty => ({
        questionId: question.id,
        score: axisUncertainty(question, card),
        pendingAsk: card.pendingAsk === question.id,
      }))
      .filter((entry): boolean => entry.score > 0 || entry.pendingAsk)
      .sort((a, b): number => b.score - a.score)
  }

  const blackboardPlan: BlackboardPlan | null = plan === null
    ? null
    : {
      rev: plan.rev,
      mode: plan.mode,
      gateState: plan.gateState,
      stepIndex: plan.stepIndex,
      steps: plan.steps.map((step): BlackboardPlanStep => ({ kind: step.kind, param: step.param, status: step.status })),
    }

  return {
    rev: (prior?.rev ?? 0) + 1,
    updatedAt: now,
    intent,
    preferences,
    uncertainties,
    story,
    assets: assets.slice(-ASSET_CAP),
    plan: blackboardPlan,
    progress: projectProgress(plan),
    // OWNED section: carried forward verbatim (append-only).
    lifecycle: prior?.lifecycle ?? [],
  }
}

/**
 * Append one OWNED lifecycle marker to a snapshot (pure, immutable). This is the
 * only way `lifecycle` grows: the single writer calls it when a film is created,
 * `/stop`-parked, or `/resume`-restored, then persists via the store's `write`.
 * @param blackboard - the snapshot to extend (typically from {@link assembleBlackboard}).
 * @param entry - the marker sans timestamp.
 * @param now - epoch millis stamped as the marker's `at`.
 * @returns a new snapshot with the marker appended (bounded to {@link LIFECYCLE_CAP}).
 */
export function appendLifecycle(
  blackboard: Blackboard,
  entry: Omit<BlackboardLifecycleEntry, 'at'>,
  now: number,
): Blackboard {
  const lifecycle = [...blackboard.lifecycle, { ...entry, at: now }].slice(-LIFECYCLE_CAP)
  return { ...blackboard, lifecycle }
}

/** The per-film blackboard persistence surface (the single writer's file handle). */
export interface BlackboardStore {
  /** Read one film's snapshot, or null when absent/corrupt. */
  read(roomId: string, filmId: string): Blackboard | null
  /** Persist one film's snapshot atomically (temp + rename). */
  write(roomId: string, filmId: string, blackboard: Blackboard): void
  /** The absolute file path backing one film's snapshot (diagnostics/tests). */
  path(roomId: string, filmId: string): string
}

/**
 * Create a file-backed blackboard store rooted at the SAME workspace root the
 * memory manager, clarify store and film index use, so a snapshot lands in
 * `<root>/room-<id>/memory/films/<filmId>/blackboard.json` beside its owners.
 * @param root - absolute workspace root directory (one sub-directory per room).
 * @returns the {@link BlackboardStore}.
 */
export function createBlackboardStore(root: string): BlackboardStore {
  function filePath(roomId: string, filmId: string): string {
    return join(root, sanitizeRoom(roomId), 'memory', 'films', sanitizeFilm(filmId), 'blackboard.json')
  }

  function read(roomId: string, filmId: string): Blackboard | null {
    try {
      const file = filePath(roomId, filmId)
      if (!existsSync(file)) return null
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Blackboard
      // A snapshot without an owned lifecycle array is not trustworthy; rebuild.
      if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.lifecycle)) return null
      return parsed
    } catch {
      // Corrupt snapshot: the next assembly rebuilds it from the owners.
      return null
    }
  }

  function write(roomId: string, filmId: string, blackboard: Blackboard): void {
    try {
      const file = filePath(roomId, filmId)
      mkdirSync(join(file, '..'), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(blackboard), 'utf8')
      renameSync(tmp, file)
    } catch {
      // Degrade-safe: an unwritable snapshot costs the projection, never a crash.
    }
  }

  return { read, write, path: filePath }
}
