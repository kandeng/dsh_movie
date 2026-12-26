/**
 * Node registry v2 conformance verifier (Phase-5 P5-M0).
 *
 * Headless guard for the two-layer palette decisions D1/D2/D3/D6/D10: the
 * functional catalog, the slot-type system, the object_info projection, and the
 * workflow templates must stay internally consistent, because the client
 * palette, the gateway validator, and the LiteGraph bridge all read the same
 * protocol constants. Pure registry checks — no host required.
 *
 * Asserts:
 *  - FUNCTIONAL_NODES: exactly 19 entries, each with a family and no step
 *    (modality on every non-control class), covering the role × modality grid
 *    (4 sources / 6 generators / 6 combiners / 3 control routers; the df16
 *    Tool node AND the df18 Text Split live in the combiner family, palette
 *    "Utilities"; the two Model-B fan-out image generators — Storyboard +
 *    Character Sheet — join the generator family beside Image/Video/Audio/Text);
 *  - MOVIE_NODES: the six legacy step nodes keep step 1..6, are all
 *    `deprecated: true`, and carry no family/modality;
 *  - slot system: SUBTYPE_OF is acyclic with base values in MEDIA_SLOT_TYPES,
 *    and slotCompatible honours subtyping, wildcard, direction rules, and the
 *    mixed-modality REF supertype;
 *  - buildObjectInfo over the merged registry advertises all 25 class types,
 *    routes optional inputs to `input.optional`, and flags deprecated nodes;
 *  - templates: every class type is known, link endpoints exist, slot indices
 *    are in range, widget overrides match schema widgets, every link is
 *    type-compatible, movie-pipeline ends in SaveOutput, and the last step
 *    template is named Montage (D10);
 *  - migrateGraph: legacy VideoGenerator graphs (two input slots) converge
 *    onto the unified REF slot, idempotently and without touching other nodes.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-node-registry.ts
 */

import {
  ANY_SLOT_TYPE,
  FUNCTIONAL_NODES,
  MEDIA_SLOT_TYPES,
  MOVIE_NODES,
  REF_SLOT_TYPE,
  SUBTYPE_OF,
  WORKFLOW_TEMPLATES,
  buildObjectInfo,
  migrateGraph,
  slotCompatible,
  templateById,
  type MovieNodeSchema,
  type WorkflowGraph,
} from '../../protocol/src/index.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

const ALL_NODES: readonly MovieNodeSchema[] = [...MOVIE_NODES, ...FUNCTIONAL_NODES]
const byClassType = new Map<string, MovieNodeSchema>(ALL_NODES.map((node): [string, MovieNodeSchema] => [node.classType, node]))

// ── 1. functional catalog: the 19-class role × modality grid (D3) ──

check('FUNCTIONAL_NODES has exactly 19 entries', FUNCTIONAL_NODES.length === 19, `got ${FUNCTIONAL_NODES.length}`)
check(
  'every functional node declares a family and no step (modality on every non-control class)',
  FUNCTIONAL_NODES.every((node): boolean =>
    node.family !== undefined && node.step === undefined
    && (node.family === 'control' || node.modality !== undefined)),
)
check(
  'functional class types are unique across the whole registry',
  new Set(ALL_NODES.map((node): string => node.classType)).size === ALL_NODES.length,
)

const GRID: Readonly<Record<string, number>> = { source: 4, generator: 6, combiner: 6, control: 3 }
for (const [family, expected] of Object.entries(GRID)) {
  const members = FUNCTIONAL_NODES.filter((node): boolean => node.family === family)
  check(`family "${family}" has ${expected} classes`, members.length === expected, `got ${members.length}`)
}
const MODALITIES = ['text', 'image', 'video', 'audio'] as const
for (const family of ['source', 'generator'] as const) {
  for (const modality of MODALITIES) {
    const hit = FUNCTIONAL_NODES.some((node): boolean => node.family === family && node.modality === modality)
    check(`grid cell ${family}/${modality} exists`, hit)
  }
}

