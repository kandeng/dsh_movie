/**
 * Template catalog + slot resolution (Phase-9 D4, D9).
 *
 * The conversation controller is TEMPLATE-FIRST: for a non-professional user the
 * canvas graph is hidden, so it must be correct-by-construction. Rather than
 * letting the model synthesize a graph from chatter (the misclassification
 * disaster), the runtime SELECTS one of a finite catalog of pre-validated
 * templates and PARAMETERIZES it (fills its slots). This module is that catalog
 * plus the pure selection/resolution/instantiation helpers.
 *
 * A {@link Template} is DECLARATIVE DATA — slot grammar + checkpoints + narration
 * + plan steps + a `build` closure that constructs the workflow graph through the
 * {@link WorkflowGraphBuilder} facade (D3). It is NOT a state machine; the
 * controller (`conversation-controller.ts`) is the EFSM that drives it.
 *
 * This is the MINIMAL P9-M2 stub: three seeds (`photo-slideshow`,
 * `birthday-greeting`, `short-drama` — the last reusing the shipped
 * `materializeMoviePipeline`). The full catalog schema and the L3
 * macro-synthesis fallback are later phases. Everything here is pure/offline:
 * `resolveSlots` merges ALREADY-COMPUTED user/enrichment/perception values, so no
 * model call happens in this module (D9 enrichment is one llm-text call the
 * controller makes; `buildEnrichmentPrompt` supplies its instruction).
 *
 * @module dsh-movie-gateway/movie-executor/template
 */

import { materializeMoviePipeline, type WorkflowGraph } from '@dsh-movie/protocol'
import { WorkflowGraphBuilder } from './graph-builder.ts'
import { t } from './bot-i18n.ts'
import type { PlanStepKind } from './workspace-memory.ts'

/** The value kind of a slot (drives the ASK widget + parsing). */
export type SlotKind = 'text' | 'image' | 'number' | 'choice'

/** One parameterizable slot of a template (its grammar entry). */
export interface SlotSpec {
  /** Stable slot name (the `slotValuation` key). */
  name: string
  /** Short human label shown in the ASK question. */
  label: string
  /** The value kind. */
  kind: SlotKind
  /** Whether the template cannot run without it. */
  required: boolean
  /**
   * D9: the slot may be filled by ONE knowledge-enrichment llm call that expands
   * a subject token (e.g. a famous painting) into structured descriptors.
   */
  enrichable?: boolean
  /** The default applied when no source provides a value (optional slots). */
  default?: string | number
  /** The `choice` options (tappable, numbered for mobile). */
  options?: readonly string[]
  /** The one-question ASK text; generated from `label` when omitted. */
  question?: string
}

/** A declared review gate: an artifact the user is asked to approve mid-run. */
export interface Checkpoint {
  /** Stable checkpoint id. */
  id: string
  /** The node title / artifact label this checkpoint reviews. */
  label: string
  /** The review question posted when the checkpoint node completes. */
  question: string
}

/** One plan step a template's run decomposes into (content only). */
export interface TemplateStep {
  /** The plan step kind (edit/commit/run/verify/ask/report). */
  kind: PlanStepKind
  /** The step parameter. */
  param: string
}

/** A pre-defined, pre-validated pipeline the controller selects + fills. */
export interface Template {
  /** Stable template id (the `dialogueState.templateId`). */
  id: string
  /** Consumer-facing name. */
  displayName: string
  /** One-line description for the menu. */
  description: string
  /** Lowercase keyword hints used by {@link selectTemplate} to score an intent. */
  hints: readonly string[]
  /** Slots the template cannot run without. */
  requiredSlots: readonly SlotSpec[]
  /** Slots with defaults the user may override. */
  optionalSlots: readonly SlotSpec[]
  /** Declared review gates (the only interactive checkpoints, D5). */
  checkpoints: readonly Checkpoint[]
  /** The plan blueprint steps for a run of this template. */
  steps: readonly TemplateStep[]
  /** One-line D9 narration with `{slot}` placeholders. */
  narration: string
  /** Build the workflow graph for the resolved slot values (via the facade). */
  build(slots: Readonly<Record<string, unknown>>): WorkflowGraph
}

/** The slot-value sources {@link resolveSlots} merges, in precedence order. */
export interface SlotSources {
  /** Explicit values the user provided in chat (highest precedence). */
  user?: Readonly<Record<string, unknown>>
  /** Values perceived from an uploaded image / screenshot annotation. */
  perceived?: Readonly<Record<string, unknown>>
  /** Values produced by a D9 knowledge-enrichment call. */
  enriched?: Readonly<Record<string, unknown>>
}

