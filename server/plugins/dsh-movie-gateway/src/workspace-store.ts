/**
 * The host-authoritative, file-backed per-room workspace (Phase-3 P3-M5).
 *
 * Replaces the volatile in-memory `workflow-store` with a durable directory per
 * room under a configurable workspace root (default `<server>/.dsh/workspaces`).
 * Each room directory holds:
 *
 *  - `head.json`            - the latest committed {@link WorkflowRecord} (HEAD).
 *  - `commits.json`         - the append-only {@link CommitMeta} index.
 *  - `history/<rev>.json`   - one FULL graph snapshot per committed revision.
 *  - `draft.json`           - the host's uncommitted working copy (when present).
 *  - `draft-state.json`     - `{ undo: string[], redo: string[] }` snapshot names.
 *  - `snapshots/<name>.json`- draft undo/redo snapshots (capped).
 *  - `cache.json`           - Cache-node card lists (`nodeId -> { seq, cards }`).
 *
 * The model is host-exclusive: only the room `host` writes (the gateway gates
 * every mutating call on `roomRole === 'host'`). A commit appends an immutable
 * full snapshot; `revert` is a FORWARD commit restoring an old snapshot, so the
 * history is never rewritten (GitHub-style). Draft undo/redo is server-side
 * view-state (per room), surviving a page reload but not synced to viewers.
 *
 * Writes are crash-tolerant (write-temp-then-rename). Every read degrades to a
 * safe default rather than throwing, so a filesystem hiccup never takes the
 * gateway down.
 *
 * @module dsh-movie-gateway/workspace-store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { MatrixUserId, WorkflowGraph, WorkflowRecord } from '@dsh-movie/protocol'
import type { CacheCard, CachePiece, CommitMeta, DraftState } from '@dsh-movie/protocol'
// Schema migrations run at EVERY graph read/write boundary below: rooms saved
// before a catalog slot change (e.g. the Video Generator's unified REF slot)
// converge onto the live schema in-flight, while immutable history files on
// disk are never rewritten.
import { migrateGraph } from '@dsh-movie/protocol'

/** The outcome of a direct graph write (`workflow/put`). */
export type WorkspacePutResult =
  | { ok: true; record: WorkflowRecord }
  | { ok: false; reason: 'conflict'; current: WorkflowRecord }

/** Maximum draft undo/redo snapshots retained per room (bounds disk use). */
const MAX_SNAPSHOTS = 50

/** An empty editor graph, used when a room has no head and no draft. */
function emptyGraph(): WorkflowGraph {
  return { last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], version: 0.4 }
}

/** The persistent draft undo/redo index. */
interface DraftIndex {
  undo: string[]
  redo: string[]
}

/** One Cache-node arrival BEFORE sequencing (the executor's raw delivery). */
export interface CacheArrival {
  /** The source node's canvas title at arrival time. */
  sourceName: string
  /** The delivered artifact(s), in delivery order. */
  pieces: CachePiece[]
}

/** The persisted `cache.json` shape: one card list per Cache node. */
interface CacheFile {
  [nodeId: string]: { seq: number; cards: CacheCard[] }
}

/**
 * df20 per-item frame anchor: one storyboard frame / clip the executor echoed
 * into the room, keyed by the Matrix `event_id` of that posted media message.
 * When the user later QUOTES that image, the relay resolves the quoted event id
 * and the agent maps it back to the item's 1-based render index (the same index
 * `regenerateFrame`/`canRegenerate` address), so a discussion can anchor to the
 * exact frame. Upserted by `(kind, index)` so the LATEST post for an item wins
 * (a regeneration re-posts frame k under the same index with a new event id).
 */
export interface PostedFrameStamp {
  /** The Matrix `event_id` of the posted media message. */
  eventId: string
  /** The 1-based render index of the item within its storyboard/reel. */
  index: number
  /** Whether the item is a storyboard `frame` or a rendered `clip`. */
  kind: 'frame' | 'clip'
  /** The producing node id (informational; regen re-derives the Cache node). */
  nodeId: string
  /** The posted `mxc://` uri (or workspace-relative path) of the media. */
  uri: string
  /** The film the run belonged to (best-effort; regen itself is room-scoped). */
  filmId?: string | undefined
}

