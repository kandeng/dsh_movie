/**
 * The per-room FILM index: addressing for multiple films in one chatroom.
 *
 * A room may produce several films — sequentially (finish one, start another) or
 * intertwined (park a running film and start a second one). Every film-scoped
 * artifact therefore lives under its own `filmId` sub-directory instead of flat
 * in the room's `memory/` directory:
 *
 *   <root>/room-<id>/memory/films.json                  - the index (this module)
 *   <root>/room-<id>/memory/films/<filmId>/clarify.json - the belief card
 *   <root>/room-<id>/memory/films/<filmId>/plan.json    - the plan/todo record
 *   <root>/room-<id>/memory/films/<filmId>/artifact-index.json
 *   <root>/room-<id>/memory/films/<filmId>/blackboard.json
 *
 * What the index OWNS is deliberately minimal — film identity (`filmId`, `title`,
 * timestamps) and the ACTIVE pointer. It does NOT cache a film's status: status
 * is owned by that film's belief card, so the two can never disagree (the same
 * "projected or owned, never both" rule the blackboard follows).
 *
 * Room-level state stays shared across films on purpose: the bot locale
 * (`state.json`), the write-ahead dialogue log (`log.jsonl`), the running
 * summary, stage conclusions and open questions are the room's conversation
 * context, not one film's.
 *
 * LEGACY MIGRATION: rooms created before multi-film addressing keep their card /
 * plan / artifact index flat in `memory/`. The first {@link FilmStore.readIndex}
 * of such a room mints one `f-legacy` film, moves those three files into it and
 * marks it active. The migration is idempotent (it only runs while `films.json`
 * is absent) and degrade-safe: any filesystem failure yields an empty index
 * rather than throwing into the turn.
 *
 * @module dsh-movie-gateway/movie-executor/film-store
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { sanitizeRoom } from '../workspace-store.ts'

/** One film recorded in a room's index. */
export interface FilmIndexEntry {
  /** The film's stable id (`f-<base36 ts>-<rand4>`, or `f-legacy` for a migrated room). */
  filmId: string
  /** One-line human title, derived from the goal utterance that minted it. */
  title: string
  /** Epoch millis when the film was minted. */
  createdAt: number
  /** Epoch millis of the last turn that touched the film. */
  updatedAt: number
}

/**
 * A room's film index: identity + the active pointer. `activeFilmId` is the film
 * new messages bind to; `null` means the room has no film yet.
 */
export interface FilmIndex {
  /** Monotonic index revision (bumped on every structural write). */
  rev: number
  /** The film new turns bind to, or null when the room has none. */
  activeFilmId: string | null
  /** Every film, oldest first. */
  films: FilmIndexEntry[]
}

/** The film-index store surface. */
export interface FilmStore {
  /** Read a room's index (migrating a legacy flat room on first read). */
  readIndex(roomId: string): FilmIndex
  /** Persist a room's index verbatim (crash-safe). */
  writeIndex(roomId: string, index: FilmIndex): void
  /** Every film of a room, oldest first. */
  listFilms(roomId: string): FilmIndexEntry[]
  /** Create a film, mark it active, and return its id. */
  mintFilm(roomId: string, title: string): string
  /** Point the room's active film at `filmId`; false when unknown. */
  setActive(roomId: string, filmId: string): boolean
  /** The active film id, or null when the room has none. */
  activeFilm(roomId: string): string | null
  /**
   * Resolve a user-supplied film selector: a 1-based list number, an exact
   * filmId, or a case-insensitive title fragment (newest match wins).
   * @returns the resolved filmId, or null when nothing matches.
   */
  resolveFilm(roomId: string, arg: string): string | null
  /** Stamp `updatedAt` on one film (recency for the `/films` listing). */
  touchFilm(roomId: string, filmId: string): void
  /** Drop the index and every film directory (the `/clear` room purge). */
  removeFilms(roomId: string): void
  /** The absolute directory holding one film's artifacts. */
  filmDir(roomId: string, filmId: string): string
}