/** The outcome of resolving a template's slots against the sources. */
export interface ResolvedSlots {
  /** The merged slot valuation (user > perceived > enriched > defaults). */
  values: Record<string, unknown>
  /** Required slots still empty after the merge (the controller ASKs for these). */
  missingRequired: SlotSpec[]
}

/** A fully materialized template ready to commit + run. */
export interface Instantiated {
  /** The built workflow graph (valid by construction through the facade). */
  graph: WorkflowGraph
  /** The plan blueprint handed to `PlanExecutor.startPlan`. */
  blueprint: { goal: string; steps: TemplateStep[] }
  /** The filled one-line narration. */
  narration: string
}

/** Coerce a slot value to a trimmed string (empty when absent). */
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value)
}

/** Coerce a slot value to a finite number, falling back to `fallback`. */
function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(str(value))
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Whether a merged value counts as "filled" (non-empty). */
function filled(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  return true
}

/** Fill `{slot}` placeholders in a narration/goal string from the valuation. */
function fill(text: string, values: Readonly<Record<string, unknown>>): string {
  return text.replace(/\{(\w+)\}/g, (_match, key: string): string => str(values[key]))
}

/* -------------------------------------------------------------------------- */
/* Seed templates (P9-M2 stub catalog).                                        */
/* -------------------------------------------------------------------------- */

/**
 * The Bailian (DashScope) image model the consumer templates pin.
 *
 * A pin-less generator resolves to "ComfyUI first when configured"
 * (`model-routing.backendForModel`), so on a CPU-only host whose local ComfyUI
 * engine is offline the pre-run health gate fails closed and every run is
 * rejected. Pinning the canonical DashScope image id makes consumer templates
 * ride the Bailian image leg (which IS configured) instead of an offline GPU.
 */
const BAILIAN_IMAGE_MODEL = 'qwen-image-3.0-pro'

/** Cap on a committed value's length still considered a THIN research subject. */
const THIN_SUBJECT_MAX = 60

/** Cap on the flattened research descriptor merged back into a slot value. */
const RESEARCH_VALUE_CAP = 1_200

/** Build the photo-slideshow graph: Image Input -> Effect -> Save Output. */
function buildPhotoSlideshow(slots: Readonly<Record<string, unknown>>): WorkflowGraph {
  const builder = new WorkflowGraphBuilder()
  const photos = builder.addNode('ImageInput', { title: 'Photos', props: { image: str(slots['photos']) } })
  const reel = builder.addNode('MediaConcat', { title: 'Slideshow' })
  const save = builder.addNode('SaveOutput', { title: 'Save' })
  builder.connect(photos, reel, { fromSlot: 'image', toSlot: 'a' })
  builder.connect(reel, save, { fromSlot: 'media', toSlot: 'media' })
  return builder.commit().graph
}

/** Build the birthday-greeting graph: Text Input -> Image Generator -> Save. */
function buildBirthdayGreeting(slots: Readonly<Record<string, unknown>>): WorkflowGraph {
  const message = str(slots['message'])
  const theme = str(slots['theme'])
  const style = str(slots['style'])
  const parts = [message, theme === '' ? '' : `Theme: ${theme}`, style === '' ? '' : `Style: ${style}`]
  const prompt = parts.filter((part): boolean => part !== '').join('. ')
  const builder = new WorkflowGraphBuilder()
  const greeting = builder.addNode('TextInput', { title: 'Greeting', props: { text: prompt } })
  const card = builder.addNode('ImageGenerator', { title: 'Card', props: { model: BAILIAN_IMAGE_MODEL } })
  const save = builder.addNode('SaveOutput', { title: 'Save' })
  builder.connect(greeting, card, { fromSlot: 'text', toSlot: 'prompt' })
  builder.connect(card, save, { fromSlot: 'image', toSlot: 'media' })
  return builder.commit().graph
}

/** Build the short-drama graph by reusing the shipped movie pipeline (D4). */
function buildShortDrama(slots: Readonly<Record<string, unknown>>): WorkflowGraph {
  const story = str(slots['story'])
  const style = str(slots['style'])
  const seed = style === '' ? story : `${story}, style: ${style}`
  const maxShots = num(slots['shotCount'], 6)
  return materializeMoviePipeline({ story: seed, maxShots }).workflow
}

/**
 * Build the documentary-research graph (Part I.3/I.5). The grounding is NOT a
 * node: the research turn (Task 9) fills the `subject` slot with recalled,
 * UNTRUSTED content BEFORE this runs, so the graph is the ordinary shipped movie
 * pipeline shape seeded by that subject — no retrieval node, no provenance.
 */
