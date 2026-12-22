/**
 * Job-family questionnaire schemas (clarification controller, Task 1).
 *
 * One SKILL.md-shaped markdown file per job family lives in `./families/`:
 * YAML-ish front-matter (`name`, `kind: family-schema`, `version`,
 * `description`) plus ONE fenced ```json block carrying the machine schema and
 * free prose (classifier guidance, question phrasings) that rides into prompts.
 * These files are FIRST-PARTY, TRUSTED policy configuration — they are parsed
 * strictly at boot and never routed through the Phase-7 market's untrusted-skill
 * pipeline. A file that fails validation disables ONLY its family (the loader
 * collects the errors; the caller logs them operator-visible).
 *
 * The schema is deliberately JSON-in-markdown (not hand-rolled YAML): the
 * machine half must be strict and the prose half must stay human/LLM-editable,
 * and `JSON.parse` gives us the strictness for free.
 *
 * @module dsh-movie-gateway/movie-executor/clarify/family-schema
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parseFamilyPlaybook, type PlaybookEntry } from '../playbook.ts'

/** The modality ids a family may declare as prerequisites (D15 gate inputs). */
export type RequiredModality = 'text' | 'image' | 'video' | 'audio'

/** How a question's answer space is shaped. */
export type QuestionKind = 'choice' | 'open'

/** The cheapest medium that can present one question's options. */
export type SampleMedium = 'text' | 'image' | 'animatic' | 'video'

/** One questionnaire question of a family schema. */
export interface FamilyQuestion {
  /** Stable question id (the belief-card axis key). */
  id: string
  /** Canonical English label (a bot-i18n key). */
  label: string
  /** Full question phrasing for asks (a bot-i18n key); falls back to `label`. */
  ask?: string | undefined
  /** Answer-space shape. */
  kind: QuestionKind
  /** Cost-of-being-wrong weight in [0,1] (the confusion-score weight). */
  weight: number
  /** Cheapest medium that can sample this dimension. */
  medium: SampleMedium
  /** Preview credits one sample of this question costs. */
  cost: number
  /** The candidate answers (`kind: 'choice'` only; priors, not cages). */
  options: string[]
  /** The agent-default answer applied when the user never picks (choice only). */
  default: string
  /** The template slot this question's committed answer fills (optional). */
  slot?: string | undefined
}

/** The decision thresholds of one family (policy loop inputs). */
export interface FamilyThresholds {
  /** Commit when the confusion score falls at/below this. */
  commit: number
  /** Recommend the `auto` execution mode at/below this residual score. */
  auto: number
  /** Two consecutive turns improving less than this = diminishing returns. */
  diminishing: number
}

/** The per-run budgets of one family. */
export interface FamilyBudget {
  /** Maximum clarification asks before committing with assumptions. */
  asks: number
  /** Maximum preview credits (stills/drafts) per run. */
  previewCredits: number
  /** Maximum contrastive stills generated per turn. */
  stillsPerTurn: number
}

/** One loaded, validated job-family questionnaire schema. */
export interface FamilySchema {
  /** Stable family id (the belief-card `schemaId`). */
  id: string
  /** Schema version (telemetry + card compatibility). */
  version: number
  /** Canonical English display name (a bot-i18n key). */
  displayName: string
  /** Canonical English one-liner for the menu (a bot-i18n key). */
  description: string
  /** Lowercase keyword hints used to select the family from an utterance. */
  hints: string[]
  /** Modalities that must be available (D15) for the family to be feasible. */
  requires: RequiredModality[]
  /** Ask/preview budgets. */
  budget: FamilyBudget
  /** Policy thresholds. */
  thresholds: FamilyThresholds
  /** The plan template committed runs instantiate (`''` = no pipeline yet). */
  planTemplate: string
  /**
   * Optional reasoning-lens emphasis (Phase 11, Task 4): the raw lens ids
   * declared in the schema's `lenses` JSON array. DEFAULT OFF (empty) —
   * selection stays substate-driven; a non-empty hint only ADDS lenses
   * (resolved against the closed library + capped in `lenses.ts`). This is
   * data, not per-family code, so a new family needs zero lens edits.
   */
  lensHint: string[]
  /**
   * Optional family-scoped playbook entries (Phase 11, Task 15): inline outbound
   * voice overrides parsed from the schema's `playbook` JSON array. DEFAULT OFF
   * (empty) — `selectEntry` prefers these over the global bank for THIS family
   * only, so a new family drops in lines (ask/confirm) with zero code. Invalid
   * entries are dropped fail-safe (a bad optional entry never disables a family).
   */
  playbook: PlaybookEntry[]
  /** The questionnaire questions. */
  questions: FamilyQuestion[]
  /** The markdown body prose (classifier guidance folded into prompts). */
  guidance: string
  /** The file the schema was loaded from (diagnostics). */
  file: string
}

/** The front-matter fields the loader recognizes. */
interface FrontMatter {
  name: string
  kind: string
  version: number
  description: string
}

