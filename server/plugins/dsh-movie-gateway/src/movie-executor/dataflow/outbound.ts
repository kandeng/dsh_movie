/**
 * Token dataflow runtime — outbound pub-sub cache (Phase 3 §7.2-2).
 *
 * The append-only per-run payload store that doubles as the pull backlog:
 * fan-out notifications carry only a {@link TokenPointer}; the consumer
 * resolves the payload through {@link OutboundCache.at}. Every delivery token
 * is appended (one entry per `(emission, link)` pair), so the backlog is also
 * the honest record of "what this node sent to whom" — the journal seed for
 * the df15 replay workstream. Only the `Cache` class additionally persists
 * its backlog through the Leg C `cache/*` surface (df05).
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/outbound
 */

import type { ExecToken } from '@dsh-movie/protocol'
import type { OutboundCache } from './types.ts'

/**
 * Create an empty outbound cache.
 * @returns a fresh {@link OutboundCache}.
 */
export function createOutboundCache(): OutboundCache {
  const backlog: ExecToken[] = []

  return {
    append(token: ExecToken): number {
      backlog.push(token)
      return backlog.length - 1
    },
    at(index: number): ExecToken | undefined {
      return backlog[index]
    },
    list(): readonly ExecToken[] {
      return backlog
    },
    get length(): number {
      return backlog.length
    },
  }
}
