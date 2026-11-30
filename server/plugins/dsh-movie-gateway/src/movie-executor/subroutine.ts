/**
 * Subroutine compilation (Phase 3 §7.5, df17b).
 *
 * A **subroutine** is a semantic node group (df17a) compiled into a callable
 * sub-graph with a token in/out boundary: its **entry** points (members fed
 * from OUTSIDE the group) bind the call site's inbound tokens, and its **exit**
 * points (members feeding outside) yield the results. Compilation is pure and
 * offline — it reads only the prompt graph's `properties.groupId` stamps and
 * link tuples — and produces a self-contained {@link Subroutine} the Import
 * node runs on the token runtime.
 *
 * Boundary rewrite: every group-crossing INBOUND edge (an external producer →
 * an entry member's slot) is redirected to a synthetic `SubroutineInput` source
 * node (`__sub_in_<i>`), so the compiled `runGraph` is closed — the engine seeds
 * those synthetics and the Import call binds one argument token to each, in
 * order. Group-crossing OUTBOUND edges need no rewrite: their external consumers
 * are simply absent from `runGraph`, so an exit member's emission is collected
 * from its outbound cache after the run. **Arity** = (#entry bindings, #exit
 * members); admission requires the call site to match (§7.5).
 *
 * This module owns NO execution — the nested token run lives in
 * `dataflow/subroutine-runner.ts` (which may import the engine without a cycle,
 * since this module imports types only).
 *
 * @module dsh-movie-gateway/movie-executor/subroutine
 */

import type { ExecToken, PromptGraph, PromptGraphNode } from '@dsh-movie/protocol'
import type { CoreBinding, CoreSeams, TokenEmission } from './dataflow/types.ts'
import { groupExitNodes, groupsOf } from './groups.ts'

/** The class type of the synthetic per-argument injection source. */
export const SUBROUTINE_INPUT_CLASS = 'SubroutineInput'

/** The synthetic node-id prefix for an argument injection source. */
const INPUT_NODE_PREFIX = '__sub_in_'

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

/** One entry binding: the call-site argument index → an entry member's slot. */
export interface SubroutineBinding {
  /** Positional argument index (0-based) at the call site. */
  index: number
  /** The member node the argument token is injected into. */
  entryNode: string
  /** The member's input slot that receives the token. */
  slot: string
  /** The synthetic `SubroutineInput` source id feeding that slot. */
  inputNodeId: string
}

/** A group compiled into a callable sub-graph with a token in/out boundary. */
export interface Subroutine {
  /** Stable name (the group title, or an explicit override). */
  name: string
  /** The source group id. */
  groupId: number
  /** Group title carried from the visual box. */
  title: string
  /** Member node ids, in graph order. */
  memberIds: string[]
  /** Members that bind an inbound argument (fed from outside the group). */
  entryNodes: string[]
  /** Members whose emissions are collected as results (feed outside). */
  exitNodes: string[]
  /** The callable boundary size admission checks against the call site. */
  arity: { inputs: number; outputs: number }
  /** Ordered entry bindings (argument index → entry member slot). */
  bindings: SubroutineBinding[]
  /** The closed, runnable sub-graph (members + synthetic input sources). */
  runGraph: PromptGraph
}

/**
 * Compile a semantic group into a callable {@link Subroutine}.
 * @param graph - the host prompt graph carrying the `groupId` stamps.
 * @param groupId - the group to compile.
 * @param name - optional name override (defaults to the group title, else
 *   `subroutine:<groupId>`).
 * @returns the compiled subroutine, or `undefined` when the group is unknown
 *   or empty.
 */
