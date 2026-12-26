/**
 * Curated best-first default model per generator modality (Bailian/DashScope).
 *
 * Why this exists: a pin-less generator node (the Studio editor's `model`
 * widget left empty) previously resolved to an EMPTY deployment default unless
 * `VIDEO_MODEL` / `IMAGE_MODEL` happened to be exported, and the video
 * / image legs then hard-failed with "no video model …". The legs now fall
 * back to this module's curated head, so the env vars are OPTIONAL overrides
 * and the registry list below is the single source of pin-less defaults.
 *
 * Bailian/DashScope exposes no public "rank models by quality" API, so "the
 * best model the provider provides" cannot be queried at runtime. Instead each
 * modality carries a curated BEST-FIRST preference list (the operator-chosen
 * head first — the manual order in `provider-registry.json` is authoritative —
 * with alternates/older variants behind it, e.g. `wan3.0-video`, the id
 * `server/test/bailian_video_check.py` exercises, sits in the video list). Resolution is:
 *
 *   node pin  >  env override (*_MODEL, optional)  >  first preferred id the
 *   connected Supply inventory actually serves  >  the curated head.
 *
 * The env override is applied by the caller (the `*ConfigFromEnv` legs); this
 * module only supplies the curated fallback + the inventory refinement, so a
 * deployment whose account lacks the head model still lands on a variant it
 * does serve once the client publishes its Supply inventory.
 *
 * Each modality ALSO carries a preferred PROVIDER (`bailian` | `comfy`). The
 * routing layer (`model-routing.backendForModel`) honors it only when that
 * provider is AVAILABLE (configured AND serving the pin per the live Supply
 * inventory); otherwise it falls back deterministically (bailian, then comfy) and
 * the D15 gate warns the room when nothing is available.
 *
 * The preference lists are NOT hardcoded here: they live in the human-editable
 * `server/provider-registry.json` (the unified provider config, next to `.env` /
 * `comfy.env`, so an operator can find and edit it without touching plugin source
 * — no code change, just a gateway restart). The preferred PROVIDER per modality
 * is its `defaults.<modality>.provider`; the best-first MODEL list is the chosen
 * provider's `models.providers.<provider>.modalities.<modality>.models` catalog.
 * {@link loadPreferredModels} reads and validates that file once and caches it; a
 * missing or malformed file (or one invalid field) degrades to the SAME defaults
 * compiled in as {@link PREFERRED_MODELS} / {@link PREFERRED_PROVIDERS} below, so
 * a bad edit can never break boot.
 *
 * @module dsh-movie-gateway/movie-executor/model-defaults
 */

import { readFileSync } from 'node:fs'
import type { ConfigModality, ProviderTag } from './model-routing.ts'
import { PROVIDER_REGISTRY_PATH, preferredTextProvider } from './provider-registry.ts'

/**
 * Absolute path of the human-editable config: the unified
 * `server/provider-registry.json` (shared with the connection loader in
 * `provider-registry.ts`, so there is exactly ONE provider config file and ONE
 * source of its path). This module reads only its `defaults` block (preferred
 * provider per modality) and each provider's `models` catalog.
 */
const CONFIG_PATH = PROVIDER_REGISTRY_PATH

/**
 * The resolved absolute path of the human-editable config the loader reads.
 * Exported for verification/observability (proves the loader targets
 * `server/provider-registry.json`, not a stale path).
 */
export const MODEL_DEFAULTS_CONFIG_PATH = CONFIG_PATH

/**
 * Compiled-in best-first fallback preferred model ids per generator modality.
 * Used ONLY when `provider-registry.json` is absent/malformed or a modality's
 * `models` catalog is missing; keep these in sync with the JSON's shipped values.
 * Index 0 is the proven/entitled default;
 * later entries are fallbacks chosen only when the connected Supply inventory
 * serves them but not the head.
 */
export const PREFERRED_MODELS: Readonly<Record<ConfigModality, readonly string[]>> = {
  // Operator-curated manual order (mirrors provider-registry.json exactly): head
  // = the operative pin-less default — the video/image/tts legs fall back to it
  // when the node has no model pin and no env override (*_MODEL in server/.env,
  // an OPTIONAL override unset in the shipped deployment). `wan3.0-video` (head)
  // is the id the reference Bailian video check proves; `happywan` is the
  // platform-published alternate Wan brand behind it; wan2.7/wan2.6 are older fallbacks.
  video: ['wan3.0-video', 'happywan', 'wan2.7-video', 'wan2.6-t2v'],
  // Operator-curated manual order: `qwen-image-3.0-pro` head (the
  // contrastive-stills seam's pin), then the platform-published
  // `wan2.7-image-pro` alternate and `wan2.7-image`.
  image: ['qwen-image-3.0-pro', 'wan2.7-image-pro', 'wan2.7-image'],
  // The integrated, entitled speech model (matches the TTS leg's own default);
  // the newer audiogen beta is invite-only, so it is never the head.
  audio: ['qwen-audio-3.0-tts-plus'],
  // The conversational LLM: index 0 is the default the gateway injects into the
  // agent options (config-driven, exactly like the media legs); later entries are
  // fallbacks. Keep in sync with provider-registry.json's `text` catalog. The ids
  // MUST come from the live platform listing probe (compatible-mode /models — the
  // Supply page), NEVER copied from openclaw.json.
  text: ['qwen3.8-max', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash'],
}

/**
 * Compiled-in fallback preferred PROVIDER per generator modality. Used ONLY when
 * `provider-registry.json` is absent/malformed or omits a modality's `defaults`
 * `provider`.
 * Bailian is the default (matches the curated model heads, which are DashScope
 * ids); the routing layer honors it only when Bailian is actually available.
 */
export const PREFERRED_PROVIDERS: Readonly<Record<ConfigModality, ProviderTag>> = {
  video: 'bailian',
  image: 'bailian',
  audio: 'bailian',
  text: 'bailian',
}

/** The modalities this table covers (mirrors {@link ConfigModality}, incl. the LLM). */
const MODALITIES: readonly ConfigModality[] = ['text', 'image', 'audio', 'video']

/** The cached, fully-populated defaults table (models + providers). */
interface DefaultsTable {
  models: Readonly<Record<ConfigModality, readonly string[]>>
  providers: Readonly<Record<ConfigModality, ProviderTag>>
}

let cachedTable: DefaultsTable | undefined

/** True when `v` is a non-empty array of non-empty strings. */
function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x): x is string => typeof x === 'string' && x.trim() !== '')
}

