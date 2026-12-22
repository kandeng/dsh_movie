/**
 * The messaging playbook (话术) — Phase 11, Part J, Task 13.
 *
 * A **playbook** is the bot's outbound voice: a bank of pre-authored,
 * repeatedly-reused conversational sayings (说法) plus the deterministic
 * procedure (应对步骤) that decides which saying fires in which situation. It is
 * the dialogue counterpart to the reasoning lenses — lenses decide *what/when*
 * (inbound reasoning); the playbook decides *how to say it* (outbound voice).
 *
 * Entries are DATA, not code: one SKILL.md-shaped markdown file per state/move
 * lives in `./playbook/` (YAML-ish front-matter `kind: playbook` + ONE fenced
 * ```json block carrying an ARRAY of entries). These files are FIRST-PARTY,
 * TRUSTED outbound text — parsed strictly at boot, never routed through the
 * untrusted market pipeline. A file that fails validation is collected as an
 * error and SKIPPED (one broken file never blocks the others, never crashes a
 * turn).
 *
 * Selection is deterministic (`selectEntry`, the same discipline as
 * `selectLenses`): `(state, situation)` picks at most ONE entry. The model never
 * authors a user-facing line free-form — it only fills slots via belief
 * extraction. Rendering goes through `bot-i18n.t()`, so localization is free
 * (canonical-English keys, per-key English fallback).
 *
 * DEGRADE-SAFE: `playbookLine(...)` returns the rendered entry when one matches,
 * else the caller's `fallback` (today's `render.ts` literal) — never a crash,
 * never silence. A missing `textKey` in a non-English catalog also falls back to
 * English inside `t()`.
 *
 * AUDIT (Task 16): `playbookLine` reports each FIRED entry to an injected sink
 * (`setPlaybookAudit`), so the agent logs the fired entry id as the outbound-line
 * facet of the per-turn capability record (Part F). The pure module never logs
 * directly; the sink is unset by default, so render-only verifiers stay silent.
 *
 * @module dsh-movie-gateway/movie-executor/playbook
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { t } from './bot-i18n.ts'

/** The conversational move an entry performs (the 说法 category). */
export type PlaybookMove = 'opening' | 'clarify' | 'confirm' | 'object' | 'recover' | 'handoff' | 'report'

/** The optional tone hint (cosmetic; does not change selection). */
export type PlaybookTone = 'neutral' | 'warm' | 'brief'

/** The closed move vocabulary (an entry's `move` must be one of these). */
const MOVES: readonly PlaybookMove[] = ['opening', 'clarify', 'confirm', 'object', 'recover', 'handoff', 'report']
const TONES: readonly PlaybookTone[] = ['neutral', 'warm', 'brief']

/**
 * One authored outbound saying + the deterministic trigger that fires it.
 *
 * `state` is the HSM state token the entry fires in — a `phase` or
 * `phase.subphase` string mirroring the movie-agent vocabulary (e.g.
 * `'executing'`, `'talking.await-reply'`). It is data-driven (open string) so a
 * new state drops in without a code change; selection is plain string equality.
 */