// Model-B fan-out generators: both are image-modality generators with the
// ImageGenerator slot layout (prompt/image/skill), one IMAGE output, and the
// `maxItems` INT budget knob (the executor emits one token per item).
for (const classType of ['Storyboard', 'CharacterSheet'] as const) {
  const node = byClassType.get(classType)
  check(
    `${classType} is an image generator with the ImageGenerator slot layout`,
    node?.family === 'generator' && node?.modality === 'image'
      && node?.inputs.map((slot): string => slot.name).join(',') === 'prompt,image,skill'
      && node?.outputs.length === 1 && node?.outputs[0]!.type === 'IMAGE',
    (node?.inputs ?? []).map((slot): string => slot.name).join(','),
  )
  const maxItems = node?.widgets.find((widget): boolean => widget.name === 'maxItems')
  check(`${classType} carries an INT maxItems knob`, maxItems?.type === 'INT' && maxItems.min === 1, `got ${maxItems?.type}`)
}

// df18 Text Split: the deterministic text fan-out lives in the combiner family
// (palette "Utilities") — a pure parser, so NO model call and no gate.
{
  const node = byClassType.get('TextSplit')
  check(
    'TextSplit is a text combiner with one variadic TEXT input and one TEXT output',
    node?.family === 'combiner' && node?.modality === 'text'
      && node?.inputs.length === 1 && node?.inputs[0]!.name === 'in' && node?.inputs[0]!.type === 'TEXT'
      && node?.inputs[0]!.variadic === true
      && node?.outputs.length === 1 && node?.outputs[0]!.type === 'TEXT',
    (node?.inputs ?? []).map((slot): string => `${slot.name}:${slot.type}`).join(','),
  )
  const rule = node?.widgets.find((widget): boolean => widget.name === 'rule')
  check(
    'TextSplit carries the three-rule COMBO knob (lines / paragraphs / markers)',
    rule?.type === 'COMBO' && JSON.stringify(rule.options) === JSON.stringify(['lines', 'paragraphs', 'markers']),
    JSON.stringify(rule?.options),
  )
  const cap = node?.widgets.find((widget): boolean => widget.name === 'maxItems')
  check(
    'TextSplit maxItems defaults to 0 (no cap) with min 0',
    cap?.type === 'INT' && cap.default === 0 && cap.min === 0,
    `got ${cap?.type}/${String(cap?.default)}`,
  )
}

// ── 2. legacy step nodes: deprecated but still executable aliases (D1) ──

check('MOVIE_NODES has the six legacy step nodes', MOVIE_NODES.length === 6, `got ${MOVIE_NODES.length}`)
check(
  'legacy nodes keep steps 1..6 and are all deprecated',
  MOVIE_NODES.every((node): boolean => node.step !== undefined && node.deprecated === true)
    && new Set(MOVIE_NODES.map((node): number => node.step!)).size === 6,
)
check(
  'legacy nodes carry no family/modality',
  MOVIE_NODES.every((node): boolean => node.family === undefined && node.modality === undefined),
)

// ── 3. slot-type system (D2) ──

