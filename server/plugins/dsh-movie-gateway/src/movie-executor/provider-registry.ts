/**
 * Provider registry — the name↔connection wiring, externalized to config.
 *
 * Why this exists: the mapping from a provider NAME (the `defaults` preference
 * in this same `provider-registry.json`, e.g. `"bailian"`) to its concrete connection settings
 * (`BAILIAN_BASE_URL` / `BAILIAN_API_KEY` in `server/.env`, the per-leg neutral
 * `VIDEO_*` / `IMAGE_*` / `TTS_*` `_BASE_URL` / `_API_KEY` overrides, the default host, and the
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
import type { BackendFamily, ConfigModality, RoutableModality } from './model-routing.ts'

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

/**
 * One serviceable model in a `text` (LLM) route's catalog, with the token
 * metadata pi-ai budgets a request against. Only `id` is required by pi-ai;
 * `contextWindow` / `maxTokens` are carried explicitly so the resolved route is
 * byte-identical to the former hardcoded `cordis.patch.yml` (pi-ai's own defaults
 * are 1e6 / 128e3, which would silently change token budgeting).
 */
export interface TextCatalogModel {
  /** The platform model id (a serviceable model on the pi-ai route). */
  readonly id: string
  /** Human display name (optional; pi-ai falls back to the id). */
  readonly name?: string
  /** Context window in tokens (optional; pi-ai default 1e6). */
  readonly contextWindow?: number
  /** Max output tokens (optional; pi-ai default 128e3). */
  readonly maxTokens?: number
}

/**
 * Input-slot -> DashScope media `type` string, for image-to-video conditioning.
 * A model declares which media `type` each resolved reference slot maps to
 * (e.g. happywan: first->`first_frame`, last->`last_frame`,
 * reference->`reference_image`); legacy models leave this absent and ride the
 * scalar `img_url` field instead.
 */
export interface MediaRoleMap {
  /** The media `type` for the first-frame reference slot. */
  readonly first?: string
  /** The media `type` for the last-frame reference slot. */
  readonly last?: string
  /** The media `type` for a reference-image slot. */
  readonly reference?: string
}

/**
 * One declared generation parameter's wire mapping + validation. A string param
 * carries `values` (an allow-list; a value outside it is dropped); a numeric
 * param carries `min`/`max` (clamped). `field` overrides the `parameters` key
 * (defaults to the descriptor map key, e.g. `duration` -> `parameters.duration`).
 */
export interface ParamSpec {
  /** The `parameters` key to write (defaults to the descriptor map key). */
  readonly field?: string
  /** Allowed enum values (string params); a value outside the list is dropped. */
  readonly values?: readonly string[]
  /** Inclusive lower bound (numeric params). */
  readonly min?: number
  /** Inclusive upper bound (numeric params). */
  readonly max?: number
}

/**
 * A per-model wire-protocol descriptor — the Level-1 variation (request-body
 * shape, parameter enums/ranges, endpoint, result-extraction path) within a
 * shared transport. This is what makes a new model on an existing transport a
 * DATA-only addition (edit `provider-registry.json`, restart) instead of a code
 * change: the generic family adapter in the media legs INTERPRETS this rather
 * than branching on the model NAME. A genuinely different transport (Level 2) is
 * the `transport` escape hatch — a one-time adapter keyed by that string.
 *
 * Every field is OPTIONAL: {@link resolveModelDescriptor} layers a model's
 * descriptor over its binding's `descriptorDefaults` over the compiled family
 * default, so a model declares only what differs from its family. Merge
 * semantics: scalar fields and `params` REPLACE the inherited value when present
 * (`params: {}` clears every inherited parameter — the legacy wan2.6 shape);
 * `i2v` and its `roles` deep-merge per key.
 */
