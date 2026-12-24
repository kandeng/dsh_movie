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

/** The backend families a generator's model pin can resolve to. */
export type BackendFamily = 'comfy' | 'bailian-video' | 'bailian-tts' | 'bailian-image'

/** Platform tags stored per model id (a `bailian` tag is modality-narrowed later). */
type PlatformTag = 'comfy' | 'bailian'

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
}

/** Map a routable modality to the template-modality `templateByModelFile` expects. */
function templateModality(modality: RoutableModality): 'image' | 'video' | 'audio' {
  return modality
}

/** The Bailian family a modality maps to, when a Bailian backend serves it. */
function bailianFamily(modality: RoutableModality, opts: ResolveOptions): BackendFamily | undefined {
  if (modality === 'image') return opts.bailianImage === true ? 'bailian-image' : undefined
  if (modality === 'video') return opts.bailianVideo === true ? 'bailian-video' : undefined
  if (modality === 'audio') return opts.bailianTts === true ? 'bailian-tts' : undefined
  return undefined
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
    if (opts.comfyConfigured === true) return 'comfy'
    return bailianFamily(modality, opts)
  }

  // Primary: the published Supply inventory.
  const tags = inventory.get(trimmed.toLowerCase())
  if (tags !== undefined) {
    if (tags.has('comfy')) return 'comfy'
    if (tags.has('bailian')) {
      const family = bailianFamily(modality, opts)
      if (family !== undefined) return family
      // A Bailian-served modality with NO Bailian backend configured: ComfyUI
      // is then the only configured backend that can serve the node, so fall
      // back to it. Reporting `undefined` here instead wedged the modality:
      // the pre-run health gate skips graphs with no comfy-resolved generator,
      // so a stale fail-closed readiness snapshot was never refreshed and the
      // D15 gate rejected every run of that modality.
      return opts.comfyConfigured === true ? 'comfy' : undefined
    }
  }

  // Fallback (no inventory entry): a bundled ComfyUI weight wins ...
  if (opts.templates !== undefined
    && templateByModelFile(opts.templates, trimmed, templateModality(modality)) !== undefined) {
    return 'comfy'
  }
  // ... else a configured Bailian backend for this modality ...
  const family = bailianFamily(modality, opts)
  if (family !== undefined) return family
  // ... else ComfyUI when configured.
  return opts.comfyConfigured === true ? 'comfy' : undefined
}
