/**
 * Provider registry — the name↔connection wiring, externalized to config.
 *
 * Why this exists: the mapping from a provider NAME (the `defaults` preference
 * in this same `provider-registry.json`, e.g. `"bailian"`) to its concrete connection settings
 * (`BAILIAN_BASE_URL` / `BAILIAN_API_KEY` in `server/.env`, the per-leg
 * `DSH_*_BASE_URL` / `DSH_*_API_KEY` overrides, the default host, and the
 * backend family each modality dispatches to) was previously hardcoded across
 * `video-provider.ts`, `bailian-image-provider.ts`, `tts-provider.ts` and
 * `model-routing.ts`. This module moves that wiring into the human-editable
 * `server/provider-registry.json` so an operator can repoint a provider or add a
 * modality binding WITHOUT a code change — only a gateway restart.
 *
 * The JSON shape mirrors the OpenClaw config (`~/.openclaw/openclaw.json`): a
 * top-level `models.providers` map keyed by provider name, each carrying a single
 * FULL `baseUrl` (the path suffix is merged into the URL — there is no separate
 * `pathSuffix` field). Two deliberate deviations keep this repo's invariants:
 * secrets/deployment hosts stay in `.env` (the registry names the ENV VARS, and
 * `baseUrl` is only the non-secret compiled DEFAULT). This file is the UNIFIED
 * provider config: besides the connection wiring it also carries each provider's
 * per-modality `models` catalog and the top-level `defaults` preferred-provider
 * block (the former `model-defaults.json`), which `model-defaults.ts` reads.
 *
 * {@link loadProviderRegistry} reads and validates the file once and caches it,
 * merging each valid field over the compiled-in {@link DEFAULT_PROVIDER_REGISTRY}
 * fallback. A missing/malformed file (or one invalid field) degrades to the SAME
 * defaults compiled in below, so a bad edit can never break boot. The resolved
 * base URL / api key are byte-identical to the previous hardcoded `*ConfigFromEnv`
 * logic (first-defined env var wins, then the default; the default's path suffix
 * is appended when missing — which is why the audio leg's default omits `/api/v1`).
 *
 * @module dsh-movie-gateway/movie-executor/provider-registry
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendFamily, RoutableModality } from './model-routing.ts'

/**
 * Absolute path of the human-editable registry: `server/provider-registry.json`.
 * This is the SINGLE source of the config path — `model-defaults.ts` imports it
 * as its own `CONFIG_PATH`. This module sits at
 * `server/plugins/dsh-movie-gateway/src/movie-executor/`, so four levels up is
 * `server/`.
 */
const REGISTRY_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'provider-registry.json')

/**
 * The resolved absolute path of the registry the loader reads. Exported for
 * verification/observability (proves the loader targets `server/provider-registry.json`).
 */
export const PROVIDER_REGISTRY_PATH = REGISTRY_PATH

/** The per-modality connection + routing binding for one provider. */
export interface ModalityBinding {
  /** The backend family the router dispatches for this provider+modality. */
  readonly family: BackendFamily
  /** The non-secret compiled DEFAULT base URL (full, path suffix merged in). */
  readonly baseUrl?: string
  /** The `.env` var that overrides {@link baseUrl} for this modality. */
  readonly baseUrlEnv?: string
  /** The `.env` var holding this modality's API key (falls back to the provider's). */
  readonly apiKeyEnv?: string
}

/** One provider's connection contract (provider-wide env vars + per-modality bindings). */
export interface ProviderDef {
  /** The provider-wide `.env` base-URL var (fallback for every modality). */
  readonly baseUrlEnv?: string
  /** The provider-wide `.env` API-key var (fallback for every modality). */
  readonly apiKeyEnv?: string
  /** The per-modality bindings (always fully populated after the merge). */
  readonly modalities: Readonly<Record<RoutableModality, ModalityBinding>>
}

/** The registry: provider name → connection contract. */
export type ProviderRegistry = Readonly<Record<string, ProviderDef>>

