/**
 * Workflow templates (Phase-5 D6/D10): pre-wired functional subgraphs that the
 * client palette's Templates branch (and the one-click pipeline button) expands
 * at drop time into fresh node ids.
 *
 * A template is pure data: local node keys, class types from the functional
 * catalog, canvas layout offsets, widget overrides, and internal links. After
 * expansion the inserted nodes are ordinary graph nodes — the server never sees
 * templates (D6), so nothing here affects validation, topo order, or execution.
 *
 * @module @dsh-movie/protocol/templates
 */

import { FUNCTIONAL_NODES, type MovieNodeSchema } from './nodes.ts'
import type { PromptGraph, PromptGraphNode, WorkflowGraph, WorkflowLinkTuple, WorkflowNode } from './leg-b.ts'

/** One node of a template, keyed locally; expansion assigns real graph ids. */
export interface TemplateNodeSpec {
  /** Template-local key referenced by {@link TemplateLinkSpec}. */
  key: string
  /** Functional catalog `class_type` to instantiate. */
  classType: string
  /** Canvas position offset in pixels, relative to the drop origin. */
  pos: [number, number]
  /** Widget values overriding the class defaults. */
  widgets?: Record<string, string | number | boolean>
  /**
   * Optional canvas title override for the instantiated node. Only needed when
   * a template drops the SAME class type twice and the two must be told apart
   * (e.g. `Prompt` vs `Skill` text inputs feeding one image generator); without
   * it the node keeps its schema `displayName`. Persisted as `node.title`.
   */
  title?: string
}

/** One internal link of a template, between template-local node keys. */
export interface TemplateLinkSpec {
  /** Source node key. */
  from: string
  /** Source output slot index (0-based). */
  fromSlot: number
  /** Target node key. */
  to: string
  /** Target input slot index (0-based). */
  toSlot: number
}

/** A pre-wired functional subgraph the palette can drop onto the canvas. */
export interface WorkflowTemplate {
  /** Stable template id, e.g. `step-script`, `movie-pipeline`. */
  id: string
  /** Human-readable palette label (D10: the last step is named Montage). */
  displayName: string
  /** Tooltip / description text. */
  description: string
  /** The nodes to instantiate. */
  nodes: readonly TemplateNodeSpec[]
  /** The internal links to wire after instantiation. */
  links: readonly TemplateLinkSpec[]
}