export function compileSubroutine(graph: PromptGraph, groupId: number, name?: string | undefined): Subroutine | undefined {
  const manifest = groupsOf(graph).find((m): boolean => m.groupId === groupId)
  if (manifest === undefined || manifest.memberIds.length === 0) return undefined
  const memberSet = new Set(manifest.memberIds)
  const exitNodes = groupExitNodes(graph, groupId)

  // Copy each member into the closed run-graph, rewriting group-crossing
  // inbound edges to synthetic argument sources as we go.
  const runGraph: PromptGraph = {}
  const bindings: SubroutineBinding[] = []
  const entryNodes: string[] = []
  for (const id of manifest.memberIds) {
    const node: PromptGraphNode | undefined = graph[id]
    if (node === undefined) continue
    const inputs: Record<string, unknown> = {}
    const bindingsBefore = bindings.length
    for (const [slot, value] of Object.entries((node.inputs ?? {}) as Record<string, unknown>)) {
      inputs[slot] = rewriteSlot(graph, id, slot, value, memberSet, bindings)
    }
    runGraph[id] = {
      class_type: node.class_type,
      inputs,
      ...(node._meta === undefined ? {} : { _meta: node._meta }),
      ...(node.properties === undefined ? {} : { properties: node.properties }),
    }
    // A member is an entry point iff at least one of its slots gained a binding
    // (i.e. it carried a group-crossing inbound edge).
    if (bindings.length > bindingsBefore) entryNodes.push(id)
  }

  // Materialize the synthetic argument sources (input-less → engine-seeded).
  for (const binding of bindings) {
    runGraph[binding.inputNodeId] = { class_type: SUBROUTINE_INPUT_CLASS, inputs: {} }
  }

  const resolvedName = name !== undefined && name !== '' ? name : manifest.title !== '' ? manifest.title : `subroutine:${String(groupId)}`
  return {
    name: resolvedName,
    groupId,
    title: manifest.title,
    memberIds: [...manifest.memberIds],
    entryNodes,
    exitNodes,
    arity: { inputs: bindings.length, outputs: exitNodes.length },
    bindings,
    runGraph,
  }
}

/**
 * Rewrite one input slot's links: an internal link is kept verbatim; every
 * group-crossing link is redirected to a fresh synthetic argument source and
 * recorded as the next binding. Widget literals pass through untouched.
 */
function rewriteSlot(
  graph: PromptGraph,
  id: string,
  slot: string,
  value: unknown,
  memberSet: ReadonlySet<string>,
  bindings: SubroutineBinding[],
): unknown {
  const rewriteOne = (tuple: [string | number, number]): [string | number, number] => {
    const sourceId = String(tuple[0])
    // Internal edge (source is a member) or a dangling reference → keep verbatim.
    if (memberSet.has(sourceId) || graph[sourceId] === undefined) return tuple
    const index = bindings.length
    const inputNodeId = `${INPUT_NODE_PREFIX}${String(index)}`
    bindings.push({ index, entryNode: id, slot, inputNodeId })
    return [inputNodeId, 0]
  }
  if (isLink(value)) return rewriteOne(value)
  if (Array.isArray(value) && value.length > 0 && value.every(isLink)) {
    return (value as Array<[string | number, number]>).map(rewriteOne)
  }
  return value
}

/**
 * Admission: does the call site supply exactly the subroutine's input arity?
 * @param sub - the compiled subroutine.
 * @param callSiteInputs - the number of argument tokens bound at the call.
 * @returns `{ ok: true }` or `{ ok: false, problem }` naming the mismatch.
 */
export function checkSubroutineArity(sub: Subroutine, callSiteInputs: number): { ok: true } | { ok: false; problem: string } {
  if (callSiteInputs === sub.arity.inputs) return { ok: true }
  return {
    ok: false,
    problem: `subroutine '${sub.name}' expects ${String(sub.arity.inputs)} input(s), call site provided ${String(callSiteInputs)}`,
  }
}

/** The result of running a compiled subroutine once. */
export interface SubroutineRunResult {
  /** The collected exit emissions to fan out of the Import node. */
  emissions: TokenEmission[]
  /** Short display artifact for the `executed` frame / job log. */
  artifact: string
}

/**
 * Runs a compiled subroutine sub-graph on the token runtime: binds one argument
 * token per entry binding, executes the members through their registered
 * adapters, and collects the exit members' emissions. Implemented in
 * `dataflow/subroutine-runner.ts` (nested `runDataflow`); declared here so the
 * core factory can depend on it without an engine import cycle.
 */
export interface SubroutineRunner {
  (sub: Subroutine, inputs: readonly ExecToken[], binding: CoreBinding, seams: CoreSeams): Promise<SubroutineRunResult>
}

/**
 * Resolves a subroutine by name from the room workspace or a catalog (§7.5).
 * Absent without a workspace/catalog bridge, so an Import fails loudly rather
 * than silently no-op'ing.
 */
export interface SubroutineResolver {
  (name: string): Subroutine | undefined | Promise<Subroutine | undefined>
}