export interface PlaybookEntry {
  /** Stable id, e.g. `'clarify.movie.style-ask'` (the audit record key). */
  readonly id: string
  /** The HSM state token this entry fires in. */
  readonly state: string
  /** The named deterministic trigger predicate id, e.g. `'silence-nudge'`. */
  readonly situation: string
  /** The conversational move. */
  readonly move: PlaybookMove
  /** The bot-i18n canonical-English key, rendered through `t()`. */
  readonly textKey: string
  /** Declarative `{0}`-style placeholder sources (card/schema field names). */
  readonly args: readonly string[]
  /** Cosmetic tone hint. */
  readonly tone: PlaybookTone
  /** The optional follow-up entry id (the 应对步骤 chain); `''` = none. */
  readonly next: string
  /** The file the entry was loaded from (diagnostics). */
  readonly file: string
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

/** Extract the first fenced ```json block body (the entry array). */
function extractJsonBlock(source: string): string | null {
  const match = /```json\r?\n([\s\S]*?)\r?\n```/.exec(source)
  return match === null ? null : (match[1] ?? null)
}

/** Coerce a JSON value to a string array (empty when absent/wrong shape). */
function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** Validate one parsed entry object; returns it or pushes errors. */
function parseEntry(raw: unknown, index: number, file: string, errors: string[]): PlaybookEntry | null {
  if (typeof raw !== 'object' || raw === null) {
    errors.push(`entries[${index}] is not an object`)
    return null
  }
  const obj = raw as Record<string, unknown>
  const id = typeof obj['id'] === 'string' ? obj['id'].trim() : ''
  if (id === '') errors.push(`entries[${index}] has no id`)
  const state = typeof obj['state'] === 'string' ? obj['state'].trim() : ''
  if (state === '') errors.push(`entry "${id}": state is required`)
  const situation = typeof obj['situation'] === 'string' ? obj['situation'].trim() : ''
  if (situation === '') errors.push(`entry "${id}": situation is required`)
  const move = typeof obj['move'] === 'string' ? obj['move'] : ''
  if (!MOVES.includes(move as PlaybookMove)) errors.push(`entry "${id}": move must be one of ${MOVES.join('|')}`)
  const textKey = typeof obj['textKey'] === 'string' ? obj['textKey'] : ''
  if (textKey === '') errors.push(`entry "${id}": textKey is required (the canonical-English line)`)
  const tone = typeof obj['tone'] === 'string' && obj['tone'] !== '' ? obj['tone'] : 'neutral'
  if (!TONES.includes(tone as PlaybookTone)) errors.push(`entry "${id}": tone must be one of ${TONES.join('|')}`)
  if (id === '' || state === '' || situation === '' || textKey === '' || !MOVES.includes(move as PlaybookMove)) return null
  return {
    id,
    state,
    situation,
    move: move as PlaybookMove,
    textKey,
    args: strArray(obj['args']),
    tone: tone as PlaybookTone,
    next: typeof obj['next'] === 'string' ? obj['next'].trim() : '',
    file,
  }
}

/**
 * Parse + validate one playbook markdown document.
 * @param source - the whole markdown file body.
 * @param file - the file path (diagnostics + each entry's `file`).
 * @returns the valid entries plus every validation error found.
 */
export function parsePlaybookMarkdown(source: string, file: string): { entries: PlaybookEntry[]; errors: string[] } {
  const errors: string[] = []
  const matter = parseFrontMatter(source)
  if (matter === null) errors.push('missing --- front-matter block')
  else if (matter.kind !== 'playbook') errors.push(`front-matter kind must be "playbook" (got "${matter.kind}")`)
  const json = extractJsonBlock(source)
  if (json === null) {
    errors.push('missing a fenced ```json entries block')
    return { entries: [], errors }
  }
  let rawList: unknown
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) throw new Error('playbook block must be a JSON array of entries')
    rawList = parsed
  } catch (error) {
    errors.push(`playbook block is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    return { entries: [], errors }
  }
  const entries: PlaybookEntry[] = []
  const seen = new Set<string>()
  ;(rawList as unknown[]).forEach((raw, index): void => {
    const before = errors.length
    const entry = parseEntry(raw, index, file, errors)
    if (entry === null || errors.length > before) return
    if (seen.has(entry.id)) errors.push(`duplicate entry id "${entry.id}"`)
    seen.add(entry.id)
    entries.push(entry)
  })
  return errors.length === 0 ? { entries, errors } : { entries: [], errors }
}

/** The default playbook directory (shipped beside this module). */
export function defaultPlaybookDir(): string {
  return fileURLToPath(new URL('./playbook', import.meta.url))
}

/** The outcome of loading the playbook directory. */
export interface PlaybookRegistry {
  /** The valid entries, in load order (sorted file name, then in-file order). */
  readonly entries: readonly PlaybookEntry[]
  /** Per-file validation failures (operator-visible at boot). */
  readonly errors: { file: string; errors: string[] }[]
}

/**
 * Load + validate every `*.md` playbook file in a directory. Invalid files are
 * collected as errors and SKIPPED; a missing directory yields an empty registry
 * (every render then degrades to its fallback). Entry ids are unique across the
 * whole registry (a later duplicate is dropped with an error).
 * @param dir - the playbook directory (default: the shipped `./playbook`).
 * @returns the registry of valid entries + per-file errors.
 */
export function loadPlaybook(dir: string = defaultPlaybookDir()): PlaybookRegistry {
  const entries: PlaybookEntry[] = []
  const errors: { file: string; errors: string[] }[] = []
  const seen = new Set<string>()
  if (!existsSync(dir)) return { entries, errors: [{ file: dir, errors: ['playbook directory not found'] }] }
  for (const name of readdirSync(dir).filter((entry): boolean => entry.endsWith('.md')).sort()) {
    const file = join(dir, name)
    let source: string
    try {
      source = readFileSync(file, 'utf8')
    } catch (error) {
      errors.push({ file, errors: [`unreadable: ${error instanceof Error ? error.message : String(error)}`] })
      continue
    }
    const parsed = parsePlaybookMarkdown(source, file)
    if (parsed.errors.length > 0) {
      errors.push({ file, errors: parsed.errors })
      continue
    }
    const fileErrors: string[] = []
    for (const entry of parsed.entries) {
      if (seen.has(entry.id)) fileErrors.push(`duplicate entry id "${entry.id}" (already loaded)`)
      else {
        seen.add(entry.id)
        entries.push(entry)
      }
    }
    if (fileErrors.length > 0) errors.push({ file, errors: fileErrors })
  }
  return { entries, errors }
}

/**
 * Best-effort parse of a family's inline `playbook` array (Task 15). Keeps every
 * valid entry and SILENTLY drops invalid ones — a bad optional family entry never
 * disables the family (the global bank line, then the render.ts fallback, still
 * apply). The dependency stays one-directional: `family-schema.ts` calls this, so
 * entry validation lives here in the playbook owner.
 * @param rawList - the raw `playbook` JSON value (an array, else ignored).
 * @param file - the family file path (each entry's `file`).
 * @returns the valid family-scoped entries (empty when absent/malformed).
 */
export function parseFamilyPlaybook(rawList: unknown, file: string): PlaybookEntry[] {
  if (!Array.isArray(rawList)) return []
  const out: PlaybookEntry[] = []
  const seen = new Set<string>()
  for (const raw of rawList) {
    const entry = parseEntry(raw, out.length, file, [])
    if (entry === null || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

let defaultRegistry: PlaybookRegistry | undefined

/**
 * The memoized shipped playbook (loaded once on first use). A load failure (or a
 * missing directory) yields an empty registry, so every render degrades to its
 * fallback rather than throwing.
 * @returns the default registry.
 */
export function defaultPlaybook(): PlaybookRegistry {
  if (defaultRegistry === undefined) defaultRegistry = loadPlaybook()
  return defaultRegistry
}

/**
 * Deterministically select the ONE entry for a `(state, situation)` pair — the
 * dialogue counterpart of `selectLenses`. A family-scoped entry list (Task 15,
 * from `schema.playbook`) is consulted FIRST, so a family can override a line for
 * itself only; otherwise the global bank is used. Returns the first match in load
 * order, or `undefined` when nothing is authored (the caller then degrades to its
 * fallback line).
 * @param registry - the loaded global playbook.
 * @param state - the HSM state token.
 * @param situation - the named deterministic trigger id.
 * @param family - optional family-scoped entries that take precedence.
 * @returns the selected entry, or undefined.
 */
export function selectEntry(registry: PlaybookRegistry, state: string, situation: string, family?: readonly PlaybookEntry[]): PlaybookEntry | undefined {
  if (family !== undefined) {
    const scoped = family.find((entry): boolean => entry.state === state && entry.situation === situation)
    if (scoped !== undefined) return scoped
  }
  return registry.entries.find((entry): boolean => entry.state === state && entry.situation === situation)
}

/**
 * Render one entry through `bot-i18n.t()` (localization for free). The runtime
 * `args` fill the textKey's positional `{0}`-style placeholders; a missing
 * catalog key falls back to canonical English inside `t()`.
 * @param entry - the selected entry.
 * @param locale - the room locale.
 * @param args - the runtime placeholder values (default none).
 * @returns the localized line.
 */
export function renderEntry(entry: PlaybookEntry, locale: string, args: readonly unknown[] = []): string {
  return t(locale, entry.textKey, ...args)
}

/**
 * An observer invoked with each entry that FIRES through {@link playbookLine}
 * (Phase 11, Task 16). The agent registers a sink that logs the fired entry id as
 * the outbound-line facet of the per-turn capability record (Part F); the pure
 * playbook module never logs directly.
 */
export type PlaybookAudit = (entry: PlaybookEntry) => void

let auditSink: PlaybookAudit | undefined

/**
 * Register — or, with `undefined`, detach — the outbound-line audit sink. Default
 * unset, so verifiers that exercise `render.ts` stay silent; `MovieAgent` wires it
 * to `console.log` so the fired entry id reaches `logs/gateway.log`.
 * @param sink - the observer, or undefined to detach.
 */
export function setPlaybookAudit(sink: PlaybookAudit | undefined): void {
  auditSink = sink
}

/**
 * The degrade-safe delegation primitive: render the entry selected for
 * `(state, situation)` when one is authored, else the caller's `fallback` (today's
 * `render.ts` literal). This is how `render.ts` migrates line-by-line without
 * ever changing output until an overriding entry exists — never a crash, never
 * silence. A FIRED entry is reported to the audit sink (Task 16) before render.
 * @param registry - the loaded playbook.
 * @param state - the HSM state token.
 * @param situation - the named deterministic trigger id.
 * @param locale - the room locale.
 * @param args - the runtime placeholder values for the entry's textKey.
 * @param fallback - the pre-playbook literal used when no entry matches.
 * @param family - optional family-scoped entries that take precedence (Task 15).
 * @returns the playbook line, or the fallback.
 */
export function playbookLine(
  registry: PlaybookRegistry,
  state: string,
  situation: string,
  locale: string,
  args: readonly unknown[],
  fallback: string,
  family?: readonly PlaybookEntry[],
): string {
  const entry = selectEntry(registry, state, situation, family)
  if (entry === undefined) return fallback
  auditSink?.(entry)
  return renderEntry(entry, locale, args)
}