export interface ModelDescriptor {
  /** The transport interpreter key (Level-2 escape hatch); absent = the family default. */
  readonly transport?: string
  /** The create-request endpoint path override (absent = the family default path). */
  readonly endpoint?: string
  /** Whether to request `parameters.prompt_extend`. */
  readonly promptExtend?: boolean
  /** Image-to-video conditioning mapping (absent = t2v only / no frame field). */
  readonly i2v?: {
    /** Where the first frame rides: the typed `media` array or the legacy scalar `img_url`. */
    readonly imageField?: 'media' | 'img_url'
    /** Input-slot -> media `type` string (used when `imageField` is `media`). */
    readonly roles?: MediaRoleMap
  }
  /** Declared generation parameters (enum/range validated by the interpreter). */
  readonly params?: Readonly<Record<string, ParamSpec>>
  /** Result-extraction: the dotted path of the finished media URL in the response. */
  readonly result?: { readonly videoUrl?: string }
  /** Per-model default voice (TTS) — the fallback below the node widget + env override. */
  readonly voice?: string
}

/** The per-modality connection + routing binding for one provider. */
export interface ModalityBinding {
  /**
   * The backend family the router dispatches for this provider+modality. Absent
   * for the `text` (LLM) modality, which rides the pi-ai adapter rather than a
   * media backend family.
   */
  readonly family?: BackendFamily
  /** The non-secret compiled DEFAULT base URL (full, path suffix merged in). */
  readonly baseUrl?: string
  /** The `.env` var that overrides {@link baseUrl} for this modality. */
  readonly baseUrlEnv?: string
  /** The `.env` var holding this modality's API key (falls back to the provider's). */
  readonly apiKeyEnv?: string
  /** Best-first model-id catalog for this provider+modality (the `text` default LLM list lives here; head = the default model). */
  readonly models?: readonly string[]
  /**
   * The pi-ai wire protocol for a `text` route (e.g. `openai-completions`).
   * Absent for media legs (they dispatch by {@link family}, not pi-ai).
   */
  readonly api?: string
  /** The pi-ai provider display name for a `text` route. */
  readonly displayName?: string
  /**
   * The full serviceable model catalog (with token metadata) for a `text` route.
   * This — not {@link models} — is what pi-ai registers as serviceable; {@link models}
   * is only the best-first PREFERENCE whose head is the default agent model.
   */
  readonly catalog?: readonly TextCatalogModel[]
  /**
   * The shared wire-protocol descriptor template for every model on this
   * provider+modality; a model's own `descriptors[id]` layers over it. Merged
   * over the compiled family default in {@link DEFAULT_PROVIDER_REGISTRY}.
   */
  readonly descriptorDefaults?: ModelDescriptor
  /** Per-model wire-protocol descriptor overrides, keyed by model id. */
  readonly descriptors?: Readonly<Record<string, ModelDescriptor>>
}

/** One provider's connection contract (provider-wide env vars + per-modality bindings). */
export interface ProviderDef {
  /** The provider-wide `.env` base-URL var (fallback for every modality). */
  readonly baseUrlEnv?: string
  /** The provider-wide `.env` API-key var (fallback for every modality). */
  readonly apiKeyEnv?: string
  /** The per-modality bindings (populated for every modality the provider serves). */
  readonly modalities: Readonly<Partial<Record<ConfigModality, ModalityBinding>>>
}

/** The registry: provider name → connection contract. */
export type ProviderRegistry = Readonly<Record<string, ProviderDef>>

/** The modalities a binding can cover (mirrors {@link ConfigModality}). */
const MODALITIES: readonly ConfigModality[] = ['text', 'image', 'audio', 'video']

/** The valid backend-family literals (for validating the JSON's `family`). */
const FAMILIES: readonly string[] = ['comfy', 'bailian-video', 'bailian-tts', 'bailian-image']

/**
 * Compiled family-default VIDEO descriptor — the MODERN DashScope shape
 * (`input.media[{type:first_frame,url}]` + ratio/resolution/duration params).
 * Reproduces the previous `MODERN_WAN` branch byte-for-byte, and unknown video
 * model ids inherit it (the correct bet for new Wan/DashScope models) instead of
 * a name-guess. `duration.max` is 30 here (the pre-descriptor clamp); happywan
 * widens it to 45 in the JSON. `wan2.6-t2v` overrides to the legacy scalar shape.
 */