/** The six movie steps as single-purpose templates over functional nodes. */
export const STEP_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'step-script',
    displayName: 'Script',
    description: 'Text input → text generator: write the story script from a prompt.',
    nodes: [
      { key: 'in', classType: 'TextInput', pos: [0, 0] },
      { key: 'gen', classType: 'TextGenerator', pos: [260, 0] },
    ],
    links: [{ from: 'in', fromSlot: 0, to: 'gen', toSlot: 0 }],
  },
  {
    id: 'step-shot-plan',
    displayName: 'Shot Plan',
    description: 'Text input → text generator: break the script into a shot-by-shot plan.',
    nodes: [
      { key: 'in', classType: 'TextInput', pos: [0, 0] },
      {
        key: 'gen',
        classType: 'TextGenerator',
        pos: [260, 0],
        widgets: { prompt: 'Break the linked script into a shot-by-shot plan.' },
      },
    ],
    links: [{ from: 'in', fromSlot: 0, to: 'gen', toSlot: 0 }],
  },
  {
    id: 'step-asset',
    displayName: 'Character / Scene Asset',
    description: 'Prompt + craft skill → image generator: produce character, scene, or prop assets.',
    // Three labelled nodes: two Text Inputs of the SAME class type are told apart
    // by `title`, so a dropped template reads as "Prompt / Skill" rather than two
    // anonymous "Text Input" cards. The skill wires into ImageGenerator's input
    // slot 2 (`skill`), which the provider folds into the prompt after the main
    // text; the generator defaults to the Qwen-Image variant (the only image
    // template whose model↔VAE pairing ships pre-validated).
    nodes: [
      { key: 'in', classType: 'TextInput', pos: [0, 0], title: 'Prompt' },
      { key: 'skill', classType: 'TextInput', pos: [0, 150], title: 'Skill' },
      {
        key: 'gen',
        classType: 'ImageGenerator',
        pos: [260, 70],
        widgets: { mode: 'text_to_image', variant: 'qwen' },
      },
    ],
    links: [
      { from: 'in', fromSlot: 0, to: 'gen', toSlot: 0 },
      { from: 'skill', fromSlot: 0, to: 'gen', toSlot: 2 },
    ],
  },
  {
    id: 'step-storyboard',
    displayName: 'Storyboard',
    description: 'Shot-plan text + asset image → image generator: compose storyboard frames.',
    nodes: [
      { key: 'plan', classType: 'TextInput', pos: [0, 0] },
      { key: 'asset', classType: 'ImageInput', pos: [0, 150] },
      {
        key: 'gen',
        classType: 'ImageGenerator',
        pos: [260, 70],
        widgets: { mode: 'image_to_image' },
      },
    ],
    links: [
      { from: 'plan', fromSlot: 0, to: 'gen', toSlot: 0 },
      { from: 'asset', fromSlot: 0, to: 'gen', toSlot: 1 },
    ],
  },
  {
    id: 'step-clip',
    displayName: 'Clip',
    description: 'Storyboard image + shot text → video generator: render an animated clip.',
    nodes: [
      { key: 'shot', classType: 'TextInput', pos: [0, 0] },
      { key: 'board', classType: 'ImageInput', pos: [0, 150] },
      {
        key: 'gen',
        classType: 'VideoGenerator',
        pos: [260, 70],
        widgets: { mode: 'image_to_video', duration: 6 },
      },
    ],
    links: [
      // Both wires land on the Video Generator's unified REF slot (0): the
      // adapter splits shot text vs. storyboard image by source output type.
      { from: 'shot', fromSlot: 0, to: 'gen', toSlot: 0 },
      { from: 'board', fromSlot: 0, to: 'gen', toSlot: 0 },
    ],
  },
  {
    id: 'step-montage',
    displayName: 'Montage',
    description: 'Two clips → media concat → save: assemble the final movie.',
    nodes: [
      { key: 'a', classType: 'VideoInput', pos: [0, 0] },
      { key: 'b', classType: 'VideoInput', pos: [0, 150] },
      { key: 'concat', classType: 'MediaConcat', pos: [260, 70] },
      { key: 'save', classType: 'SaveOutput', pos: [520, 70] },
    ],
    links: [
      { from: 'a', fromSlot: 0, to: 'concat', toSlot: 0 },
      { from: 'b', fromSlot: 0, to: 'concat', toSlot: 1 },
      { from: 'concat', fromSlot: 0, to: 'save', toSlot: 0 },
    ],
  },
]

/**
 * The full movie pipeline as one template (the one-click 一键生成 expansion):
 * prompt → script → shot plan → assets → storyboard → clip → montage → save.
 */
export const MOVIE_PIPELINE_TEMPLATE: WorkflowTemplate = {
  id: 'movie-pipeline',
  displayName: 'Movie Pipeline',
  description: 'The complete six-step movie pipeline as a pre-wired functional graph.',
  nodes: [
    { key: 'prompt', classType: 'TextInput', pos: [0, 70] },
    { key: 'script', classType: 'TextGenerator', pos: [260, 70] },
    {
      key: 'shot',
      classType: 'TextGenerator',
      pos: [520, 70],
      widgets: { prompt: 'Break the linked script into a shot-by-shot plan.' },
    },
    {
      key: 'asset',
      classType: 'ImageGenerator',
      pos: [780, 0],
      widgets: { mode: 'text_to_image', variant: 'qwen' },
    },
    {
      key: 'board',
      classType: 'ImageGenerator',
      pos: [1040, 70],
      widgets: { mode: 'image_to_image' },
    },
    {
      key: 'clip',
      classType: 'VideoGenerator',
      pos: [1300, 70],
      widgets: { mode: 'image_to_video', duration: 6 },
    },
    { key: 'montage', classType: 'MediaConcat', pos: [1560, 70] },
    { key: 'save', classType: 'SaveOutput', pos: [1820, 70] },
  ],
  links: [
    { from: 'prompt', fromSlot: 0, to: 'script', toSlot: 0 },
    { from: 'script', fromSlot: 0, to: 'shot', toSlot: 0 },
    { from: 'script', fromSlot: 0, to: 'asset', toSlot: 0 },
    { from: 'shot', fromSlot: 0, to: 'board', toSlot: 0 },
    { from: 'asset', fromSlot: 0, to: 'board', toSlot: 1 },
    { from: 'shot', fromSlot: 0, to: 'clip', toSlot: 0 },
    { from: 'board', fromSlot: 0, to: 'clip', toSlot: 0 },
    { from: 'clip', fromSlot: 0, to: 'montage', toSlot: 0 },
    { from: 'montage', fromSlot: 0, to: 'save', toSlot: 0 },
  ],
}

