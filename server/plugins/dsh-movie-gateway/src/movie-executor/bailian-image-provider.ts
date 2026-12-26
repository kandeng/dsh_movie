/**
 * Bailian image-generation seam — DashScope multimodal generation (qwen-image).
 *
 * The image analogue of {@link ./video-provider.ts}: when the Studio node's
 * `model` pin names a Bailian-served image model (the Supply inventory tags it
 * `bailian`), the ImageGenerator rides THIS leg instead of the ComfyUI one, so
 * a configured Bailian image model is authoritative exactly like `wan3.0-video`
 * is for the VideoGenerator. The call is a single synchronous request:
 *
 *   POST {baseUrl}/services/aigc/multimodal-generation/generation
 *        header `Authorization: Bearer <key>`
 *        body   `{ model, input: { messages: [{ role: 'user',
 *                 content: [{ image }…, { text }] }] }, parameters: { size } }`
 *        →      `{ output: { choices: [{ message: { content: [{ image }] } }] } }`
 *
 * Reference images (the i2i "modify this picture" flow) ride as `image`
 * content parts. The Studio's refs are local workspace/blob URLs the Bailian
 * host can never reach, so they are downloaded server-side and inlined as
 * base64 data URIs (the multimodal seam accepts them), mirroring how the
 * ComfyUI leg fetches refs server-side for its LoadImage nodes.
 *
 * Persistence (fail-closed): the returned `image` url is a TEMPORARY OSS link,
 * so the provider downloads the PNG server-side (with retries — local
 * transparent proxies sometimes cut OSS streams) and returns the raw bytes;
 * the runner's `echoMediaFile` persists them into the room workspace exactly
 * like the other legs. An undownloadable image FAILS the node instead of
 * exposing an unpersisted remote URL.
 *
 * The provider is **key-gated**: {@link imageConfigFromEnv} returns `undefined`
 * unless a Bailian key is present; the model id is NOT required because the
 * Studio node's `model` pin (e.g. `qwen-image-3.0-pro`) is authoritative for
 * WHICH DashScope image model renders — for pin-less nodes `IMAGE_MODEL` is an
 * optional override and the registry head (`provider-registry.json` image
 * `models[0]`) is the default. Without the key the leg is absent and routing
 * falls back to the ComfyUI image backend (model-routing fix B).
 *
 * @module dsh-movie-gateway/movie-executor/bailian-image-provider
 */

import { imageDimsFromFormat, imageRefs } from './comfy-provider.ts'
import { refToDataUri, type MxcDownloader } from './media-refs.ts'
import type { MediaGeneration, MediaHooks, MediaProvider } from './media-provider.ts'
import { preferredModelFor } from './model-defaults.ts'
import { resolveProviderConnection, resolveModelDescriptor } from './provider-registry.ts'

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface ImageProviderLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The resolved configuration for the Bailian image leg. */
export interface ImageModelConfig {
  /** DashScope-compatible API base URL (no trailing slash). */
  baseUrl: string
  /** The bearer API key (resolved from env; never logged). */
  apiKey: string
  /** The default image model id for pin-less nodes (may be empty). */
  model: string
  /** Overall per-generation timeout, in milliseconds. */
  timeoutMs: number
}

/**
 * Resolve the image-model config from the environment (D15 settings gate).
 * Mirrors {@link ./video-provider.ts}: the key gates the leg, the node pin
 * selects the model per run, and pin-less nodes default to the `IMAGE_MODEL`
 * env override when set, else the registry head (`preferredModelFor('image')`).
 * @param env - the process environment (injectable for tests).
 * @returns the config, or `undefined` when no Bailian key is configured.
 */
export function imageConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ImageModelConfig | undefined {
  // Base URL + key come from the provider registry (`bailian`/`image` binding):
  // IMAGE_BASE_URL ?? BAILIAN_BASE_URL ?? the compiled default, with the
  // /api/v1 suffix appended when missing — same precedence as the video/TTS legs
  // (a deployment-wide token-plan host wins over the public default), now
  // config-driven.
  const { baseUrl, apiKey } = resolveProviderConnection('bailian', 'image', env)
  if (apiKey === '') return undefined
  const timeoutMs = Number(env['IMAGE_TIMEOUT_MS'] ?? '300000')
  return {
    baseUrl,
    apiKey,
    model: (env['IMAGE_MODEL'] ?? '').trim() || preferredModelFor('image'),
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

/** Build the generation prompt from a generator node's resolved inputs. */
function promptOf(inputs: Record<string, unknown>): string {
  const parts: string[] = []
  const resolved = text(inputs['resolved'])
  if (resolved !== undefined) parts.push(resolved)
  const prompt = text(inputs['prompt'])
  if (prompt !== undefined) parts.push(prompt)
  // Phase-9 style lexicon: preset fragments always ride AFTER the user's own
  // prose (same order the ComfyUI leg applies them).
  const lexicon = text(inputs['styleLexicon'])
  if (lexicon !== undefined) parts.push(lexicon)
  const joined = parts.join('\n\n').trim()
  return joined === '' ? 'a detailed image' : joined
}

/** Download attempts for the finished PNG (proxy-cut streams retry). */
const DOWNLOAD_ATTEMPTS = 4
/** Per-attempt download timeout, in milliseconds. */
const DOWNLOAD_TIMEOUT_MS = 120_000

/**
 * Download the finished image from the (temporary) OSS url, retrying streams
 * the local transparent proxy cuts mid-transfer.
 * @param url - the DashScope `image` url of a succeeded generation.
 * @param logger - diagnostics sink.
 * @param classType - the generating node class (log context).
 * @returns the image bytes.
 */
async function downloadImage(url: string, logger: ImageProviderLogger, classType: string): Promise<Uint8Array> {
  let lastError = 'unknown error'
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength === 0) throw new Error('empty body')
      if (attempt > 1) logger.info('[movie-executor] %s image download succeeded on attempt %d', classType, attempt)
      return bytes
    } catch (error) {
      lastError = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error)
      logger.warn('[movie-executor] %s image download attempt %d/%d failed: %s', classType, attempt, DOWNLOAD_ATTEMPTS, lastError)
    }
  }
  throw new Error(`image download failed after ${DOWNLOAD_ATTEMPTS} attempts: ${lastError}`)
}

