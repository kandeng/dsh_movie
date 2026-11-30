/**
 * Leg B executor topological sort (Phase-3 P3-M4, design doc §6).
 *
 * Orders a flattened prompt graph for execution with Kahn's algorithm over the
 * link edges (`inputs[*] = [sourceId, slotIndex]`): a node runs only after every
 * node it links from. When the graph has a cycle the unorderable remainder is
 * returned so the gateway can reject the prompt.
 *
 * @module dsh-movie-gateway/movie-executor/topo
 */

import type { PromptGraph, PromptGraphNode } from '@dsh-movie/protocol'

/** The outcome of a topological sort. */
export type TopoSortResult =
  | { ok: true; order: string[] }
  | { ok: false; cycle: string[] }

/**
 * Guarded-cycle admission (Phase 3 §7, df14c) — LIVE.
 *
 * The token dataflow runtime executes a cyclic graph safely when every back
 * edge passes through a GUARD node (a Loop node whose recurrence is bounded by
 * the engine's per-run budgets — `maxTokens`, `maxModelCallsPerNode`, watchdog —
 * and whose imported boolean skill can exit early). {@link topoSortGuarded}
 * excludes exactly the Loop recurrence back-edges (links landing on a Loop
 * `feedback` input) and requires the residual graph to be a DAG, so an
 * UNGUARDED cycle still fails the sort and is rejected.
 *
 * Admission is dataflow-runtime-ONLY: `handlePromptPost` calls
 * {@link topoSortGuarded} when `runtime === 'dataflow'` and the cycle-rejecting
 * {@link topoSort} on the batch walk (which has no firing budgets, so it keeps
 * rejecting ALL cycles regardless).
 */
export const GUARDED_CYCLES_ADMITTED: true = true

/**
 * Narrow an input value to a ComfyUI link tuple `[sourceId, slotIndex]`.
 * @param value - the raw input value.
 * @returns true when the value is a two-element link reference.
 */
function isLink(value: unknown): value is [string | number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (typeof value[0] === 'string' || typeof value[0] === 'number') &&
    typeof value[1] === 'number'
  )
}

/**
 * Topologically sort a prompt graph by its link edges (cycle-rejecting).
 *
 * Every link is treated as a dependency edge, so ANY cycle leaves an
 * unorderable remainder that names the nodes involved. This is the sort the
 * BATCH walk uses — it has no per-run firing budgets, so it must never admit a
 * cycle. The dataflow runtime uses {@link topoSortGuarded} instead, which drops
 * Loop recurrence back-edges before sorting.
 *
 * @param graph - the `POST /prompt` execution graph.
 * @returns `{ ok: true, order }` (sources first), or `{ ok: false, cycle }`
 *   listing the node ids that could not be ordered.
 */
export function topoSort(graph: PromptGraph): TopoSortResult {
  return kahn(graph, (): boolean => false)
}

/**
 * Topologically sort a prompt graph for the DATAFLOW runtime, admitting
 * Loop-guarded cycles (df14c).
 *
 * A Loop recurrence (group-last → Loop `feedback` → Loop `out` → group-entry) is
 * the ONE cycle shape the token engine executes safely: its per-run budgets
 * bound a runaway and its imported boolean guard can exit early. This variant
 * drops exactly the back-edges landing on a Loop node's `feedback` input, then
 * requires the residual graph to be a DAG. Any OTHER cycle (an unguarded one, or
 * a cycle that never threads a Loop `feedback`) survives the exclusion and fails
 * the sort, so it is still rejected.
 *
 * @param graph - the `POST /prompt` execution graph.
 * @returns `{ ok: true, order }` over the residual DAG (sources first), or
 *   `{ ok: false, cycle }` when an unguarded cycle remains.
 */
export function topoSortGuarded(graph: PromptGraph): TopoSortResult {
  return kahn(graph, (id: string, slot: string): boolean =>
    slot === 'feedback' && graph[id]?.class_type === 'Loop')
}

/**
 * Kahn's algorithm over the graph's link edges.
 * @param graph - the execution graph.
 * @param skipEdge - return true to EXCLUDE the edge landing on `id`'s `slot`
 *   from the dependency count (used to drop Loop recurrence back-edges).
 * @returns the sort result; the unorderable remainder names a cycle.
 */
function kahn(graph: PromptGraph, skipEdge: (id: string, slot: string) => boolean): TopoSortResult {
  const ids = Object.keys(graph)
  const indegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const id of ids) {
    indegree.set(id, 0)
    dependents.set(id, [])
  }

  for (const id of ids) {
    const node: PromptGraphNode | undefined = graph[id]
    const inputs: unknown = node?.inputs
    if (typeof inputs !== 'object' || inputs === null) continue
    for (const [slot, value] of Object.entries(inputs as Record<string, unknown>)) {
      if (skipEdge(id, slot)) continue
      if (!isLink(value)) continue
      const sourceId = String(value[0])
      if (sourceId === id) continue
      const list = dependents.get(sourceId)
      if (list === undefined) continue
      list.push(id)
      indegree.set(id, (indegree.get(id) ?? 0) + 1)
    }
  }

  const queue: string[] = ids.filter((id): boolean => (indegree.get(id) ?? 0) === 0)
  const order: string[] = []
  while (queue.length > 0) {
    const id = queue.shift()
    if (id === undefined) break
    order.push(id)
    for (const dependent of dependents.get(id) ?? []) {
      const remaining = (indegree.get(dependent) ?? 0) - 1
      indegree.set(dependent, remaining)
      if (remaining === 0) queue.push(dependent)
    }
  }

  if (order.length === ids.length) return { ok: true, order }
  // Every remaining cycle is a hard rejection for `topoSort`; for
  // `topoSortGuarded` it means an UNGUARDED cycle survived the Loop back-edge
  // exclusion. Either way the remainder names the nodes for the 400 payload.
  const cycle = ids.filter((id): boolean => (indegree.get(id) ?? 0) > 0)
  return { ok: false, cycle }
}