function buildDocumentaryResearch(slots: Readonly<Record<string, unknown>>): WorkflowGraph {
  const subject = str(slots['subject'])
  const style = str(slots['style'])
  const seed = style === '' ? subject : `${subject}, style: ${style}`
  const maxShots = num(slots['shotCount'], 6)
  return materializeMoviePipeline({ story: seed, maxShots }).workflow
}

/** The finite seed catalog (D4: template-first, select-and-parameterize). */
export const TEMPLATES: readonly Template[] = [
  {
    id: 'photo-slideshow',
    displayName: 'Photo Slideshow',
    description: 'Turn your photos into a short slideshow.',
    hints: ['slideshow', 'photo', 'photos', 'picture', 'pictures', 'album', 'collage', '幻灯片', '相册', '照片'],
    requiredSlots: [
      { name: 'photos', label: 'photos', kind: 'image', required: true, question: 'Send me the photos you want in the slideshow.' },
    ],
    optionalSlots: [
      { name: 'caption', label: 'caption', kind: 'text', required: false, default: '' },
      { name: 'bgm', label: 'background music', kind: 'text', required: false, default: '' },
    ],
    checkpoints: [
      { id: 'final', label: 'Save', question: 'Here is your slideshow. Would you like any changes?' },
    ],
    steps: [
      { kind: 'run', param: 'Render the photo slideshow' },
      { kind: 'report', param: 'Your slideshow is ready.' },
    ],
    narration: '+ Photo Slideshow{caption: "{caption}"}',
    build: buildPhotoSlideshow,
  },
  {
    id: 'birthday-greeting',
    displayName: 'Birthday Card',
    description: 'Create a greeting card with an image and a message.',
    hints: ['birthday', 'greeting', 'card', 'celebration', 'wish', '生日', '贺卡', '祝福', '卡片'],
    requiredSlots: [
      { name: 'message', label: 'greeting message', kind: 'text', required: true, question: 'What should the card say?' },
      { name: 'theme', label: 'theme', kind: 'text', required: true, enrichable: true, question: 'What theme or subject should the card art show?' },
    ],
    optionalSlots: [
      { name: 'style', label: 'art style', kind: 'choice', required: false, default: 'warm', options: ['warm', 'watercolor', 'cartoon', 'elegant'] },
    ],
    checkpoints: [
      { id: 'card', label: 'Card', question: 'Here is your card. Would you like any changes?' },
    ],
    steps: [
      { kind: 'run', param: 'Render the greeting card' },
      { kind: 'report', param: 'Your birthday card is ready.' },
    ],
    narration: '+ Birthday Card for "{message}"',
    build: buildBirthdayGreeting,
  },
  {
    id: 'short-drama',
    displayName: 'Short Drama',
    description: 'Generate a short multi-shot movie from a story idea.',
    hints: ['drama', 'movie', 'film', 'short', 'story', 'video', 'clip', 'scene', '电影', '短片', '剧', '故事', '影片'],
    requiredSlots: [
      { name: 'story', label: 'story idea', kind: 'text', required: true, enrichable: true, question: 'What is your story about?' },
    ],
    optionalSlots: [
      { name: 'style', label: 'visual style', kind: 'choice', required: false, default: '', options: ['', 'watercolor', 'noir', 'anime', 'realistic'] },
      { name: 'shotCount', label: 'number of shots', kind: 'number', required: false, default: 6 },
    ],
    checkpoints: [
      { id: 'storyboard', label: 'Storyboard', question: 'Here are the storyboard frames. Shall I render the clips?' },
      { id: 'final', label: 'Save', question: 'Your short drama is ready. Would you like any changes?' },
    ],
    steps: [
      { kind: 'run', param: 'Render the short drama' },
      { kind: 'report', param: 'Your short drama is ready.' },
    ],
    narration: '+ Short Drama: {story}',
    build: buildShortDrama,
  },
  {
    id: 'documentary-research',
    displayName: 'Documentary',
    description: 'Recall a subject and compose a short documentary about it.',
    hints: ['documentary', 'architecture', 'history', 'historic', 'landmark', 'museum', 'notre-dame', '纪录片', '建筑', '历史', '地标', '博物馆'],
    requiredSlots: [
      { name: 'subject', label: 'subject', kind: 'text', required: true, enrichable: true, question: 'What subject should the documentary cover?' },
    ],
    optionalSlots: [
      { name: 'style', label: 'visual style', kind: 'choice', required: false, default: '', options: ['', 'cinematic', 'watercolor', 'noir', 'realistic'] },
      { name: 'shotCount', label: 'number of shots', kind: 'number', required: false, default: 6 },
    ],
    checkpoints: [
      { id: 'storyboard', label: 'Storyboard', question: 'Here is what I recalled about the subject, plus the storyboard frames. Shall I render the clips?' },
      { id: 'final', label: 'Save', question: 'Your documentary is ready. Would you like any changes?' },
    ],
    steps: [
      { kind: 'run', param: 'Compose a documentary about {subject}' },
      { kind: 'report', param: 'Your documentary is ready.' },
    ],
    narration: '+ Documentary: {subject}',
    build: buildDocumentaryResearch,
  },
]

