/**
 * Graph Builder facade verifier (Phase-9 P9-M1): OFFLINE and key-free.
 *
 * Proves the D3 facade invariant — a builder produces the SAME graph as the
 * hand-assembled op-script through the shared applier — plus the slot-typed
 * `connect` (compatible link accepted, incompatible link rejected), `validate`,
 * and `group` (a named sub-graph bounding box enclosing its members).
 *
 * Run from the `server/` directory:
 *   npx tsx scripts/verify-builder.ts
 */

import type { CanvasOp } from '@dsh-movie/protocol'
import { applyOpsToGraph } from '../plugins/dsh-movie-gateway/src/movie-executor/apply-ops.ts'
import {
  GraphBuildError,
  WorkflowGraphBuilder,
  emptyGraph,
} from '../plugins/dsh-movie-gateway/src/movie-executor/graph-builder.ts'
import { workflowToPrompt } from '../plugins/dsh-movie-gateway/src/movie-executor/workflow-to-prompt.ts'
import { validatePromptGraph } from '../plugins/dsh-movie-gateway/src/movie-executor/validate.ts'
import {
  TEMPLATES,
  buildEnrichmentPrompt,
  buildResearchPrompt,
  instantiate,
  isThinSubject,
  parseResearchReply,
  resolvePlanTemplate,
  resolveSlots,
  selectTemplate,
  templateById,
  type Template,
} from '../plugins/dsh-movie-gateway/src/movie-executor/template.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

/** Assert a builder call throws a {@link GraphBuildError}. */
function throwsBuild(label: string, fn: () => void): void {
  try {
    fn()
    check(label, false, 'no error thrown')
  } catch (error) {
    check(label, error instanceof GraphBuildError, error instanceof Error ? error.message : String(error))
  }
}

/** Provide a value for every slot so a template instantiates without ASKs. */
function fillAllSlots(template: Template): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const slot of [...template.requiredSlots, ...template.optionalSlots]) {
    if (slot.default !== undefined) {
      values[slot.name] = slot.default
      continue
    }
    values[slot.name] = slot.kind === 'number' ? 4 : `sample ${slot.label}`
  }
  return values
}

