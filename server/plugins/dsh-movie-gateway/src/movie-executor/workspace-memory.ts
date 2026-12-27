/**
 * The host-authoritative, file-backed per-room SESSION MEMORY manager (slice 2).
 *
 * Lives beside {@link createWorkspaceStore}: for each room it owns a `memory/`
 * sidecar inside the SAME `room-<id>` directory (so memory and graph share one
 * workspace root and one `sanitizeRoom` naming). Where the workspace store is
 * the authority for GRAPH STRUCTURE and Matrix is the authority for RAW CHAT,
 * this store is the curated narrative/decision layer that the conversational
 * director reads to ground its silent/answer/ask/act routing and writes to
 * remember what happened.
 *
 * Files under `<root>/room-<id>/memory/`:
 *  - `log.jsonl`          - append-only write-ahead of inbound/outbound/exec events.
 *  - `state.json`         - the structured, living project state.
 *  - `summary.json`       - compressed key points (+ the log count they cover).
 *  - `conclusions.json`   - internal stage conclusions (remembered, not narrated).
 *  - `artifact-index.json`- manifest binding artifacts to stage/intent/rev/ref.
 *  - `questions.json`     - open questions awaiting the user's answer.
 *  - `plan.json`          - the director's live plan + todo record (plan/todo layer).
 *  - `dialogue.json`      - the conversation controller's dialogue state (Phase 9).
 *
 * Writes are crash-tolerant (write-temp-then-rename, mirroring workspace-store).
 * Every read degrades to a safe default rather than throwing, so a filesystem
 * hiccup never takes the gateway down.
 *
 * @module dsh-movie-gateway/movie-executor/workspace-memory
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sanitizeRoom } from '../workspace-store.ts'
import { sanitizeFilm } from './film-store.ts'

/** The kind of one write-ahead log entry. */
export type MemoryLogKind = 'inbound' | 'outbound' | 'exec'

/** A draft log entry the caller supplies (`at` is stamped on append). */
export interface MemoryLogDraft {
  /** inbound = human message; outbound = bot reply; exec = run terminal/stage. */
  kind: MemoryLogKind
  /** The message body (inbound/outbound) or a short exec description. */
  text: string
  /** Sender id (inbound) or `'bot'` (outbound); omitted for exec. */
  by?: string
  /** Exec-only tag (e.g. the terminal frame type or stage name). */
  tag?: string
}

/** A stored write-ahead log entry. */
export interface MemoryLogEntry extends MemoryLogDraft {
  /** Epoch millis when the entry was appended. */
  at: number
}

/** How the room wants the director to gate plan execution (G5 policy). */
export type ActPolicy = 'ask' | 'auto' | 'step'

/** The structured, living project state the director reasons over. */
export interface ProjectState {
  /** The story/logline the user is building. */
  story: string
  /** The requested visual style. */
  style: string
  /** Desired shot count (0 = unknown). */
  shotCount: number
  /** Pipeline stages already completed (e.g. `'script'`, `'storyboard'`). */
  stagesDone: string[]
  /** The workflow graph revision this state was last reconciled against. */
  graphRev: number
  /** Named entities to keep consistent (characters, places, props). */
  entities: string[]
  /**
   * Plan-execution gate policy: `'ask'` (default, absent) posts the checklist +
   * mode question per plan; `'auto'` executes immediately; `'step'` executes with
   * per-step host approval. Read with a per-path default by the plan executor /
   * controller; no chat command sets it any more.
   */
  actPolicy?: ActPolicy
  /**
   * The room's bot conversation language (Phase-10 step 1): a client `Locale`
   * id published over Leg C `room/locale.put` (e.g. `'zh-TW'`). Absent =
   * English. The conversation controller renders every posted line into it
   * via a prompt directive; it is a room preference, not dialogue state.
   */
  locale?: string
}

/** The kind of one planned step in the plan/todo layer. */
export type PlanStepKind = 'edit' | 'commit' | 'run' | 'regen' | 'verify' | 'ask' | 'report'

