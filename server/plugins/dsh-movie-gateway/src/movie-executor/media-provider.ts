/**
 * Leg B executor media-provider seam (Phase-3 P3-M4, Phase-5 D15).
 *
 * The seam where a node that produces *media* (image/video/clip/movie) calls a
 * real inference backend. dsh_movie is Bailian-only (D15): text rides the LLM,
 * video rides the Bailian "Happyhorse" synthesis model (`video-provider.ts`)
 * when its endpoint is configured, and image/audio have no model — those are
 * rejected by the D15 availability gate before reaching a provider, never
 * silently canned.
 *
 * Two implementations ship here: {@link cannedMediaProvider}, the honest
 * offline/dev placeholder (used by the verifier and the legacy six-step path),
 * and {@link createRoutingMediaProvider}, which routes the functional
 * `VideoGenerator` to the real provider when configured and everything else to
 * the canned fallback so legacy behavior is unchanged. Phase-8 adds the
 * ComfyUI-backed `AudioGenerator` route (Stable Audio Open on the GPU host).
 *
 * @module dsh-movie-gateway/movie-executor/media-provider
 */

import type { BackendFamily, RoutableModality } from './model-routing.ts'

/** The result of one media generation. */
export interface MediaGeneration {
  /** A short, honest description of the produced (placeholder) artifact. */
  artifact?: string | undefined
  /** The media kind/tag produced (`canned` for the placeholder provider). */
  media?: string | undefined
  /** Raw output bytes (Phase 8: real GPU backends return the file itself). */
  bytes?: Uint8Array | undefined
  /** Suggested file name for the produced bytes (e.g. `dsh-movie_00001_.png`). */
  filename?: string | undefined
  /** MIME type of the produced bytes (e.g. `image/png`, `video/mp4`). */
  mime?: string | undefined
}

/**
 * Optional run hooks (Phase 8 P8-M4): progress reporting and cancellation.
 * Providers that cannot report progress simply ignore `onProgress`; providers
 * that support cancellation must honor `signal` (abort the remote job).
 */
export interface MediaHooks {
  /** Called with 0..100 as the backend reports sampling progress. */
  onProgress?: ((percent: number) => void) | undefined
  /** Aborts when the user interrupts the run or the job is cancelled. */
  signal?: AbortSignal | undefined
}

/** A backend that can produce a media artifact for one pipeline step. */
export interface MediaProvider {
  /**
   * Generate the media artifact for one step.
   * @param step - the node `class_type` being executed.
   * @param inputs - the node's resolved prompt inputs.
   * @param hooks - optional progress/cancellation hooks (Phase 8).
   * @returns the artifact description and media tag.
   */
  generate(step: string, inputs: Record<string, unknown>, hooks?: MediaHooks): Promise<MediaGeneration>
}

/**
 * Resolve a generator node's configured model pin to the backend family that
 * serves it (Supply-driven routing). Injected by the gateway so the routing
 * provider stays free of the template/inventory knowledge.
 */
export type RoutingResolve = (pin: string | undefined, modality: RoutableModality) => BackendFamily | undefined

/**
 * Whether every reference in a VideoGenerator's resolved `image` input is
 * PUBLICLY fetchable (http(s)/data). Room-workspace frames ride `mxc://` uris
 * or server-local paths, which a cloud video seam (DashScope `img_url`)
 * cannot fetch — it silently drops the conditioning and renders a generic
 * clip, so the router must detect that shape and prefer a leg that reads the
 * bytes server-side (ComfyUI VACE uploads the frame itself).
 * @param value - the resolved `image` input (a ref, an array of refs, or absent).
 * @returns true when at least one reference exists and all are public.
 */
function imageRefsPubliclyFetchable(value: unknown): boolean {
  const refs = (Array.isArray(value) ? value : [value])
    .map((entry): string => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry): boolean => entry !== '')
  if (refs.length === 0) return false
  return refs.every((ref): boolean => /^(https?:|data:)/i.test(ref))
}

/**
 * The shipped placeholder provider: no GPU/model inference runs on the DSH host,
 * so media steps emit an honest canned artifact and paint `success` truthfully
 * as a placeholder rather than pretending to render real media.
 */
