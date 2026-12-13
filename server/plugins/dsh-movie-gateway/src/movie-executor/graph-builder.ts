/**
 * Server-side Graph Builder facade (Phase-9 D3).
 *
 * The canvas workflow graph is DECLARATIVE DATA (`protocol/src/nodes.ts`
 * `MovieNodeSchema` + `leg-b.ts` `WorkflowGraph`), and its only mutator is the
 * pure, transactional {@link applyOpsToGraph} op-applier. Phase-5 D1 explicitly
 * rejected an OO class-per-node REPRESENTATION (the engine is class-type-agnostic;
 * the split criterion is lifecycle/ownership, never class count). This module
 * honours that: it adds NO new representation. It is a thin, typed FACADE that
 * gives programmatic callers (templates, the conversation controller) OO-style
 * ERGONOMICS — `addNode/connect/setWidget/group/validate/commit` — while every
 * mutation still flows through `apply-ops`, the SINGLE source of graph truth
 * shared with the client mapper. A builder therefore cannot diverge from the
 * client: the committed graph is byte-identical to the hand-assembled op-script
 * result (proved by `scripts/verify-builder.ts`).
 *
 * Design notes:
 *  - Ops are applied INCREMENTALLY (`applyOpsToGraph(working, [op])`), so the
 *    working graph is always exactly what `apply-ops` produces; node/link ids are
 *    allocated by `apply-ops` (never guessed), and `addNode` reads the real id
 *    back from `working.last_node_id`.
 *  - `connect` resolves slot indices by number OR name, checks D2 type
 *    compatibility (`slotCompatible`) BEFORE emitting the edge, and throws a
 *    {@link GraphBuildError} on an incompatible/out-of-range link (the "reject an
 *    incompatible link" acceptance).
 *  - `group` is geometry, not an op (the op catalog has no `group.add`): it adds a
 *    {@link WorkflowGroup} bounding box enclosing the member nodes, which
 *    `workflowToPrompt`'s `resolveGroupMembership` later stamps into the prompt —
 *    the named sub-graph hierarchical templates use.
 *
 * @module dsh-movie-gateway/movie-executor/graph-builder
 */

import {
  FUNCTIONAL_NODES,
  MOVIE_NODES,
  slotCompatible,
  type CanvasOp,
  type MovieNodeSchema,
  type WorkflowGraph,
  type WorkflowGroup,
} from '@dsh-movie/protocol'
import { applyOpsToGraph } from './apply-ops.ts'
import { workflowToPrompt } from './workflow-to-prompt.ts'
import { validatePromptGraph, type PromptValidation } from './validate.ts'

/** `class_type` -> schema across BOTH catalogs (same merge `apply-ops` uses). */
const SCHEMA_BY_TYPE = new Map<string, MovieNodeSchema>(
  [...MOVIE_NODES, ...FUNCTIONAL_NODES].map((node): [string, MovieNodeSchema] => [node.classType, node]),
)

/** Default node body size, matching `apply-ops`/the client mapper. */
const DEFAULT_SIZE: [number, number] = [230, 130]

/** Auto-layout grid geometry for nodes added without an explicit position. */
const LAYOUT_X0 = 40
const LAYOUT_Y0 = 40
const LAYOUT_DX = 300
const LAYOUT_DY = 180
const LAYOUT_COLS = 6
/** Padding a group bounding box leaves around its member nodes. */
const GROUP_PAD = 24

/** A handle to a node the builder has added (its real, applier-allocated id). */
export interface NodeHandle {
  /** The node id `apply-ops` allocated (stable for the builder's lifetime). */
  readonly id: number
  /** The node's `class_type` (schema lookups for connect/validate). */
  readonly classType: string
}

/** Options for {@link WorkflowGraphBuilder.addNode}. */
export interface AddNodeOptions {
  /** Widget-name -> value overrides applied at build time (and a `title` key). */
  props?: Record<string, unknown>
  /** A custom canvas title (surfaces as `node.title`). */
  title?: string
  /** An explicit canvas position; omitted = the auto-layout grid. */
  pos?: [number, number]
}

/** Options for {@link WorkflowGraphBuilder.connect}. */
export interface ConnectOptions {
  /** The source output slot, by index or name (default: the first output). */
  fromSlot?: number | string
  /** The target input slot, by index or name (default: the first input). */
  toSlot?: number | string
}

/** The outcome of {@link WorkflowGraphBuilder.commit}. */
export interface BuildResult {
  /** The committed graph (byte-identical to the equivalent `applyOpsToGraph`). */
  graph: WorkflowGraph
  /** The one-line D9 narration summary of every applied op. */
  summary: string
}