/** The live todo status of one plan step. */
export type PlanStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

/** One planned step; `status` is the live todo state over the plan content. */
export interface PlanStep {
  /** What the step does (see the plan/todo layer design). */
  kind: PlanStepKind
  /**
   * Step parameter: edit intent / commit message / verify expectation /
   * ask question / report text. Unused by `run`.
   */
  param: string
  /** Live todo status. */
  status: PlanStepStatus
  /** Short outcome note (failure reason, verify result). */
  note?: string
}

/** Execution mode: run every step, or suspend for host approval per step. */
export type PlanMode = 'auto' | 'step'

/** The suspend point a plan record is currently waiting on, if any. */
export type PlanGateState = 'awaiting-mode' | 'awaiting-step' | 'awaiting-answer' | 'awaiting-reuse' | null

/** The whole-plan lifecycle state of one plan record. */
export type PlanState = 'active' | 'suspended' | 'done' | 'failed' | 'cancelled' | 'expired'

/**
 * The persisted plan + todo record (`plan.json`): the plan CONTENT (goal +
 * steps) plus the live todo STATE MACHINE (per-step status, gate, mode) so a
 * gateway restart resumes exactly where the executor stopped.
 */
export interface PlanRecord {
  /** Monotonic per-room plan revision; a superseding plan bumps it. */
  rev: number
  /** The goal the plan achieves, in one line. */
  goal: string
  /** The mxid that initiated the plan (edit-step commit attribution; restart-safe). */
  author: string
  /** Ordered steps (<= 8 by validator). */
  steps: PlanStep[]
  /** Chosen execution mode; null until the host approves/policy defaults it. */
  mode: PlanMode | null
  /** The suspend point the record waits on (null when running freely). */
  gateState: PlanGateState
  /** Wall-clock expiry (epoch millis) of the open gate; 0 when none. */
  gateExpiresAt: number
  /** Index of the next step to run (or the step awaiting approval). */
  stepIndex: number
  /** Whole-plan lifecycle state. */
  state: PlanState
  /**
   * Interrupted-run resume (reuse checkpoint): when a `failed`/interrupted `run`
   * step is revived while the room caches already hold frames/clips, the host is
   * asked whether to REUSE them (`true` → the re-admitted run skips cached
   * stages/items) or REGENERATE everything (`false`). Absent = not decided yet
   * (a fresh plan never carries it), read as `false` by the run-admit seam.
   */
  reuseCache?: boolean | undefined
  /** Epoch millis when the record was created. */
  createdAt: number
  /** Epoch millis of the last status transition. */
  updatedAt: number
}

/**
 * The conversation-controller dialogue phase (Phase 9 D1). One half of the room's
 * coupled configuration (the other half is the {@link PlanRecord} + graph HEAD).
 *  - `idle`: no template selected yet;
 *  - `selecting`: an intent was seen, a template is being chosen;
 *  - `capturing`: a template is chosen, required slots are being filled;
 *  - `running`: the plan is executing (heartbeats + graph events flow);
 *  - `review`: a checkpoint awaits the user's approval;
 *  - `done`: the final work was delivered.
 */
export type DialoguePhase = 'idle' | 'selecting' | 'capturing' | 'running' | 'review' | 'done'

/**
 * The persisted dialogue state (`dialogue.json`): the template-first
 * conversation's own bookkeeping, restart-safe so a gateway reboot resumes the
 * guidance exactly where it stopped. All fields are server-local (D8: no
 * `protocol/` edits).
 */