check('SUBTYPE_OF parents are all base media types', Object.values(SUBTYPE_OF).every((parent): boolean => MEDIA_SLOT_TYPES.includes(parent)))
check(
  'SUBTYPE_OF is acyclic (chains terminate at a base type)',
  Object.keys(SUBTYPE_OF).every((type): boolean => {
    let current: string | undefined = type
    for (let depth = 0; depth < 8; depth += 1) {
      if (current === undefined) return true
      current = SUBTYPE_OF[current]
    }
    return false
  }),
)
check('base types are not subtypes of anything', MEDIA_SLOT_TYPES.every((type): boolean => SUBTYPE_OF[type] === undefined))
check('slotCompatible: SCRIPT → TEXT (subtype flows up)', slotCompatible('SCRIPT', 'TEXT'))
check('slotCompatible: TEXT → SCRIPT rejected (no widening to subtype)', !slotCompatible('TEXT', 'SCRIPT'))
check('slotCompatible: MOVIE → VIDEO', slotCompatible('MOVIE', 'VIDEO'))
check('slotCompatible: AUDIO → TEXT rejected (cross-modality)', !slotCompatible('AUDIO', 'TEXT'))
check(`slotCompatible: wildcard source ${ANY_SLOT_TYPE} → TEXT`, slotCompatible(ANY_SLOT_TYPE, 'TEXT'))
check(`slotCompatible: IMAGE → wildcard target ${ANY_SLOT_TYPE}`, slotCompatible('IMAGE', ANY_SLOT_TYPE))
check('slotCompatible: identity TEXT → TEXT', slotCompatible('TEXT', 'TEXT'))
check(`slotCompatible: TEXT → ${REF_SLOT_TYPE} (supertype widens to the text family)`, slotCompatible('TEXT', REF_SLOT_TYPE))
check(`slotCompatible: SHOT_PLAN → ${REF_SLOT_TYPE} (subtypes flow up transitively)`, slotCompatible('SHOT_PLAN', REF_SLOT_TYPE))
check(`slotCompatible: STORYBOARD → ${REF_SLOT_TYPE} (image family)`, slotCompatible('STORYBOARD', REF_SLOT_TYPE))
check(`slotCompatible: VIDEO → ${REF_SLOT_TYPE} rejected (a clip is never a generator input)`, !slotCompatible('VIDEO', REF_SLOT_TYPE))
check(`slotCompatible: ${REF_SLOT_TYPE} → TEXT rejected (no narrowing from the supertype)`, !slotCompatible(REF_SLOT_TYPE, 'TEXT'))
check(`slotCompatible: wildcard source ${ANY_SLOT_TYPE} → ${REF_SLOT_TYPE}`, slotCompatible(ANY_SLOT_TYPE, REF_SLOT_TYPE))

// ── 4. object_info projection (D1/D2) ──

const info = buildObjectInfo(ALL_NODES)
check('object_info advertises all 25 class types', Object.keys(info).length === ALL_NODES.length, `got ${Object.keys(info).length}`)
check('object_info flags exactly the six legacy nodes deprecated', Object.entries(info).filter(([, entry]): boolean => entry.deprecated).length === 6)
check(
  'object_info routes optional inputs to input.optional',
  // ImageGenerator carries the model-selector widgets (`variant` COMBO plus
  // the appended STRING `model`, both → input.required), the Phase-9 format
  // pair + stylePick (appended, parity with the Video Generator minus its
  // temporal trio) and its optional input slots (→ input.optional).
  Object.keys(info['ImageGenerator']!.input.optional).sort().join(',') === 'image,prompt,skill'
    && Object.keys(info['ImageGenerator']!.input.required).sort().join(',') === 'mode,model,ratio,resolution,stylePick,variant',
)
check(
  'object_info: VideoGenerator advertises the unified REF slot and requires mode, duration, the appended model, stylePick and the Phase-9 format trio widgets',
  Object.keys(info['VideoGenerator']!.input.optional).sort().join(',') === 'in'
    && Object.keys(info['VideoGenerator']!.input.required).sort().join(',') === 'audio,duration,mode,model,ratio,resolution,stylePick',
)
check(
  'object_info advertises the variant COMBO with its options and qwen default',
  JSON.stringify(info['ImageGenerator']!.input.required['variant'])
    === JSON.stringify([['sdxl', 'qwen', 'instantid'], { default: 'qwen' }]),
)
check(
  'object_info keeps required inputs in input.required',
  Object.keys(info['SaveOutput']!.input.required).join(',') === 'media'
    && Object.keys(info['SaveOutput']!.input.optional).length === 0,
)
check('object_info marks SaveOutput as output node', info['SaveOutput']!.output_node && info['SaveOutput']!.is_output_node)

// ── 5. templates (D6/D10) ──

check('WORKFLOW_TEMPLATES has 7 templates (6 steps + movie-pipeline)', WORKFLOW_TEMPLATES.length === 7, `got ${WORKFLOW_TEMPLATES.length}`)
check('template ids are unique', new Set(WORKFLOW_TEMPLATES.map((template): string => template.id)).size === WORKFLOW_TEMPLATES.length)
check('step-montage is named Montage (D10)', templateById('step-montage')?.displayName === 'Montage')

