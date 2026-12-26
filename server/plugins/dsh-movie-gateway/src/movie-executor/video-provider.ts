/**
 * Phase-5 D15 video-generation seam — Bailian "Happyhorse" (DashScope synthesis).
 *
 * dsh_movie's only video model is Bailian's "Happyhorse" synthesis model, reached
 * over HTTPS through the DashScope async video-synthesis API (no GPU/model code
 * on the DSH host). The call is create-task → poll-task:
 *
 *   POST {baseUrl}/services/aigc/video-generation/video-synthesis
 *        header `X-DashScope-Async: enable`, `Authorization: Bearer <key>`
 *        body   `{ model, input: { prompt, img_url? }, parameters }`
 *        →      `{ output: { task_id } }`
 *   GET  {baseUrl}/tasks/{task_id}
 *        →      `{ output: { task_status, video_url?, message? } }`
 *
 * Native audio (D15 / "Video Native Audio Strategy"): `audio: true` asks the
 * model to render synchronized diegetic sound into the mp4 by default; it stays
 * editable per-deployment via env without a code change, and per-node via the
 * Studio "Model & Format" audio widget (the widget wins when present).
 *
 * Persistence (fail-closed): the DashScope `video_url` is a TEMPORARY OSS link,
 * so once the task succeeds the provider downloads the mp4 server-side (with
 * retries — local transparent proxies sometimes cut large OSS streams) and
 * returns the raw bytes; the runner's `echoMediaFile` then persists them into
 * the room workspace (`<roomDir>/artifacts/`) exactly like the ComfyUI leg, and
 * the canvas plays the local copy. A download that never succeeds FAILS the
 * node instead of exposing an unpersisted remote URL.
 *
 * The provider is **key-gated**: {@link videoConfigFromEnv} returns `undefined`
 * unless a Bailian key is present; the model id is NOT required because the
 * Studio node's `model` pin (e.g. `wan3.0-video`) is authoritative for WHICH
 * DashScope video model renders a clip — for pin-less nodes the default is the
 * `VIDEO_MODEL` env override when set, else the registry head
 * (`provider-registry.json` video `models[0]`). Gating on the model id instead
 * silently dropped this leg
 * and let the router substitute the (soundless) ComfyUI backend for Bailian
 * pins, so a missing model must never disable the leg.
 *
 * @module dsh-movie-gateway/movie-executor/video-provider
 */

import type { MediaGeneration, MediaProvider } from './media-provider.ts'
import { imageRefs } from './comfy-provider.ts'
import { refToDataUri, type MxcDownloader } from './media-refs.ts'
import { preferredModelFor } from './model-defaults.ts'
import { resolveProviderConnection, resolveModelDescriptor, type ModelDescriptor } from './provider-registry.ts'

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface VideoProviderLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The resolved configuration for one Bailian video model. */
export interface VideoModelConfig {
  /** DashScope-compatible API base URL (no trailing slash). */
  baseUrl: string
  /** The bearer API key (resolved from env; never logged). */
  apiKey: string
  /** The default video model id for pin-less nodes (may be empty). */
  model: string
  /** Whether to request synchronized native audio in the mp4 (D15). */
  audio: boolean
  /** Poll interval while awaiting task completion, in milliseconds. */
  pollIntervalMs: number
  /** Overall timeout while awaiting task completion, in milliseconds. */
  timeoutMs: number
}

/**
 * Resolve the video-model config from the environment (D15 settings gate).
 * Video is `available` when a Bailian key is present; the model id is optional
 * because the generator node's `model` pin selects the DashScope video model
 * per-run — for pin-less nodes `VIDEO_MODEL` is an optional override and the
 * registry head (`preferredModelFor('video')`) is the default, so the shipped
 * `.env` no longer needs a pin.
 * @param env - the process environment (injectable for tests).
 * @returns the config, or `undefined` when no Bailian key is configured.
 */