const DEFAULT_VIDEO_DESCRIPTOR: ModelDescriptor = {
  transport: 'dashscope-async-video',
  endpoint: '/services/aigc/video-generation/video-synthesis',
  i2v: { imageField: 'media', roles: { first: 'first_frame' } },
  params: {
    ratio: { field: 'ratio', values: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] },
    resolution: { field: 'resolution', values: ['480P', '720P'] },
    duration: { field: 'duration', min: 2, max: 30 },
  },
  result: { videoUrl: 'output.video_url' },
}

/**
 * Compiled per-model VIDEO descriptor overrides (the legacy shapes). wan2.6 and
 * older take the scalar `input.img_url` and a per-model `size` enum we cannot
 * enumerate safely, so `params: {}` CLEARS the inherited ratio/resolution/
 * duration (exactly the pre-descriptor legacy behavior).
 */
const DEFAULT_VIDEO_DESCRIPTORS: Readonly<Record<string, ModelDescriptor>> = {
  'wan2.6-t2v': { i2v: { imageField: 'img_url' }, params: {} },
}

/** Compiled family-default IMAGE descriptor (DashScope multimodal generation). */
const DEFAULT_IMAGE_DESCRIPTOR: ModelDescriptor = {
  transport: 'dashscope-multimodal',
  endpoint: '/services/aigc/multimodal-generation/generation',
}