export const cannedMediaProvider: MediaProvider = {
  async generate(step: string, _inputs: Record<string, unknown>): Promise<MediaGeneration> {
    return {
      artifact: `[canned ${step}] placeholder media artifact — offline/dev fallback (no model configured for this modality)`,
      media: 'canned',
    }
  },
}

/**
 * Route media generation by class type AND by the node's configured model pin
 * (Supply-driven routing). The `image`/`video`/`audio` routes are the ComfyUI /
 * combined-audio defaults; `bailianVideo`/`bailianTts`/`bailianImage` are the
 * Bailian legs a model pin can select. When a {@link RoutingResolve} is supplied
 * it decides the backend family from the pin; without one (verifiers, legacy
 * callers) the historical class-type precedence applies unchanged. A
 * pin-resolved Bailian family whose leg is absent FAILS LOUDLY instead of
 * silently riding ComfyUI — a config gap must never masquerade as a
 * wrong-backend success (soundless ComfyUI clips for Bailian video pins).
 * @param routes - the real per-backend providers (when configured) + the canned fallback.
 * @returns the routing provider injected as the executor's media seam.
 */
export function createRoutingMediaProvider(routes: {
  image?: MediaProvider | undefined
  video?: MediaProvider | undefined
  audio?: MediaProvider | undefined
  bailianVideo?: MediaProvider | undefined
  bailianTts?: MediaProvider | undefined
  bailianImage?: MediaProvider | undefined
  fallback: MediaProvider
  resolve?: RoutingResolve | undefined
}): MediaProvider {
  return {
    async generate(step: string, inputs: Record<string, unknown>, hooks?: MediaHooks): Promise<MediaGeneration> {
      const pin = typeof inputs['model'] === 'string' ? inputs['model'] : undefined
      if (step === 'ImageGenerator') {
        const family = routes.resolve === undefined ? undefined : routes.resolve(pin, 'image')
        if (family === 'bailian-image') {
          if (routes.bailianImage === undefined) {
            throw new Error('image model pin routes to Bailian but no Bailian image endpoint is configured (BAILIAN_API_KEY missing); refusing to silently substitute the ComfyUI backend')
          }
          return routes.bailianImage.generate(step, inputs, hooks)
        }
        if (family === 'comfy' && routes.image !== undefined) return routes.image.generate(step, inputs, hooks)
        return (routes.image ?? routes.fallback).generate(step, inputs, hooks)
      }
      if (step === 'VideoGenerator') {
        const family = routes.resolve === undefined ? undefined : routes.resolve(pin, 'video')
        if (family === 'bailian-video') {
          if (routes.bailianVideo === undefined) {
            throw new Error('video model pin routes to Bailian but no Bailian video endpoint is configured (BAILIAN_API_KEY missing); refusing to silently substitute the ComfyUI backend')
          }
          // i2v capability policy: the Bailian cloud seam can only condition
          // on a PUBLICLY fetchable img_url. Storyboard frames from the room
          // workspace (mxc:// or server-local paths) are unfetchable for it —
          // the conditioning would be silently lost and the clip generic — so
          // when a ComfyUI video leg is configured (its VACE i2v template
          // downloads the frame server-side and uploads it) prefer that leg.
          const hasImageInput = inputs['image'] !== undefined
          if (hasImageInput && !imageRefsPubliclyFetchable(inputs['image']) && routes.video !== undefined) {
            return routes.video.generate(step, inputs, hooks)
          }
          return routes.bailianVideo.generate(step, inputs, hooks)
        }
        if (family === 'comfy' && routes.video !== undefined) return routes.video.generate(step, inputs, hooks)
        return (routes.video ?? routes.bailianVideo ?? routes.fallback).generate(step, inputs, hooks)
      }
      if (step === 'AudioGenerator') {
        const family = routes.resolve === undefined ? undefined : routes.resolve(pin, 'audio')
        if (family === 'bailian-tts' && routes.bailianTts !== undefined) return routes.bailianTts.generate(step, inputs, hooks)
        return (routes.audio ?? routes.fallback).generate(step, inputs, hooks)
      }
      return routes.fallback.generate(step, inputs, hooks)
    },
  }
}
