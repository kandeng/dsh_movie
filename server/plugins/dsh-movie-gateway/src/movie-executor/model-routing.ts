/**
 * Supply-driven model -> backend routing (model-pin aware generator dispatch).
 *
 * The generator nodes no longer route to a backend by class type alone. Each
 * generator carries a user-configured model pin (the node editor's `model`
 * widget); this module resolves that pin to a BACKEND FAMILY so the same node
 * type can ride ComfyUI or Bailian depending on which platform actually serves
 * the configured model. Nothing here hardcodes a model id.
 *
 * Source of truth (primary): the connected Supply providers' model cards,
 * published by the client to `POST /comfy/api/supply-inventory` and stored via
 * {@link setSupplyInventory}. A provider type maps to a platform tag
 * (`local-comfy`/`remote-comfy` -> `comfy`, `bailian` -> `bailian`); a `bailian`
 * tag is narrowed to a concrete family at resolve time by modality.
 *
 * Provider selection ladder (when the inventory KNOWS the pin): collect every
 * AVAILABLE provider — one whose backend is configured AND that the inventory
 * lists as serving the pin — then pick (1) the operator's `preferredProvider`
 * (from `provider-registry.json`'s `defaults`) when it is among them, else (2) the first in a
 * deterministic fallback order (bailian, then comfy) — never random, so routing
 * is reproducible. When NOTHING is available the resolver returns `undefined`,
 * which the D15 availability gate turns into a `customer_service` room warning
 * rather than a silent placeholder.
 *
 * Fallback (no inventory entry for the pin — headless runs, pre-first-publish):
 * a pin that matches a bundled ComfyUI template weight ({@link templateByModelFile})
 * is `comfy`; otherwise, if a Bailian backend is configured for the modality, it
 * is Bailian; otherwise `comfy` when ComfyUI is configured. This keeps a
 * DashScope-style pin such as `wan3.0-video` on Bailian even before the client
 * publishes its inventory.
 *
 * @module dsh-movie-gateway/movie-executor/model-routing
 */

import { templateByModelFile, type ComfyTemplates } from './comfy-templates.ts'
import { familyFor } from './provider-registry.ts'

/** The backend families a generator's model pin can resolve to. */
export type BackendFamily = 'comfy' | 'bailian-video' | 'bailian-tts' | 'bailian-image'

/** Platform tags stored per model id (a `bailian` tag is modality-narrowed later). */
type PlatformTag = 'comfy' | 'bailian'

/** A provider platform an operator can prefer in `provider-registry.json`'s `defaults`. */
export type ProviderTag = PlatformTag

/** One connected Supply provider as published by the client. */
export interface SupplyInventoryEntry {
  /** The provider type (`bailian`, `local-comfy`, `remote-comfy`, ...). */
  providerType: string
  /** The model card ids that provider exposes. */
  modelIds: string[]
}

/** Provider type -> platform tag. Unlisted types contribute nothing. */
const TAG_BY_PROVIDER_TYPE: Record<string, PlatformTag> = {
  'local-comfy': 'comfy',
  'remote-comfy': 'comfy',
  'bailian': 'bailian',
}

/** model id (lowercased) -> the platform tags that serve it. */
const inventory = new Map<string, Set<PlatformTag>>()

/**
 * Replace the stored Supply inventory (a fresh publish overwrites the prior).
 * @param entries - the connected providers and their model card ids.
 */
export function setSupplyInventory(entries: SupplyInventoryEntry[]): void {
  inventory.clear()
  for (const entry of entries) {
    const tag = TAG_BY_PROVIDER_TYPE[entry.providerType]
    if (tag === undefined) continue
    for (const id of entry.modelIds) {
      const key = id.trim().toLowerCase()
      if (key === '') continue
      const set = inventory.get(key)
      if (set === undefined) inventory.set(key, new Set([tag]))
      else set.add(tag)
    }
  }
}

/** The modalities the resolver dispatches (the generator node modalities). */
export type RoutableModality = 'image' | 'video' | 'audio'

/**
 * The modalities the unified provider config (`provider-registry.json`) covers:
 * the three routable generator modalities PLUS `text` (the conversational LLM).
 * `text` carries a best-first model catalog + preferred provider in the registry
 * but has NO backend family (it rides the host agent runtime, not a media leg),
 * so it is deliberately excluded from {@link RoutableModality} / `backendForModel`.
 */
export type ConfigModality = RoutableModality | 'text'

/**
 * Whether the connected Supply inventory serves a model id (any platform).
 * Used by the curated-default resolver to refine a modality's default down to a
 * variant the connected account actually offers.
 * @param id - the model card id to test.
 * @returns true when some connected provider published this id.
 */
export function inventoryServesModel(id: string): boolean {
  return inventory.has(id.trim().toLowerCase())
}

/** Inputs the fallback rule needs when the inventory has no entry for a pin. */
export interface ResolveOptions {
  /** Bundled ComfyUI templates, for the weight-filename match. */
  templates?: ComfyTemplates | undefined
  /** A Bailian video backend (DashScope synthesis) is configured. */
  bailianVideo?: boolean | undefined
  /** A Bailian TTS backend is configured. */
  bailianTts?: boolean | undefined
  /** A Bailian image backend (DashScope multimodal generation) is configured. */
  bailianImage?: boolean | undefined
  /** A ComfyUI backend is configured. */
  comfyConfigured?: boolean | undefined
  /**
   * The operator's preferred provider for this modality (from
   * `provider-registry.json`'s `defaults`). Honored only when that provider is AVAILABLE
   * (configured AND serves the pinned model per the Supply inventory); otherwise
   * routing falls back in a deterministic order (bailian, then comfy).
   */
  preferredProvider?: ProviderTag | undefined
}