/** Every palette template: the six steps plus the full pipeline. */
export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  ...STEP_TEMPLATES,
  MOVIE_PIPELINE_TEMPLATE,
]

/**
 * Look up a template by id.
 * @param id - the template id, e.g. `movie-pipeline`.
 * @returns the template, or `undefined` when unknown.
 */
export function templateById(id: string): WorkflowTemplate | undefined {
  return WORKFLOW_TEMPLATES.find((template): boolean => template.id === id)
}

/* -------------------------------------------------------------------------- */
/* Chat-driven drama materialization (slice 1)                                 */
/* -------------------------------------------------------------------------- */

/** Schema lookup by class_type for expansion (the functional catalog). */
const SCHEMA_BY_TYPE: ReadonlyMap<string, MovieNodeSchema> = new Map(
  FUNCTIONAL_NODES.map((schema): [string, MovieNodeSchema] => [schema.classType, schema]),
)

/** The script leg's instruction widget (the story rides in on `context`). */
const SCRIPT_INSTRUCTION =
  'Write a short-drama script (~1 minute of screen time) from the linked story: scenes, dialogue and action beats.'
/** The shot-plan leg's instruction widget (the script rides in on `context`). */
const SHOTPLAN_INSTRUCTION =
  'Break the linked script into a numbered shot plan, one shot per line (1. , 2. , …); each line is a single visual shot.'

/** Seed a node's widget values: overrides, then schema defaults/COMBO first. */
function seedWidgets(schema: MovieNodeSchema, overrides: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const widget of schema.widgets) {
    const override = overrides[widget.name]
    if (override !== undefined) values[widget.name] = override
    else if (widget.default !== undefined) values[widget.name] = widget.default
    else if (widget.type === 'COMBO') values[widget.name] = widget.options?.[0] ?? ''
    else values[widget.name] = ''
  }
  return values
}

/** The two artifacts of materializing the chat-driven drama graph. */
export interface MaterializedDrama {
  /** The flattened execution graph fed to the run admission path. */
  prompt: PromptGraph
  /** The editor graph committed to the room workspace (canvas-visible). */
  workflow: WorkflowGraph
}

/**
 * Materialize the chat-driven short-drama graph (slice 1) from a story seed.
 *
 * A fan-out pipeline, NOT the legacy six-step template: the drafted shot plan
 * drives `Storyboard`, whose Model-B fan-out emits one frame per shot; each
 * frame then drives one `VideoGenerator` i2v clip, so a single `/drama`
 * command yields N frames + N clips that echo into the room for review.
 * `TextInput` carries the story+style prose; the two `TextGenerator` legs turn
 * it into a script then a numbered shot plan; `MediaConcat` + `SaveOutput`
 * close the reel (final assembly is a later increment).
 *
 * df19 per-item regeneration: two `Cache` checkpoints ride the pipeline —
 * `Frame cache` (node 8) between Storyboard and Clips, `Clip cache` (node 9)
 * between Clips and Montage — each seeded `onRerun: 'replace'` so a full
 * re-run supersedes the prior cards instead of accumulating. They persist
 * every frame/clip as an editable card, which is what lets a later `revise`
 * request regenerate ONE item (via a one-shot mini-graph + card swap) while
 * the rest replay unchanged into the montage.
 *
 * Both representations are produced together so they agree by construction:
 * the `prompt` named widget/slot inputs and the `workflow` positional
 * `widgets_values` + ComfyUI link tuples come from the same seeded values.
 *
 * @param seed - the story+style prose and an optional shot cap (default 6).
 * @returns the runnable PromptGraph and the canvas-visible WorkflowGraph.
 */