/** Raised when a builder operation cannot be satisfied (unknown type, bad link). */
export class GraphBuildError extends Error {
  /**
   * @param message - the human-readable failure reason.
   */
  constructor(message: string) {
    super(message)
    this.name = 'GraphBuildError'
  }
}

/** The empty graph a builder starts from when no base is supplied. */
export function emptyGraph(): WorkflowGraph {
  return { nodes: [] }
}

/** Resolve a schema by class type, throwing when the catalog does not know it. */
function requireSchema(classType: string): MovieNodeSchema {
  const schema = SCHEMA_BY_TYPE.get(classType)
  if (schema === undefined) throw new GraphBuildError(`unknown node type: ${classType}`)
  return schema
}

/** Resolve an output slot index by number or name for a class type. */
function outputIndex(schema: MovieNodeSchema, slot: number | string | undefined): number {
  if (slot === undefined) return 0
  if (typeof slot === 'number') return slot
  const index = schema.outputs.findIndex((out): boolean => out.name === slot)
  if (index < 0) throw new GraphBuildError(`node "${schema.classType}" has no output slot "${slot}"`)
  return index
}

/** Resolve an input slot index by number or name for a class type. */
function inputIndex(schema: MovieNodeSchema, slot: number | string | undefined): number {
  if (slot === undefined) return 0
  if (typeof slot === 'number') return slot
  const index = schema.inputs.findIndex((input): boolean => input.name === slot)
  if (index < 0) throw new GraphBuildError(`node "${schema.classType}" has no input slot "${slot}"`)
  return index
}

/**
 * A typed facade for constructing/mutating a {@link WorkflowGraph} through the
 * pure {@link applyOpsToGraph} applier. Every mutation is applied immediately to
 * an internal working graph, so ids come from the applier and a failed op throws
 * rather than silently corrupting the build.
 */
export class WorkflowGraphBuilder {
  /** The current committed-so-far graph (always an `apply-ops` result). */
  private working: WorkflowGraph
  /** The joined D9 narration summary of the applied ops. */
  private summary = ''
  /** Group boxes added via {@link group} (geometry, merged at commit). */
  private readonly pendingGroups: WorkflowGroup[] = []
  /** Auto-layout placement counter for nodes added without an explicit pos. */
  private placed = 0
  /** Set once a mutation fails; the builder refuses further work. */
  private broken = false

  /**
   * @param base - the starting graph (default: {@link emptyGraph}). It is cloned,
   *   never mutated in place.
   */
  constructor(base: WorkflowGraph = emptyGraph()) {
    this.working = JSON.parse(JSON.stringify(base)) as WorkflowGraph
  }

  /** The node ids currently in the working graph (for inspection/tests). */
  nodeIds(): readonly number[] {
    return (this.working.nodes ?? []).map((node): number => node.id)
  }

  /**
   * Add a node of `classType`, applying widget `props`/`title` and an optional
   * explicit `pos` (default: the next auto-layout grid cell).
   * @param classType - the registry class to add.
   * @param options - build-time props/title/pos.
   * @returns a handle carrying the applier-allocated node id.
   * @throws {GraphBuildError} on an unknown class type or a failed op.
   */
  addNode(classType: string, options: AddNodeOptions = {}): NodeHandle {
    this.assertUsable()
    const schema = requireSchema(classType)
    const pos: [number, number] = options.pos ?? this.nextLayoutPos()
    this.placed += 1
    const payload: Record<string, unknown> = { nodeType: classType, pos }
    if (options.props !== undefined) payload.props = options.props
    if (options.title !== undefined) payload.title = options.title
    const op = { op: 'node.add', payload } as CanvasOp
    this.apply(op, schema)
    const id = this.working.last_node_id ?? 0
    return { id, classType }
  }

  /**
   * Set one widget value on a node by widget name.
   * @param handle - the target node.
   * @param name - the widget name (must exist on the node's schema).
   * @param value - the value to store.
   * @throws {GraphBuildError} when the widget is unknown or the op fails.
   */
  setWidget(handle: NodeHandle, name: string, value: unknown): void {
    this.assertUsable()
    const schema = requireSchema(handle.classType)
    if (!schema.widgets.some((widget): boolean => widget.name === name)) {
      throw new GraphBuildError(`widget "${name}" not found on node "${handle.classType}"`)
    }
    this.apply({ op: 'node.setWidget', payload: { id: handle.id, key: name, value } } as CanvasOp, schema)
  }

