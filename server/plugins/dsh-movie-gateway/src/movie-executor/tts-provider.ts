/**
 * Bailian TTS seam — the Audio Generator's *selected-model* backend.
 *
 * Historically the Audio Generator always ran the bundled ComfyUI
 * "Stable Audio Open" template (a text→sound-effect/music diffusion model),
 * and the Studio editor's pinned `model` was only used to pick a ComfyUI
 * checkpoint file — so pinning a Bailian speech model like
 * `qwen-audio-3.0-tts-plus` was silently ignored and the node produced SFX
 * noise instead of speech.
 *
 * This provider makes the pin authoritative: when the user selects a Bailian
 * TTS model in the editor pop-up, {@link createAudioRoutingProvider} routes the
 * Audio Generator here and the selected id is sent verbatim as the synthesis
 * `model`. The call is a single synchronous POST (non-stream):
 *
 *   POST {baseUrl}/api/v1/services/audio/tts/SpeechSynthesizer
 *        header `Authorization: Bearer <key>`, `Content-Type: application/json`
 *        body   `{ model, input: { text, voice, format, sample_rate, instruction? } }`
 *        →      `{ output: { audio: { url?, data? }, finish_reason }, usage } }`
 *
 * The node's editor widgets drive the call (mechanism pass): `voice` /
 * `format` override the env defaults, `language` maps onto `language_hints[0]`
 * (en-gb / en-us both hint `en` and contribute an accent sentence), `emotion` /
 * `role` presets expand into instruction prose, and `rate` / `pitch` / `volume`
 * pass through as the physical voice features. Seed / AIGC tag are dropped by
 * decision and Markdown-filter / hot-fix stay at their API defaults (never
 * sent), so none of them appear here.
 *
 * Instruction ownership (decision 1): a linked Text Input carrying an `axis`
 * tag arrives as `styleProse` and WINS outright; otherwise the instruction is
 * assembled from the editor settings. Untagged linked texts are the spoken
 * script (`prompt`).
 *
 * The provider is **config-gated**: {@link ttsConfigFromEnv} returns `undefined`
 * unless an API key is present, so a key-less deployment keeps the legacy
 * ComfyUI-only behavior unchanged.
 *
 * @module dsh-movie-gateway/movie-executor/tts-provider
 */

import type { MediaGeneration, MediaHooks, MediaProvider } from './media-provider.ts'
import { preferredModelFor } from './model-defaults.ts'
import { resolveProviderConnection, resolveModelDescriptor, type ModelDescriptor } from './provider-registry.ts'

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface TtsProviderLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The resolved configuration for the Bailian TTS backend. */
export interface TtsModelConfig {
  /** DashScope-compatible API base URL (no trailing slash). */
  baseUrl: string
  /** The bearer API key (resolved from env; never logged). */
  apiKey: string
  /** Default synthesis model id when the node carries no pin. */
  defaultModel: string
  /** The `TTS_VOICE` env override (empty when unset); a model's per-model default
   *  voice then comes from its registry descriptor, else {@link DEFAULT_TTS_VOICE}. */
  voice: string
  /** Audio encoding handed back to the Save Output node. */
  format: 'mp3' | 'wav' | 'pcm' | 'opus'
  /** Sample rate in Hz. */
  sampleRate: number
  /** Overall timeout for the synthesis + download, in milliseconds. */
  timeoutMs: number
}

/** The compiled last-resort Bailian speech model (matches `server/test/bailian_audio_check.py`);
 * used only when neither `TTS_MODEL` nor the registry audio models head resolves one. */
const DEFAULT_TTS_MODEL = 'qwen-audio-3.0-tts-plus'
/** Default system voice for the default model (Alibaba official voice sheet). */
const DEFAULT_TTS_VOICE = 'qwen-audio-3.0-tts-plus-longcanzhuyue'
/** The non-realtime speech-synthesis endpoint path. */
const TTS_PATH = '/api/v1/services/audio/tts/SpeechSynthesizer'

const MIME_BY_FORMAT: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  pcm: 'application/octet-stream',
  opus: 'audio/opus',
}

/**
 * Resolve the TTS config from the environment (settings gate).
 * TTS is wired only when an API key is present; otherwise the Audio Generator
 * keeps its legacy ComfyUI Stable Audio backend. The default model is the
 * `TTS_MODEL` env override when set, else the registry head
 * (`preferredModelFor('audio')`), else the compiled {@link DEFAULT_TTS_MODEL}.
 * @param env - the process environment (injectable for tests).
 * @returns the config, or `undefined` when no key is configured.
 */