function run(): void {
  process.stdout.write('— builder == hand-assembled applier parity —\n')
  const builder = new WorkflowGraphBuilder()
  const text = builder.addNode('TextInput', { pos: [40, 40], props: { text: 'a lonely lighthouse keeper' } })
  const gen = builder.addNode('TextGenerator', { pos: [340, 40], props: { prompt: 'write a one-shot script' } })
  const save = builder.addNode('SaveOutput', { pos: [640, 40] })
  builder.connect(text, gen, { fromSlot: 'text', toSlot: 'context' })
  builder.connect(gen, save, { fromSlot: 'text', toSlot: 'media' })
  const built = builder.commit()

  const ops: CanvasOp[] = [
    { op: 'node.add', payload: { nodeType: 'TextInput', pos: [40, 40], props: { text: 'a lonely lighthouse keeper' } } },
    { op: 'node.add', payload: { nodeType: 'TextGenerator', pos: [340, 40], props: { prompt: 'write a one-shot script' } } },
    { op: 'node.add', payload: { nodeType: 'SaveOutput', pos: [640, 40] } },
    { op: 'edge.add', payload: { fromId: 1, fromSlot: 0, toId: 2, toSlot: 0 } },
    { op: 'edge.add', payload: { fromId: 2, fromSlot: 0, toId: 3, toSlot: 0 } },
  ]
  const hand = applyOpsToGraph(emptyGraph(), ops)

  check('the applier committed the hand-assembled script', hand.committed, hand.summary)
  check('node ids are applier-allocated (1,2,3)', text.id === 1 && gen.id === 2 && save.id === 3, `${text.id}/${gen.id}/${save.id}`)
  check(
    'the built graph is byte-identical to the hand-assembled result',
    JSON.stringify(built.graph) === JSON.stringify(hand.graph),
    JSON.stringify(built.graph).slice(0, 80),
  )
  check('the builder produced 3 nodes + 2 links', (built.graph.nodes ?? []).length === 3 && (built.graph.links ?? []).length === 2)
  check('the builder summary narrates the adds + edges', built.summary.includes('Text Input') && built.summary.includes('edge #1→#2'), built.summary)

  process.stdout.write('\n— validate —\n')
  const validation = builder.validate()
  check('a well-formed build validates as a prompt graph', validation.ok, validation.ok ? '' : JSON.stringify(validation.nodeErrors))

  process.stdout.write('\n— connect: slot compatibility —\n')
  const compat = new WorkflowGraphBuilder()
  const imgGen = compat.addNode('ImageGenerator', { pos: [40, 40] })
  const vidGen = compat.addNode('VideoGenerator', { pos: [340, 40] })
  // IMAGE -> REF is compatible (REF widens to the TEXT/IMAGE families).
  let compatibleOk = true
  try {
    compat.connect(imgGen, vidGen, { fromSlot: 'image', toSlot: 'in' })
  } catch (error) {
    compatibleOk = false
    process.stdout.write(`   unexpected: ${error instanceof Error ? error.message : String(error)}\n`)
  }
  check('an IMAGE -> REF link is accepted', compatibleOk)
  check('the compatible build validates', compat.validate().ok)

  throwsBuild('an AUDIO -> TEXT link is rejected', () => {
    const bad = new WorkflowGraphBuilder()
    const audio = bad.addNode('AudioGenerator', { pos: [40, 40] })
    const writer = bad.addNode('TextGenerator', { pos: [340, 40] })
    bad.connect(audio, writer, { fromSlot: 'audio', toSlot: 'context' })
  })

  throwsBuild('an unknown node type is rejected', () => {
    new WorkflowGraphBuilder().addNode('NotARealNode')
  })

  throwsBuild('an unknown widget name is rejected', () => {
    const b = new WorkflowGraphBuilder()
    const n = b.addNode('TextInput')
    b.setWidget(n, 'notAWidget', 'x')
  })

  throwsBuild('an out-of-range output slot is rejected', () => {
    const b = new WorkflowGraphBuilder()
    const src = b.addNode('TextInput')
    const dst = b.addNode('TextGenerator')
    b.connect(src, dst, { fromSlot: 5, toSlot: 'context' })
  })

  process.stdout.write('\n— setWidget —\n')
  const widgetBuilder = new WorkflowGraphBuilder()
  const node = widgetBuilder.addNode('TextInput', { pos: [40, 40] })
  widgetBuilder.setWidget(node, 'text', 'updated prose')
  const widgetGraph = widgetBuilder.commit().graph
  const storedNode = (widgetGraph.nodes ?? []).find((n): boolean => n.id === node.id)
  check('setWidget updates the positional widget value', storedNode?.widgets_values?.[0] === 'updated prose', JSON.stringify(storedNode?.widgets_values))

  process.stdout.write('\n— group: named sub-graph —\n')
  const groupBuilder = new WorkflowGraphBuilder()
  const a = groupBuilder.addNode('TextInput', { pos: [40, 40] })
  const bNode = groupBuilder.addNode('TextGenerator', { pos: [340, 40] })
  groupBuilder.connect(a, bNode, { fromSlot: 'text', toSlot: 'context' })
  const bounding = groupBuilder.group('Script Stage', [a, bNode])
  const grouped = groupBuilder.commit().graph
  check('commit records the group box', (grouped.groups ?? []).length === 1 && (grouped.groups ?? [])[0]?.title === 'Script Stage', JSON.stringify(grouped.groups))
  check('the bounding box encloses both members', bounding[0] <= 40 && bounding[1] <= 40 && bounding[0] + bounding[2] >= 340 + 230, JSON.stringify(bounding))
  check('grouping does not disturb node/link parity', (grouped.nodes ?? []).length === 2 && (grouped.links ?? []).length === 1)

  throwsBuild('an empty group is rejected', () => {
    new WorkflowGraphBuilder().group('Nothing', [])
  })

  process.stdout.write('\n— base graph is preserved (never mutated) —\n')
  const base = emptyGraph()
  const fromBase = new WorkflowGraphBuilder(base)
  fromBase.addNode('TextInput', { pos: [40, 40] })
  check('the supplied base graph object is not mutated', base.nodes.length === 0, `base nodes ${base.nodes.length}`)

  process.stdout.write('\n— template catalog: selection —\n')
  check('selectTemplate picks short-drama by hints', selectTemplate('make me a short movie about a dragon')?.id === 'short-drama', selectTemplate('make me a short movie about a dragon')?.id ?? 'null')
  check('selectTemplate picks birthday-greeting', selectTemplate('a birthday card for mom')?.id === 'birthday-greeting')
  check('selectTemplate picks photo-slideshow', selectTemplate('turn my photos into a slideshow')?.id === 'photo-slideshow')
  check('selectTemplate returns null when nothing fits', selectTemplate('what is the weather today') === null)
  check('templateById resolves a known id', templateById('short-drama')?.displayName === 'Short Drama')

  process.stdout.write('\n— Part I method library: selection + planTemplate resolution (Task 11) —\n')
  const docGoal = 'generate a 2-3 minute video on the architecture art of Notre-Dame de Paris'
  check('selectTemplate picks documentary-research for a landmark/architecture goal', selectTemplate(docGoal)?.id === 'documentary-research', selectTemplate(docGoal)?.id ?? 'null')
  check('documentary-research marks its subject slot enrichable', templateById('documentary-research')?.requiredSlots.some((slot): boolean => slot.name === 'subject' && slot.enrichable === true) === true)
  check("resolvePlanTemplate('auto', goal) defers to selectTemplate", resolvePlanTemplate('auto', docGoal)?.id === 'documentary-research', resolvePlanTemplate('auto', docGoal)?.id ?? 'undefined')
  check("resolvePlanTemplate('auto', goal) with no fit is undefined", resolvePlanTemplate('auto', 'what is the weather today') === undefined)
  check('resolvePlanTemplate ignores the goal for a fixed id', resolvePlanTemplate('short-drama', docGoal)?.id === 'short-drama')
  check('resolvePlanTemplate is undefined for an unknown id', resolvePlanTemplate('nope', docGoal) === undefined)

  process.stdout.write('\n— template catalog: slot resolution —\n')
  const card = templateById('birthday-greeting')
  if (card === undefined) {
    check('birthday-greeting template exists', false)
  } else {
    const resolved = resolveSlots(card, { user: { message: 'Happy birthday!' }, enriched: { theme: 'a riverside scroll, era: Song, palette: earthy' } })
    check('resolveSlots applies the optional default', resolved.values['style'] === 'warm', JSON.stringify(resolved.values))
    check('resolveSlots merges user + enriched', resolved.values['message'] === 'Happy birthday!' && String(resolved.values['theme']).includes('riverside'))
    check('resolveSlots reports no missing required when all filled', resolved.missingRequired.length === 0)
    const partial = resolveSlots(card, { user: { message: 'hi' } })
    check('resolveSlots reports the missing required slot', partial.missingRequired.length === 1 && partial.missingRequired[0]?.name === 'theme', JSON.stringify(partial.missingRequired.map((slot): string => slot.name)))
    check('a user value beats an enriched value (precedence)', resolveSlots(card, { user: { theme: 'user theme' }, enriched: { theme: 'enriched theme' } }).values['theme'] === 'user theme')
    check('a perceived value beats an enriched value', resolveSlots(card, { perceived: { theme: 'seen theme' }, enriched: { theme: 'enriched theme' } }).values['theme'] === 'seen theme')
  }

  process.stdout.write('\n— template catalog: instantiation validity —\n')
  for (const template of TEMPLATES) {
    const instantiated = instantiate(template, fillAllSlots(template))
    const validation = validatePromptGraph(workflowToPrompt(instantiated.graph))
    check(`"${template.id}" instantiates a valid graph`, validation.ok, validation.ok ? `${instantiated.graph.nodes.length} nodes` : JSON.stringify(validation.nodeErrors))
    check(`"${template.id}" blueprint carries steps + goal`, instantiated.blueprint.steps.length > 0 && instantiated.blueprint.goal.includes(template.displayName), instantiated.blueprint.goal)
  }
  const enrichPrompt = buildEnrichmentPrompt('清明上河图', 'theme')
  check('buildEnrichmentPrompt embeds the token and demands one JSON object', enrichPrompt.includes('清明上河图') && enrichPrompt.includes('EXACTLY one JSON'))

  process.stdout.write('\n— Part I research turn: prompt + fail-closed parse + thin gate (Task 9) —\n')
  const researchPrompt = buildResearchPrompt('Notre-Dame de Paris', 'subject')
  check('buildResearchPrompt embeds the subject and demands one JSON object', researchPrompt.includes('Notre-Dame de Paris') && researchPrompt.includes('EXACTLY one JSON'))
  check('buildResearchPrompt states there is no web lookup / search engine / fetch', researchPrompt.includes('no web lookup') && researchPrompt.includes('no search engine') && researchPrompt.includes('no') && researchPrompt.includes('external fetch'))
  const parsed = parseResearchReply('{"subject":"Notre-Dame","era":"12th-14th c.","vignettes":["rose window","flying buttresses"]}')
  check('parseResearchReply flattens a JSON object to one descriptor string', parsed !== null && parsed.includes('subject: Notre-Dame') && parsed.includes('rose window; flying buttresses'), parsed ?? 'null')
  check('parseResearchReply rejects prose (no JSON)', parseResearchReply('Sure! Here is some info about Notre-Dame.') === null)
  check('parseResearchReply rejects a top-level array', parseResearchReply('["a","b"]') === null)
  check('parseResearchReply rejects malformed JSON', parseResearchReply('{"subject":') === null)
  check('parseResearchReply rejects an empty / blank reply', parseResearchReply('') === null && parseResearchReply('   ') === null)
  check('parseResearchReply rejects an object with no usable values', parseResearchReply('{"subject":"","vignettes":[]}') === null)
  check('isThinSubject accepts a short single-line name', isThinSubject('Notre-Dame de Paris') === true)
  check('isThinSubject rejects an empty value', isThinSubject('') === false && isThinSubject('   ') === false)
  check('isThinSubject rejects a non-string', isThinSubject(42) === false && isThinSubject(undefined) === false)
  check('isThinSubject rejects a multi-line detailed brief', isThinSubject('Notre-Dame\nwith a full brief') === false)
  check('isThinSubject rejects an over-long token', isThinSubject('x'.repeat(120)) === false)

  process.stdout.write(failures === 0 ? '\nALL BUILDER CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

run()