/** The host-owned, file-backed workspace store. */
export interface WorkspaceStore {
  /** Read the committed HEAD record for a room, or `null` when none exists. */
  getHead(roomId: string): WorkflowRecord | null
  /**
   * Directly commit a graph (`workflow/put`, host-only). Appends a full
   * snapshot, bumps the revision, updates HEAD, and clears the draft.
   * @returns the new record, or a `conflict` carrying HEAD when `baseRev` is stale.
   */
  putGraph(roomId: string, graph: WorkflowGraph, author: MatrixUserId | null, baseRev: number | undefined, message?: string): WorkspacePutResult
  /** Commit the current draft (`workspace/commit`, host-only). */
  commitDraft(roomId: string, author: MatrixUserId | null, message: string): WorkflowRecord | null
  /** Forward-commit restoring the snapshot at `rev` (`workspace/revert`, host-only). */
  revert(roomId: string, rev: number, author: MatrixUserId | null, message: string): WorkflowRecord | null
  /** List the committed history index (newest last). */
  listCommits(roomId: string): CommitMeta[]
  /** Read one committed revision's metadata + full graph snapshot. */
  getCommit(roomId: string, rev: number): { commit: CommitMeta; graph: WorkflowGraph } | null
  /** Read the draft working copy + undo/redo depths. */
  readDraft(roomId: string): DraftState
  /** Autosave the draft working copy, pushing the prior state onto the undo stack. */
  putDraft(roomId: string, graph: WorkflowGraph): DraftState
  /** Undo one draft step (server-side); returns the resulting draft state. */
  undo(roomId: string): DraftState
  /** Redo one draft step (server-side); returns the resulting draft state. */
  redo(roomId: string): DraftState

  /* --- Phase-7 D7: per-room imported-skill files + import commits --- */

  /**
   * Write a skill body to a room-relative path (`skills/<file>.md`). Refuses
   * (returns `false`) any path that escapes the room dir (zip-slip guard).
   */
  writeSkill(roomId: string, relPath: string, body: string): boolean
  /** Read a skill body by room-relative path, or `null` when absent/escaping. */
  readSkill(roomId: string, relPath: string): string | null
  /** True when a skill file exists at the room-relative path. */
  hasSkill(roomId: string, relPath: string): boolean
  /**
   * Record one skill-import commit (`skill import <id>`) against the room's
   * history. Unlike a graph commit this NEVER deletes the working draft, so
   * importing a skill cannot wipe the host's uncommitted WIP.
   */
  recordSkillImport(roomId: string, author: MatrixUserId | null, skillId: string): CommitMeta

  /* --- Phase 8 P8-M3: generated-media artifact files --- */

  /**
   * Write generated media bytes to a room-relative path (`artifacts/<file>`).
   * Refuses (returns `false`) any path that escapes the room dir (zip-slip
   * guard, same as {@link writeSkill}). Crash-tolerant temp-then-rename write.
   */
  writeArtifact(roomId: string, relPath: string, bytes: Uint8Array): boolean
  /**
   * Resolve an existing generated-media artifact to its absolute path for
   * streaming (`GET /comfy/api/workspace/media`). Refuses (returns `null`)
   * any path that escapes the room dir (zip-slip guard, same as
   * {@link writeArtifact}) or whose shape is not `artifacts/<safe file>`,
   * and any path with no file on disk.
   */
  artifactPath(roomId: string, relPath: string): string | null

  /* --- Cache-node card lists (`cache.json` sidecar, one list per node) --- */

  /** Read a Cache node's cards in stored order (empty when absent). */
  getCacheCards(roomId: string, nodeId: string): CacheCard[]
  /**
   * Append raw arrivals as new cards, assigning the next monotonic seq numbers
   * (never reused after deletes). Called by the executor at run time.
   * @returns the full card list after the append.
   */
  appendCacheCards(roomId: string, nodeId: string, arrivals: CacheArrival[]): CacheCard[]
  /**
   * df19 replace mode: drop every card whose `sourceName` matches, then append
   * the arrivals with fresh monotonic seqs — ONE atomic write, so a re-run of a
   * `onRerun: 'replace'` Cache supersedes the prior run's cards for that source
   * instead of accumulating. Cards from other sources are untouched.
   * @returns the full card list after the replace.
   */
  replaceCacheCardsBySource(roomId: string, nodeId: string, sourceName: string, arrivals: CacheArrival[]): CacheCard[]
  /**
   * Reorder cards by an explicit seq list; seqs missing from `order` keep
   * their relative order and stay at the end (defensive against stale clients).
   * @returns the full card list after the reorder.
   */
  reorderCacheCards(roomId: string, nodeId: string, order: number[]): CacheCard[]
  /**
   * Delete one card by seq (no-op when unknown).
   * @returns the full card list after the delete.
   */
  deleteCacheCard(roomId: string, nodeId: string, seq: number): CacheCard[]

