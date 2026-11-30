/**
 * Token dataflow runtime — inbound priority queue (Phase 3 §7.2-1).
 *
 * Higher {@link ExecToken.priority} pops first; equal priorities pop in
 * arrival order (FIFO tie-break via a monotonic `seq`). Implementation note:
 * a linear max-scan rather than a binary heap — run-scale queues are tiny
 * (storyboard bundles number in the tens, the 200-node stress fans out at
 * most a few hundred deliveries per node), so O(n) pop keeps the code
 * trivially auditable, which the parity gate (df09) values over microspeed.
 *
 * @module dsh-movie-gateway/movie-executor/dataflow/queue
 */

import type { ExecToken } from '@dsh-movie/protocol'
import type { QueuedToken, TokenPriorityQueue } from './types.ts'

/**
 * Create an empty inbound priority queue.
 * @returns a fresh {@link TokenPriorityQueue}.
 */
export function createTokenPriorityQueue(): TokenPriorityQueue {
  const entries: QueuedToken[] = []
  let nextSeq = 0

  return {
    push(token: ExecToken): void {
      entries.push({ token, seq: nextSeq++ })
    },
    pop(): QueuedToken | undefined {
      let best = -1
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i] as QueuedToken
        const current = entries[best] as QueuedToken | undefined
        if (
          current === undefined ||
          entry.token.priority > current.token.priority ||
          (entry.token.priority === current.token.priority && entry.seq < current.seq)
        ) {
          best = i
        }
      }
      if (best < 0) return undefined
      return entries.splice(best, 1)[0]
    },
    peek(): QueuedToken | undefined {
      let best: QueuedToken | undefined
      for (const entry of entries) {
        if (
          best === undefined ||
          entry.token.priority > best.token.priority ||
          (entry.token.priority === best.token.priority && entry.seq < best.seq)
        ) {
          best = entry
        }
      }
      return best
    },
    get size(): number {
      return entries.length
    },
  }
}