export function ttsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TtsModelConfig | undefined {
  // Base URL + key come from the provider registry (`bailian`/`audio` binding):
  // TTS_BASE_URL ?? BAILIAN_BASE_URL ?? the compiled default. The audio
  // default intentionally OMITS /api/v1 (TTS_PATH below carries the full endpoint
  // path), so no suffix is appended — byte-identical to the previous inline logic.
  const { baseUrl, apiKey } = resolveProviderConnection('bailian', 'audio', env)
  if (apiKey === '') return undefined
  const format = (env['TTS_FORMAT'] ?? 'mp3').trim().toLowerCase()
  const sampleRate = Number(env['TTS_SAMPLE_RATE'] ?? '24000')
  const timeoutMs = Number(env['TTS_TIMEOUT_MS'] ?? '120000')
  return {
    baseUrl,
    apiKey,
    defaultModel: (env['TTS_MODEL'] ?? '').trim() || preferredModelFor('audio') || DEFAULT_TTS_MODEL,
    voice: (env['TTS_VOICE'] ?? '').trim(),
    format: (['mp3', 'wav', 'pcm', 'opus'] as const).includes(format as TtsModelConfig['format'])
      ? (format as TtsModelConfig['format'])
      : 'mp3',
    sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 24000,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120_000,
  }
}

/**
 * Whether a pinned model id denotes a Bailian speech-synthesis model.
 * ComfyUI audio pins are checkpoint filenames (`*.safetensors`) and never
 * contain `tts`/`realtime`, so this cleanly separates the two backends.
 * `*-realtime-*` ids are matched too so they route to the speech backend and
 * fail HONESTLY (they are streaming-only) instead of silently falling through
 * to the ComfyUI Stable Audio SFX graph and producing noise.
 * @param modelId - the editor-pinned `model` widget value.
 */
export function isTtsModelId(modelId: string): boolean {
  return /tts|realtime/i.test(modelId)
}

/** Coerce one resolved input value to a non-empty string, or `undefined`. */
function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (Array.isArray(value)) {
    const joined = value.map((entry): string => text(entry) ?? '').filter((entry): boolean => entry !== '').join('\n')
    return joined === '' ? undefined : joined
  }
  return undefined
}

/** Language id (editor) → API `language_hints[0]`; the split English options
 *  both hint `en` (the accent rides in the instruction instead). `auto` and
 *  unknown ids omit the hint entirely. */
const LANGUAGE_HINT_BY_ID: Record<string, string> = {
  zh: 'zh', 'en-gb': 'en', 'en-us': 'en', ja: 'ja', ko: 'ko', fr: 'fr', de: 'de',
  ru: 'ru', es: 'es', it: 'it', ar: 'ar', pt: 'pt', th: 'th', id: 'id', vi: 'vi',
}
/** Accent sentence for the split English options (instruction prose). */
const ACCENT_PROSE_BY_ID: Record<string, string> = {
  'en-gb': 'British English accent',
  'en-us': 'American English accent',
}
/** 音效 emotion preset → instruction prose. */
const EMOTION_PROSE_BY_ID: Record<string, string> = {
  calm: 'calm and unhurried delivery',
  gentle: 'gentle, warm tone',
  passionate: 'passionate, high-energy delivery',
  sad: 'sad, mournful tone',
  tense: 'tense, suspenseful pacing',
}
/** 音效 role preset → instruction prose. */
const ROLE_PROSE_BY_ID: Record<string, string> = {
  narration: 'documentary-style narration',
  radio: 'radio-host presentation',
  documentary: 'documentary narrator voice',
  news: 'news-anchor diction',
  audiobook: 'audiobook storytelling',
  ad: 'punchy advertising voice-over',
}