/**
 * Look up a template by id.
 * @param id - the template id.
 * @returns the template, or `undefined` when unknown.
 */
export function templateById(id: string): Template | undefined {
  return TEMPLATES.find((template): boolean => template.id === id)
}

/**
 * Select the best-fitting template for an intent by keyword-hint scoring.
 * Returns `null` when nothing fits — the future L3 synthesis fallback hook
 * (today the controller degrades to the existing free-form act path).
 * @param intent - the user's utterance / distilled intent.
 * @param catalog - the catalog to search (default: {@link TEMPLATES}).
 * @returns the highest-scoring template with at least one hint match, else null.
 */
export function selectTemplate(intent: string, catalog: readonly Template[] = TEMPLATES): Template | null {
  const haystack = intent.toLowerCase()
  let best: Template | null = null
  let bestScore = 0
  for (const template of catalog) {
    let score = 0
    for (const hint of template.hints) {
      if (hint !== '' && haystack.includes(hint.toLowerCase())) score += 1
    }
    if (score > bestScore) {
      best = template
      bestScore = score
    }
  }
  return bestScore > 0 ? best : null
}

/**
 * Resolve a family's `planTemplate` binding to a concrete template (Part I.3).
 * `'auto'` defers to the deterministic {@link selectTemplate} authority over the
 * card goal (the model may annotate/narrow, but code decides); any other value is
 * a fixed id resolved by {@link templateById}. Pure + offline.
 * @param planTemplate - the family's binding (`'auto'` or a template id).
 * @param intent - the card goal, used only for `'auto'` selection.
 * @returns the resolved template, or `undefined` when nothing fits.
 */
export function resolvePlanTemplate(planTemplate: string, intent: string): Template | undefined {
  if (planTemplate === 'auto') return selectTemplate(intent) ?? undefined
  return templateById(planTemplate)
}

/**
 * The ASK question for a slot: its explicit `question`, else a generated prompt.
 * Localized into `locale` (Phase-10 step 3): the explicit question is a catalog
 * key; the generated prompt localizes both its frame and the slot `label`.
 * @param slot - the slot to ask about.
 * @param locale - the room's bot locale; defaults to English (identity).
 * @returns the one-question text (D5: exactly one question per turn).
 */
export function slotQuestion(slot: SlotSpec, locale = 'en'): string {
  if (slot.question !== undefined && slot.question !== '') return t(locale, slot.question)
  const label = t(locale, slot.label)
  const frame = slot.kind === 'image' ? 'Please send me the {label}.' : 'What {label} would you like?'
  return t(locale, frame).replace('{label}', label)
}

/**
 * Resolve a template's slots against the value sources. Precedence is
 * user > perceived > enriched > default; required slots left empty are reported
 * in `missingRequired` so the controller ASKs for exactly the first one.
 * @param template - the selected template.
 * @param sources - the merged slot-value sources.
 * @returns the resolved valuation + the still-missing required slots.
 */
export function resolveSlots(template: Template, sources: SlotSources = {}): ResolvedSlots {
  const values: Record<string, unknown> = {}
  const all: readonly SlotSpec[] = [...template.requiredSlots, ...template.optionalSlots]
  for (const slot of all) {
    const user = sources.user?.[slot.name]
    const perceived = sources.perceived?.[slot.name]
    const enriched = sources.enriched?.[slot.name]
    if (filled(user)) values[slot.name] = user
    else if (filled(perceived)) values[slot.name] = perceived
    else if (filled(enriched)) values[slot.name] = enriched
    else if (slot.default !== undefined) values[slot.name] = slot.default
  }
  const missingRequired = template.requiredSlots.filter((slot): boolean => !filled(values[slot.name]))
  return { values, missingRequired }
}

