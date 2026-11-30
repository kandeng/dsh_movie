/**
 * Semantic node-group model (Phase 3 §7.5, df17a).
 *
 * The canvas group box ({@link WorkflowGroup}) is aesthetic-only geometry the
 * executor never sees. At flatten time `workflowToPrompt` resolves each box
 * against node positions and stamps its members with `properties.groupId` (the
 * box index) + `properties.groupTitle`. This module rebuilds the group manifest
 * from those stamps and derives each group's **entry** nodes (members fed from
 * outside the group, or internal sources) and **exit** nodes (members feeding
 * outside, or internal sinks) — the sub-routine boundary the Loop/Switch control
 * nodes (df14) and subroutine compilation (df17b) drive.
 *
 * Pure + offline: it reads only the prompt graph's `properties` and link tuples.
 *
 * @module dsh-movie-gateway/movie-executor/groups
 */

import type { NodeGroupManifest, PromptGraph, PromptGraphNode } from '@dsh-movie/protocol'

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
 * Every inbound source id for a node, in link order. A variadic slot carries an
 * ordered list of tuples; a single slot carries one tuple; widget literals are
 * ignored. Self-links are skipped (they are not group-crossing edges).
 * @param graph - the prompt graph.
 * @param nodeId - the node whose inbound edges to collect.
 * @returns the distinct upstream node ids feeding `nodeId`.
 */
function inboundSources(graph: PromptGraph, nodeId: string): string[] {
  const node: PromptGraphNode | undefined = graph[nodeId]
  const inputs: unknown = node?.inputs
  if (typeof inputs !== 'object' || inputs === null) return []
  const sources: string[] = []
  const push = (value: unknown): void => {
    if (isLink(value)) {
      const sourceId = String(value[0])
      if (sourceId !== nodeId) sources.push(sourceId)
      return
    }
    if (Array.isArray(value)) for (const item of value) push(item)
  }
  for (const value of Object.values(inputs as Record<string, unknown>)) push(value)
  return sources
}

/**
 * The group id a node was stamped with at flatten time, if any.
 * @param graph - the prompt graph.
 * @param nodeId - the node to look up.
 * @returns the numeric `properties.groupId`, or `undefined` when ungrouped.
 */
export function groupOf(graph: PromptGraph, nodeId: string): number | undefined {
  const raw = graph[nodeId]?.properties?.groupId
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

/**
 * Rebuild every semantic group manifest from the flatten-time `groupId` stamps.
 * @param graph - the prompt graph.
 * @returns the group manifests, ordered by `groupId`, each listing its members
 *   in graph (insertion) order. Empty when no node carries a group stamp.
 */
export function groupsOf(graph: PromptGraph): NodeGroupManifest[] {
  const byId = new Map<number, NodeGroupManifest>()
  for (const nodeId of Object.keys(graph)) {
    const gid = groupOf(graph, nodeId)
    if (gid === undefined) continue
    let manifest = byId.get(gid)
    if (manifest === undefined) {
      const rawTitle = graph[nodeId]?.properties?.groupTitle
      manifest = { groupId: gid, title: typeof rawTitle === 'string' ? rawTitle : '', memberIds: [] }
      byId.set(gid, manifest)
    }
    manifest.memberIds.push(nodeId)
  }
  return [...byId.values()].sort((a, b): number => a.groupId - b.groupId)
}

/**
 * A group's entry nodes: members that receive a token from OUTSIDE the group.
 * When no member is externally fed (a closed sub-graph), it falls back to the
 * members with no inbound links at all (the group's internal sources), so a
 * driver always has a well-defined place to inject tokens.
 * @param graph - the prompt graph.
 * @param groupId - the group to inspect.
 * @returns entry member ids, in graph order. Empty for an unknown/empty group.
 */
export function groupEntryNodes(graph: PromptGraph, groupId: number): string[] {
  const members = groupsOf(graph).find((m): boolean => m.groupId === groupId)?.memberIds ?? []
  if (members.length === 0) return []
  const memberSet = new Set(members)
  const external: string[] = []
  const sources: string[] = []
  for (const id of members) {
    const inbound = inboundSources(graph, id)
    if (inbound.some((src): boolean => !memberSet.has(src))) external.push(id)
    else if (inbound.length === 0) sources.push(id)
  }
  return external.length > 0 ? external : sources
}

/**
 * A group's exit nodes: members that feed a token to OUTSIDE the group. When no
 * member feeds outward (a closed sub-graph), it falls back to the members with
 * no outbound links (the group's internal sinks), so a collector always has a
 * well-defined place to gather results.
 * @param graph - the prompt graph.
 * @param groupId - the group to inspect.
 * @returns exit member ids, in graph order. Empty for an unknown/empty group.
 */
export function groupExitNodes(graph: PromptGraph, groupId: number): string[] {
  const members = groupsOf(graph).find((m): boolean => m.groupId === groupId)?.memberIds ?? []
  if (members.length === 0) return []
  const memberSet = new Set(members)
  // Build each member's outbound edge set from the whole graph's inbound edges.
  const outbound = new Map<string, string[]>()
  for (const id of Object.keys(graph)) {
    for (const src of inboundSources(graph, id)) {
      const list = outbound.get(src)
      if (list === undefined) outbound.set(src, [id])
      else list.push(id)
    }
  }
  const external: string[] = []
  const sinks: string[] = []
  for (const id of members) {
    const outs = outbound.get(id) ?? []
    if (outs.some((dst): boolean => !memberSet.has(dst))) external.push(id)
    else if (outs.length === 0) sinks.push(id)
  }
  return external.length > 0 ? external : sinks
}