export function videoConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VideoModelConfig | undefined {
  const model = (env['VIDEO_MODEL'] ?? '').trim() || preferredModelFor('video')
  // Base URL + key come from the provider registry (`bailian`/`video` binding):
  // VIDEO_BASE_URL ?? BAILIAN_BASE_URL ?? the compiled default, with the
  // /api/v1 suffix appended when missing (a deployment-wide token-plan host whose
  // keys are invalid on the public dashscope host still wins over the default) —
  // exactly the previous inline logic, now config-driven.
  const { baseUrl, apiKey } = resolveProviderConnection('bailian', 'video', env)
  if (apiKey === '') return undefined
  const audio = (env['VIDEO_AUDIO'] ?? 'true').trim().toLowerCase() !== 'false'
  const pollIntervalMs = Number(env['VIDEO_POLL_MS'] ?? '3000')
  const timeoutMs = Number(env['VIDEO_TIMEOUT_MS'] ?? '300000')
  return {
    baseUrl,
    apiKey,
    model,
    audio,
    pollIntervalMs: Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : 3000,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 300_000,
  }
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

/** Build the synthesis prompt from a generator node's resolved inputs. */
function promptOf(inputs: Record<string, unknown>): string {
  const parts: string[] = []
  const resolved = text(inputs['resolved'])
  if (resolved !== undefined) parts.push(resolved)
  const prompt = text(inputs['prompt'])
  if (prompt !== undefined) parts.push(prompt)
  // Phase-9 style lexicon: preset fragments always ride AFTER the user's own
  // prose (fixed axis order was applied at expansion time in the adapter), so
  // custom wording keeps precedence while presets add the missing detail.
  const lexicon = text(inputs['styleLexicon'])
  if (lexicon !== undefined) parts.push(lexicon)
  const joined = parts.join('\n\n').trim()
  return joined === '' ? 'a short cinematic clip' : joined
}

/** Sleep for a bounded interval (poll spacing). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve): void => { setTimeout(resolve, ms) })
}

/** Download attempts for the finished mp4 (proxy-cut streams retry). */
const DOWNLOAD_ATTEMPTS = 4
/** Per-attempt download timeout, in milliseconds. */
const DOWNLOAD_TIMEOUT_MS = 300_000

/**
 * Download the finished mp4 from the (temporary) OSS url, retrying streams the
 * local transparent proxy cuts mid-transfer.
 * @param url - the DashScope `video_url` of a SUCCEEDED task.
 * @param logger - diagnostics sink.
 * @param classType - the generating node class (log context).
 * @returns the mp4 bytes.
 * @throws when every attempt fails — the node must fail, never expose an
 *   unpersisted remote URL.
 */
async function downloadClip(url: string, logger: VideoProviderLogger, classType: string): Promise<Uint8Array> {
  let lastError = 'unknown error'
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength === 0) throw new Error('empty body')
      if (attempt > 1) logger.info('[movie-executor] %s clip download succeeded on attempt %d', classType, attempt)
      return bytes
    } catch (error) {
      lastError = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error)
      logger.warn('[movie-executor] %s clip download attempt %d/%d failed: %s', classType, attempt, DOWNLOAD_ATTEMPTS, lastError)
    }
  }
  throw new Error(`video clip download failed after ${DOWNLOAD_ATTEMPTS} attempts: ${lastError}`)
}

/** The DashScope async-task envelope shapes this provider reads. */
interface TaskEnvelope {
  output?: { task_id?: string; task_status?: string; video_url?: string; message?: string }
  message?: string
}

/** The resolved (public-url / data-URI) i2v reference slots, keyed by role. */
export interface ResolvedVideoRefs {
  /** The first-frame reference (today's only wired Studio slot). */
  first?: string
  /** The last-frame reference (honored when a descriptor declares `roles.last`). */
  last?: string
  /** A reference-image (honored when a descriptor declares `roles.reference`). */
  reference?: string
}

/** True when `v` is a plain record (for the dotted-path result getter). */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Read a dotted path (with optional `[n]` array indices) out of a response
 * envelope, so the finished-media URL location is DATA (`descriptor.result`)
 * rather than a hardcoded `output.video_url`. Returns `undefined` on any miss.
 */