  /**
   * Connect an output of `from` to an input of `to`, resolving slots by index or
   * name and enforcing D2 type compatibility before emitting the edge.
   * @param from - the producer node handle.
   * @param to - the consumer node handle.
   * @param options - the source/target slot selectors (default: first of each).
   * @throws {GraphBuildError} on an unknown/incompatible/out-of-range link.
   */
  connect(from: NodeHandle, to: NodeHandle, options: ConnectOptions = {}): void {
    this.assertUsable()
    const fromSchema = requireSchema(from.classType)
    const toSchema = requireSchema(to.classType)
    const fromSlot = outputIndex(fromSchema, options.fromSlot)
    const toSlot = inputIndex(toSchema, options.toSlot)
    const sourceType = fromSchema.outputs[fromSlot]?.type
    const targetType = toSchema.inputs[toSlot]?.type
    if (sourceType === undefined) {
      throw new GraphBuildError(`node "${from.classType}" has no output slot ${fromSlot}`)
    }
    if (targetType === undefined) {
      throw new GraphBuildError(`node "${to.classType}" has no input slot ${toSlot}`)
    }
    if (!slotCompatible(sourceType, targetType)) {
      throw new GraphBuildError(
        `incompatible link: ${from.classType}#${fromSlot} (${sourceType}) -> ${to.classType}#${toSlot} (${targetType})`,
      )
    }
    this.apply(
      { op: 'edge.add', payload: { fromId: from.id, fromSlot, toId: to.id, toSlot } } as CanvasOp,
      toSchema,
    )
  }

  /**
   * Declare a named sub-graph (canvas group box) enclosing the given nodes. The
   * box is pure geometry; `workflowToPrompt` resolves membership from it and the
   * executor rebuilds the semantic group manifest (entry/exit) at flatten time.
   * @param name - the group title.
   * @param handles - the member nodes the box must enclose.
   * @returns the bounding box `[x, y, w, h]` that was recorded.
   * @throws {GraphBuildError} when no handles are supplied.
   */
  group(name: string, handles: readonly NodeHandle[]): [number, number, number, number] {
    this.assertUsable()
    if (handles.length === 0) throw new GraphBuildError(`group "${name}" has no member nodes`)
    const positions = handles.map((handle): [number, number] => {
      const node = (this.working.nodes ?? []).find((candidate): boolean => candidate.id === handle.id)
      return node?.pos ?? [0, 0]
    })
    const minX = Math.min(...positions.map((p): number => p[0])) - GROUP_PAD
    const minY = Math.min(...positions.map((p): number => p[1])) - GROUP_PAD
    const maxX = Math.max(...positions.map((p): number => p[0] + DEFAULT_SIZE[0])) + GROUP_PAD
    const maxY = Math.max(...positions.map((p): number => p[1] + DEFAULT_SIZE[1])) + GROUP_PAD
    const bounding: [number, number, number, number] = [minX, minY, maxX - minX, maxY - minY]
    this.pendingGroups.push({ title: name, bounding })
    return bounding
  }

  /**
   * Validate the working graph as an execution prompt (class_type + slot range +
   * D2 type compatibility). Group geometry does not affect validation.
   * @returns the {@link PromptValidation} outcome.
   */
  validate(): PromptValidation {
    return validatePromptGraph(workflowToPrompt(this.working))
  }

  /**
   * Finalize and return the built graph, merging any declared group boxes. With
   * no groups the result is byte-identical to `applyOpsToGraph(base, ops).graph`.
   * @returns the {@link BuildResult}.
   * @throws {GraphBuildError} when a prior mutation failed.
   */
  commit(): BuildResult {
    this.assertUsable()
    const graph = this.pendingGroups.length === 0
      ? this.working
      : { ...this.working, groups: [...(this.working.groups ?? []), ...this.pendingGroups] }
    return { graph, summary: this.summary }
  }

  /* --- internals --- */

  /** Refuse further work once a mutation has failed. */
  private assertUsable(): void {
    if (this.broken) throw new GraphBuildError('builder is in a failed state; start a new builder')
  }

  /** The next auto-layout grid cell for a node added without an explicit pos. */
  private nextLayoutPos(): [number, number] {
    const col = this.placed % LAYOUT_COLS
    const row = Math.floor(this.placed / LAYOUT_COLS)
    return [LAYOUT_X0 + col * LAYOUT_DX, LAYOUT_Y0 + row * LAYOUT_DY]
  }

  /**
   * Apply ONE op to the working graph via the shared applier. On a rollback the
   * builder is marked broken and a {@link GraphBuildError} is thrown carrying the
   * first failed op's reason.
   */
  private apply(op: CanvasOp, _schema: MovieNodeSchema): void {
    const outcome = applyOpsToGraph(this.working, [op])
    if (!outcome.committed) {
      this.broken = true
      const failure = outcome.results.find((result): boolean => !result.ok)
      throw new GraphBuildError(failure?.error ?? `op "${op.op}" failed`)
    }
    this.working = outcome.graph
    this.summary = this.summary === '' ? outcome.summary : `${this.summary}; ${outcome.summary}`
  }
}