/** Map a routable modality to the template-modality `templateByModelFile` expects. */
function templateModality(modality: RoutableModality): 'image' | 'video' | 'audio' {
  return modality
}

/**
 * The Bailian family a modality maps to, when a Bailian backend serves it. The
 * family NAME comes from the provider registry (`bailian`/<modality> binding), so
 * the modality→family wiring is config, not code; the configured-flag gate is
 * unchanged.
 */
function bailianFamily(modality: RoutableModality, opts: ResolveOptions): BackendFamily | undefined {
  const family = familyFor('bailian', modality)
  if (family === undefined) return undefined
  if (modality === 'image') return opts.bailianImage === true ? family : undefined
  if (modality === 'video') return opts.bailianVideo === true ? family : undefined
  if (modality === 'audio') return opts.bailianTts === true ? family : undefined
  return undefined
}

/** The provider platform a concrete backend family belongs to. */
function familyTag(family: BackendFamily): ProviderTag {
  return family === 'comfy' ? 'comfy' : 'bailian'
}

/**
 * Deterministic provider fallback order used when the operator's preferred
 * provider is NOT available. Bailian first (matches the curated defaults), then
 * ComfyUI. Deterministic — never random — so routing stays reproducible.
 */
const PROVIDER_FALLBACK_ORDER: readonly ProviderTag[] = ['bailian', 'comfy']

/**
 * Pick one backend family from the AVAILABLE candidates: the operator's
 * `preferred` provider when it is among them, else the first in
 * {@link PROVIDER_FALLBACK_ORDER}, else the first candidate. Returns `undefined`
 * only when there are no candidates at all (nothing configured serves the pin).
 */
function selectFamily(candidates: readonly BackendFamily[], preferred: ProviderTag | undefined): BackendFamily | undefined {
  if (candidates.length === 0) return undefined
  if (preferred !== undefined) {
    const match = candidates.find((family): boolean => familyTag(family) === preferred)
    if (match !== undefined) return match
  }
  for (const tag of PROVIDER_FALLBACK_ORDER) {
    const match = candidates.find((family): boolean => familyTag(family) === tag)
    if (match !== undefined) return match
  }
  return candidates[0]
}

/**
 * Resolve a generator's configured model pin to the backend family that serves it.
 * @param pin - the node editor's `model` value (`undefined`/empty = no pin).
 * @param modality - the generator modality (`image` | `video` | `audio`).
 * @param opts - fallback inputs (templates + which backends are configured).
 * @returns the backend family, or `undefined` when no backend can serve it.
 */
export function backendForModel(
  pin: string | undefined,
  modality: RoutableModality,
  opts: ResolveOptions = {},
): BackendFamily | undefined {
  const trimmed = (pin ?? '').trim()

  // No pin: keep the historical default (ComfyUI first when configured).
  if (trimmed === '') {
    if (opts.comfyConfigured === true) return familyFor('comfy', modality)
    return bailianFamily(modality, opts)
  }

  // Primary: the published Supply inventory KNOWS this pin. Collect every
  // AVAILABLE provider — configured AND listed by the inventory as serving the
  // pin — then let the operator's preferred provider (provider-registry.json) win,
  // else fall back in a deterministic order (bailian, then comfy).
  const tags = inventory.get(trimmed.toLowerCase())
  if (tags !== undefined) {
    const candidates: BackendFamily[] = []
    if (tags.has('bailian')) {
      const family = bailianFamily(modality, opts)
      if (family !== undefined) candidates.push(family)
    }
    const comfyFamily = familyFor('comfy', modality)
    if (tags.has('comfy') && opts.comfyConfigured === true && comfyFamily !== undefined) candidates.push(comfyFamily)
    // ANTI-WEDGE (preserved): the inventory knows the pin but NO configured
    // backend serves it there. Fall back to any configured backend for the
    // modality so it never wedges — reporting `undefined` here once stranded the
    // modality: the pre-run health gate skips graphs with no comfy-resolved
    // generator, so a stale fail-closed readiness snapshot was never refreshed
    // and the D15 gate rejected every run of that modality.
    if (candidates.length === 0 && opts.comfyConfigured === true && comfyFamily !== undefined) candidates.push(comfyFamily)
    // `undefined` => nothing is configured to serve this pin; the D15
    // availability gate turns that into a `customer_service` room warning.
    return selectFamily(candidates, opts.preferredProvider)
  }

  // Fallback (no inventory entry): a bundled ComfyUI weight wins ...
  if (opts.templates !== undefined
    && templateByModelFile(opts.templates, trimmed, templateModality(modality)) !== undefined) {
    return familyFor('comfy', modality)
  }
  // ... else a configured Bailian backend for this modality ...
  const family = bailianFamily(modality, opts)
  if (family !== undefined) return family
  // ... else ComfyUI when configured.
  return opts.comfyConfigured === true ? familyFor('comfy', modality) : undefined
}