/** The DashScope multimodal-generation envelope shapes this provider reads. */
interface ImageEnvelope {
  output?: {
    choices?: Array<{ message?: { content?: Array<{ image?: string }> } }>
    message?: string
  }
  message?: string
  code?: string
  request_id?: string
}

/**
 * Create the Bailian image provider (DashScope multimodal generation).
 * @param config - the resolved image-model config (from {@link imageConfigFromEnv}).
 * @param logger - diagnostics sink.
 * @param mxc - optional Matrix downloader resolving `mxc://` reference images
 *   (the client submits canvas uploads/picks as `mxc://`; the DashScope host can
 *   never reach them, so they are downloaded server-side and inlined).
 * @returns a {@link MediaProvider} whose `generate` renders one image.
 */
export function createBailianImageProvider(config: ImageModelConfig, logger: ImageProviderLogger, mxc?: MxcDownloader): MediaProvider {
  const headers = {
    'Authorization': `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
  }

  return {
    async generate(classType: string, inputs: Record<string, unknown>, hooks?: MediaHooks): Promise<MediaGeneration> {
      const prompt = promptOf(inputs)
      // Supply-driven routing: the node editor's configured model pin is
      // authoritative for WHICH DashScope image model renders (e.g.
      // `qwen-image-3.0-pro`); pin-less nodes ride the config default (the
      // IMAGE_MODEL override, else the registry image models head).
      const pinned = text(inputs['model'])
      const model = pinned ?? config.model
      if (model === '') {
        throw new Error('image generation failed: no image model — the node carries no model pin and neither IMAGE_MODEL nor the registry image models head resolves one')
      }
      // Reference images FIRST (the edit instruction reads them), then prose —
      // the qwen-image-edit content order.
      const refs = imageRefs(inputs['image'])
      const content: Array<Record<string, string>> = []
      for (const ref of refs) content.push({ image: await refToDataUri(ref, mxc) })
      content.push({ text: prompt })
      // Phase-9 format pair (Studio "Model & Format"): the pixel grid shared
      // with the ComfyUI leg, as the seam's `W*H` size parameter.
      const parameters: Record<string, unknown> = { n: 1 }
      const dims = imageDimsFromFormat(text(inputs['ratio']), text(inputs['resolution']))
      if (dims !== undefined) parameters.size = `${String(dims.width)}*${String(dims.height)}`
      const body = {
        model,
        input: { messages: [{ role: 'user', content }] },
        parameters,
      }
      // The endpoint is DATA (the model's registry descriptor), so a future
      // DashScope image model on a different path is a config-only addition —
      // the same descriptor seam the video/TTS legs consult.
      const descriptor = resolveModelDescriptor('bailian', 'image', model)
      const createUrl = `${config.baseUrl}${descriptor.endpoint ?? '/services/aigc/multimodal-generation/generation'}`
      let envelope: ImageEnvelope
      try {
        const response = await fetch(createUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          ...(hooks?.signal === undefined ? {} : { signal: hooks.signal }),
        })
        envelope = (await response.json()) as ImageEnvelope
        if (!response.ok) {
          throw new Error(`image generation failed: HTTP ${response.status} ${envelope.code ?? ''} ${envelope.message ?? envelope.output?.message ?? ''}`.trim())
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn('[movie-executor] %s bailian image request failed: %s', classType, message)
        throw error instanceof Error ? error : new Error(message)
      }
      const choice = envelope.output?.choices?.[0]
      const imageUrl = choice?.message?.content?.find((part): boolean => typeof part.image === 'string')?.image
      if (imageUrl === undefined || imageUrl === '') {
        throw new Error(`image generation failed: ${envelope.output?.message ?? envelope.message ?? 'no image in response'}`.trim())
      }
      const requestId = envelope.request_id ?? String(Date.now())
      logger.info('[movie-executor] %s bailian image ready (request %s)', classType, requestId)
      // Fail-closed persistence: hand the runner real bytes so echoMediaFile
      // writes <roomDir>/artifacts/; an undownloadable image fails the node.
      const bytes = await downloadImage(imageUrl, logger, classType)
      return {
        artifact: imageUrl,
        media: 'image',
        bytes,
        filename: `dsh-movie_${requestId.replace(/[^A-Za-z0-9_-]/g, '')}.png`,
        mime: 'image/png',
      }
    },
  }
}