for (const template of WORKFLOW_TEMPLATES) {
  const keys = new Set(template.nodes.map((node): string => node.key))
  check(`template ${template.id}: node keys unique`, keys.size === template.nodes.length)

  const unknownClass = template.nodes.find((node): boolean => byClassType.get(node.classType) === undefined)
  check(`template ${template.id}: all class types known`, unknownClass === undefined, unknownClass?.classType ?? '')

  const badWidgets = template.nodes.filter((node): boolean => {
    const schema = byClassType.get(node.classType)
    if (schema === undefined || node.widgets === undefined) return false
    const names = new Set(schema.widgets.map((widget): string => widget.name))
    return Object.keys(node.widgets).some((key): boolean => !names.has(key))
  })
  check(`template ${template.id}: widget overrides match schema`, badWidgets.length === 0, badWidgets.map((node): string => node.key).join(','))

  const problems: string[] = []
  for (const link of template.links) {
    const source = byClassType.get(template.nodes.find((node): boolean => node.key === link.from)?.classType ?? '')
    const target = byClassType.get(template.nodes.find((node): boolean => node.key === link.to)?.classType ?? '')
    if (source === undefined || target === undefined) { problems.push(`${link.from}->${link.to}: unknown endpoint`); continue }
    const outSlot = source.outputs[link.fromSlot]
    const inSlot = target.inputs[link.toSlot]
    if (outSlot === undefined || inSlot === undefined) { problems.push(`${link.from}->${link.to}: slot out of range`); continue }
    if (!slotCompatible(outSlot.type, inSlot.type)) problems.push(`${link.from}->${link.to}: ${outSlot.type} incompatible with ${inSlot.type}`)
  }
  check(`template ${template.id}: links type-compatible and in range`, problems.length === 0, problems.join('; '))
}

const pipeline = templateById('movie-pipeline')
check('movie-pipeline exists', pipeline !== undefined)
if (pipeline !== undefined) {
  check('movie-pipeline has ≥7 nodes', pipeline.nodes.length >= 7, `got ${pipeline.nodes.length}`)
  const terminalKeys = new Set(pipeline.links.map((link): string => link.to))
  const sinks = pipeline.nodes.filter((node): boolean => !pipeline.links.some((link): boolean => link.from === node.key))
  check(
    'movie-pipeline ends in exactly one SaveOutput sink',
    sinks.length === 1 && sinks[0]!.classType === 'SaveOutput' && terminalKeys.has(sinks[0]!.key),
    sinks.map((node): string => node.classType).join(','),
  )
  check(
    'movie-pipeline has a fork (script feeds shot + asset)',
    pipeline.links.filter((link): boolean => link.from === 'script').length === 2,
  )
}

// ── 6. step-asset: the three-node titled asset template (Task 5) ──
// Two Text Inputs of the SAME class type must be told apart on the canvas, so the
// template carries `title` overrides; the skill wires into the generator's input
// slot 2 (`skill`) and the generator defaults to the qwen variant.
const asset = templateById('step-asset')
check('step-asset exists', asset !== undefined)
if (asset !== undefined) {
  check('step-asset drops three nodes', asset.nodes.length === 3, `got ${asset.nodes.length}`)
  const titled = asset.nodes.map((node): string => node.title ?? '(untitled)')
  check(
    'step-asset labels its two Text Inputs Prompt / Skill and leaves the generator untitled',
    titled.join(',') === 'Prompt,Skill,(untitled)',
    titled.join(','),
  )
  const assetGen = asset.nodes.find((node): boolean => node.key === 'gen')
  check(
    'step-asset generator defaults to the qwen variant',
    assetGen?.widgets?.variant === 'qwen',
    String(assetGen?.widgets?.variant),
  )
  const genInputs = assetGen === undefined ? [] : (byClassType.get(assetGen.classType)?.inputs ?? [])
  const skillLink = asset.links.find((link): boolean => link.toSlot === 2)
  check(
    'step-asset wires the Skill input into generator slot 2 (`skill`)',
    skillLink?.from === 'skill' && genInputs[2]?.name === 'skill',
    `${skillLink?.from ?? '?'} -> slot 2 (${genInputs[2]?.name ?? '?'})`,
  )
  const promptLink = asset.links.find((link): boolean => link.toSlot === 0)
  check(
    'step-asset wires the Prompt input into generator slot 0 (`prompt`)',
    promptLink?.from === 'in' && genInputs[0]?.name === 'prompt',
    `${promptLink?.from ?? '?'} -> slot 0 (${genInputs[0]?.name ?? '?'})`,
  )
}