/** The empty index returned for a room with no films. */
function emptyIndex(): FilmIndex {
  return { rev: 0, activeFilmId: null, films: [] }
}

/** The film id given to a migrated pre-multi-film room. */
export const LEGACY_FILM_ID = 'f-legacy'

/** Files that move from the flat `memory/` directory into a film directory. */
const FILM_SCOPED_FILES = ['clarify.json', 'plan.json', 'artifact-index.json'] as const

/**
 * Guard a film id for path use: keep `[A-Za-z0-9_-]`, fold everything else
 * (including path separators and dots) into `_`, and never allow an empty or
 * dot-only result to escape the film directory.
 * @param filmId - the raw id.
 * @returns a path-safe id.
 */
export function sanitizeFilm(filmId: string): string {
  const cleaned = filmId.replace(/[^A-Za-z0-9_-]/g, '_')
  if (cleaned === '' || /^_+$/.test(cleaned)) return 'f-unknown'
  return cleaned
}

/**
 * Derive a one-line film title from the goal utterance that minted it: the first
 * non-empty line, whitespace-collapsed and truncated, so `/films` stays readable.
 * @param goal - the user's goal utterance.
 * @returns the index title (never empty).
 */
export function filmTitle(goal: string): string {
  const line = goal.split('\n').map((part): string => part.trim()).find((part): boolean => part !== '') ?? ''
  const collapsed = line.replace(/\s+/g, ' ').trim()
  if (collapsed === '') return 'Untitled film'
  return collapsed.length <= 60 ? collapsed : `${collapsed.slice(0, 59)}…`
}

/** Mint a fresh film id: `f-<base36 millis>-<4 hex>`. */
function newFilmId(now: number): string {
  return `f-${now.toString(36)}-${randomBytes(2).toString('hex')}`
}

/**
 * Create a file-backed film index rooted at the SAME workspace root the memory
 * manager and clarify store use, so a room's films land beside its other memory.
 * @param root - absolute workspace root directory (one sub-directory per room).
 * @returns the {@link FilmStore}.
 */