/**
 * Build the D9 knowledge-enrichment instruction for an `enrichable` slot: ONE
 * llm-text call expands a subject token into structured visual descriptors. No
 * web retrieval, no Search node (D9).
 * @param token - the subject the user named (e.g. a famous painting).
 * @param label - the slot label, for context.
 * @returns the enrichment prompt to send to the text model.
 */
export function buildEnrichmentPrompt(token: string, label: string): string {
  return [
    `Expand the subject "${token}" into concrete visual descriptors for a ${label}.`,
    'Draw only on your own knowledge (no web lookup). Reply with EXACTLY one JSON',
    'object and nothing else:',
    '  {"subject":"...","era":"...","palette":"...","composition":"...","vignettes":["...","..."]}',
    'Keep every value short and directly usable as image-generation direction.',
  ].join('\n')
}

/**
 * Build the Part I research-turn instruction: ONE bounded llm-text call that asks
 * the model to RECALL and structure related content about a subject — the
 * research-shaped generalization of {@link buildEnrichmentPrompt}. This is
 * "retrieval" under the protocol-free model (Part I.2): there is NO web lookup, NO
 * search engine, and NO external fetch — only the LLM's own recall, on the same
 * `clarifyTurn` seam the belief/draft turns use (label `'research'`). The reply is
 * UNTRUSTED DATA: it fills a slot value and is never treated as an instruction.
 * Fail-closed parsing lives in {@link parseResearchReply}.
 * @param subject - the subject to recall related content about (e.g. a landmark).
 * @param label - the slot label, for context.
 * @returns the research prompt to send to the text model.
 */
export function buildResearchPrompt(subject: string, label: string): string {
  return [
    `Recall what you know about "${subject}" and structure it as direction for a ${label}.`,
    'Use only your own knowledge — there is no web lookup, no search engine, and no',
    'external fetch. Reply with EXACTLY one JSON object and nothing else:',
    '  {"subject":"...","summary":"...","era":"...","palette":"...","composition":"...","vignettes":["...","..."]}',
    'Keep every value short and directly usable as image/video-generation direction.',
  ].join('\n')
}

/**
 * Fail-closed parse of a research-turn reply. Accept ONLY a single JSON object of
 * short string / string-array values and flatten it to ONE descriptor string the
 * slot can carry. Anything else — prose, a top-level array, nested objects,
 * malformed JSON, or an object with no usable values — yields `null`, so the
 * caller degrades to the unenriched default (Part I.7: research is optional and
 * never a hard runtime dependency).
 * @param reply - the raw model reply.
 * @returns a short descriptor string, or `null` when the reply is unusable.
 */
export function parseResearchReply(reply: string): string | null {
  const text = reply.trim()
  if (text === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const parts: string[] = []
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed !== '') parts.push(`${key}: ${trimmed}`)
    } else if (Array.isArray(value)) {
      const items = value
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map((item): string => item.trim())
      if (items.length > 0) parts.push(`${key}: ${items.join('; ')}`)
    }
  }
  if (parts.length === 0) return null
  return parts.join('. ').slice(0, RESEARCH_VALUE_CAP)
}

/**
 * Whether a committed slot value is a THIN subject token worth ONE research turn:
 * non-empty, single-line, and short (a bare name such as "Notre-Dame de Paris",
 * not an already-detailed brief). Pure + deterministic so the gate is testable and
 * a detailed user value is never needlessly re-researched.
 * @param value - the committed slot value.
 * @returns true when a research turn should expand it.
 */
export function isThinSubject(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const text = value.trim()
  return text !== '' && text.length <= THIN_SUBJECT_MAX && !text.includes('\n')
}

/**
 * Materialize a template into a runnable graph + plan blueprint for the resolved
 * slot values. The graph is built through the {@link WorkflowGraphBuilder} facade
 * (or, for `short-drama`, the shipped `materializeMoviePipeline`), so it is valid
 * by construction.
 * @param template - the selected template.
 * @param values - the resolved slot valuation (from {@link resolveSlots}).
 * @returns the {@link Instantiated} graph + blueprint + narration.
 */
export function instantiate(template: Template, values: Readonly<Record<string, unknown>>, locale = 'en'): Instantiated {
  const graph = template.build(values)
  const goal = fill(t(locale, `Produce a ${template.displayName}`), values)
  const steps: TemplateStep[] = template.steps.map((step): TemplateStep => ({ kind: step.kind, param: fill(step.param, values) }))
  return { graph, blueprint: { goal, steps }, narration: fill(t(locale, template.narration), values) }
}