function readPath(source: unknown, path: string): unknown {
  let current: unknown = source
  for (const rawSegment of path.split('.')) {
    if (current === undefined || current === null) return undefined
    const match = /^([^[]+)(.*)$/.exec(rawSegment)
    if (match === null) return undefined
    const key = match[1]
    if (key === undefined) return undefined
    const indices = match[2] ?? ''
    current = isRecord(current) ? current[key] : undefined
    if (indices !== '') {
      for (const indexMatch of indices.matchAll(/\[(\d+)\]/g)) {
        const index = indexMatch[1]
        current = Array.isArray(current) && index !== undefined ? current[Number(index)] : undefined
      }
    }
  }
  return current
}

/**
 * Build the DashScope video-synthesis request body from a node's resolved inputs
 * and the model's wire-protocol {@link ModelDescriptor}. PURE (no I/O): the
 * caller resolves the reference frames first, so this mapping is unit-checkable
 * without a network (mirrors the TTS leg's `buildTtsBody`). This is the generic
 * interpreter that replaces the former name-based `MODERN_WAN` branch: the i2v
 * field + media roles, the parameter enums/ranges, and prompt_extend are all read
 * from the descriptor, so a new model on this transport needs only a registry
 * entry (e.g. happywan) — no code change, no name-guess.
 * @param model - the resolved model id (the body's `model`).
 * @param inputs - the resolved node inputs (widgets + linked slots).
 * @param config - the resolved video config (the deployment audio default).
 * @param descriptor - the resolved per-model wire-protocol descriptor.
 * @param refs - the already-resolved (public/data-URI) reference frames.
 * @returns the request body `{ model, input, parameters }`.
 */
export function buildVideoRequestBody(
  model: string,
  inputs: Record<string, unknown>,
  config: VideoModelConfig,
  descriptor: ModelDescriptor,
  refs: ResolvedVideoRefs,
): Record<string, unknown> {
  const input: Record<string, unknown> = { prompt: promptOf(inputs) }
  // i2v conditioning: the modern `media` array (typed per role) or the legacy
  // scalar `img_url`. Only the slots the caller actually resolved are sent.
  const imageField = descriptor.i2v?.imageField
  if (imageField === 'media') {
    const roles = descriptor.i2v?.roles ?? {}
    const media: Array<{ type: string; url: string }> = []
    if (refs.first !== undefined) media.push({ type: roles.first ?? 'first_frame', url: refs.first })
    if (refs.last !== undefined) media.push({ type: roles.last ?? 'last_frame', url: refs.last })
    if (refs.reference !== undefined) media.push({ type: roles.reference ?? 'reference_image', url: refs.reference })
    if (media.length > 0) input.media = media
  } else if (imageField === 'img_url' && refs.first !== undefined) {
    input.img_url = refs.first
  }
  // Parameters: `audio` is always sent (the per-node widget overrides the
  // deployment default); every other parameter is DECLARED by the descriptor and
  // validated against its enum `values` (string) or clamped to `min`/`max`
  // (number). A model that declares no params (legacy wan2.6) sends only audio.
  const audioWidget = text(inputs['audio'])
  const parameters: Record<string, unknown> = {
    audio: audioWidget === undefined ? config.audio : audioWidget !== 'no',
  }
  if (descriptor.promptExtend === true) parameters.prompt_extend = true
  for (const [key, spec] of Object.entries(descriptor.params ?? {})) {
    const field = spec.field ?? key
    const rawValue = inputs[key]
    if (spec.min !== undefined || spec.max !== undefined) {
      const value = Number(rawValue)
      if (Number.isFinite(value)) {
        const min = spec.min ?? Number.NEGATIVE_INFINITY
        const max = spec.max ?? Number.POSITIVE_INFINITY
        parameters[field] = Math.min(max, Math.max(min, Math.round(value)))
      }
      continue
    }
    if (spec.values !== undefined) {
      const value = text(rawValue)
      if (value !== undefined) {
        // An all-upper-case enum (e.g. resolution `480P`) is upper-cased on the
        // wire exactly as the pre-descriptor code did; a mixed-case enum (e.g.
        // ratio `16:9`, dynamic_range `sdr`) is sent verbatim.
        const candidate = spec.values.every((v): boolean => v === v.toUpperCase()) ? value.toUpperCase() : value
        if (spec.values.includes(candidate)) parameters[field] = candidate
      }
    }
  }
  return { model, input, parameters }
}

/**
 * Create the Bailian "Happyhorse" video provider.
 * @param config - the resolved video-model config (from {@link videoConfigFromEnv}).
 * @param logger - diagnostics sink.
 * @param mxc - optional Matrix downloader resolving a room-workspace `mxc://`
 *   first-frame reference (a dataflow storyboard frame). DashScope's cloud can
 *   never reach an `mxc://` uri, so the frame is downloaded server-side and
 *   inlined as a base64 `data:` URI — the same seam the Bailian image leg uses —
 *   which lets image-to-video ride `wan3.0-video` instead of ComfyUI.
 * @returns a {@link MediaProvider} whose `generate` renders one clip.
 */
export function createVideoProvider(config: VideoModelConfig, logger: VideoProviderLogger, mxc?: MxcDownloader): MediaProvider {
  const headers = {
    'Authorization': `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
    'X-DashScope-Async': 'enable',
  }

  return {
    async generate(classType: string, inputs: Record<string, unknown>): Promise<MediaGeneration> {
      const pinned = text(inputs['model'])
      const model = pinned ?? config.model
      if (model === '') {
        throw new Error('video generation failed: no video model — the node carries no model pin and neither VIDEO_MODEL nor the registry video models head resolves one')
      }
      // The per-model wire protocol is DATA (a registry descriptor), not a
      // name-guess: resolve it, then let the generic builder interpret it. This
      // is what makes happywan (and any future model on this transport) render
      // i2v + format params correctly with NO code change.
      const descriptor = resolveModelDescriptor('bailian', 'video', model)
      // i2v conditioning. DashScope's cloud can only read a PUBLIC url or an
      // inlined base64 `data:` URI, but a dataflow storyboard frame arrives as a
      // room-workspace `mxc://` (or server-local) ref the cloud cannot reach — so
      // resolve each present reference slot server-side (the same seam the Bailian
      // image leg uses). The descriptor's `i2v.roles` decides the media `type`
      // each slot rides as, and `i2v.imageField` the modern `media` array vs the
      // legacy scalar `img_url`. Inlining the frame here (instead of diverting i2v
      // to ComfyUI) is what makes the registry default render storyboard clips.
      const resolveRef = async (value: unknown): Promise<string | undefined> => {
        const ref = imageRefs(value)[0]
        if (ref === undefined) return undefined
        return /^(https?:|data:)/i.test(ref) ? ref : refToDataUri(ref, mxc)
      }
      const refs: ResolvedVideoRefs = {}
      const firstFrame = await resolveRef(inputs['image'])
      if (firstFrame !== undefined) refs.first = firstFrame
      const lastFrame = await resolveRef(inputs['lastImage'])
      if (lastFrame !== undefined) refs.last = lastFrame
      const referenceFrame = await resolveRef(inputs['referenceImage'])
      if (referenceFrame !== undefined) refs.reference = referenceFrame
      const body = buildVideoRequestBody(model, inputs, config, descriptor, refs)
      const endpoint = descriptor.endpoint ?? '/services/aigc/video-generation/video-synthesis'
      const createUrl = `${config.baseUrl}${endpoint}`
      let taskId: string
      try {
        const response = await fetch(createUrl, { method: 'POST', headers, body: JSON.stringify(body) })
        const envelope = (await response.json()) as TaskEnvelope
        if (!response.ok || envelope.output?.task_id === undefined) {
          throw new Error(`video synthesis create failed: HTTP ${response.status} ${envelope.message ?? envelope.output?.message ?? ''}`.trim())
        }
        taskId = envelope.output.task_id
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn('[movie-executor] %s video create failed: %s', classType, message)
        throw new Error(`video generation failed: ${message}`)
      }

      const taskUrl = `${config.baseUrl}/tasks/${taskId}`
      const deadline = Date.now() + config.timeoutMs
      for (;;) {
        await sleep(config.pollIntervalMs)
        let envelope: TaskEnvelope
        try {
          const response = await fetch(taskUrl, { method: 'GET', headers: { 'Authorization': headers['Authorization'] } })
          envelope = (await response.json()) as TaskEnvelope
          if (!response.ok) throw new Error(`HTTP ${response.status} ${envelope.message ?? ''}`.trim())
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger.warn('[movie-executor] %s video poll failed (task %s): %s', classType, taskId, message)
          throw new Error(`video generation poll failed: ${message}`)
        }
        const status = envelope.output?.task_status ?? ''
        if (status === 'SUCCEEDED') {
          const resolvedUrl = readPath(envelope, descriptor.result?.videoUrl ?? 'output.video_url')
          const videoUrl = typeof resolvedUrl === 'string' ? resolvedUrl : ''
          if (videoUrl === '') {
            throw new Error(`video generation failed: task ${taskId} succeeded without a video_url`)
          }
          logger.info('[movie-executor] %s video ready (task %s)', classType, taskId)
          // Fail-closed persistence: hand the runner real bytes so echoMediaFile
          // writes <roomDir>/artifacts/; an undownloadable clip fails the node.
          const bytes = await downloadClip(videoUrl, logger, classType)
          return {
            artifact: videoUrl,
            media: 'video',
            bytes,
            filename: `dsh-movie_${taskId}.mp4`,
            mime: 'video/mp4',
          }
        }
        if (status === 'FAILED' || status === 'UNKNOWN') {
          throw new Error(`video generation failed: ${envelope.output?.message ?? status}`)
        }
        if (Date.now() > deadline) {
          throw new Error(`video generation timed out after ${config.timeoutMs}ms (task ${taskId}, status ${status})`)
        }
      }
    },
  }
}
