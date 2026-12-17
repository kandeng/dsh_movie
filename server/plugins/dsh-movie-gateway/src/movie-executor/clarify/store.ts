/**
 * Belief-card persistence (Task 1).
 *
 * A deliberately tiny file-backed store: one `clarify.json` sidecar inside each
 * room's existing `memory/` directory, so cards live, die, and get inspected
 * exactly like the dialogue memory next to them. It does NOT extend the
 * {@link WorkspaceMemory} interface — the clarify controller owns this file
 * outright, which keeps the classic controller and memory contract untouched.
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
import type { BeliefCard } from './belief.ts'

/** The per-room belief-card store surface. */
export interface ClarifyStore {
  /** Read a room's persisted card, or `null` when absent/corrupt. */
  load(roomId: string): BeliefCard | null
  /** Persist a room's card atomically. */
  save(roomId: string, card: BeliefCard): void
  /** Remove a room's persisted card (no-op when absent). */
  clear(roomId: string): void
  /** The absolute file path backing a room's card (for diagnostics/tests). */
  path(roomId: string): string
}

/**
 * Create a file-backed clarify-card store rooted at the workspace root — the
 * same root the memory manager uses, so cards land in `<root>/room-<id>/memory/
 * clarify.json` beside `dialogue.json`.
 * @param root - absolute workspace root directory.
 * @returns the {@link ClarifyStore}.
 */
export function createClarifyStore(root: string): ClarifyStore {
  function filePath(roomId: string): string {
    return join(root, sanitizeRoom(roomId), 'memory', 'clarify.json')
  }

  function load(roomId: string): BeliefCard | null {
    try {
      const file = filePath(roomId)
      if (!existsSync(file)) return null
      return JSON.parse(readFileSync(file, 'utf8')) as BeliefCard
    } catch {
      // Corrupt card: behave as if none exists rather than poisoning the room.
      return null
    }
  }

  function save(roomId: string, card: BeliefCard): void {
    const file = filePath(roomId)
    mkdirSync(join(file, '..'), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(card), 'utf8')
    renameSync(tmp, file)
  }

  function clear(roomId: string): void {
    const file = filePath(roomId)
    if (!existsSync(file)) return
    try {
      rmSync(file)
    } catch {
      /* best effort: a stale card is harmless until the next save */
    }
  }

  return { load, save, clear, path: filePath }
}
