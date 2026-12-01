/**
 * Leg B executor prompt validation (Phase-3 P3-M4 §6, Phase-5 D2).
 *
 * Validates a flattened ComfyUI prompt graph before it is scheduled: every
 * `class_type` must be in the executor {@link registry}, node specs may carry
 * only the known keys (`class_type`, `inputs`, `_meta`, `properties`), and every link input
 * `[sourceId, slotIndex]` must reference an existing node and an in-range output
 * slot. Phase-5 D2 adds the link *type-compatibility* check: when both endpoint
 * slots are declared by protocol schemas, the source output type must be
 * assignable to the target input type per `slotCompatible` (subtypes flow up,
 * the wildcard `*` matches anything). The result mirrors the ComfyUI `/prompt`
 * `node_errors` shape so the gateway can return it verbatim on a 400.
 *
 * @module dsh-movie-gateway/movie-executor/validate
 */

import { slotCompatible, type PromptGraph, type PromptGraphNode } from '@dsh-movie/protocol'
import { classTypeOutputs, inputSlotSchema, isKnownClassType, mergesOutputs, outputSlotSchema } from './registry.ts'

/** The per-node error bundle returned in a failed validation. */
export interface NodeError {
  /** The node's declared `class_type` (empty when missing/invalid). */
  class_type: string
  /** Human-readable validation errors for this node. */
  errors: string[]
}

/** The outcome of validating one prompt graph. */
export type PromptValidation =
  | { ok: true }
  | { ok: false; nodeErrors: Record<string, NodeError> }

/** Node-spec keys the executor accepts (anything else is rejected). */
const ALLOWED_NODE_KEYS: ReadonlySet<string> = new Set(['class_type', 'inputs', '_meta', 'properties'])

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
 * Validate a flattened prompt graph against the executor registry.
 * @param graph - the `POST /prompt` execution graph.
 * @returns `{ ok: true }`, or `{ ok: false, nodeErrors }` keyed by node id.
 */
export function validatePromptGraph(graph: PromptGraph): PromptValidation {
  if (typeof graph !== 'object' || graph === null) {
    return { ok: false, nodeErrors: { '': { class_type: '', errors: ['prompt graph must be an object'] } } }
  }

  const nodeErrors: Record<string, NodeError> = {}
  const addError = (id: string, classType: string, message: string): void => {
    const existing = nodeErrors[id]
    if (existing === undefined) {
      nodeErrors[id] = { class_type: classType, errors: [message] }
    } else {
      existing.errors.push(message)
    }
  }

  for (const id of Object.keys(graph)) {
    const node: PromptGraphNode | undefined = graph[id]
    if (typeof node !== 'object' || node === null) {
      addError(id, '', 'node must be an object')
      continue
    }

    const classType: string = node.class_type
    for (const key of Object.keys(node)) {
      if (!ALLOWED_NODE_KEYS.has(key)) addError(id, classType, `unknown node key "${key}"`)
    }
    if (typeof classType !== 'string' || !isKnownClassType(classType)) {
      addError(id, String(classType), `unknown class_type "${String(classType)}"`)
      continue
    }

    const inputs: unknown = node.inputs
    if (typeof inputs !== 'object' || inputs === null) {
      addError(id, classType, 'node.inputs must be an object')
      continue
    }

    for (const [inputKey, value] of Object.entries(inputs as Record<string, unknown>)) {
      // A variadic input slot carries an ORDERED list of link tuples (link-
      // creation order = composition order); a single-link slot carries exactly
      // one tuple. Anything else is a widget literal: nothing to validate here.
      const links: ReadonlyArray<[string | number, number]> = isLink(value)
        ? [value]
        : Array.isArray(value) && value.length > 0 && value.every(isLink)
          ? (value as Array<[string | number, number]>)
          : []
      if (links.length === 0) continue
      if (links.length > 1 && inputSlotSchema(classType, inputKey)?.variadic !== true) {
        addError(id, classType, `input "${inputKey}" carries ${links.length} links but the slot is not variadic`)
        continue
      }
      for (const tuple of links) {
        const sourceId = String(tuple[0])
        const slot = tuple[1]
        if (!Object.prototype.hasOwnProperty.call(graph, sourceId)) {
          addError(id, classType, `input "${inputKey}" links to missing node "${sourceId}"`)
          continue
        }
        const sourceNode: PromptGraphNode | undefined = graph[sourceId]
        // df14a N-way Switch: a merged-output source's real fan-out width comes
        // from the wired edges, not its nominal schema `outputs` (only a type
        // template), so ANY non-negative slot index is a valid edge sequence
        // number — skip the static upper-bound check but still reject negatives.
        const mergedSource = sourceNode !== undefined && mergesOutputs(sourceNode.class_type)
        const sourceOutputs = sourceNode === undefined ? undefined : classTypeOutputs(sourceNode.class_type)
        if (slot < 0 || (!mergedSource && sourceOutputs !== undefined && slot >= sourceOutputs.length)) {
          addError(id, classType, `input "${inputKey}" links to out-of-range slot ${slot} on node "${sourceId}"`)
          continue
        }
        // D2 type compatibility: only when both endpoints are protocol-declared
        // slots (canned demo nodes and free-form input keys stay range-checked).
        const sourceType = sourceNode === undefined ? undefined : outputSlotSchema(sourceNode.class_type, slot)?.type
        const targetType = inputSlotSchema(classType, inputKey)?.type
        if (sourceType !== undefined && targetType !== undefined && !slotCompatible(sourceType, targetType)) {
          addError(id, classType, `input "${inputKey}" type mismatch: ${sourceType} (node "${sourceId}" slot ${slot}) is not assignable to ${targetType}`)
        }
      }
    }
  }

  return Object.keys(nodeErrors).length === 0 ? { ok: true } : { ok: false, nodeErrors }
}