/** Clamp a numeric widget into the API-accepted range. */
function clamp(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

/** The synthesis request body this provider posts. */
export interface TtsRequest {
  model: string
  input: Record<string, unknown>
}

/**
 * Map the Audio Generator's editor widgets onto the SpeechSynthesizer body.
 * Pure (no I/O) so the mapping is unit-checkable without a network.
 * @param inputs - the resolved node inputs (widgets + linked slots).
 * @param config - the resolved TTS config (env defaults).
 * @param descriptor - the resolved per-model wire-protocol descriptor (supplies
 *   the per-model default voice below the node widget + `TTS_VOICE` env override).
 * @returns the request body; `text` is added by the caller.
 */
export function buildTtsBody(inputs: Record<string, unknown>, config: TtsModelConfig, descriptor: ModelDescriptor = {}): TtsRequest {
  const model = text(inputs['model']) ?? config.defaultModel
  const language = text(inputs['language']) ?? 'auto'
  const hint = LANGUAGE_HINT_BY_ID[language]
  // Decision-1 arbitration: an axis-tagged linked text (`styleProse`) owns the
  // instruction outright; otherwise the editor settings assemble it.
  let instruction = text(inputs['styleProse'])
  if (instruction === undefined) {
    const pieces: string[] = []
    const accent = ACCENT_PROSE_BY_ID[language]
    if (accent !== undefined) pieces.push(accent)
    const emotion = EMOTION_PROSE_BY_ID[text(inputs['emotion']) ?? '']
    if (emotion !== undefined) pieces.push(emotion)
    const role = ROLE_PROSE_BY_ID[text(inputs['role']) ?? '']
    if (role !== undefined) pieces.push(role)
    const skill = text(inputs['skill']) ?? text(inputs['skills'])
    if (skill !== undefined) pieces.push(skill)
    const free = text(inputs['instruction'])
    if (free !== undefined) pieces.push(free)
    if (pieces.length > 0) instruction = pieces.join('\n')
  }
  const nodeFormat = text(inputs['format'])
  const format = nodeFormat !== undefined && MIME_BY_FORMAT[nodeFormat] !== undefined ? nodeFormat : config.format
  return {
    model,
    input: {
      voice: text(inputs['voice']) ?? (config.voice !== '' ? config.voice : descriptor.voice ?? DEFAULT_TTS_VOICE),
      format,
      sample_rate: config.sampleRate,
      rate: clamp(Number(inputs['rate'] ?? 1), 0.5, 2, 1),
      pitch: clamp(Number(inputs['pitch'] ?? 1), 0.5, 2, 1),
      volume: Math.round(clamp(Number(inputs['volume'] ?? 50), 0, 100, 50)),
      ...(hint === undefined ? {} : { language_hints: [hint] }),
      ...(instruction === undefined ? {} : { instruction }),
    },
  }
}

/** The spoken script: untagged linked texts, falling back to `resolved`. */
function spokenTextOf(inputs: Record<string, unknown>): string {
  return text(inputs['prompt']) ?? text(inputs['resolved']) ?? ''
}

/** The SpeechSynthesizer response envelope this provider reads. */
interface TtsEnvelope {
  output?: { audio?: { url?: string; data?: string }; finish_reason?: string }
  usage?: { characters?: number }
  request_id?: string
  code?: string
  message?: string
}

/** The downloaded synthesis result shared by `generate` and the audition. */
export interface TtsSynthesisResult {
  /** The encoded audio bytes. */
  bytes: Uint8Array
  /** The MIME type matching the body's `format`. */
  mime: string
  /** The audio encoding actually requested. */
  format: string
}

/**
 * POST one SpeechSynthesizer body and download the audio. The single
 * round-trip shared by node execution (`generate`) and the editor audition.
 * @param config - the resolved TTS config (base URL + key).
 * @param body - the request body (`input.text` must already be set).
 * @param logger - diagnostics sink.
 * @param label - caller label for the log lines (e.g. the node class type).
 * @param signal - optional abort signal.
 * @param endpoint - optional endpoint path override (the model descriptor's
 *   `endpoint`); defaults to {@link TTS_PATH}.
 * @returns the audio bytes plus their mime/format.
 */
export async function synthesizeSpeech(
  config: TtsModelConfig,
  body: TtsRequest,
  logger: TtsProviderLogger,
  label: string,
  signal?: AbortSignal,
  endpoint?: string,
): Promise<TtsSynthesisResult> {
  const url = `${config.baseUrl}${endpoint ?? TTS_PATH}`
  const format = String(body.input['format'] ?? config.format)
  let envelope: TtsEnvelope
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    })
    envelope = (await response.json()) as TtsEnvelope
    if (!response.ok || envelope.output?.audio === undefined) {
      throw new Error(`HTTP ${response.status} ${envelope.code ?? ''} ${envelope.message ?? ''}`.trim())
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn('[movie-executor] %s tts synthesis failed (model %s): %s', label, body.model, message)
    throw new Error(`tts generation failed: ${message}`)
  }

  const audio = envelope.output?.audio ?? {}
  const characters = envelope.usage?.characters
  logger.info(
    '[movie-executor] %s tts ok (model %s, request %s, characters %s)',
    label,
    body.model,
    envelope.request_id ?? '?',
    characters ?? '?',
  )

  // Prefer the 24h signed URL; fall back to inline base64 audio bytes.
  let bytes: Uint8Array
  if (audio.url) {
    const response = await fetch(audio.url, ...(signal === undefined ? [] : [{ signal }]))
    if (!response.ok) throw new Error(`tts audio download failed: HTTP ${response.status}`)
    bytes = new Uint8Array(await response.arrayBuffer())
  } else if (audio.data) {
    bytes = new Uint8Array(Buffer.from(audio.data, 'base64'))
  } else {
    throw new Error('tts response carried neither audio.url nor audio.data')
  }
  return { bytes, mime: MIME_BY_FORMAT[format] ?? 'application/octet-stream', format }
}