// ── 7. unified REF slot + legacy-graph migration ──

const video = byClassType.get('VideoGenerator')
check(
  'VideoGenerator declares exactly one variadic REF input named `in`',
  video?.inputs.length === 1
    && video.inputs[0]!.name === 'in'
    && video.inputs[0]!.type === REF_SLOT_TYPE
    && video.inputs[0]!.variadic === true,
  (video?.inputs ?? []).map((slot): string => `${slot.name}:${slot.type}`).join(','),
)

// Cache (Utilities): a combiner with ONE variadic `*` input drop zone and ONE
// variadic `media` output that replays all stored cards downstream, no widgets.
const cache = byClassType.get('Cache')
check(
  'Cache declares exactly one variadic `*` input named `in`',
  cache?.inputs.length === 1
    && cache.inputs[0]!.name === 'in'
    && cache.inputs[0]!.type === ANY_SLOT_TYPE
    && cache.inputs[0]!.variadic === true,
  (cache?.inputs ?? []).map((slot): string => `${slot.name}:${slot.type}`).join(','),
)
check(
  'Cache declares exactly one variadic `*` output named `media`',
  cache?.outputs?.length === 1
    && cache.outputs[0]!.name === 'media'
    && cache.outputs[0]!.type === ANY_SLOT_TYPE
    && cache.outputs[0]!.variadic === true,
  (cache?.outputs ?? []).map((slot): string => `${slot.name}:${slot.type}:${slot.variadic === true ? 'variadic' : 'single'}`).join(','),
)
check(
  'Cache is a combiner that merges inputs and carries only the df19 `onRerun` COMBO (append/replace, default append)',
  cache?.family === 'combiner'
    && cache?.mergeInputs === true
    && cache?.widgets.length === 1
    && cache.widgets[0]!.name === 'onRerun'
    && cache.widgets[0]!.type === 'COMBO'
    && JSON.stringify(cache.widgets[0]!.options) === JSON.stringify(['append', 'replace'])
    && cache.widgets[0]!.default === 'append',
  JSON.stringify(cache?.widgets ?? []),
)

const legacyGraph: WorkflowGraph = {
  last_node_id: 3,
  last_link_id: 2,
  nodes: [
    { id: 1, type: 'TextInput', pos: [0, 0], size: [230, 130], flags: 0, order: 0, mode: 0, outputs: [{ name: 'text', type: 'TEXT', link: 1, links: [1], slot_index: 0 }] },
    { id: 2, type: 'ImageGenerator', pos: [0, 150], size: [230, 130], flags: 0, order: 1, mode: 0, outputs: [{ name: 'image', type: 'IMAGE', link: 2, links: [2], slot_index: 0 }] },
    {
      id: 3,
      type: 'VideoGenerator',
      pos: [260, 70],
      size: [230, 130],
      flags: 0,
      order: 2,
      mode: 0,
      inputs: [
        { name: 'prompt', type: 'TEXT', link: 1 },
        { name: 'image', type: 'IMAGE', link: 2 },
      ],
      outputs: [{ name: 'clip', type: 'VIDEO', link: null }],
    },
  ],
  links: [
    [1, 1, 0, 3, 0],
    [2, 2, 0, 3, 1],
  ],
}
const migrated = migrateGraph(legacyGraph)
check(
  'migrateGraph folds legacy VideoGenerator slot-1 links onto the unified slot 0',
  migrated.links?.length === 2 && migrated.links.every((tuple): boolean => Number(tuple[4]) === 0),
  JSON.stringify(migrated.links),
)
const migratedVideo = migrated.nodes.find((node): boolean => node.type === 'VideoGenerator')
check(
  'migrateGraph rewrites the stored inputs to one REF slot whose primary link is the oldest',
  migratedVideo?.inputs?.length === 1
    && migratedVideo.inputs[0]!.name === 'in'
    && migratedVideo.inputs[0]!.type === REF_SLOT_TYPE
    && migratedVideo.inputs[0]!.link === 1,
  JSON.stringify(migratedVideo?.inputs),
)
check('migrateGraph is idempotent (re-running returns the same object)', migrateGraph(migrated) === migrated)
const untouched: WorkflowGraph = { nodes: [{ id: 1, type: 'TextInput', pos: [0, 0], size: [230, 130], flags: 0, order: 0, mode: 0 }], links: [] }
check('migrateGraph passes graphs without unified classes through unchanged', migrateGraph(untouched) === untouched)