/** The generator modalities a binding covers (mirrors {@link RoutableModality}). */
const MODALITIES: readonly RoutableModality[] = ['video', 'image', 'audio']

/** The valid backend-family literals (for validating the JSON's `family`). */
const FAMILIES: readonly string[] = ['comfy', 'bailian-video', 'bailian-tts', 'bailian-image']

/**
 * Compiled-in fallback registry. Used ONLY when `provider-registry.json` is
 * absent/malformed or omits a field; keep these in sync with the JSON's shipped
 * values. These mirror the previous hardcoded constants EXACTLY, so the resolved
 * connection is byte-identical whether the JSON is read or not.
 */
export const DEFAULT_PROVIDER_REGISTRY: ProviderRegistry = {
  bailian: {
    baseUrlEnv: 'BAILIAN_BASE_URL',
    apiKeyEnv: 'BAILIAN_API_KEY',
    modalities: {
      // video/image default carries the `/api/v1` suffix (merged, OpenClaw-style);
      // audio's default OMITS it (the TTS endpoint path is appended at request time).
      video: { family: 'bailian-video', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', baseUrlEnv: 'DSH_VIDEO_BASE_URL', apiKeyEnv: 'DSH_VIDEO_API_KEY' },
      image: { family: 'bailian-image', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', baseUrlEnv: 'DSH_IMAGE_BASE_URL', apiKeyEnv: 'DSH_IMAGE_API_KEY' },
      audio: { family: 'bailian-tts', baseUrl: 'https://dashscope.aliyuncs.com', baseUrlEnv: 'DSH_TTS_BASE_URL', apiKeyEnv: 'DSH_TTS_API_KEY' },
    },
  },
  comfy: {
    // ComfyUI's base URL + pool are still read from DSH_COMFY_BASE_URL /
    // DSH_COMFY_POOL in comfy-provider.ts; the registry supplies only its family.
    modalities: {
      video: { family: 'comfy' },
      image: { family: 'comfy' },
      audio: { family: 'comfy' },
    },
  },
}

let cached: ProviderRegistry | undefined

/** True when `v` is a plain object (not null, not an array). */
function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Coerce a JSON value to a trimmed non-empty string, else `undefined`. */
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

/** Coerce a JSON value to a valid {@link BackendFamily}, else `undefined`. */
function asFamily(v: unknown): BackendFamily | undefined {
  return typeof v === 'string' && FAMILIES.includes(v) ? (v as BackendFamily) : undefined
}

/** Merge one modality binding: each valid JSON field wins, else keep the compiled value. */
function mergeBinding(compiled: ModalityBinding, raw: unknown): ModalityBinding {
  if (!isObject(raw)) return compiled
  const family = asFamily(raw['family']) ?? compiled.family
  const baseUrl = str(raw['baseUrl']) ?? compiled.baseUrl
  const baseUrlEnv = str(raw['baseUrlEnv']) ?? compiled.baseUrlEnv
  const apiKeyEnv = str(raw['apiKeyEnv']) ?? compiled.apiKeyEnv
  return {
    family,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(baseUrlEnv === undefined ? {} : { baseUrlEnv }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
  }
}

/** Merge one provider def: provider-wide env vars + every modality binding. */
function mergeProvider(compiled: ProviderDef, raw: unknown): ProviderDef {
  if (!isObject(raw)) return compiled
  const baseUrlEnv = str(raw['baseUrlEnv']) ?? compiled.baseUrlEnv
  const apiKeyEnv = str(raw['apiKeyEnv']) ?? compiled.apiKeyEnv
  const rawMods = isObject(raw['modalities']) ? raw['modalities'] : undefined
  const modalities = {} as Record<RoutableModality, ModalityBinding>
  for (const modality of MODALITIES) {
    modalities[modality] = mergeBinding(compiled.modalities[modality], rawMods?.[modality])
  }
  return {
    ...(baseUrlEnv === undefined ? {} : { baseUrlEnv }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    modalities,
  }
}

/**
 * Load (and cache) the effective registry from `server/provider-registry.json`,
 * merging each VALID field over the compiled-in {@link DEFAULT_PROVIDER_REGISTRY}.
 * Never throws, so a bad edit cannot break gateway boot.
 * @returns the resolved registry (always fully populated for the known providers).
 */
export function loadProviderRegistry(): ProviderRegistry {
  if (cached !== undefined) return cached
  let providersRaw: Record<string, unknown> | undefined
  try {
    const parsed = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8')) as unknown
    const models = isObject(parsed) ? parsed['models'] : undefined
    const providers = isObject(models) ? models['providers'] : undefined
    providersRaw = isObject(providers) ? providers : undefined
  } catch {
    // missing / unreadable / malformed JSON -> keep the compiled-in fallback
  }
  const merged: Record<string, ProviderDef> = {}
  for (const [name, def] of Object.entries(DEFAULT_PROVIDER_REGISTRY)) {
    merged[name] = mergeProvider(def, providersRaw?.[name])
  }
  cached = merged
  return cached
}

/**
 * The backend family a provider+modality dispatches to.
 * @param provider - the registry provider name (e.g. `bailian`, `comfy`).
 * @param modality - the generator modality.
 * @returns the family, or `undefined` when the provider/modality is unknown.
 */
export function familyFor(provider: string, modality: RoutableModality): BackendFamily | undefined {
  return loadProviderRegistry()[provider]?.modalities[modality]?.family
}

/** The resolved connection for one provider+modality leg. */
export interface ProviderConnection {
  /** The base URL to call (path suffix already normalized). */
  baseUrl: string
  /** The bearer API key (empty string ⇒ the leg is not configured). */
  apiKey: string
}

/**
 * Return the first env var (in order) that is DEFINED — mirroring the `??` chain
 * the previous `*ConfigFromEnv` legs used (an explicitly-empty value still wins,
 * so the first defined var short-circuits exactly as before).
 */
function firstDefinedEnv(env: NodeJS.ProcessEnv, names: readonly (string | undefined)[]): string | undefined {
  for (const name of names) {
    if (name === undefined) continue
    const value = env[name]
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * The path suffix of a default base URL (e.g. `/api/v1`), or `''` when the URL
 * has no meaningful path. Derived from the merged `baseUrl` so no separate
 * `pathSuffix` field is needed (the OpenClaw-style merge the operator requested).
 */
function pathSuffixOf(url: string): string {
  if (url === '') return ''
  try {
    const path = new URL(url).pathname
    return path === '/' ? '' : path.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * Resolve one provider+modality leg's connection from the registry + environment.
 * Precedence (byte-identical to the previous hardcoded legs):
 *   baseUrl = env[modality.baseUrlEnv] ?? env[provider.baseUrlEnv] ?? modality.baseUrl,
 *             then modality.baseUrl's path suffix is appended when missing.
 *   apiKey  = env[modality.apiKeyEnv]  ?? env[provider.apiKeyEnv]  ?? ''.
 * @param provider - the registry provider name (e.g. `bailian`).
 * @param modality - the generator modality.
 * @param env - the process environment (injectable for tests).
 * @returns the resolved `{ baseUrl, apiKey }` (apiKey empty ⇒ not configured).
 */
export function resolveProviderConnection(
  provider: string,
  modality: RoutableModality,
  env: NodeJS.ProcessEnv = process.env,
): ProviderConnection {
  const def = loadProviderRegistry()[provider]
  const bind = def?.modalities[modality]
  const apiKey = (firstDefinedEnv(env, [bind?.apiKeyEnv, def?.apiKeyEnv]) ?? '').trim()
  const defaultUrl = bind?.baseUrl ?? ''
  const raw = (firstDefinedEnv(env, [bind?.baseUrlEnv, def?.baseUrlEnv]) ?? defaultUrl).trim().replace(/\/+$/, '')
  const suffix = pathSuffixOf(defaultUrl)
  const baseUrl = suffix === '' || raw.endsWith(suffix) ? raw : `${raw}${suffix}`
  return { baseUrl, apiKey }
}
