/**
 * Curated best-first default model per generator modality (Bailian/DashScope).
 *
 * Why this exists: a pin-less generator node (the Studio editor's `model`
 * widget left empty) previously resolved to an EMPTY deployment default unless
 * `DSH_VIDEO_MODEL` / `DSH_IMAGE_MODEL` happened to be exported, and the video
 * / image legs then hard-failed with "no video model — the node carries no
 * model pin and DSH_VIDEO_MODEL is unset". The TTS leg already ships a
 * hardcoded default; video and image did not.
 *
 * Bailian/DashScope exposes no public "rank models by quality" API, so "the
 * best model the provider provides" cannot be queried at runtime. Instead each
 * modality carries a curated BEST-FIRST preference list (the proven, entitled
 * model first — e.g. `wan3.0-video`, the id `server/test/bailian_video_check.py`
 * exercises — with older/alternate variants behind it). Resolution is:
 *
 *   env override (DSH_*_MODEL)  >  first preferred id the connected Supply
 *   inventory actually serves   >  the curated head.
 *
 * The env override is applied by the caller (the `*ConfigFromEnv` legs); this
 * module only supplies the curated fallback + the inventory refinement, so a
 * deployment whose account lacks the head model still lands on a variant it
 * does serve once the client publishes its Supply inventory.
 *
 * The preference lists are NOT hardcoded here: they live in the human-editable
 * `server/model-defaults.json` (next to `.env` / `comfy.env`, so an operator can
 * find and edit it without touching plugin source — no code change, just a
 * gateway restart). {@link loadPreferredModels} reads and validates that file
 * once and caches it; a missing or malformed file (or one invalid modality)
 * degrades to the SAME defaults compiled in as {@link PREFERRED_MODELS} below,
 * so a bad edit can never break boot.
 *
 * @module dsh-movie-gateway/movie-executor/model-defaults
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RoutableModality } from './model-routing.ts'

/**
 * Absolute path of the human-editable config: `server/model-defaults.json`.
 * Derived the same way `index.ts` computes `serverRoot` — this module sits at
 * `server/plugins/dsh-movie-gateway/src/movie-executor/`, so four levels up is
 * `server/`. Resolving from `import.meta.url` keeps it correct whether the
 * gateway runs from source or a compiled `lib/` at the same depth.
 */
const CONFIG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'model-defaults.json')

/**
 * The resolved absolute path of the human-editable config the loader reads.
 * Exported for verification/observability (proves the loader targets
 * `server/model-defaults.json`, not a stale path).
 */
export const MODEL_DEFAULTS_CONFIG_PATH = CONFIG_PATH

/**
 * Compiled-in best-first fallback preferred model ids per generator modality.
 * Used ONLY when `model-defaults.json` is absent or malformed; keep these in
 * sync with the JSON's shipped values. Index 0 is the proven/entitled default;
 * later entries are fallbacks chosen only when the connected Supply inventory
 * serves them but not the head.
 */
export const PREFERRED_MODELS: Readonly<Record<RoutableModality, readonly string[]>> = {
  // `wan3.0-video` is the modern Wan seam (ratio/resolution/duration aware) and
  // the id the reference Bailian video check proves for this platform.
  video: ['wan3.0-video', 'wan2.7-video', 'wan2.6-t2v'],
  // The DashScope multimodal image model the contrastive-stills seam pins.
  image: ['qwen-image-3.0-pro'],
  // The integrated, entitled speech model (matches the TTS leg's own default);
  // the newer audiogen beta is invite-only, so it is never the head.
  audio: ['qwen-audio-3.0-tts-plus'],
}

/** The generator modalities this table covers (mirrors {@link RoutableModality}). */
const MODALITIES: readonly RoutableModality[] = ['video', 'image', 'audio']

let cached: Readonly<Record<RoutableModality, readonly string[]>> | undefined

/** True when `v` is a non-empty array of non-empty strings. */
function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x): x is string => typeof x === 'string' && x.trim() !== '')
}

/**
 * Load (and cache) the effective preferred-model table from the human-editable
 * `server/model-defaults.json`, layering each VALID modality list over the
 * compiled-in {@link PREFERRED_MODELS} fallback. A missing/unreadable/malformed
 * file keeps the whole fallback; a single invalid modality keeps just that
 * modality's fallback. This never throws, so a bad edit cannot break gateway
 * boot.
 * @returns the resolved best-first table (always fully populated).
 */
export function loadPreferredModels(): Readonly<Record<RoutableModality, readonly string[]>> {
  if (cached !== undefined) return cached
  const table: Record<RoutableModality, readonly string[]> = {
    video: PREFERRED_MODELS.video,
    image: PREFERRED_MODELS.image,
    audio: PREFERRED_MODELS.audio,
  }
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    for (const modality of MODALITIES) {
      const list = parsed[modality]
      if (isStringList(list)) table[modality] = list.map((id) => id.trim())
    }
  } catch {
    // missing / unreadable / malformed JSON -> keep the compiled-in fallback table
  }
  cached = table
  return cached
}

/**
 * Pick the default model id for one modality.
 * @param modality - the generator modality (`image` | `video` | `audio`).
 * @param served - optional predicate: true when the connected Supply inventory
 *   serves a model id. Absent (inventory not yet published) = use the head.
 * @returns the curated default model id (never empty for a known modality).
 */
export function preferredModelFor(
  modality: RoutableModality,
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