// Retired df18 `frameRole` widget: stored ImageGenerator values still carry the
// role at index 3 (legacy 4-widget and interim 7-widget schemas); migrateGraph
// splices it out so the remaining values never mis-zip onto `ratio`.
const roledGraph: WorkflowGraph = {
  nodes: [
    { id: 1, type: 'ImageGenerator', pos: [0, 0], size: [230, 130], flags: 0, order: 0, mode: 0, widgets_values: ['t2i', 'qwen', '', 'FIRST', '16:9', '720p', ''] },
    { id: 2, type: 'ImageGenerator', pos: [0, 150], size: [230, 130], flags: 0, order: 1, mode: 0, widgets_values: ['t2i', 'qwen', '', ''] },
    { id: 3, type: 'Cache', pos: [0, 300], size: [230, 130], flags: 0, order: 2, mode: 0, widgets_values: ['assemble'] },
    // df19: the Cache schema carries exactly one widget now (`onRerun`) — a
    // stored live option must SURVIVE the migration (the drama template ships
    // `replace`), while a stray extra value is trimmed away.
    { id: 4, type: 'Cache', pos: [0, 450], size: [230, 130], flags: 0, order: 3, mode: 0, widgets_values: ['replace'] },
    { id: 5, type: 'Cache', pos: [0, 600], size: [230, 130], flags: 0, order: 4, mode: 0, widgets_values: ['append', 'stale'] },
  ],
  links: [],
}
const derolled = migrateGraph(roledGraph)
check(
  'migrateGraph strips the retired frameRole value from both legacy ImageGenerator schemas',
  JSON.stringify(derolled.nodes[0]?.widgets_values) === JSON.stringify(['t2i', 'qwen', '', '16:9', '720p', ''])
    && JSON.stringify(derolled.nodes[1]?.widgets_values) === JSON.stringify(['t2i', 'qwen', '']),
  JSON.stringify(derolled.nodes.map((node): unknown => node.widgets_values)),
)
check(
  'migrateGraph strips the retired Cache policy value',
  JSON.stringify(derolled.nodes[2]?.widgets_values) === JSON.stringify([]),
  JSON.stringify(derolled.nodes[2]?.widgets_values),
)
check(
  'migrateGraph keeps a live Cache onRerun value (and trims a stray extra)',
  JSON.stringify(derolled.nodes[3]?.widgets_values) === JSON.stringify(['replace'])
    && JSON.stringify(derolled.nodes[4]?.widgets_values) === JSON.stringify(['append']),
  JSON.stringify(derolled.nodes.map((node): unknown => node.widgets_values)),
)
check('migrateGraph frameRole strip is idempotent', migrateGraph(derolled) === derolled)

process.stdout.write(failures === 0 ? '\nAll node-registry checks passed.\n' : `\n${failures} check(s) FAILED.\n`)
process.exit(failures === 0 ? 0 : 1)