  /* --- Interrupted-run resume: the persisted shot-plan line list --- */

  /**
   * Persist the ordered shot-plan line list a Storyboard run derived, so an
   * interrupted run can later be resumed from the exact missing frame (the
   * Frames cache stores only SUCCEEDED frames; the missing shot lines live
   * only here). Overwrites any prior list for the room.
   */
  setShotPlan(roomId: string, lines: readonly string[]): void
  /** Read the persisted shot-plan lines (empty when none was stored). */
  getShotPlan(roomId: string): string[]

  /* --- df20 posted-frame anchors (`posted-frames.json` sidecar) --- */

  /**
   * Record (upsert by `(kind, index)`) the Matrix event id of one echoed frame
   * / clip, so a later quote of that media resolves back to its render index.
   * Degrade-safe: a blank event id or non-positive index is ignored.
   */
  recordPostedFrame(roomId: string, stamp: PostedFrameStamp): void
  /** Resolve a quoted media event id back to its posted-frame anchor, or null. */
  resolveFrameByEventId(roomId: string, eventId: string): PostedFrameStamp | null
  /** Drop every posted-frame anchor for a room (the `/clear` room purge). */
  clearPostedFrames(roomId: string): void
  /**
   * Drop EVERY Cache-node card list for a room (the room's `cache.json`), so a
   * `/clear` empties the Frame/Clip-cache storyboard cards instead of leaving
   * the previous run's images behind (the `/clear` room purge).
   */
  clearCacheCards(roomId: string): void
  /**
   * Delete every generated artifact file for a room (the `artifacts/` dir:
   * intermediate frames, clips, and the final assembled film), so a `/clear`
   * is a full media purge rather than leaving worked media on disk.
   */
  clearArtifacts(roomId: string): void
  /**
   * Drop the host's uncommitted draft working copy plus its undo/redo index
   * and snapshots. `putGraph` already clears the draft on a SUCCESSFUL commit,
   * but a `/clear` whose empty commit CONFLICTS (a live job racing HEAD) must
   * not leave the old pipeline as the draft the canvas reloads.
   */
  clearDraft(roomId: string): void
}

/**
 * Turn a room id into a stable, filesystem-safe directory name. Exported so the
 * sibling `workspace-memory.ts` store resolves the SAME `room-<id>` directory
 * (its `memory/` sidecar lives inside it) without duplicating the sanitization.
 */
export function sanitizeRoom(roomId: string): string {
  const safe = roomId.replace(/[^a-zA-Z0-9._-]/g, '_')
  return `room-${safe}`
}

/**
 * Create a file-backed workspace store rooted at `root`.
 * @param root - absolute directory holding one sub-directory per room.
 * @returns the {@link WorkspaceStore}.
 */
