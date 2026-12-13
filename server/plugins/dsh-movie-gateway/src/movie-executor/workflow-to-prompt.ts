/**
 * Server-side WorkflowGraph → PromptGraph flattener (plan/todo layer).
 *
 * A faithful port of the client canvas mapper (`client/web/src/canvas/graphMapper.ts`
 * `workflowToPrompt`) so the PlanExecutor's `run` step can execute the room's
 * committed HEAD graph WITHOUT a browser in the loop. The mapping rules mirror
 * the client exactly (so a wired canvas graph runs identically from either
 * submitter):
 *  - each node becomes a prompt entry keyed by `String(id)`;
 *  - linked inputs resolve to `[sourceNodeId, sourceSlotIndex]` tuples named
 *    from the node's input-slot schema (variadic slots carry the ORDERED link
 *    list; legacy duplicates keep last-wins);
 *  - widget values zip positionally with the type's widget schema (defaults
 *    fill missing slots);
 *  - a content-source node's `properties.contentRef.mxc` replaces a browser-only
 *    `blob:` value in its first widget;
 *  - `properties.importedSkills` and geometric group-box membership ride along
 *    in the prompt node's `properties`.
 *
 * The schema lookup is built from BOTH protocol catalogs (`MOVIE_NODES` +
 * `FUNCTIONAL_NODES`), exactly like the client's merged map.
 *
 * @module dsh-movie-gateway/movie-executor/workflow-to-prompt
 */

import {
  FUNCTIONAL_NODES,
  MOVIE_NODES,
  type MovieNodeSchema,
  type PromptGraph,
  type PromptGraphNode,
  type WorkflowGraph,
} from '@dsh-movie/protocol'

/** `class_type` → schema, merged from both catalogs (disjoint class types). */
const SCHEMA_BY_TYPE = new Map<string, MovieNodeSchema>(
  [...MOVIE_NODES, ...FUNCTIONAL_NODES].map((node): [string, MovieNodeSchema] => [node.classType, node]),
)

/** The `mxc://` content URI a content-source node carries beside its blob. */
interface ContentRefLike {
  /** Server-resolvable Matrix content URI. */
  mxc?: string
}

/**
 * Resolve canvas group-box membership geometrically (a node belongs to the
 * SMALLEST enclosing bounding box; `groupId` is the box's index in
 * `graph.groups`). Port of the client's `resolveGroupMembership`.
 */
function resolveGroupMembership(graph: WorkflowGraph): Map<number, { groupId: number; title: string }> {
  const membership = new Map<number, { groupId: number; title: string }>()
  const groups = graph.groups ?? []
  if (groups.length === 0) return membership
  for (const node of graph.nodes ?? []) {
    const [nx, ny] = node.pos ?? [0, 0]
    let best: { groupId: number; title: string; area: number } | undefined
    groups.forEach((group, index): void => {
      const [gx, gy, gw, gh] = group.bounding ?? [0, 0, 0, 0]
      const inside = nx >= gx && nx <= gx + gw && ny >= gy && ny <= gy + gh
      if (!inside) return
      const area = gw * gh
      if (best === undefined || area < best.area) {
        best = { groupId: index, title: group.title ?? '', area }
      }
    })
    if (best !== undefined) {
      const chosen = best as { groupId: number; title: string; area: number }
      membership.set(node.id, { groupId: chosen.groupId, title: chosen.title })
    }
  }
  return membership
}

/**
 * Flatten an editor {@link WorkflowGraph} into an execution {@link PromptGraph}.
 * Unlinked optional inputs are omitted — the gateway validator reports any
 * missing required link in its `node_errors` shape, and the D15 availability
 * gate handles an unbacked generator modality at run time.
 * @param graph - the committed workflow graph (the room HEAD snapshot).
 * @returns the flattened prompt graph ready for `admitPromptRun`.
 */
export function workflowToPrompt(graph: WorkflowGraph): PromptGraph {
  // `${toNode}:in:${toSlot}` → ordered `[sourceNodeId, sourceSlotIndex]` list
  // (graph.links order = link-creation order = composition order).
  const linkInputs = new Map<string, [string, number][]>()
  for (const tuple of graph.links ?? []) {
    const [, fromNode, fromSlot, toNode, toSlot] = tuple
    const key = `${Number(toNode)}:in:${Number(toSlot)}`
    const list = linkInputs.get(key)
    if (list === undefined) linkInputs.set(key, [[String(fromNode), Number(fromSlot)]])
    else list.push([String(fromNode), Number(fromSlot)])
  }

  const prompt: PromptGraph = {}
  const groupMembership = resolveGroupMembership(graph)
  for (const node of graph.nodes ?? []) {
    const schema = SCHEMA_BY_TYPE.get(node.type)
    const inputs: Record<string, unknown> = {}

    // Linked inputs, named from the input-slot schema (fall back to the
    // serialized slot names for an unknown class type).
    const inputDefs: readonly { name: string; variadic?: boolean }[] =
      schema?.inputs ?? (node.inputs ?? []).map((slot): { name: string } => ({ name: slot.name ?? '' }))
    inputDefs.forEach((slot, index): void => {
      const list = linkInputs.get(`${node.id}:in:${index}`)
      if (list === undefined || list.length === 0 || slot.name === '') return
      const variadic = slot.variadic === true
      inputs[slot.name] = list.length === 1 ? list[0] : variadic ? list : list[list.length - 1]
    })

    // Widget values zipped positionally with the widget schema.
    const values = Array.isArray(node.widgets_values) ? [...node.widgets_values] : []
    // Submit the server-resolvable `mxc://` ref in place of a browser-only blob.
    const refMxc = (node.properties?.['contentRef'] as ContentRefLike | undefined)?.mxc
    if (typeof refMxc === 'string' && refMxc.startsWith('mxc://') && values.length > 0) {
      values[0] = refMxc
    }
    for (const [index, widget] of (schema?.widgets ?? []).entries()) {
      const fallback = widget.default ?? (widget.type === 'COMBO' ? widget.options?.[0] ?? '' : '')
      inputs[widget.name] = values[index] ?? fallback
    }

    const spec: PromptGraphNode = { class_type: node.type, inputs }
    if (node.title !== undefined) spec._meta = { title: node.title }
    const props: Record<string, unknown> = {}
    const imported = node.properties?.['importedSkills']
    if (Array.isArray(imported) && imported.length > 0) props['importedSkills'] = imported
    const group = groupMembership.get(node.id)
    if (group !== undefined) {
      props['groupId'] = group.groupId
      props['groupTitle'] = group.title
    }
    if (Object.keys(props).length > 0) spec.properties = props
    prompt[String(node.id)] = spec
  }
  return prompt
}