/** Parse the `---`-fenced front-matter block (flat `key: value` lines only). */
function parseFrontMatter(source: string): FrontMatter | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)
  if (match === null) return null
  const fields: Record<string, string> = {}
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line.trim())
    if (kv !== null) fields[kv[1] ?? ''] = (kv[2] ?? '').replace(/^(['"])(.*)\1$/, '$2')
  }
  const version = Number(fields['version'] ?? '')
  return {
    name: fields['name'] ?? '',
    kind: fields['kind'] ?? '',
    version: Number.isFinite(version) ? version : 0,
    description: fields['description'] ?? '',
  }
}

/** Extract the first fenced ```json block body (the machine schema). */
function extractJsonBlock(source: string): string | null {
  const match = /```json\r?\n([\s\S]*?)\r?\n```/.exec(source)
  return match === null ? null : (match[1] ?? null)
}

/** Strip the front-matter + the json fence, leaving the prose guidance. */
function extractGuidance(source: string): string {
  return source
    .replace(/^---\r?\n[\s\S]*?\r?\n---/, '')
    .replace(/```json\r?\n[\s\S]*?\r?\n```/, '')
    .trim()
}

/** Coerce a JSON value to a string array (empty when absent/wrong shape). */
function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** Coerce a JSON value to a finite number, else `fallback`. */
function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

const MODALITIES: readonly RequiredModality[] = ['text', 'image', 'video', 'audio']
const QUESTION_KINDS: readonly QuestionKind[] = ['choice', 'open']
const MEDIA: readonly SampleMedium[] = ['text', 'image', 'animatic', 'video']

/** Validate one parsed question object; returns it or pushes errors. */
function parseQuestion(raw: unknown, index: number, errors: string[]): FamilyQuestion | null {
  if (typeof raw !== 'object' || raw === null) {
    errors.push(`questions[${index}] is not an object`)
    return null
  }
  const entry = raw as Record<string, unknown>
  const id = typeof entry['id'] === 'string' ? entry['id'] : ''
  if (id === '') errors.push(`questions[${index}] has no id`)
  const kind = typeof entry['kind'] === 'string' ? entry['kind'] : ''
  if (!QUESTION_KINDS.includes(kind as QuestionKind)) errors.push(`question "${id}": kind must be choice|open`)
  const weight = num(entry['weight'], -1)
  if (weight < 0 || weight > 1) errors.push(`question "${id}": weight must be in [0,1]`)
  const medium = typeof entry['medium'] === 'string' ? entry['medium'] : 'text'
  if (!MEDIA.includes(medium as SampleMedium)) errors.push(`question "${id}": medium must be text|image|animatic|video`)
  const options = strArray(entry['options'])
  if (kind === 'choice' && options.length < 2) errors.push(`question "${id}": a choice question needs >= 2 options`)
  const question: FamilyQuestion = {
    id,
    label: typeof entry['label'] === 'string' && entry['label'] !== '' ? entry['label'] : id,
    ...(typeof entry['ask'] === 'string' && entry['ask'] !== '' ? { ask: entry['ask'] } : {}),
    kind: kind as QuestionKind,
    weight,
    medium: medium as SampleMedium,
    cost: Math.max(0, num(entry['cost'], 1)),
    options,
    default: typeof entry['default'] === 'string' ? entry['default'] : '',
    ...(typeof entry['slot'] === 'string' && entry['slot'] !== '' ? { slot: entry['slot'] } : {}),
  }
  return question
}

/**
 * Parse + validate one family-schema markdown document.
 * @param source - the whole markdown file body.
 * @param file - the file path (diagnostics + the loaded schema's `file`).
 * @returns the schema when valid, plus every validation error found.
 */
export function parseFamilyMarkdown(source: string, file: string): { schema: FamilySchema | null; errors: string[] } {
  const errors: string[] = []
  const matter = parseFrontMatter(source)
  if (matter === null) errors.push('missing --- front-matter block')
  else if (matter.kind !== 'family-schema') errors.push(`front-matter kind must be "family-schema" (got "${matter.kind}")`)
  const json = extractJsonBlock(source)
  if (json === null) {
    errors.push('missing a fenced ```json schema block')
    return { schema: null, errors }
  }
  let raw: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('schema block must be a JSON object')
    raw = parsed as Record<string, unknown>
  } catch (error) {
    errors.push(`schema block is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    return { schema: null, errors }
  }
  const id = matter?.name ?? ''
  if (id === '') errors.push('front-matter name (the family id) is required')
  const questions: FamilyQuestion[] = []
  const rawQuestions = Array.isArray(raw['questions']) ? raw['questions'] : []
  if (rawQuestions.length === 0) errors.push('the schema needs at least one question')
  const seen = new Set<string>()
  rawQuestions.forEach((entry, index): void => {
    const before = errors.length
    const question = parseQuestion(entry, index, errors)
    if (question === null || errors.length > before) return
    if (seen.has(question.id)) errors.push(`duplicate question id "${question.id}"`)
    seen.add(question.id)
    questions.push(question)
  })
  const requires = strArray(raw['requires']).filter((entry): entry is RequiredModality => MODALITIES.includes(entry as RequiredModality))
  const rawBudget = (typeof raw['budget'] === 'object' && raw['budget'] !== null ? raw['budget'] : {}) as Record<string, unknown>
  const budget: FamilyBudget = {
    asks: Math.max(0, num(rawBudget['asks'], 3)),
    previewCredits: Math.max(0, num(rawBudget['previewCredits'], 100)),
    stillsPerTurn: Math.max(0, num(rawBudget['stillsPerTurn'], 2)),
  }
  const rawThresholds = (typeof raw['thresholds'] === 'object' && raw['thresholds'] !== null ? raw['thresholds'] : {}) as Record<string, unknown>
  const thresholds: FamilyThresholds = {
    commit: num(rawThresholds['commit'], 0.35),
    auto: num(rawThresholds['auto'], 0.2),
    diminishing: num(rawThresholds['diminishing'], 0.05),
  }
  for (const [name, value] of Object.entries(thresholds)) {
    if (value < 0 || value > 1) errors.push(`thresholds.${name} must be in [0,1]`)
  }
  if (thresholds.auto > thresholds.commit) errors.push('thresholds.auto must be <= thresholds.commit')
  const schema: FamilySchema = {
    id,
    version: matter?.version ?? 0,
    displayName: typeof raw['displayName'] === 'string' && raw['displayName'] !== '' ? raw['displayName'] : id,
    description: matter?.description ?? '',
    hints: strArray(raw['hints']).map((hint): string => hint.toLowerCase()),
    requires,
    budget,
    thresholds,
    planTemplate: typeof raw['planTemplate'] === 'string' ? raw['planTemplate'] : '',
    lensHint: strArray(raw['lenses']).map((id): string => id.trim()).filter((id): boolean => id !== ''),
    playbook: parseFamilyPlaybook(raw['playbook'], file),
    questions,
    guidance: extractGuidance(source),
    file,
  }
  return errors.length === 0 ? { schema, errors } : { schema: null, errors }
}

/** The default families directory (shipped beside this module). */
export function defaultFamiliesDir(): string {
  return fileURLToPath(new URL('./families', import.meta.url))
}

/** The outcome of loading the families directory. */
export interface FamilyRegistry {
  /** Valid schemas keyed by family id. */
  schemas: Map<string, FamilySchema>
  /** Per-file validation failures (operator-visible at boot). */
  errors: { file: string; errors: string[] }[]
}

/**
 * Load + validate every `*.md` family schema in a directory. Invalid files are
 * collected as errors and SKIPPED (one broken family never blocks the others).
 * @param dir - the families directory (default: the shipped `./families`).
 * @returns the registry of valid schemas + per-file errors.
 */
export function loadFamilySchemas(dir: string = defaultFamiliesDir()): FamilyRegistry {
  const registry: FamilyRegistry = { schemas: new Map(), errors: [] }
  if (!existsSync(dir)) {
    registry.errors.push({ file: dir, errors: ['families directory not found'] })
    return registry
  }
  for (const name of readdirSync(dir).filter((entry): boolean => entry.endsWith('.md')).sort()) {
    const file = join(dir, name)
    let source: string
    try {
      source = readFileSync(file, 'utf8')
    } catch (error) {
      registry.errors.push({ file, errors: [`unreadable: ${error instanceof Error ? error.message : String(error)}`] })
      continue
    }
    const { schema, errors } = parseFamilyMarkdown(source, file)
    if (schema === null) {
      registry.errors.push({ file, errors })
      continue
    }
    if (registry.schemas.has(schema.id)) {
      registry.errors.push({ file, errors: [`duplicate family id "${schema.id}"`] })
      continue
    }
    registry.schemas.set(schema.id, schema)
  }
  return registry
}

/** The universal-floor family id (the fallback questionnaire). */
export const UNIVERSAL_FAMILY_ID = '_universal'

/**
 * Select the family for one utterance by keyword-hint scoring (the same
 * deterministic discipline as `selectTemplate`: no model call). Zero matches
 * degrade to the universal floor when it is loaded, else null.
 * @param utterance - the user's goal statement.
 * @param schemas - the loaded registry values.
 * @returns the best family schema, the universal floor, or null.
 */
export function selectFamily(utterance: string, schemas: Iterable<FamilySchema>): FamilySchema | null {
  const haystack = utterance.toLowerCase()
  let best: FamilySchema | null = null
  let bestScore = 0
  for (const schema of schemas) {
    if (schema.id === UNIVERSAL_FAMILY_ID) continue
    let score = 0
    for (const hint of schema.hints) {
      if (hint !== '' && haystack.includes(hint)) score += 1
    }
    if (score > bestScore) {
      best = schema
      bestScore = score
    }
  }
  return best
}

/**
 * The universal-floor schema from a registry (null when not loaded).
 * @param schemas - the loaded registry.
 * @returns the `_universal` schema or null.
 */
export function universalFamily(schemas: Map<string, FamilySchema>): FamilySchema | null {
  return schemas.get(UNIVERSAL_FAMILY_ID) ?? null
}