export function materializeMoviePipeline(seed: { story: string; maxShots?: number }): MaterializedDrama {
  const maxShots = seed.maxShots ?? 6
  const specs: ReadonlyArray<{
    id: number
    classType: string
    pos: [number, number]
    title: string
    widgets: Readonly<Record<string, unknown>>
  }> = [
    { id: 1, classType: 'TextInput', pos: [0, 70], title: 'Story', widgets: { text: seed.story, axis: '' } },
    { id: 2, classType: 'TextGenerator', pos: [260, 70], title: 'Script', widgets: { prompt: SCRIPT_INSTRUCTION } },
    { id: 3, classType: 'TextGenerator', pos: [520, 70], title: 'Shot plan', widgets: { prompt: SHOTPLAN_INSTRUCTION } },
    { id: 4, classType: 'Storyboard', pos: [780, 70], title: 'Storyboard', widgets: { maxItems: maxShots } },
    { id: 5, classType: 'VideoGenerator', pos: [1300, 70], title: 'Clips', widgets: {} },
    { id: 6, classType: 'MediaConcat', pos: [1820, 70], title: 'Montage', widgets: {} },
    { id: 7, classType: 'SaveOutput', pos: [2080, 70], title: 'Save', widgets: {} },
    { id: 8, classType: 'Cache', pos: [1040, 70], title: 'Frame cache', widgets: { onRerun: 'replace' } },
    { id: 9, classType: 'Cache', pos: [1560, 70], title: 'Clip cache', widgets: { onRerun: 'replace' } },
  ]
  const links: ReadonlyArray<{ id: number; from: number; fromSlot: number; to: number; toSlot: number }> = [
    { id: 1, from: 1, fromSlot: 0, to: 2, toSlot: 0 },
    { id: 2, from: 2, fromSlot: 0, to: 3, toSlot: 0 },
    { id: 3, from: 3, fromSlot: 0, to: 4, toSlot: 0 },
    { id: 4, from: 4, fromSlot: 0, to: 8, toSlot: 0 },
    { id: 5, from: 8, fromSlot: 0, to: 5, toSlot: 0 },
    { id: 6, from: 5, fromSlot: 0, to: 9, toSlot: 0 },
    { id: 7, from: 9, fromSlot: 0, to: 6, toSlot: 0 },
    { id: 8, from: 6, fromSlot: 0, to: 7, toSlot: 0 },
  ]

  const prompt: PromptGraph = {}
  const nodes: WorkflowNode[] = []
  for (const spec of specs) {
    const schema = SCHEMA_BY_TYPE.get(spec.classType)
    if (schema === undefined) throw new Error(`movie pipeline graph references unknown class_type ${spec.classType}`)
    const widgets = seedWidgets(schema, spec.widgets)
    prompt[String(spec.id)] = {
      class_type: spec.classType,
      inputs: { ...widgets },
      _meta: { title: spec.title },
    }
    nodes.push({
      id: spec.id,
      type: spec.classType,
      pos: spec.pos,
      size: [220, 120],
      flags: 0,
      order: 0,
      mode: 0,
      title: spec.title,
      widgets_values: schema.widgets.map((widget): unknown => widgets[widget.name]),
    })
  }
  for (const link of links) {
    const target = prompt[String(link.to)] as PromptGraphNode
    const schema = SCHEMA_BY_TYPE.get(target.class_type) as MovieNodeSchema
    const slot = schema.inputs[link.toSlot]
    if (slot === undefined) {
      throw new Error(`movie pipeline link ${link.id} targets an out-of-range slot on ${schema.classType}`)
    }
    target.inputs[slot.name] = [String(link.from), link.fromSlot]
  }

  const workflow: WorkflowGraph = {
    last_node_id: specs.length,
    last_link_id: links.length,
    nodes,
    links: links.map((link): WorkflowLinkTuple => [link.id, link.from, link.fromSlot, link.to, link.toSlot]),
    groups: [],
    version: 0.4,
  }
  return { prompt, workflow }
}
