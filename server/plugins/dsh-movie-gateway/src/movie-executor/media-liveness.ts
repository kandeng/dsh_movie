/**
 * Media-leg LIVENESS probes (image / video / speech) for the AI-status line.
 *
 * Historically `/status` reported the Bailian media legs by CONFIG PRESENCE only
 * (`videoProvider !== undefined` → "video: available"), so during an upstream
 * outage — most importantly an exhausted token-plan quota (HTTP 429) — the line
 * claimed image/video/speech were fine while only text/router showed
 * "unreachable". These probes give every configured leg a REAL authenticated
 * round-trip at boot, exactly like the text/router warm-up, so the status line
 * can report a leg as unreachable when the provider refuses service.
 *
 * Probe design (zero generation cost when healthy): DashScope validates in the
 * order auth → model-existence → QUOTA → parameter-validation (verified live:
 * an invalid MODEL id returns 404 "Model not exist" even while the account is
 * quota-exhausted, but a VALID model with an INVALID parameter returns 429
 * while exhausted and a cheap 400 while healthy). So each probe sends the REAL
 * configured model with a deliberately invalid parameter: the request reaches
 * the quota/auth checks (detecting outage) yet is rejected at validation before
 * any media is generated (no quota spend, no stray video task) when healthy.
 *
 * @module dsh-movie-gateway/movie-executor/media-liveness
 */

/** One configured Bailian media leg to probe. */
export interface MediaProbeTarget {
  /** DashScope-compatible API base URL (no trailing slash). */
  readonly baseUrl: string
  /** The bearer API key (resolved from env; never logged). */
  readonly apiKey: string
  /** The configured model id for this leg (must be a real, published id). */
  readonly model: string
}

/** A leg's probe outcome: reachable+quota-ok, or refused/unreachable. */
export type MediaLivenessVerdict = 'ready' | 'down'

/** Probe budget; a hung endpoint must not stall boot or the status line. */
const PROBE_TIMEOUT_MS = 20_000

/**
 * Map one probe HTTP status to a liveness verdict. PURE (no I/O) so verifiers
 * can assert the classification offline.
 *
 * - 429 → down: quota exhausted / throttled (the outage this module exists for).
 * - 401/403 → down: credential missing or rejected.
 * - 5xx → down: provider-side failure.
 * - anything else (2xx, or a 4xx validation rejection such as 400/404 on the
 *   deliberately-invalid parameter) → ready: the endpoint authenticated us and
 *   passed the quota check, i.e. the leg is genuinely reachable.
 * @param status - the probe response HTTP status.
 * @returns the liveness verdict for that status.
 */
export function classifyLivenessStatus(status: number): MediaLivenessVerdict {
  if (status === 429) return 'down'
  if (status === 401 || status === 403) return 'down'
  if (status >= 500) return 'down'
  return 'ready'
}

/** Issue one authenticated probe and classify the outcome; network/timeout errors are `down`. */
async function probe(
  url: string,
  apiKey: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<MediaLivenessVerdict> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    return classifyLivenessStatus(response.status)
  } catch {
    return 'down'
  }
}

/**
 * Probe the Bailian IMAGE leg (DashScope multimodal generation). The invalid
 * `size` parameter guarantees a validation rejection (no image is generated)
 * once auth+quota pass.
 * @param target - the configured image leg (baseUrl already carries `/api/v1`).
 * @returns whether the image leg is reachable and quota-permitting.
 */
export function probeImageLiveness(target: MediaProbeTarget): Promise<MediaLivenessVerdict> {
  return probe(
    `${target.baseUrl}/services/aigc/multimodal-generation/generation`,
    target.apiKey,
    {
      model: target.model,
      input: { messages: [{ role: 'user', content: [{ text: 'liveness' }] }] },
      parameters: { size: '0*0' },
    },
  )
}

/**
 * Probe the Bailian VIDEO leg (DashScope async video-synthesis). Omitting
 * `input` guarantees a validation rejection (no video task is created) once
 * auth+quota pass; the async header mirrors the real create-task call.
 * @param target - the configured video leg (baseUrl already carries `/api/v1`).
 * @returns whether the video leg is reachable and quota-permitting.
 */
export function probeVideoLiveness(target: MediaProbeTarget): Promise<MediaLivenessVerdict> {
  return probe(
    `${target.baseUrl}/services/aigc/video-generation/video-synthesis`,
    target.apiKey,
    { model: target.model },
    { 'X-DashScope-Async': 'enable' },
  )
}

/**
 * Probe the Bailian SPEECH/TTS leg (DashScope SpeechSynthesizer). The empty
 * `text` guarantees a validation rejection (no audio is synthesized) once
 * auth+quota pass. The TTS base URL carries NO `/api/v1` (the path below does).
 * @param target - the configured TTS leg.
 * @returns whether the speech leg is reachable and quota-permitting.
 */
export function probeTtsLiveness(target: MediaProbeTarget): Promise<MediaLivenessVerdict> {
  return probe(
    `${target.baseUrl}/api/v1/services/audio/tts/SpeechSynthesizer`,
    target.apiKey,
    { model: target.model, input: { text: '', voice: '', format: 'mp3', sample_rate: 24000 } },
  )
}
