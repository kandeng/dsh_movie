/**
 * Editor-graph schema migrations (contract-as-code: pure functions only).
 *
 * When the node catalog unifies or retires an input slot, graphs saved BEFORE
 * the change still carry the old slot indices. The canvas load path is
 * schema-authoritative (a link whose target slot index is out of range for the
 * live schema is dropped), so stale indices would silently disconnect wires.
 * The gateway's workspace store therefore runs every graph it READS or WRITES
 * through {@link migrateGraph}: old rooms converge onto the current schema on
 * the next autosave/commit without ever rewriting immutable history files.
 *
 * Migration list (each step idempotent):
 *  1. Video Generator unified REF slot — the legacy two-input layout
 *     (`prompt` slot 0, `image` slot 1) collapsed into ONE variadic `in`
 *     slot 0 (type `REF`; the gateway adapter splits links by source output
 *     type). Links targeting slot 1 are remapped to slot 0 — composition
 *     order is preserved because a variadic slot resolves in link-creation
 *     order — and the stored node's `inputs` array is rewritten to the single
 *     unified slot, its PRIMARY `link` pointer set to the oldest link that
 *     still targets the node (matching the LiteGraph serialization shape).
 *  2. Image Generator `frameRole` retirement — the df18 storyboard loop and
 *     its widget are gone; stored `widgets_values` still carry the role at
 *     index 3 (both the legacy 4-widget schema and the interim 7-widget one),
 *     which would mis-zip onto `ratio`. Drop it so the remaining values
 *     re-align onto [mode, variant, model, ratio, resolution, stylePick].
 *  3. Cache `policy` retirement — the df18 `assemble` policy is gone; stored
 *     Cache nodes still hold that one-element `widgets_values`. Drop any value
 *     that is NOT a live `onRerun` option (df19 gave the Cache exactly one
 *     widget, `append`/`replace`) so a stale `policy` string can never be
 *     re-zipped onto it — while a genuine `onRerun` value survives.
 *
 * @module @dsh-movie/protocol/migrate
 */

import type { WorkflowGraph, WorkflowLinkTuple, WorkflowNode, WorkflowSlot } from './leg-b.ts'
import { FUNCTIONAL_NODES, REF_SLOT_TYPE } from './nodes.ts'

/** Class types whose saved graphs may use the legacy two-input layout. */
const UNIFIED_REF_CLASSES: ReadonlySet<string> = new Set(['VideoGenerator'])

/** The unified slot's name in the current schema (see `nodes.ts`). */
const UNIFIED_SLOT_NAME = 'in'

/** The legacy second (`image`) input slot index folded into slot 0. */
const LEGACY_SECOND_SLOT = 1

/** The retired df18 `frameRole` widget values (index 3 of the old schemas). */
const LEGACY_FRAME_ROLES: ReadonlySet<string> = new Set(['', 'FIRST', 'LAST'])

/** The stored index of the retired `frameRole` value. */
const LEGACY_FRAME_ROLE_INDEX = 3

/**
 * The Cache node's live `onRerun` options, read off the shipped schema so this
 * migration cannot drift from it (df19). A stored first widget value inside
 * this set is the CURRENT layout and is preserved; anything else (the retired
 * df18 `policy`, e.g. `assemble`) is dropped.
 */
const CACHE_RERUN_MODES: ReadonlySet<string> = new Set(
  (FUNCTIONAL_NODES.find((schema): boolean => schema.classType === 'Cache')?.widgets ?? [])
    .flatMap((widget): readonly string[] => (widget.name === 'onRerun' ? widget.options ?? [] : [])),
)

/**
 * Bring one editor graph up to the current node-catalog schema.
 * @param graph - the stored (possibly legacy) workflow graph.
 * @returns the migrated graph — the SAME object when nothing changed.
 */
export function migrateGraph(graph: WorkflowGraph): WorkflowGraph {
  if (typeof graph !== 'object' || graph === null || !Array.isArray(graph.nodes)) return graph
  // 2. Drop the retired ImageGenerator `frameRole` value (idempotent: after
  //    the splice index 3 holds a ratio like `16:9`, never a role literal).
  // 3. Drop a retired Cache `policy` value but KEEP a live `onRerun` value
  //    (idempotent: a surviving list is exactly one current-layout option).
  let rolesChanged = false
  const derolled: WorkflowNode[] = graph.nodes.map((node): WorkflowNode => {
    if (node.type === 'Cache') {
      if (!Array.isArray(node.widgets_values) || node.widgets_values.length === 0) return node
      const first = node.widgets_values[0]
      if (typeof first === 'string' && CACHE_RERUN_MODES.has(first)) {
        if (node.widgets_values.length === 1) return node
        rolesChanged = true
        return { ...node, widgets_values: [first] }
      }
      rolesChanged = true
      return { ...node, widgets_values: [] }
    }
    if (node.type !== 'ImageGenerator') return node
    const values = node.widgets_values
    if (!Array.isArray(values) || values.length < 4) return node
    const role = values[LEGACY_FRAME_ROLE_INDEX]
    if (typeof role !== 'string' || !LEGACY_FRAME_ROLES.has(role)) return node
    rolesChanged = true
    const next = values.slice()
    next.splice(LEGACY_FRAME_ROLE_INDEX, 1)
    return { ...node, widgets_values: next }
  })
  const unifiedIds = new Set<number>(
    derolled
      .filter((node): boolean => UNIFIED_REF_CLASSES.has(node.type))
      .map((node): number => node.id),
  )
  if (unifiedIds.size === 0) return rolesChanged ? { ...graph, nodes: derolled } : graph

  // 1a. Fold links targeting the legacy second slot onto the unified slot 0.
  let linksChanged = false
  const links: WorkflowLinkTuple[] = (graph.links ?? []).map((tuple): WorkflowLinkTuple => {
    const [linkId, from, fromSlot, to, toSlot, ...rest] = tuple
    if (!unifiedIds.has(Number(to)) || Number(toSlot) !== LEGACY_SECOND_SLOT) return tuple
    linksChanged = true
    return [linkId, from, fromSlot, to, 0, ...rest]
  })

  // The PRIMARY link pointer of a variadic slot is its OLDEST link
  // (link-creation order = composition order), per the WorkflowSlot contract.
  const primaryByNode = new Map<number, number>()
  for (const tuple of links) {
    const to = Number(tuple[3])
    const linkId = Number(tuple[0])
    const current = primaryByNode.get(to)
    if (current === undefined || linkId < current) primaryByNode.set(to, linkId)
  }

  // 1b. Rewrite stored per-node input arrays to the single unified slot.
  let nodesChanged = false
  const nodes: WorkflowNode[] = derolled.map((node): WorkflowNode => {
    if (!unifiedIds.has(node.id)) return node
    const stored = node.inputs ?? []
    const alreadyUnified =
      stored.length === 1 && stored[0]?.name === UNIFIED_SLOT_NAME && stored[0]?.type === REF_SLOT_TYPE
    // A node with no serialized inputs needs no rewrite: the schema-
    // authoritative load path synthesizes the slot list from the catalog.
    if (alreadyUnified || stored.length === 0) return node
    nodesChanged = true
    const slot: WorkflowSlot = { name: UNIFIED_SLOT_NAME, type: REF_SLOT_TYPE, link: primaryByNode.get(node.id) ?? null }
    return { ...node, inputs: [slot] }
  })

  if (!linksChanged && !nodesChanged && !rolesChanged) return graph
  return { ...graph, links, nodes }
}