export function createFilmStore(root: string): FilmStore {
  /** A room's `memory/` directory (lazily created). */
  function memoryDir(roomId: string): string {
    const dir = join(root, sanitizeRoom(roomId), 'memory')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  /** The index file path. */
  function indexPath(roomId: string): string {
    return join(memoryDir(roomId), 'films.json')
  }

  function filmDir(roomId: string, filmId: string): string {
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

  /**
   * One-time migration of a pre-multi-film room: when the flat `memory/`
   * directory still holds a card / plan / artifact index and no `films.json`
   * exists, mint `f-legacy`, move those files into it, and mark it active.
   * @returns the migrated index, or null when there was nothing to migrate.
   */
  function migrateLegacy(roomId: string): FilmIndex | null {
    const dir = memoryDir(roomId)
    const present = FILM_SCOPED_FILES.filter((file): boolean => existsSync(join(dir, file)))
    if (present.length === 0) return null
    const now = Date.now()
    const goal = readJson<{ goal?: string }>(join(dir, 'clarify.json'))?.goal
      ?? readJson<{ goal?: string }>(join(dir, 'plan.json'))?.goal
      ?? ''
    const index: FilmIndex = {
      rev: 1,
      activeFilmId: LEGACY_FILM_ID,
      films: [{ filmId: LEGACY_FILM_ID, title: filmTitle(goal), createdAt: now, updatedAt: now }],
    }
    const target = filmDir(roomId, LEGACY_FILM_ID)
    for (const file of present) {
      try {
        renameSync(join(dir, file), join(target, file))
      } catch {
        // A file that cannot move stays flat and is simply not film-scoped;
        // the next write recreates it inside the film directory.
      }
    }
    try {
      writeJson(indexPath(roomId), index)
    } catch {
      return null
    }
    console.log('[movie-gateway] film index migrated room=%s files=%d', roomId, present.length)
    return index
  }

  function readIndex(roomId: string): FilmIndex {
    const stored = readJson<Partial<FilmIndex>>(indexPath(roomId))
    if (stored !== null && Array.isArray(stored.films)) {
      const films = stored.films.filter((entry): boolean => typeof entry?.filmId === 'string' && entry.filmId !== '')
      const activeFilmId = typeof stored.activeFilmId === 'string' && films.some((entry): boolean => entry.filmId === stored.activeFilmId)
        ? stored.activeFilmId
        : (films.length > 0 ? films[films.length - 1]!.filmId : null)
      return { rev: typeof stored.rev === 'number' ? stored.rev : 0, activeFilmId, films }
    }
    if (stored !== null) return emptyIndex()
    return migrateLegacy(roomId) ?? emptyIndex()
  }

  function writeIndex(roomId: string, index: FilmIndex): void {
    try {
      writeJson(indexPath(roomId), index)
    } catch {
      // Degrade-safe: an unwritable index costs film addressing, never a crash.
    }
  }

  return {
    readIndex,

    writeIndex,

    listFilms(roomId: string): FilmIndexEntry[] {
      return readIndex(roomId).films
    },

    mintFilm(roomId: string, title: string): string {
      const now = Date.now()
      const index = readIndex(roomId)
      const filmId = newFilmId(now)
      // Creating the directory now means the card's first save has a home.
      filmDir(roomId, filmId)
      const entry: FilmIndexEntry = { filmId, title: filmTitle(title), createdAt: now, updatedAt: now }
      const next: FilmIndex = { rev: index.rev + 1, activeFilmId: filmId, films: [...index.films, entry] }
      writeIndex(roomId, next)
      console.log('[movie-gateway] film minted room=%s film=%s title=%s films=%d', roomId, filmId, entry.title, next.films.length)
      return filmId
    },

    setActive(roomId: string, filmId: string): boolean {
      const index = readIndex(roomId)
      if (!index.films.some((entry): boolean => entry.filmId === filmId)) return false
      if (index.activeFilmId === filmId) return true
      writeIndex(roomId, { ...index, rev: index.rev + 1, activeFilmId: filmId })
      return true
    },

    activeFilm(roomId: string): string | null {
      return readIndex(roomId).activeFilmId
    },

    resolveFilm(roomId: string, arg: string): string | null {
      const trimmed = arg.trim()
      if (trimmed === '') return null
      const films = readIndex(roomId).films
      if (films.length === 0) return null
      // A bare number selects by 1-based position in the `/films` listing order.
      if (/^\d+$/.test(trimmed)) {
        const position = Number(trimmed)
        return position >= 1 && position <= films.length ? films[position - 1]!.filmId : null
      }
      const exact = films.find((entry): boolean => entry.filmId === trimmed)
      if (exact !== undefined) return exact.filmId
      const needle = trimmed.toLowerCase()
      // Newest match wins: a repeated title fragment means the latest film.
      for (let index = films.length - 1; index >= 0; index -= 1) {
        const entry = films[index]!
        if (entry.title.toLowerCase().includes(needle)) return entry.filmId
      }
      return null
    },

    touchFilm(roomId: string, filmId: string): void {
      const index = readIndex(roomId)
      const entry = index.films.find((candidate): boolean => candidate.filmId === filmId)
      if (entry === undefined) return
      entry.updatedAt = Date.now()
      writeIndex(roomId, index)
    },

    removeFilms(roomId: string): void {
      const dir = memoryDir(roomId)
      try {
        rmSync(join(dir, 'films'), { recursive: true, force: true })
        rmSync(indexPath(roomId), { force: true })
      } catch {
        // Degrade-safe: a failed purge never throws into the relay path.
      }
    },

    filmDir,
  }
}
