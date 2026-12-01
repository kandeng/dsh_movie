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
 * The two inbound TEXT references (raw story + sound-style prompt) arrive
 * merged into one `\n\n`-joined `prompt` (the node is `mergeInputs`); the first
 * paragraph becomes the spoken `text` and any remainder becomes the free-style
 * `instruction` that colours emotion/character/pacing.
 *
 * The provider is **config-gated**: {@link ttsConfigFromEnv} returns `undefined`
 * unless an API key is present, so a key-less deployment keeps the legacy
 * ComfyUI-only behavior unchanged.
 *
 * @module dsh-movie-gateway/movie-executor/tts-provider
 */

import type { MediaGeneration, MediaHooks, MediaProvider } from './media-provider.ts'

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
  /** System voice id (must belong to the selected model). */
  voice: string
  /** Audio encoding handed back to the Save Output node. */
  format: 'mp3' | 'wav' | 'pcm' | 'opus'
  /** Sample rate in Hz. */
  sampleRate: number
  /** Overall timeout for the synthesis + download, in milliseconds. */
  timeoutMs: number
}

/** The default DashScope speech-synthesis base URL. */
const DEFAULT_TTS_BASE_URL = 'https://dashscope.aliyuncs.com'
/** The default Bailian speech model (matches `server/test/bailian_audio_check.py`). */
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
 * keeps its legacy ComfyUI Stable Audio backend.
 * @param env - the process environment (injectable for tests).
 * @returns the config, or `undefined` when no key is configured.
 */
export function ttsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TtsModelConfig | undefined {
  const apiKey = (env['DSH_TTS_API_KEY'] ?? env['BAILIAN_API_KEY'] ?? '').trim()
  if (apiKey === '') return undefined
  const baseUrl = (env['DSH_TTS_BASE_URL'] ?? env['BAILIAN_BASE_URL'] ?? DEFAULT_TTS_BASE_URL).trim().replace(/\/+$/, '')
  const format = (env['DSH_TTS_FORMAT'] ?? 'mp3').trim().toLowerCase()
  const sampleRate = Number(env['DSH_TTS_SAMPLE_RATE'] ?? '24000')
  const timeoutMs = Number(env['DSH_TTS_TIMEOUT_MS'] ?? '120000')
  return {
    baseUrl,
    apiKey,
    defaultModel: (env['DSH_TTS_MODEL'] ?? DEFAULT_TTS_MODEL).trim() || DEFAULT_TTS_MODEL,
    voice: (env['DSH_TTS_VOICE'] ?? DEFAULT_TTS_VOICE).trim() || DEFAULT_TTS_VOICE,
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

/** Assemble the merged textual prompt from a generator node's inputs. */
function promptOf(inputs: Record<string, unknown>): string {
  const parts: string[] = []
  for (const key of ['prompt', 'skill', 'skills']) {
    const value = text(inputs[key])
    if (value !== undefined) parts.push(value)
  }
  if (parts.length === 0) {
    const resolved = text(inputs['resolved'])
    if (resolved !== undefined) parts.push(resolved)
  }
  return parts.join('\n\n').trim()
}

/**
 * Split the merged prompt into (spoken text, style instruction).
 * The Audio Generator merges its inbound TEXT links `\n\n`-joined in link
 * order (story first, style second), so the first paragraph is what should be
 * *spoken* and everything after it describes *how* to speak it.
 */
function splitTextAndInstruction(prompt: string): { text: string; instruction?: string } {
  const [first, ...rest] = prompt.split(/\n{2,}/)
  const instruction = rest.join(' ').trim()
  return { text: (first ?? '').trim(), ...(instruction === '' ? {} : { instruction }) }
}

/** The SpeechSynthesizer response envelope this provider reads. */
interface TtsEnvelope {
  output?: { audio?: { url?: string; data?: string }; finish_reason?: string }
  usage?: { characters?: number }
  request_id?: string
  code?: string
  message?: string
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
      const prompt = promptOf(inputs)
      if (prompt === '') throw new Error(`${classType}: no text input linked — nothing to synthesize`)
      const { text: spoken, instruction } = splitTextAndInstruction(prompt)

      const body = {
        model,
        input: {
          text: spoken,
          voice: config.voice,
          format: config.format,
          sample_rate: config.sampleRate,
          ...(instruction === undefined ? {} : { instruction }),
        },
      }
      const url = `${config.baseUrl}${TTS_PATH}`
      let envelope: TtsEnvelope
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          ...(hooks?.signal === undefined ? {} : { signal: hooks.signal }),
        })
        envelope = (await response.json()) as TtsEnvelope
        if (!response.ok || envelope.output?.audio === undefined) {
          throw new Error(`HTTP ${response.status} ${envelope.code ?? ''} ${envelope.message ?? ''}`.trim())
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn('[movie-executor] %s tts synthesis failed (model %s): %s', classType, model, message)
        throw new Error(`tts generation failed: ${message}`)
      }

      const audio = envelope.output?.audio ?? {}
      const characters = envelope.usage?.characters
      logger.info(
        '[movie-executor] %s tts ok (model %s, request %s, characters %s)',
        classType,
        model,
        envelope.request_id ?? '?',
        characters ?? '?',
      )

      // Prefer the 24h signed URL; fall back to inline base64 audio bytes.
      let bytes: Uint8Array
      if (audio.url) {
        const response = await fetch(audio.url, ...(hooks?.signal === undefined ? [] : [{ signal: hooks.signal }]))
        if (!response.ok) throw new Error(`tts audio download failed: HTTP ${response.status}`)
        bytes = new Uint8Array(await response.arrayBuffer())
      } else if (audio.data) {
        bytes = new Uint8Array(Buffer.from(audio.data, 'base64'))
      } else {
        throw new Error('tts response carried neither audio.url nor audio.data')
      }

      const filename = `dsh-movie-tts-${Date.now()}.${config.format}`
      return {
        artifact: audio.url ?? filename,
        media: 'audio',
        bytes,
        filename,
        mime: MIME_BY_FORMAT[config.format] ?? 'application/octet-stream',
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
