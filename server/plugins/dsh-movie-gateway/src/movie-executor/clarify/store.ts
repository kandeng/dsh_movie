/**
 * Belief-card persistence (Task 1).
 *
 * A deliberately tiny file-backed store: one `clarify.json` sidecar inside each
 * FILM's directory (`<root>/room-<id>/memory/films/<filmId>/clarify.json`), so a
 * room that produces several films — sequentially or intertwined — keeps one
 * independent card per film and an unfinished film can be picked up again later.
 * Cards live, die, and get inspected exactly like the film's plan record next to
 * them. It does NOT extend the {@link WorkspaceMemory} interface — the clarify
 * controller owns this file outright, which keeps the memory contract untouched.
 *
 * Durability model mirrors `workspace-store.ts`: writes go through a temp file
 * plus atomic rename, and every read degrades to `null` on any failure (a
 * corrupt card costs one conversation's worth of state, never a crash).
 *
 * @module clarify/store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { sanitizeRoom } from '../../workspace-store.ts'
import { sanitizeFilm } from '../film-store.ts'
import type { BeliefCard } from './belief.ts'

/** The per-film belief-card store surface. */
export interface ClarifyStore {
  /** Read one film's persisted card, or `null` when absent/corrupt. */
  load(roomId: string, filmId: string): BeliefCard | null
  /** Persist one film's card atomically. */
  save(roomId: string, filmId: string, card: BeliefCard): void
  /** Remove one film's persisted card (no-op when absent). */
  clear(roomId: string, filmId: string): void
  /** The absolute file path backing one film's card (for diagnostics/tests). */
  path(roomId: string, filmId: string): string
}

/**
 * Create a file-backed clarify-card store rooted at the workspace root — the
 * same root the memory manager and the film index use, so a card lands in
 * `<root>/room-<id>/memory/films/<filmId>/clarify.json` beside that film's
 * `plan.json`.
 * @param root - absolute workspace root directory.
 * @returns the {@link ClarifyStore}.
 */
export function createClarifyStore(root: string): ClarifyStore {
  function filePath(roomId: string, filmId: string): string {
    return join(root, sanitizeRoom(roomId), 'memory', 'films', sanitizeFilm(filmId), 'clarify.json')
  }

  function load(roomId: string, filmId: string): BeliefCard | null {
    try {
      const file = filePath(roomId, filmId)
      if (!existsSync(file)) return null
      return JSON.parse(readFileSync(file, 'utf8')) as BeliefCard
    } catch {
      // Corrupt card: behave as if none exists rather than poisoning the film.
      return null
    }
  }

  function save(roomId: string, filmId: string, card: BeliefCard): void {
    const file = filePath(roomId, filmId)
    mkdirSync(join(file, '..'), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(card), 'utf8')
    renameSync(tmp, file)
  }

  function clear(roomId: string, filmId: string): void {
    const file = filePath(roomId, filmId)
    if (!existsSync(file)) return
    try {
      rmSync(file)
    } catch {
      /* best effort: a stale card is harmless until the next save */
    }
  }

  return { load, save, clear, path: filePath }
}