/** Compiled family-default AUDIO descriptor (DashScope non-realtime TTS). */
const DEFAULT_AUDIO_DESCRIPTOR: ModelDescriptor = {
  transport: 'dashscope-tts',
  endpoint: '/api/v1/services/audio/tts/SpeechSynthesizer',
}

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
      // Per-leg env overrides use brand-neutral `VIDEO_*`/`IMAGE_*`/`TTS_*` names —
      // NO `DSH_` prefix, because dsh-app-boot rejects `DSH_*` from `.env` (it treats
      // them as launch-control), so a neutral name lets an operator set them in
      // `.env`. They win over the provider-wide brand `BAILIAN_*` names (kept as the
      // compat fallback): neutral-first, brand-fallback, compiled-default-last.
      video: { family: 'bailian-video', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', baseUrlEnv: 'VIDEO_BASE_URL', apiKeyEnv: 'VIDEO_API_KEY', descriptorDefaults: DEFAULT_VIDEO_DESCRIPTOR, descriptors: DEFAULT_VIDEO_DESCRIPTORS },
      image: { family: 'bailian-image', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', baseUrlEnv: 'IMAGE_BASE_URL', apiKeyEnv: 'IMAGE_API_KEY', descriptorDefaults: DEFAULT_IMAGE_DESCRIPTOR },
      audio: { family: 'bailian-tts', baseUrl: 'https://dashscope.aliyuncs.com', baseUrlEnv: 'TTS_BASE_URL', apiKeyEnv: 'TTS_API_KEY', descriptorDefaults: DEFAULT_AUDIO_DESCRIPTOR },
      // `text` (the conversational LLM) is the pi-ai route the `dsh-llm-registry`
      // home plugin mounts at boot. This binding is the SINGLE source of that
      // route: `api` (wire protocol — any pi-ai KnownApi, so a provider swap is
      // pure data), `displayName`, `baseUrl` (the OpenAI-compatible endpoint; its
      // `/compatible-mode/v1` suffix is merged onto the base-URL env exactly like
      // the media legs), the credential ref, the best-first `models` preference
      // (head = the default agent model), and the full serviceable `catalog` (with
      // the token metadata pi-ai budgets against). The env names are brand-NEUTRAL
      // (`LLM_BASE_URL` / `LLM_API_KEY`) and win over the provider-wide
      // brand `BAILIAN_*` fallback, so no brand is welded into the LLM seam. Like
      // the media legs they carry NO `DSH_` prefix (rejected from `.env`), so the
      // neutral credential can live in `.env` and resolve for movie AND headless.
      // The catalog ids MUST come from the live platform listing probe
      // (compatible-mode /models — the Supply page), NEVER copied from openclaw.json.
      text: {
        api: 'openai-completions',
        displayName: 'Alibaba Bailian (Token Plan)',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        baseUrlEnv: 'LLM_BASE_URL',
        apiKeyEnv: 'LLM_API_KEY',
        models: ['qwen3.8-max', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash'],
        catalog: [
          { id: 'qwen3.8-max', name: 'Qwen3.8 Max', contextWindow: 262144, maxTokens: 32768 },
          { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', contextWindow: 262144, maxTokens: 32768 },
          { id: 'qwen3.7-max', name: 'Qwen3.7 Max', contextWindow: 262144, maxTokens: 32768 },
          { id: 'qwen3.6-flash', name: 'Qwen3.6 Flash', contextWindow: 262144, maxTokens: 32768 },
          { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', contextWindow: 262144, maxTokens: 32768 },
          { id: 'qwen4-max', name: 'Qwen4 Max', contextWindow: 262144, maxTokens: 32768 },
          { id: 'glm-5.2', name: 'GLM 5.2', contextWindow: 131072, maxTokens: 16384 },
          { id: 'glm-5.3', name: 'GLM 5.3', contextWindow: 131072, maxTokens: 16384 },
          { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 131072, maxTokens: 16384 },
          { id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro 0813', contextWindow: 131072, maxTokens: 16384 },
          { id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash 0731', contextWindow: 131072, maxTokens: 16384 },
          { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 131072, maxTokens: 16384 },
          { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', contextWindow: 131072, maxTokens: 16384 },
        ],
      },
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

/** Coerce a JSON value to a trimmed non-empty string array, else `undefined`. */
function stringList(v: unknown): readonly string[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined
  const out = v.map((x): string => (typeof x === 'string' ? x.trim() : '')).filter((x): boolean => x !== '')
  return out.length > 0 ? out : undefined
}

/** Coerce a JSON value to a positive integer, else `undefined`. */
function posInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.trunc(v) : undefined
}

/** Coerce a JSON value to a finite number, else `undefined`. */
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** Coerce a JSON value to a boolean, else `undefined`. */
function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

/** Coerce a JSON value to a valid i2v `imageField`, else `undefined`. */
function asImageField(v: unknown): 'media' | 'img_url' | undefined {
  return v === 'media' || v === 'img_url' ? v : undefined
}

/** Parse one JSON parameter spec (an object; constraints optional). */
function parseParamSpec(raw: unknown): ParamSpec {
  const obj = isObject(raw) ? raw : {}
  const field = str(obj['field'])
  const values = stringList(obj['values'])
  const min = num(obj['min'])
  const max = num(obj['max'])
  return {
    ...(field === undefined ? {} : { field }),
    ...(values === undefined ? {} : { values }),
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
  }
}

/**
 * Parse the JSON `params` map. An empty object is MEANINGFUL (it clears every
 * inherited parameter — the legacy wan2.6 shape), so `{}` is returned as-is
 * rather than `undefined`; only a non-object yields `undefined` (keep inherited).
 */
function parseParams(raw: unknown): Readonly<Record<string, ParamSpec>> | undefined {
  if (!isObject(raw)) return undefined
  const out: Record<string, ParamSpec> = {}
  for (const [key, specRaw] of Object.entries(raw)) {
    if (!isObject(specRaw)) continue
    out[key] = parseParamSpec(specRaw)
  }
  return out
}

/** Parse the JSON i2v `roles` slot->type map. */
function parseRoles(raw: unknown): MediaRoleMap | undefined {
  if (!isObject(raw)) return undefined
  const first = str(raw['first'])
  const last = str(raw['last'])
  const reference = str(raw['reference'])
  if (first === undefined && last === undefined && reference === undefined) return undefined
  return {
    ...(first === undefined ? {} : { first }),
    ...(last === undefined ? {} : { last }),
    ...(reference === undefined ? {} : { reference }),
  }
}

/** Parse the JSON `i2v` block. */
function parseI2v(raw: unknown): ModelDescriptor['i2v'] {
  if (!isObject(raw)) return undefined
  const imageField = asImageField(raw['imageField'])
  const roles = parseRoles(raw['roles'])
  if (imageField === undefined && roles === undefined) return undefined
  return {
    ...(imageField === undefined ? {} : { imageField }),
    ...(roles === undefined ? {} : { roles }),
  }
}

/**
 * Parse + validate one JSON model descriptor. A malformed/empty block yields
 * `undefined` so the compiled value survives (a bad edit can never break boot).
 */
function parseDescriptor(raw: unknown): ModelDescriptor | undefined {
  if (!isObject(raw)) return undefined
  const transport = str(raw['transport'])
  const endpoint = str(raw['endpoint'])
  const promptExtend = bool(raw['promptExtend'])
  const voice = str(raw['voice'])
  const i2v = parseI2v(raw['i2v'])
  const params = parseParams(raw['params'])
  const resultRaw = isObject(raw['result']) ? raw['result'] : undefined
  const videoUrl = resultRaw === undefined ? undefined : str(resultRaw['videoUrl'])
  if (transport === undefined && endpoint === undefined && promptExtend === undefined
    && voice === undefined && i2v === undefined && params === undefined && videoUrl === undefined) {
    return undefined
  }
  return {
    ...(transport === undefined ? {} : { transport }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(promptExtend === undefined ? {} : { promptExtend }),
    ...(voice === undefined ? {} : { voice }),
    ...(i2v === undefined ? {} : { i2v }),
    ...(params === undefined ? {} : { params }),
    ...(videoUrl === undefined ? {} : { result: { videoUrl } }),
  }
}

/** Deep-merge two i2v `roles` maps (override wins per key). */
function mergeRoles(base: MediaRoleMap | undefined, override: MediaRoleMap | undefined): MediaRoleMap | undefined {
  if (override === undefined) return base
  if (base === undefined) return override
  const first = override.first ?? base.first
  const last = override.last ?? base.last
  const reference = override.reference ?? base.reference
  return {
    ...(first === undefined ? {} : { first }),
    ...(last === undefined ? {} : { last }),
    ...(reference === undefined ? {} : { reference }),
  }
}

/** Deep-merge two i2v blocks (imageField replaced; roles merged per key). */
function mergeI2v(base: ModelDescriptor['i2v'], override: ModelDescriptor['i2v']): ModelDescriptor['i2v'] {
  if (override === undefined) return base
  if (base === undefined) return override
  const imageField = override.imageField ?? base.imageField
  const roles = mergeRoles(base.roles, override.roles)
  return {
    ...(imageField === undefined ? {} : { imageField }),
    ...(roles === undefined ? {} : { roles }),
  }
}

/**
 * Layer one descriptor over another: scalars + `params` REPLACE when present in
 * `override`; `i2v`/`roles` deep-merge. `params: {}` in the override therefore
 * clears every inherited parameter (the legacy wan2.6 shape).
 */
function mergeDescriptor(base: ModelDescriptor | undefined, override: ModelDescriptor | undefined): ModelDescriptor {
  if (override === undefined) return base ?? {}
  if (base === undefined) return override
  const transport = override.transport ?? base.transport
  const endpoint = override.endpoint ?? base.endpoint
  const promptExtend = override.promptExtend ?? base.promptExtend
  const voice = override.voice ?? base.voice
  const i2v = mergeI2v(base.i2v, override.i2v)
  const params = override.params ?? base.params
  const videoUrl = override.result?.videoUrl ?? base.result?.videoUrl
  return {
    ...(transport === undefined ? {} : { transport }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(promptExtend === undefined ? {} : { promptExtend }),
    ...(voice === undefined ? {} : { voice }),
    ...(i2v === undefined ? {} : { i2v }),
    ...(params === undefined ? {} : { params }),
    ...(videoUrl === undefined ? {} : { result: { videoUrl } }),
  }
}

/**
 * Layer a JSON `descriptors` map over the compiled per-model overrides (each id
 * merged independently), so a JSON override refines — never has to restate — the
 * compiled default for that id.
 */
function mergeDescriptorMap(
  compiled: Readonly<Record<string, ModelDescriptor>> | undefined,
  raw: unknown,
): Readonly<Record<string, ModelDescriptor>> | undefined {
  const out: Record<string, ModelDescriptor> = {}
  if (compiled !== undefined) {
    for (const [id, descriptor] of Object.entries(compiled)) out[id] = descriptor
  }
  if (isObject(raw)) {
    for (const [id, rawDescriptor] of Object.entries(raw)) {
      const parsed = parseDescriptor(rawDescriptor)
      if (parsed === undefined) continue
      out[id] = mergeDescriptor(out[id], parsed)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Coerce a JSON value to a {@link TextCatalogModel} list (the pi-ai `text` route's
 * serviceable catalog). Entries without a non-empty `id` are dropped; the token
 * metadata is optional (pi-ai defaults it), but the registry carries it so the
 * resolved route matches the former hardcoded config byte-for-byte.
 */
function catalogList(v: unknown): readonly TextCatalogModel[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined
  const out: TextCatalogModel[] = []
  for (const item of v) {
    if (!isObject(item)) continue
    const id = str(item['id'])
    if (id === undefined) continue
    const name = str(item['name'])
    const contextWindow = posInt(item['contextWindow'])
    const maxTokens = posInt(item['maxTokens'])
    out.push({
      id,
      ...(name === undefined ? {} : { name }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
  }
  return out.length > 0 ? out : undefined
}

/** Merge one modality binding: each valid JSON field wins, else keep the compiled value. */
function mergeBinding(compiled: ModalityBinding | undefined, raw: unknown): ModalityBinding {
  const base = compiled ?? {}
  if (!isObject(raw)) return base
  const family = asFamily(raw['family']) ?? base.family
  const baseUrl = str(raw['baseUrl']) ?? base.baseUrl
  const baseUrlEnv = str(raw['baseUrlEnv']) ?? base.baseUrlEnv
  const apiKeyEnv = str(raw['apiKeyEnv']) ?? base.apiKeyEnv
  const models = stringList(raw['models']) ?? base.models
  const api = str(raw['api']) ?? base.api
  const displayName = str(raw['displayName']) ?? base.displayName
  const catalog = catalogList(raw['catalog']) ?? base.catalog
  const descriptorDefaults = mergeDescriptor(base.descriptorDefaults, parseDescriptor(raw['descriptorDefaults']))
  const descriptors = mergeDescriptorMap(base.descriptors, raw['descriptors'])
  return {
    ...(family === undefined ? {} : { family }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(baseUrlEnv === undefined ? {} : { baseUrlEnv }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(models === undefined ? {} : { models }),
    ...(api === undefined ? {} : { api }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(catalog === undefined ? {} : { catalog }),
    ...(descriptorDefaults === undefined || Object.keys(descriptorDefaults).length === 0 ? {} : { descriptorDefaults }),
    ...(descriptors === undefined ? {} : { descriptors }),
  }
}

/** Merge one provider def: provider-wide env vars + every modality binding. */
function mergeProvider(compiled: ProviderDef, raw: unknown): ProviderDef {
  if (!isObject(raw)) return compiled
  const baseUrlEnv = str(raw['baseUrlEnv']) ?? compiled.baseUrlEnv
  const apiKeyEnv = str(raw['apiKeyEnv']) ?? compiled.apiKeyEnv
  const rawMods = isObject(raw['modalities']) ? raw['modalities'] : undefined
  const modalities: Partial<Record<ConfigModality, ModalityBinding>> = {}
  for (const modality of MODALITIES) {
    const compiledBind = compiled.modalities[modality]
    const rawBind = rawMods?.[modality]
    if (compiledBind === undefined && !isObject(rawBind)) continue
    modalities[modality] = mergeBinding(compiledBind, rawBind)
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
  // Ingest JSON-only providers (e.g. an operator-added `anthropic` / `openai` block)
  // so a NEW provider needs NO code change — only a registry edit + gateway restart.
  // Merged over an empty base; mergeBinding validates every field, so a malformed
  // block degrades to an inert provider rather than breaking boot.
  if (providersRaw !== undefined) {
    for (const name of Object.keys(providersRaw)) {
      if (merged[name] !== undefined) continue
      merged[name] = mergeProvider({ modalities: {} }, providersRaw[name])
    }
  }
  cached = merged
  return cached
}

/**
 * Drop the memoized registry (+ the `defaults.text.provider` side cache) so the
 * NEXT {@link loadProviderRegistry} re-reads `server/provider-registry.json`.
 * Used by the Supply page's admin file editor after it writes the registry on
 * disk: routes resolved AFTER the save see the new JSON without a gateway
 * restart (already-resolved boot snapshots — the mounted pi-ai leg, media
 * configs captured at activation — still apply only on restart, by design).
 */
export function invalidateProviderRegistryCache(): void {
  cached = undefined
  cachedDefaultsTextProvider = undefined
  defaultsTextProviderLoaded = false
}

/** The brand-neutral env var that overrides the ACTIVE conversational-LLM provider. */
const TEXT_PROVIDER_ENV = 'LLM_PROVIDER'

/** The brand-neutral env var that overrides the default conversational-LLM model. */
const TEXT_MODEL_ENV = 'LLM_MODEL'

/** Compiled fallback text provider (the shipped block that carries a `text` binding). */
const FALLBACK_TEXT_PROVIDER = 'bailian'

let cachedDefaultsTextProvider: string | undefined
let defaultsTextProviderLoaded = false

/**
 * Read `defaults.text.provider` from the registry JSON as an OPEN string — NOT the
 * media `ProviderTag` union (`'bailian' | 'comfy'`), which cannot name an LLM-only
 * provider like `anthropic`. Cached; a missing/malformed file yields `undefined`.
 */
function readDefaultsTextProvider(): string | undefined {
  if (defaultsTextProviderLoaded) return cachedDefaultsTextProvider
  defaultsTextProviderLoaded = true
  try {
    const parsed = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8')) as unknown
    const defaults = isObject(parsed) ? parsed['defaults'] : undefined
    const text = isObject(defaults) ? defaults['text'] : undefined
    cachedDefaultsTextProvider = str(isObject(text) ? text['provider'] : undefined)
  } catch {
    cachedDefaultsTextProvider = undefined
  }
  return cachedDefaultsTextProvider
}

/**
 * The registry provider carrying the ACTIVE conversational-LLM (`text`) route.
 * Brand-neutral and decoupled from the media `ProviderTag` union: an operator points
 * the LLM at ANY registry provider (e.g. `anthropic`) via `LLM_PROVIDER` or
 * `defaults.text.provider`, with NO code change. Precedence:
 *   `LLM_PROVIDER` -> `defaults.text.provider` -> compiled `bailian`,
 * each honored only when that provider actually declares a `text` binding.
 * @param env - the process environment (injectable for tests).
 * @returns the active text provider name (always a provider with a `text` binding).
 */
export function preferredTextProvider(env: NodeJS.ProcessEnv = process.env): string {
  const reg = loadProviderRegistry()
  const fromEnv = str(env[TEXT_PROVIDER_ENV])
  if (fromEnv !== undefined && reg[fromEnv]?.modalities['text'] !== undefined) return fromEnv
  const fromDefaults = readDefaultsTextProvider()
  if (fromDefaults !== undefined && reg[fromDefaults]?.modalities['text'] !== undefined) return fromDefaults
  return FALLBACK_TEXT_PROVIDER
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

/**
 * Resolve the effective wire-protocol descriptor for one model: the binding's
 * `descriptorDefaults` (the family template, already merged over the compiled
 * default) layered with that model's own `descriptors[modelId]` override. An
 * unknown model id inherits the family default — there is NO name-based guess,
 * which is what makes a new shared-transport model a data-only addition. Never
 * throws; an unknown provider/modality yields an empty descriptor.
 * @param provider - the registry provider name (e.g. `bailian`).
 * @param modality - the generator modality (`video` | `image` | `audio`).
 * @param modelId - the resolved model id (node pin, env override, or head).
 * @returns the layered descriptor (family default at minimum).
 */
export function resolveModelDescriptor(
  provider: string,
  modality: ConfigModality,
  modelId: string,
): ModelDescriptor {
  const bind = loadProviderRegistry()[provider]?.modalities[modality]
  return mergeDescriptor(bind?.descriptorDefaults, bind?.descriptors?.[modelId.trim()])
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
 * Return the first env var NAME (in order) whose value is DEFINED — used to hand
 * pi-ai a concrete credential ref that actually EXISTS, without reading the secret
 * VALUE here (pi-ai resolves it through the credentials seam / launch environment).
 * Falls back to the first declared candidate so a missing key still yields a clear
 * MISSING_CREDENTIAL rather than an empty ref.
 */
function firstDefinedEnvName(env: NodeJS.ProcessEnv, names: readonly (string | undefined)[]): string | undefined {
  const declared = names.filter((n): n is string => n !== undefined)
  for (const name of declared) {
    if (env[name] !== undefined) return name
  }
  return declared[0]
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
  modality: ConfigModality,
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

/** The resolved pi-ai `text` (LLM) route the `dsh-llm-registry` home plugin mounts. */
export interface TextRoute {
  /** The pi-ai provider route key (== the registry provider name, e.g. `bailian`). */
  readonly route: string
  /** The pi-ai wire protocol (e.g. `openai-completions`, `anthropic-messages`). */
  readonly api: string
  /** The pi-ai provider display name. */
  readonly displayName: string
  /** The resolved base URL (env override + the default's path suffix merged in). */
  readonly baseURL: string
  /** The credential REF pi-ai resolves through the credentials seam (never a value). */
  readonly apiKeyEnv: string
  /** Best-first model preference; the head is the default agent model. */
  readonly models: readonly string[]
  /** The full serviceable model catalog (with token metadata) pi-ai registers. */
  readonly catalog: readonly TextCatalogModel[]
  /** The default agent model: the `LLM_MODEL` override, else the head of {@link models}. */
  readonly defaultModel: string | undefined
}

/**
 * Resolve the conversational-LLM (`text`) route from the registry + environment —
 * the SINGLE source the `dsh-llm-registry` home plugin feeds to pi-ai, replacing
 * the former hardcoded `cordis.patch.yml` `llm-pi-ai` / `agent-default-model`
 * blocks. The base URL uses the SAME precedence + suffix merge as the media legs
 * ({@link resolveProviderConnection}), so with the base-URL env set to the
 * Token-Plan host it resolves to `<host>/compatible-mode/v1` byte-identically.
 * @param provider - the registry provider carrying the `text` binding; omitted ⇒
 *   the brand-neutral {@link preferredTextProvider} selection (`LLM_PROVIDER`
 *   -> `defaults.text.provider` -> `bailian`).
 * @param env - the process environment (injectable for tests).
 * @returns the resolved route descriptor (empty `catalog`/`models` ⇒ nothing to mount).
 */
export function resolveTextRoute(
  provider?: string,
  env: NodeJS.ProcessEnv = process.env,
): TextRoute {
  const route = provider ?? preferredTextProvider(env)
  const def = loadProviderRegistry()[route]
  const bind = def?.modalities['text']
  const { baseUrl } = resolveProviderConnection(route, 'text', env)
  const models = bind?.models ?? []
  return {
    route,
    api: bind?.api ?? 'openai-completions',
    displayName: bind?.displayName ?? route,
    baseURL: baseUrl,
    // Hand pi-ai a credential ref that actually EXISTS: the brand-neutral
    // `LLM_API_KEY` when set, else the provider-wide brand fallback
    // (`BAILIAN_API_KEY`). The secret VALUE is never read here.
    apiKeyEnv: firstDefinedEnvName(env, [bind?.apiKeyEnv, def?.apiKeyEnv]) ?? '',
    models,
    catalog: bind?.catalog ?? [],
    defaultModel: str(env[TEXT_MODEL_ENV]) ?? models[0],
  }
}
