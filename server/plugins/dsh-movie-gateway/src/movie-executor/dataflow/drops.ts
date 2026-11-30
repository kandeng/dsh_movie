/**
 * Token dataflow runtime — drop ledger (Phase 3 §7.4 termination exactness).
 *
 * Every delivery that is notified but never enqueued MUST be accounted here
 * (predicate rejection, dedup hit, backpressure shed), so the idle check
 * "all queues empty ∧ zero in-flight ∧ zero pending" can never mistake a
 * dropped token for a missing one. Records double as diagnostics and as the
 * journal seed for the df15 replay workstream.
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/drops
 */

import type { DropLedger, DropReason, DropRecord } from './types.ts'

/**
 * Create an empty drop ledger.
 * @returns a fresh {@link DropLedger}.
 */
export function createDropLedger(): DropLedger {
  const records: DropRecord[] = []

  return {
    record(drop: DropRecord): void {
      records.push(drop)
    },
    count(reason?: DropReason | undefined): number {
      if (reason === undefined) return records.length
      return records.filter((record): boolean => record.reason === reason).length
    },
    list(): readonly DropRecord[] {
      return records
    },
  }
}