export function createWorkspaceStore(root: string): WorkspaceStore {
  /** Resolve (and lazily create) a room's directory. */
  function roomDir(roomId: string): string {
    const dir = join(root, sanitizeRoom(roomId))
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  function historyDir(roomId: string): string {
    const dir = join(roomDir(roomId), 'history')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  function snapshotDir(roomId: string): string {
    const dir = join(roomDir(roomId), 'snapshots')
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

  function readHead(roomId: string): WorkflowRecord | null {
    const record = readJson<WorkflowRecord>(join(roomDir(roomId), 'head.json'))
    return record === null ? null : { ...record, graph: migrateGraph(record.graph) }
  }

  function readCommits(roomId: string): CommitMeta[] {
    return readJson<CommitMeta[]>(join(roomDir(roomId), 'commits.json')) ?? []
  }

  function readDraftIndex(roomId: string): DraftIndex {
    return readJson<DraftIndex>(join(roomDir(roomId), 'draft-state.json')) ?? { undo: [], redo: [] }
  }

  function readDraftGraph(roomId: string): WorkflowGraph | null {
    const graph = readJson<WorkflowGraph>(join(roomDir(roomId), 'draft.json'))
    return graph === null ? null : migrateGraph(graph)
  }

  /** Append one full snapshot to history + the commits index; update HEAD. */
  function appendCommit(roomId: string, graph: WorkflowGraph, author: MatrixUserId | null, message: string): WorkflowRecord {
    const head = readHead(roomId)
    const rev = (head?.rev ?? 0) + 1
    const file = `history/${rev}.json`
    writeJson(join(historyDir(roomId), `${rev}.json`), graph)
    const commits = readCommits(roomId)
    const meta: CommitMeta = { rev, author, timestamp: Date.now(), message, file }
    commits.push(meta)
    writeJson(join(roomDir(roomId), 'commits.json'), commits)
    const record: WorkflowRecord = { id: roomId, roomId, graph, rev, updatedAt: meta.timestamp, updatedBy: author }
    writeJson(join(roomDir(roomId), 'head.json'), record)
    // The committed graph becomes the new baseline: drop the working draft.
    const draftFile = join(roomDir(roomId), 'draft.json')
    if (existsSync(draftFile)) rmSync(draftFile)
    return record
  }

  /** Resolve (and lazily create) a room's `skills/` directory. */
  function skillDir(roomId: string): string {
    const dir = join(roomDir(roomId), 'skills')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  /**
   * Resolve a room-relative skill path against the room dir, refusing any escape
   * (zip-slip guard). Returns `null` when the resolved path leaves the room dir.
   */
  function safeSkillPath(roomId: string, relPath: string): string | null {
    const base = roomDir(roomId)
    const target = resolve(base, relPath)
    if (target !== base && !target.startsWith(base + sep)) return null
    return target
  }

  /**
   * Append a skill-import commit: snapshot the CURRENT HEAD graph at the next
   * revision and index it in `commits.json`, but — unlike {@link appendCommit} —
   * NEVER delete `draft.json`. Importing a skill must not wipe the host's WIP,
   * yet HEAD's revision still advances so the history stays monotonic.
   */
  function appendSkillCommit(roomId: string, author: MatrixUserId | null, skillId: string): CommitMeta {
    const head = readHead(roomId)
    const graph = head?.graph ?? emptyGraph()
    const rev = (head?.rev ?? 0) + 1
    const file = `history/${rev}.json`
    writeJson(join(historyDir(roomId), `${rev}.json`), graph)
    const commits = readCommits(roomId)
    const meta: CommitMeta = { rev, author, timestamp: Date.now(), message: `skill import ${skillId}`, file }
    commits.push(meta)
    writeJson(join(roomDir(roomId), 'commits.json'), commits)
    const record: WorkflowRecord = { id: roomId, roomId, graph, rev, updatedAt: meta.timestamp, updatedBy: author }
    writeJson(join(roomDir(roomId), 'head.json'), record)
    // NOTE: draft.json is deliberately preserved here (see the interface docs).
    return meta
  }

  /** Write a draft snapshot file and return its stored name. */
  function pushSnapshot(roomId: string, graph: WorkflowGraph): string {
    const name = `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
    writeJson(join(snapshotDir(roomId), name), graph)
    return name
  }

  function readSnapshot(roomId: string, name: string): WorkflowGraph | null {
    const graph = readJson<WorkflowGraph>(join(snapshotDir(roomId), name))
    return graph === null ? null : migrateGraph(graph)
  }

  function dropSnapshot(roomId: string, name: string): void {
    const file = join(snapshotDir(roomId), name)
    if (existsSync(file)) rmSync(file)
  }

  function persistDraftIndex(roomId: string, index: DraftIndex): void {
    writeJson(join(roomDir(roomId), 'draft-state.json'), index)
  }

  /** Read one Cache node's `{ seq, cards }` entry, degrading to an empty list. */
  function readCacheEntry(roomId: string, nodeId: string): { seq: number; cards: CacheCard[] } {
    const file = readJson<CacheFile>(join(roomDir(roomId), 'cache.json')) ?? {}
    const entry = file[nodeId]
    if (entry === undefined || !Array.isArray(entry.cards)) return { seq: 0, cards: [] }
    // The stored seq never regresses below the highest card actually present.
    const maxSeq = entry.cards.reduce((max, card): number => Math.max(max, card.seq), 0)
    return { seq: Math.max(entry.seq ?? 0, maxSeq), cards: entry.cards }
  }

  /** Persist one Cache node's entry back into the room's `cache.json`. */
  function writeCacheEntry(roomId: string, nodeId: string, entry: { seq: number; cards: CacheCard[] }): void {
    const file = readJson<CacheFile>(join(roomDir(roomId), 'cache.json')) ?? {}
    file[nodeId] = entry
    writeJson(join(roomDir(roomId), 'cache.json'), file)
  }

  function buildDraftState(roomId: string): DraftState {
    const head = readHead(roomId)
    const draft = readDraftGraph(roomId)
    const index = readDraftIndex(roomId)
    return {
      graph: draft ?? head?.graph ?? emptyGraph(),
      hasDraft: draft !== null,
      undoDepth: index.undo.length,
      redoDepth: index.redo.length,
    }
  }

  return {
    getHead(roomId: string): WorkflowRecord | null {
      return readHead(roomId)
    },

    putGraph(roomId: string, graph: WorkflowGraph, author: MatrixUserId | null, baseRev: number | undefined, message = ''): WorkspacePutResult {
      const head = readHead(roomId)
      if (baseRev !== undefined && head !== null && baseRev !== head.rev) {
        return { ok: false, reason: 'conflict', current: head }
      }
      const record = appendCommit(roomId, migrateGraph(graph), author, message)
      return { ok: true, record }
    },

    commitDraft(roomId: string, author: MatrixUserId | null, message: string): WorkflowRecord | null {
      const draft = readDraftGraph(roomId)
      const head = readHead(roomId)
      const graph = draft ?? head?.graph ?? null
      if (graph === null) return null
      return appendCommit(roomId, graph, author, message)
    },

    revert(roomId: string, rev: number, author: MatrixUserId | null, message: string): WorkflowRecord | null {
      const snapshot = readJson<WorkflowGraph>(join(historyDir(roomId), `${rev}.json`))
      if (snapshot === null) return null
      const text = message !== '' ? message : `Revert to r${rev}`
      return appendCommit(roomId, migrateGraph(snapshot), author, text)
    },

    listCommits(roomId: string): CommitMeta[] {
      return readCommits(roomId)
    },

    getCommit(roomId: string, rev: number): { commit: CommitMeta; graph: WorkflowGraph } | null {
      const commit = readCommits(roomId).find((entry): boolean => entry.rev === rev)
      if (commit === undefined) return null
      const graph = readJson<WorkflowGraph>(join(historyDir(roomId), `${rev}.json`))
      if (graph === null) return null
      return { commit, graph: migrateGraph(graph) }
    },

    readDraft(roomId: string): DraftState {
      return buildDraftState(roomId)
    },

    putDraft(roomId: string, graph: WorkflowGraph): DraftState {
      // Push the prior working state (draft, else HEAD, else empty) onto undo.
      const prior = readDraftGraph(roomId) ?? readHead(roomId)?.graph ?? emptyGraph()
      const index = readDraftIndex(roomId)
      index.undo.push(pushSnapshot(roomId, prior))
      if (index.undo.length > MAX_SNAPSHOTS) {
        const dropped = index.undo.shift()
        if (dropped !== undefined) dropSnapshot(roomId, dropped)
      }
      // A fresh edit invalidates the redo branch.
      for (const name of index.redo) dropSnapshot(roomId, name)
      index.redo = []
      persistDraftIndex(roomId, index)
      writeJson(join(roomDir(roomId), 'draft.json'), migrateGraph(graph))
      return buildDraftState(roomId)
    },

    undo(roomId: string): DraftState {
      const index = readDraftIndex(roomId)
      const prevName = index.undo.pop()
      if (prevName === undefined) return buildDraftState(roomId)
      const prev = readSnapshot(roomId, prevName)
      dropSnapshot(roomId, prevName)
      const current = readDraftGraph(roomId) ?? readHead(roomId)?.graph ?? emptyGraph()
      index.redo.push(pushSnapshot(roomId, current))
      persistDraftIndex(roomId, index)
      if (prev !== null) writeJson(join(roomDir(roomId), 'draft.json'), prev)
      return buildDraftState(roomId)
    },

    redo(roomId: string): DraftState {
      const index = readDraftIndex(roomId)
      const nextName = index.redo.pop()
      if (nextName === undefined) return buildDraftState(roomId)
      const next = readSnapshot(roomId, nextName)
      dropSnapshot(roomId, nextName)
      const current = readDraftGraph(roomId) ?? readHead(roomId)?.graph ?? emptyGraph()
      index.undo.push(pushSnapshot(roomId, current))
      persistDraftIndex(roomId, index)
      if (next !== null) writeJson(join(roomDir(roomId), 'draft.json'), next)
      return buildDraftState(roomId)
    },

    writeSkill(roomId: string, relPath: string, body: string): boolean {
      const target = safeSkillPath(roomId, relPath)
      if (target === null) return false
      const dir = dirname(target)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      // Crash-tolerant write: temp file then atomic rename (mirrors writeJson).
      const tmp = `${target}.tmp`
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, target)
      return true
    },

    readSkill(roomId: string, relPath: string): string | null {
      const target = safeSkillPath(roomId, relPath)
      if (target === null) return null
      try {
        if (!existsSync(target)) return null
        return readFileSync(target, 'utf8')
      } catch {
        return null
      }
    },

    hasSkill(roomId: string, relPath: string): boolean {
      const target = safeSkillPath(roomId, relPath)
      return target !== null && existsSync(target)
    },

    recordSkillImport(roomId: string, author: MatrixUserId | null, skillId: string): CommitMeta {
      // Ensure the skills dir exists even before the first body is written.
      skillDir(roomId)
      return appendSkillCommit(roomId, author, skillId)
    },

    writeArtifact(roomId: string, relPath: string, bytes: Uint8Array): boolean {
      const target = safeSkillPath(roomId, relPath)
      if (target === null) return false
      const dir = dirname(target)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      // Crash-tolerant write: temp file then atomic rename (mirrors writeSkill).
      const tmp = `${target}.tmp`
      writeFileSync(tmp, bytes)
      renameSync(tmp, target)
      return true
    },

    artifactPath(roomId: string, relPath: string): string | null {
      // Shape gate FIRST: only flat `artifacts/<safe name>` paths may resolve,
      // so a forged query can never reach dotfiles or sibling directories.
      if (!/^artifacts\/[A-Za-z0-9._-]+$/.test(relPath)) return null
      const target = safeSkillPath(roomId, relPath)
      if (target === null) return null
      try {
        return statSync(target).isFile() ? target : null
      } catch {
        return null
      }
    },

    /* --- Cache-node card lists --- */

    getCacheCards(roomId: string, nodeId: string): CacheCard[] {
      return readCacheEntry(roomId, nodeId).cards
    },

    appendCacheCards(roomId: string, nodeId: string, arrivals: CacheArrival[]): CacheCard[] {
      if (arrivals.length === 0) return readCacheEntry(roomId, nodeId).cards
      const entry = readCacheEntry(roomId, nodeId)
      const now = Date.now()
      // Interrupted-run resume: a REUSED clip/frame emission replays an
      // already-stored card's exact pieces; appending it again would duplicate
      // the card (desyncing seq / replay order and re-cutting a doubled montage).
      // Dedup on the (sourceName, piece-artifact multiset) identity so a reused
      // arrival is a no-op while genuinely new arrivals still land in order.
      const multiset = (pieces: readonly CachePiece[]): string =>
        pieces
          .map((piece): string => piece.artifact)
          .filter((artifact): boolean => artifact !== '')
          .sort()
          .join('\u0000')
      let changed = false
      for (const arrival of arrivals) {
        const key = multiset(arrival.pieces)
        const duplicate = key !== '' && entry.cards.some(
          (card): boolean => card.sourceName === arrival.sourceName && multiset(card.pieces) === key,
        )
        if (duplicate) continue
        entry.seq += 1
        entry.cards.push({ seq: entry.seq, sourceName: arrival.sourceName, arrivedAt: now, pieces: arrival.pieces })
        changed = true
      }
      if (changed) writeCacheEntry(roomId, nodeId, entry)
      return entry.cards
    },

    replaceCacheCardsBySource(roomId: string, nodeId: string, sourceName: string, arrivals: CacheArrival[]): CacheCard[] {
      const entry = readCacheEntry(roomId, nodeId)
      entry.cards = entry.cards.filter((card): boolean => card.sourceName !== sourceName)
      const now = Date.now()
      for (const arrival of arrivals) {
        entry.seq += 1
        entry.cards.push({ seq: entry.seq, sourceName: arrival.sourceName, arrivedAt: now, pieces: arrival.pieces })
      }
      writeCacheEntry(roomId, nodeId, entry)
      return entry.cards
    },

    setShotPlan(roomId: string, lines: readonly string[]): void {
      writeJson(join(roomDir(roomId), 'shot-plan.json'), { lines: [...lines] })
    },

    getShotPlan(roomId: string): string[] {
      const stored = readJson<{ lines?: unknown }>(join(roomDir(roomId), 'shot-plan.json'))
      if (stored === null || !Array.isArray(stored.lines)) return []
      return stored.lines.filter((line): line is string => typeof line === 'string')
    },

    reorderCacheCards(roomId: string, nodeId: string, order: number[]): CacheCard[] {
      const entry = readCacheEntry(roomId, nodeId)
      const bySeq = new Map(entry.cards.map((card): [number, CacheCard] => [card.seq, card]))
      const reordered: CacheCard[] = []
      for (const seq of order) {
        const card = bySeq.get(seq)
        if (card !== undefined) {
          reordered.push(card)
          bySeq.delete(seq)
        }
      }
      // Seqs the client did not mention keep their stored relative order.
      for (const card of entry.cards) {
        if (bySeq.has(card.seq)) reordered.push(card)
      }
      entry.cards = reordered
      writeCacheEntry(roomId, nodeId, entry)
      return entry.cards
    },

    deleteCacheCard(roomId: string, nodeId: string, seq: number): CacheCard[] {
      const entry = readCacheEntry(roomId, nodeId)
      entry.cards = entry.cards.filter((card): boolean => card.seq !== seq)
      writeCacheEntry(roomId, nodeId, entry)
      return entry.cards
    },

    /* --- Posted-frame stamps (event_id -> 1-based index) --- */

    recordPostedFrame(roomId: string, stamp: PostedFrameStamp): void {
      if (stamp.eventId === '' || !Number.isInteger(stamp.index) || stamp.index < 1) return
      const file = join(roomDir(roomId), 'posted-frames.json')
      const list = readJson<PostedFrameStamp[]>(file) ?? []
      // Upsert by (kind, index): the latest event_id for an item wins, so a regen
      // re-posting frame k simply replaces the prior stamp. Keeps the map bounded.
      const filtered = list.filter((entry): boolean => !(entry.kind === stamp.kind && entry.index === stamp.index))
      filtered.push(stamp)
      writeJson(file, filtered)
    },

    resolveFrameByEventId(roomId: string, eventId: string): PostedFrameStamp | null {
      if (eventId === '') return null
      const list = readJson<PostedFrameStamp[]>(join(roomDir(roomId), 'posted-frames.json')) ?? []
      return list.find((entry): boolean => entry.eventId === eventId) ?? null
    },

    clearPostedFrames(roomId: string): void {
      const file = join(roomDir(roomId), 'posted-frames.json')
      if (existsSync(file)) rmSync(file)
    },

    clearCacheCards(roomId: string): void {
      const file = join(roomDir(roomId), 'cache.json')
      if (existsSync(file)) rmSync(file)
    },

    clearArtifacts(roomId: string): void {
      const dir = join(roomDir(roomId), 'artifacts')
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    },

    clearDraft(roomId: string): void {
      for (const name of ['draft.json', 'draft-state.json']) {
        const target = join(roomDir(roomId), name)
        if (existsSync(target)) rmSync(target)
      }
      const snaps = snapshotDir(roomId)
      if (existsSync(snaps)) rmSync(snaps, { recursive: true, force: true })
    },
  }
}