/** Coerce a JSON value to a valid provider tag, or `undefined` when invalid. */
function asProviderTag(v: unknown): ProviderTag | undefined {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return s === 'bailian' || s === 'comfy' ? s : undefined
}

/** Coerce a JSON value to a plain object, or `undefined` when it is not one. */
function asObject(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/**
 * Load (and cache) the effective defaults table from the human-editable
 * `server/provider-registry.json`, layering each VALID field over the compiled-in
 * {@link PREFERRED_MODELS} / {@link PREFERRED_PROVIDERS} fallbacks. Per modality:
 * the preferred provider comes from `defaults.<modality>.provider`; the best-first
 * model list comes from the preferred provider's
 * `models.providers.<provider>.modalities.<modality>.models` catalog. A
 * missing/unreadable/malformed file keeps the whole fallback; a single invalid
 * field keeps just that field's fallback. Never throws, so a bad edit cannot
 * break gateway boot.
 * @returns the resolved table (models + providers, always fully populated).
 */
function loadTable(): DefaultsTable {
  if (cachedTable !== undefined) return cachedTable
  const models: Record<ConfigModality, readonly string[]> = {
    video: PREFERRED_MODELS.video,
    image: PREFERRED_MODELS.image,
    audio: PREFERRED_MODELS.audio,
    text: PREFERRED_MODELS.text,
  }
  const providers: Record<ConfigModality, ProviderTag> = {
    video: PREFERRED_PROVIDERS.video,
    image: PREFERRED_PROVIDERS.image,
    audio: PREFERRED_PROVIDERS.audio,
    text: PREFERRED_PROVIDERS.text,
  }
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Record<string, unknown>
    const defaults = asObject(parsed['defaults'])
    const providersBlock = asObject(asObject(parsed['models'])?.['providers'])
    for (const modality of MODALITIES) {
      if (modality === 'text') {
        // The LLM (`text`) provider is brand-neutral and OPEN — NOT the media
        // `ProviderTag` union (`bailian`/`comfy`), which cannot name an LLM-only
        // provider like `anthropic`. Resolve it via `preferredTextProvider`
        // (LLM_PROVIDER -> defaults.text.provider -> compiled) and read THAT
        // provider's `text` catalog, so the fallback model tracks the active route.
        const textProvider = preferredTextProvider(process.env)
        const textBinding = asObject(asObject(asObject(providersBlock?.[textProvider])?.['modalities'])?.['text'])
        const textCatalog = textBinding?.['models']
        if (isStringList(textCatalog)) models['text'] = textCatalog.map((id): string => id.trim())
        continue
      }
      // (1) preferred provider from the `defaults` block (fallback: compiled).
      const pref = asProviderTag(asObject(defaults?.[modality])?.['provider'])
      if (pref !== undefined) providers[modality] = pref
      // (2) best-first model catalog from the preferred provider's modality binding.
      const providerDef = asObject(providersBlock?.[providers[modality]])
      const binding = asObject(asObject(providerDef?.['modalities'])?.[modality])
      const catalog = binding?.['models']
      if (isStringList(catalog)) models[modality] = catalog.map((id): string => id.trim())
    }
  } catch {
    // missing / unreadable / malformed JSON -> keep the compiled-in fallbacks
  }
  cachedTable = { models, providers }
  return cachedTable
}

/**
 * The effective best-first model-id table (always fully populated).
 * @returns the resolved per-modality model preference lists.
 */
export function loadPreferredModels(): Readonly<Record<ConfigModality, readonly string[]>> {
  return loadTable().models
}

/**
 * The effective preferred-provider table (always fully populated). Each value is
 * the operator's preferred backend platform for that modality; the routing layer
 * uses it only when that provider is actually available.
 * @returns the resolved per-modality provider preferences.
 */
export function loadPreferredProviders(): Readonly<Record<ConfigModality, ProviderTag>> {
  return loadTable().providers
}

/**
 * Pick the default model id for one modality.
 * @param modality - the generator modality (`image` | `video` | `audio`).
 * @param served - optional predicate: true when the connected Supply inventory
 *   serves a model id. Absent (inventory not yet published) = use the head.
 * @returns the curated default model id (never empty for a known modality).
 */
export function preferredModelFor(
  modality: ConfigModality,
  served?: (id: string) => boolean,
): string {
  const list = loadPreferredModels()[modality]
  const head = list[0] ?? ''
  if (served === undefined) return head
  for (const id of list) {
    if (served(id)) return id
  }
  return head
}

/**
 * The operator's preferred PROVIDER for one modality (from
 * `server/provider-registry.json`'s `defaults` block). The routing layer honors it only when that
 * provider is available; otherwise it falls back in a deterministic order.
 * @param modality - the generator modality (`image` | `video` | `audio`).
 * @returns the preferred provider tag (never empty for a known modality).
 */
export function preferredProviderFor(modality: ConfigModality): ProviderTag {
  return loadPreferredProviders()[modality]
}