export interface DialogueState {
  /** The current dialogue phase. */
  phase: DialoguePhase
  /** The selected template id (`''` when none). */
  templateId: string
  /** The resolved slot valuation gathered so far (slot name -> value). */
  slotValuation: Record<string, unknown>
  /** Required slot names still missing (rendered into `assemble`). */
  missingSlots: string[]
  /** The last ASK question posted (`''` when none is open). */
  openQuestion: string
  /** The slot name the open question asks for (`''` when it is not a slot ask). */
  openQuestionSlot: string
  /** The checkpoint id awaiting review (`''` when none). */
  pendingCheckpoint: string
  /** Epoch millis of the last graph-progress event (heartbeat scheduling). */
  lastProgressAt: number
  /** Epoch millis of the last proactive nudge/heartbeat (idle-nudge throttle). */
  lastNudgeAt: number
  /** Epoch millis of the last dialogue-state transition. */
  updatedAt: number
}

/** The compressed summary + how much of the log it covers. */
export interface MemorySummary {
  /** Compressed key points to remember. */
  text: string
  /** Number of log entries folded into this summary. */
  upto: number
}

/** One indexed intermediate artifact (a manifest entry; bytes stay in artifacts/). */
export interface ArtifactRef {
  /** The producing stage/node (e.g. `'Storyboard'`). */
  stage: string
  /** The intent that produced it. */
  intent: string
  /** The graph revision in effect when it was produced. */
  rev: number
  /** The room-relative content ref (`artifacts/<file>`). */
  ref: string
  /** Epoch millis when indexed. */
  at: number
}

/** One open question awaiting the user's answer. */
export interface OpenQuestion {
  /** Stable id used to resolve it later. */
  id: string
  /** The question posted to the room. */
  question: string
  /** Epoch millis when asked. */
  at: number
}

/** The host-owned, file-backed per-room session memory. */
export interface WorkspaceMemory {
  /** Append one write-ahead log entry; returns it with `at` stamped. */
  append(roomId: string, draft: MemoryLogDraft): MemoryLogEntry
  /** Read the last `n` log entries (oldest first; empty when none). */
  readWindow(roomId: string, n: number): MemoryLogEntry[]
  /** Total number of log entries (cheap count for summarization triggers). */
  countEntries(roomId: string): number
  /** Read the project state (a zeroed default when absent). */
  getState(roomId: string): ProjectState
  /** Merge a partial update into the project state; returns the stored state. */
  putState(roomId: string, patch: Partial<ProjectState>): ProjectState
  /** Read the compressed summary (empty default when absent). */
  getSummary(roomId: string): MemorySummary
  /** Store a compressed summary covering the first `upto` log entries. */
  putSummary(roomId: string, text: string, upto: number): MemorySummary
  /** Append one internal stage conclusion (remembered, not narrated). */
  appendConclusion(roomId: string, text: string): void
  /** Read all stage conclusions, oldest first. */
  getConclusions(roomId: string): string[]
  /** Index one produced artifact into a FILM's manifest; returns the entry. */
  indexArtifact(roomId: string, filmId: string, ref: Omit<ArtifactRef, 'at'>): ArtifactRef
  /** Read one FILM's artifact manifest, oldest first. */
  getArtifacts(roomId: string, filmId: string): ArtifactRef[]
  /** Record an open question; returns it with a stable id. */
  openQuestion(roomId: string, question: string): OpenQuestion
  /** Resolve (drop) one open question by id (no-op when unknown). */
  resolveQuestion(roomId: string, id: string): void
  /** Read the still-open questions, oldest first. */
  getOpenQuestions(roomId: string): OpenQuestion[]
  /** Read one FILM's live plan + todo record (null when the film has none). */
  readPlan(roomId: string, filmId: string): PlanRecord | null
  /** Store one FILM's plan + todo record verbatim (crash-safe). */
  writePlan(roomId: string, filmId: string, record: PlanRecord): void
  /** Drop one FILM's plan record (terminal cleanup). */
  clearPlan(roomId: string, filmId: string): void
  /** Read the dialogue state (a zeroed default when absent). */
  readDialogue(roomId: string): DialogueState
  /** Store the dialogue state verbatim (crash-safe). */
  writeDialogue(roomId: string, state: DialogueState): void
  /** Drop the dialogue state (terminal cleanup). */
  clearDialogue(roomId: string): void
  /**
   * Full per-room session reset: drop EVERY memory sidecar (write-ahead log,
   * project state, summary, conclusions, artifact index, open questions, plan,
   * dialogue) plus the clarify belief card (`clarify.json`) that lives in the
   * same `memory/` directory. Used by the host-only `/clear` chat command so
   * the bot fully forgets the room. The room's bot LOCALE is a user preference
   * (the top-bar picker), not dialogue state, so it is PRESERVED across the
   * reset. Degrades safely (never throws).
   */
  clearRoom(roomId: string): void
  /**
   * Assemble ONE bounded context blob for the router prompt: project state +
   * summary + recent conclusions + artifact refs + open questions + a recent
   * message window, trimmed to `budgetChars`. Lower-priority sections (the
   * recent window) are dropped first so the head always fits the budget.
   */
  assemble(roomId: string, budgetChars: number, filmId?: string): string
}