/** Fixed audition sentence for the split English options. */
const AUDITION_TEXT_EN = 'Hello, this is a voice audition sample. The quick brown fox jumps over the lazy dog.'
/** Fixed audition sentence for every other language setting (incl. auto/zh). */
const AUDITION_TEXT_ZH = '你好，这是一段试听示例。声音的自然度和情感表现力，都可以通过风格指令进一步调整。'

/**
 * Synthesize the editor's 试听 (audition) sample: a fixed sentence spoken with
 * the draft widget values, so the user hears voice + language + style + the
 * physical sliders without running the graph. `inputs` uses the same widget
 * names as the Audio Generator (voice/language/emotion/role/instruction/rate/
 * pitch/volume), so {@link buildTtsBody} does the mapping unchanged.
 * @param config - the resolved TTS config.
 * @param inputs - the editor's draft widget values.
 * @param logger - diagnostics sink.
 * @param signal - optional abort signal.
 */
export async function synthesizeAudition(
  config: TtsModelConfig,
  inputs: Record<string, unknown>,
  logger: TtsProviderLogger,
  signal?: AbortSignal,
): Promise<TtsSynthesisResult> {
  const language = text(inputs['language']) ?? 'auto'
  const model = text(inputs['model']) ?? config.defaultModel
  const descriptor = resolveModelDescriptor('bailian', 'audio', model)
  const body = buildTtsBody(inputs, config, descriptor)
  body.input['text'] = language === 'en-gb' || language === 'en-us' ? AUDITION_TEXT_EN : AUDITION_TEXT_ZH
  return synthesizeSpeech(config, body, logger, 'audition', signal, descriptor.endpoint)
}

/**
 * Create the Bailian TTS provider (the Audio Generator's selected-model backend).
 * @param config - the resolved TTS config (from {@link ttsConfigFromEnv}).
 * @param logger - diagnostics sink.
 * @returns a {@link MediaProvider} whose `generate` synthesizes one utterance.
 */
export function createTtsProvider(config: TtsModelConfig, logger: TtsProviderLogger): MediaProvider {
  return {
    async generate(classType: string, inputs: Record<string, unknown>, hooks?: MediaHooks): Promise<MediaGeneration> {
      // The editor's pinned model is authoritative; fall back to the env default.
      const model = text(inputs['model']) ?? config.defaultModel
      // Realtime ids are a streaming/WebSocket conversational family; the batch
      // HTTP endpoint below cannot serve them, so refuse with an actionable
      // error rather than letting the node silently emit SFX noise.
      if (/realtime/i.test(model)) {
        throw new Error(
          `${classType}: ${model} is a realtime (streaming) speech model; the non-realtime ` +
          `HTTP backend only accepts '-tts-' models (e.g. qwen-audio-3.0-tts-plus). ` +
          `Pick a '-tts-' model in the editor.`,
        )
      }
      const spoken = spokenTextOf(inputs)
      if (spoken === '') throw new Error(`${classType}: no text input linked — nothing to synthesize`)
      const descriptor = resolveModelDescriptor('bailian', 'audio', model)
      const body = buildTtsBody(inputs, config, descriptor)
      body.input['text'] = spoken
      const { bytes, mime, format } = await synthesizeSpeech(config, body, logger, classType, hooks?.signal, descriptor.endpoint)
      const filename = `dsh-movie-tts-${Date.now()}.${format}`
      return {
        artifact: filename,
        media: 'audio',
        bytes,
        filename,
        mime,
      }
    },
  }
}

/**
 * Route the Audio Generator between the Bailian TTS backend and the legacy
 * ComfyUI Stable Audio backend by the editor-pinned model:
 *  - a `tts`-flavoured pin (e.g. `qwen-audio-3.0-tts-plus`) → TTS provider;
 *  - a ComfyUI checkpoint pin, or no pin → ComfyUI provider (when present);
 *  - no ComfyUI but TTS configured → TTS provider.
 * @param routes - the optional TTS and ComfyUI audio backends.
 * @returns a {@link MediaProvider} for the `audio` route, or `undefined` when
 *          neither backend is configured.
 */
export function createAudioRoutingProvider(routes: {
  tts?: MediaProvider | undefined
  comfy?: MediaProvider | undefined
}): MediaProvider | undefined {
  const { tts, comfy } = routes
  if (tts === undefined && comfy === undefined) return undefined
  return {
    async generate(step: string, inputs: Record<string, unknown>, hooks?: MediaHooks): Promise<MediaGeneration> {
      const pinned = text(inputs['model'])
      if (tts !== undefined && pinned !== undefined && isTtsModelId(pinned)) return tts.generate(step, inputs, hooks)
      if (comfy !== undefined) return comfy.generate(step, inputs, hooks)
      if (tts !== undefined) return tts.generate(step, inputs, hooks)
      throw new Error(`audio routing: no backend for step ${step}`)
    },
  }
}
