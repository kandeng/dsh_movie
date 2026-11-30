/**
 * Token dataflow runtime — server-side node badge aggregation (df07).
 *
 * The engine reports per-TOKEN events; the client's node badges want per-NODE
 * state. This tracker folds `executing` / `executed` / `failed` token events
 * into one {@link NodeBadge} per node:
 *
 * - `status` — `running` while any firing is in flight, `success` once every
 *   observed firing completed, `error` on the first rejection (sticky: a node
 *   that failed never flips back to success within the run).
 * - `doneTokens` — completed firings (a node may fire many times: bundle
 *   streaming, Cache replays, future Loop nodes).
 * - `expectedTokens` — best-effort expectation; 0 = unknown (fan-out counts
 *   are dynamic, so only the seed/source count of 1 is statically known).
 *   The badge UI treats `doneTokens/expectedTokens` as a fraction only when
 *   `expectedTokens > 0`, else it shows the running spinner.
 *
 * Kept server-side (Phase 3 §7.6): the Leg B envelope stays the batch-compatible
 * per-token stream, and a future `badge` frame (or the job summary) can ship the
 * snapshot without touching the client's `useExecStatus` state machine.
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/badges
 */

import type { NodeBadge } from './types.ts'

/** Folds per-token engine events into per-node badge state. */
export interface BadgeTracker {
  /** One firing started on `nodeId`. */
  executing(nodeId: string): void
  /** One firing completed on `nodeId`. */
  executed(nodeId: string): void
  /** One firing was rejected on `nodeId` (sticky error). */
  failed(nodeId: string): void
  /** Statically-known expectation (e.g. 1 for seeded sources). */
  expect(nodeId: string, expectedTokens: number): void
  /** The current per-node badge snapshot (plain object, frame-ready). */
  snapshot(): Record<string, NodeBadge>
}

/**
 * Create one badge tracker for a run.
 * @returns the tracker (not thread-safe by design; the host loop is single-threaded).
 */
export function createBadgeTracker(): BadgeTracker {
  const badges = new Map<string, NodeBadge>()
  const badgeOf = (nodeId: string): NodeBadge => {
    let badge = badges.get(nodeId)
    if (badge === undefined) {
      badge = { status: 'idle', doneTokens: 0, expectedTokens: 0 }
      badges.set(nodeId, badge)
    }
    return badge
  }
  return {
    executing(nodeId: string): void {
      badgeOf(nodeId).status = 'running'
    },
    executed(nodeId: string): void {
      const badge = badgeOf(nodeId)
      badge.doneTokens += 1
      if (badge.status !== 'error') badge.status = 'success'
    },
    failed(nodeId: string): void {
      badgeOf(nodeId).status = 'error'
    },
    expect(nodeId: string, expectedTokens: number): void {
      badgeOf(nodeId).expectedTokens = expectedTokens
    },
    snapshot(): Record<string, NodeBadge> {
      return Object.fromEntries(badges)
    },
  }
}