/** The zeroed project state used when a room has none yet. */
function emptyState(): ProjectState {
  return { story: '', style: '', shotCount: 0, stagesDone: [], graphRev: 0, entities: [] }
}

/** The zeroed dialogue state used when a room has none yet. */
function emptyDialogue(): DialogueState {
  return {
    phase: 'idle',
    templateId: '',
    slotValuation: {},
    missingSlots: [],
    openQuestion: '',
    openQuestionSlot: '',
    pendingCheckpoint: '',
    lastProgressAt: 0,
    lastNudgeAt: 0,
    updatedAt: 0,
  }
}

/** Maximum recent log lines rendered into the assembled context window. */
const ASSEMBLE_WINDOW = 12
/** Maximum conclusions/artifacts rendered into the assembled context. */
const ASSEMBLE_LIST_CAP = 6

/**
 * Create a file-backed session-memory store rooted at `root` (the SAME workspace
 * root the graph store uses; each room's memory lives in `room-<id>/memory/`).
 * @param root - absolute directory holding one sub-directory per room.
 * @returns the {@link WorkspaceMemory}.
 */
export function createWorkspaceMemory(root: string): WorkspaceMemory {
  /** Resolve (and lazily create) a room's `memory/` directory. */
  function memoryDir(roomId: string): string {
    const dir = join(root, sanitizeRoom(roomId), 'memory')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  /**
   * Resolve (and lazily create) one FILM's directory inside a room's memory:
   * `memory/films/<filmId>/`. The film-scoped sidecars (plan, artifact index,
   * blackboard) live here; the clarify card lives here too (clarify/store).
   */
  function filmMemoryDir(roomId: string, filmId: string): string {
    const dir = join(memoryDir(roomId), 'films', sanitizeFilm(filmId))
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  /** Crash-tolerant JSON write: temp file then atomic rename. */
  function writeJson(file: string, value: unknown): void {
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(value), 'utf8')
    renameSync(tmp, file)
  }

  /** Read + parse a JSON file, degrading to `null` on any failure. */
  function readJson<T>(file: string): T | null {
    try {
      if (!existsSync(file)) return null
      return JSON.parse(readFileSync(file, 'utf8')) as T
    } catch {
      return null
    }
  }

  /** Read the whole write-ahead log, skipping malformed lines. */
  function readLog(roomId: string): MemoryLogEntry[] {
    const file = join(memoryDir(roomId), 'log.jsonl')
    try {
      if (!existsSync(file)) return []
      const lines = readFileSync(file, 'utf8').split('\n')
      const entries: MemoryLogEntry[] = []
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        try {
          entries.push(JSON.parse(trimmed) as MemoryLogEntry)
        } catch {
          // A torn/partial trailing line never aborts the read.
        }
      }
      return entries
    } catch {
      return []
    }
  }

  /** The last `n` log entries (oldest first); shared by readWindow + assemble. */
  function lastEntries(roomId: string, n: number): MemoryLogEntry[] {
    if (n <= 0) return []
    const log = readLog(roomId)
    return log.slice(Math.max(0, log.length - n))
  }

  function readState(roomId: string): ProjectState {
    return { ...emptyState(), ...(readJson<Partial<ProjectState>>(join(memoryDir(roomId), 'state.json')) ?? {}) }
  }

  function readSummary(roomId: string): MemorySummary {
    return readJson<MemorySummary>(join(memoryDir(roomId), 'summary.json')) ?? { text: '', upto: 0 }
  }

  function readConclusions(roomId: string): string[] {
    const list = readJson<string[]>(join(memoryDir(roomId), 'conclusions.json'))
    return Array.isArray(list) ? list : []
  }

  function readArtifacts(roomId: string, filmId: string): ArtifactRef[] {
    const list = readJson<ArtifactRef[]>(join(filmMemoryDir(roomId, filmId), 'artifact-index.json'))
    return Array.isArray(list) ? list : []
  }

  function readQuestions(roomId: string): OpenQuestion[] {
    const list = readJson<OpenQuestion[]>(join(memoryDir(roomId), 'questions.json'))
    return Array.isArray(list) ? list : []
  }

  function readPlan(roomId: string, filmId: string): PlanRecord | null {
    const record = readJson<PlanRecord>(join(filmMemoryDir(roomId, filmId), 'plan.json'))
    if (record === null || typeof record !== 'object') return null
    if (!Array.isArray(record.steps)) return null
    return record
  }

  function readDialogueState(roomId: string): DialogueState {
    const stored = readJson<Partial<DialogueState>>(join(memoryDir(roomId), 'dialogue.json'))
    return { ...emptyDialogue(), ...(stored ?? {}) }
  }

  return {
    append(roomId: string, draft: MemoryLogDraft): MemoryLogEntry {
      const entry: MemoryLogEntry = { ...draft, at: Date.now() }
      const file = join(memoryDir(roomId), 'log.jsonl')
      try {
        appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
      } catch {
        // Degrade-safe: a failed append never throws into the relay path.
      }
      return entry
    },

    readWindow(roomId: string, n: number): MemoryLogEntry[] {
      return lastEntries(roomId, n)
    },

    countEntries(roomId: string): number {
      return readLog(roomId).length
    },

    getState(roomId: string): ProjectState {
      return readState(roomId)
    },

    putState(roomId: string, patch: Partial<ProjectState>): ProjectState {
      const next: ProjectState = { ...readState(roomId), ...patch }
      writeJson(join(memoryDir(roomId), 'state.json'), next)
      return next
    },

    getSummary(roomId: string): MemorySummary {
      return readSummary(roomId)
    },

    putSummary(roomId: string, text: string, upto: number): MemorySummary {
      const next: MemorySummary = { text, upto }
      writeJson(join(memoryDir(roomId), 'summary.json'), next)
      return next
    },

    appendConclusion(roomId: string, text: string): void {
      if (text.trim() === '') return
      const list = readConclusions(roomId)
      list.push(text.trim())
      writeJson(join(memoryDir(roomId), 'conclusions.json'), list)
    },

    getConclusions(roomId: string): string[] {
      return readConclusions(roomId)
    },

    indexArtifact(roomId: string, filmId: string, ref: Omit<ArtifactRef, 'at'>): ArtifactRef {
      const entry: ArtifactRef = { ...ref, at: Date.now() }
      const list = readArtifacts(roomId, filmId)
      list.push(entry)
      writeJson(join(filmMemoryDir(roomId, filmId), 'artifact-index.json'), list)
      return entry
    },

    getArtifacts(roomId: string, filmId: string): ArtifactRef[] {
      return readArtifacts(roomId, filmId)
    },

    openQuestion(roomId: string, question: string): OpenQuestion {
      const entry: OpenQuestion = { id: randomUUID(), question, at: Date.now() }
      const list = readQuestions(roomId)
      list.push(entry)
      writeJson(join(memoryDir(roomId), 'questions.json'), list)
      return entry
    },

    resolveQuestion(roomId: string, id: string): void {
      const list = readQuestions(roomId).filter((entry): boolean => entry.id !== id)
      writeJson(join(memoryDir(roomId), 'questions.json'), list)
    },

    getOpenQuestions(roomId: string): OpenQuestion[] {
      return readQuestions(roomId)
    },

    readPlan(roomId: string, filmId: string): PlanRecord | null {
      return readPlan(roomId, filmId)
    },

    writePlan(roomId: string, filmId: string, record: PlanRecord): void {
      writeJson(join(filmMemoryDir(roomId, filmId), 'plan.json'), record)
    },

    clearPlan(roomId: string, filmId: string): void {
      try {
        rmSync(join(filmMemoryDir(roomId, filmId), 'plan.json'), { force: true })
      } catch {
        // Degrade-safe: a failed removal never throws into the relay path.
      }
    },

    readDialogue(roomId: string): DialogueState {
      return readDialogueState(roomId)
    },

    writeDialogue(roomId: string, state: DialogueState): void {
      writeJson(join(memoryDir(roomId), 'dialogue.json'), state)
    },

    clearDialogue(roomId: string): void {
      try {
        rmSync(join(memoryDir(roomId), 'dialogue.json'), { force: true })
      } catch {
        // Degrade-safe: a failed removal never throws into the relay path.
      }
    },

    clearRoom(roomId: string): void {
      const dir = memoryDir(roomId)
      // Capture the bot locale BEFORE the wipe: it is a user preference (the
      // top-bar language picker), not dialogue state. Without this, /clear
      // silently reverts the bot to English while the client picker still shows
      // the chosen language (the client only re-publishes on a locale/room/
      // session change, never after a /clear).
      const locale = readState(roomId).locale
      // Every sidecar this store owns, plus the clarify belief card that shares
      // the directory (the clarify store keeps no in-memory cache, so removing
      // the file is a full reset).
      const files = [
        'log.jsonl',
        'state.json',
        'summary.json',
        'conclusions.json',
        'artifact-index.json',
        'questions.json',
        'plan.json',
        'dialogue.json',
        'clarify.json',
      ]
      for (const file of files) {
        try {
          rmSync(join(dir, file), { force: true })
        } catch {
          // Degrade-safe: a failed removal never throws into the relay path.
        }
      }
      // Multi-film addressing: drop the film index and EVERY film directory
      // (each film's clarify card / plan / artifact index / blackboard). A
      // `/clear` is a full room forget, so no film survives it.
      try {
        rmSync(join(dir, 'films'), { recursive: true, force: true })
        rmSync(join(dir, 'films.json'), { force: true })
      } catch {
        // Degrade-safe: a failed purge never throws into the relay path.
      }
      // Restore the language preference on top of a fresh (zeroed) state.
      if (locale !== undefined) {
        try {
          writeJson(join(dir, 'state.json'), { ...emptyState(), locale })
        } catch {
          // Degrade-safe: losing the preference is cosmetic, never fatal.
        }
      }
    },

    assemble(roomId: string, budgetChars: number, filmId?: string): string {
      const budget = budgetChars > 0 ? budgetChars : 0
      const state = readState(roomId)
      const summary = readSummary(roomId)
      const conclusions = readConclusions(roomId).slice(-ASSEMBLE_LIST_CAP)
      // Artifacts + the plan are FILM-scoped: project them only when a film is
      // named (the room-level sections below are shared across films).
      const artifacts = filmId === undefined ? [] : readArtifacts(roomId, filmId).slice(-ASSEMBLE_LIST_CAP)
      const questions = readQuestions(roomId)
      const window = lastEntries(roomId, ASSEMBLE_WINDOW)

      // Sections in PRIORITY order: the head (state/summary) is always kept and
      // the tail (recent window) is trimmed first when the budget is tight.
      const sections: string[] = []
      const stateBits: string[] = []
      if (state.story !== '') stateBits.push(`story: ${state.story}`)
      if (state.style !== '') stateBits.push(`style: ${state.style}`)
      if (state.shotCount > 0) stateBits.push(`shots: ${state.shotCount}`)
      if (state.stagesDone.length > 0) stateBits.push(`done: ${state.stagesDone.join(', ')}`)
      if (state.entities.length > 0) stateBits.push(`entities: ${state.entities.join(', ')}`)
      stateBits.push(`graphRev: ${state.graphRev}`)
      if (state.actPolicy !== undefined) stateBits.push(`actPolicy: ${state.actPolicy}`)
      sections.push(`PROJECT STATE\n${stateBits.join('\n')}`)

      const dialogue = readDialogueState(roomId)
      if (dialogue.phase !== 'idle') {
        const dialogueBits: string[] = [`phase: ${dialogue.phase}`]
        if (dialogue.templateId !== '') dialogueBits.push(`template: ${dialogue.templateId}`)
        const filledSlots = Object.keys(dialogue.slotValuation)
        if (filledSlots.length > 0) dialogueBits.push(`slots: ${filledSlots.join(', ')}`)
        if (dialogue.missingSlots.length > 0) dialogueBits.push(`missing: ${dialogue.missingSlots.join(', ')}`)
        if (dialogue.openQuestion !== '') dialogueBits.push(`openQuestion: ${dialogue.openQuestion}`)
        if (dialogue.pendingCheckpoint !== '') dialogueBits.push(`checkpoint: ${dialogue.pendingCheckpoint}`)
        sections.push(`DIALOGUE\n${dialogueBits.join('\n')}`)
      }

      const plan = filmId === undefined ? null : readPlan(roomId, filmId)
      if (plan !== null && (plan.state === 'active' || plan.state === 'suspended')) {
        const lines = plan.steps.map((step, index): string => {
          const mark = step.status === 'done' ? 'x' : step.status === 'running' ? '>' : step.status === 'failed' ? '!' : ' '
          return `- [${mark}] ${index + 1}. ${step.kind}: ${step.param}`
        })
        sections.push([
          `PENDING PLAN (rev ${plan.rev}, state ${plan.state}, mode ${plan.mode ?? 'unset'}, gate ${plan.gateState ?? 'none'})`,
          `goal: ${plan.goal}`,
          ...lines,
        ].join('\n'))
      }

      if (summary.text !== '') sections.push(`SUMMARY\n${summary.text}`)
      if (conclusions.length > 0) sections.push(`CONCLUSIONS\n${conclusions.map((c): string => `- ${c}`).join('\n')}`)
      if (artifacts.length > 0) {
        sections.push(`ARTIFACTS\n${artifacts.map((a): string => `- ${a.stage} (rev ${a.rev}): ${a.ref}`).join('\n')}`)
      }
      if (questions.length > 0) {
        sections.push(`OPEN QUESTIONS (awaiting the user)\n${questions.map((q): string => `- ${q.question}`).join('\n')}`)
      }
      if (window.length > 0) {
        const lines = window.map((entry: MemoryLogEntry): string => {
          const who = entry.kind === 'inbound' ? (entry.by ?? 'user') : entry.kind === 'outbound' ? 'bot' : `exec${entry.tag !== undefined ? `:${entry.tag}` : ''}`
          return `- ${who}: ${entry.text}`
        })
        sections.push(`RECENT MESSAGES\n${lines.join('\n')}`)
      }

      // Greedily include whole sections while they fit; a section that would
      // overflow is cut at the remaining budget so the head is never lost.
      const kept: string[] = []
      let used = 0
      for (const section of sections) {
        const sep = kept.length > 0 ? '\n\n' : ''
        const cost = sep.length + section.length
        if (used + cost <= budget) {
          kept.push(section)
          used += cost
          continue
        }
        const remaining = budget - used - sep.length
        if (remaining > 16) kept.push(`${sep}${section.slice(0, remaining - 1)}…`)
        break
      }
      return kept.join('\n\n')
    },
  }
}
