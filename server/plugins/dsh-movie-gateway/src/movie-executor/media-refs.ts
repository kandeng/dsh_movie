/**
 * Server-side resolution of media references submitted by the Studio client.
 *
 * A content-source node (Image Input) hands its media widget to the gateway as
 * whatever the browser holds. Three shapes are server-resolvable:
 *   - `data:` URIs (already inlined bytes),
 *   - `http(s):` URLs the gateway host can reach (workspace artifacts),
 *   - `mxc://` Matrix content URIs, downloaded through the matrix-chat bot's
 *     authenticated-media endpoint (Synapse 1.157 disables the legacy
 *     unauthenticated route).
 * A browser `blob:` object URL is NOT resolvable: it addresses memory inside
 * the user's tab and no server can fetch it. The client therefore submits the
 * `mxc://` twin of every upload/chat-pick in place of the blob (see
 * `workflowToPrompt`), and anything still `blob:` is rejected loudly instead of
 * being forwarded to a generation host that would fail opaquely.
 *
 * @module dsh-movie-gateway/movie-executor/media-refs
 */

/** Bytes + MIME of a resolved reference. */
export interface ResolvedMedia {
  /** The raw media bytes. */
  bytes: Uint8Array
  /** The MIME type (empty when the source reported none). */
  mime: string
}

/**
 * Downloads an `mxc://` content URI server-side (the matrix-chat bot seam).
 * Returns `undefined` when the transport is absent or the download failed.
 */
export type MxcDownloader = (mxc: string) => Promise<ResolvedMedia | undefined>

/** Per-reference fetch timeout, in milliseconds. */
const REF_FETCH_TIMEOUT_MS = 30_000

/**
 * Whether a reference can be resolved on the server.
 * @param ref - the media widget value submitted by the client.
 * @param hasMxc - whether a Matrix downloader is wired into this leg.
 * @returns true when some server-side path can produce the bytes.
 */
export function isResolvableRef(ref: string, hasMxc: boolean): boolean {
  if (ref.startsWith('data:')) return true
  if (/^https?:/i.test(ref)) return true
  if (ref.startsWith('mxc://')) return hasMxc
  return false // blob: and anything else unreachable
}

/**
 * Fetch a reference's bytes server-side.
 * @param ref - a `data:` / `http(s):` / `mxc://` reference.
 * @param mxc - the Matrix downloader (required for `mxc://` refs).
 * @returns the bytes + MIME.
 * @throws when the reference is unresolvable or the download failed
 *   (fail-closed: never a silent empty reference).
 */
export async function fetchRefBytes(ref: string, mxc?: MxcDownloader): Promise<ResolvedMedia> {
  if (ref.startsWith('data:')) {
    const comma = ref.indexOf(',')
    const meta = ref.slice(5, comma)
    const payload = ref.slice(comma + 1)
    const mime = meta.split(';')[0] ?? ''
    const raw = meta.includes(';base64')
      ? Buffer.from(payload, 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8')
    return { bytes: new Uint8Array(raw), mime }
  }
  if (ref.startsWith('mxc://')) {
    if (mxc === undefined) throw new Error(`mxc reference but no Matrix downloader wired: ${ref}`)
    const downloaded = await mxc(ref)
    if (downloaded === undefined) throw new Error(`mxc download failed: ${ref}`)
    return downloaded
  }
  if (/^https?:/i.test(ref)) {
    const response = await fetch(ref, { signal: AbortSignal.timeout(REF_FETCH_TIMEOUT_MS) })
    if (!response.ok) throw new Error(`reference fetch failed: HTTP ${response.status}`)
    const mime = (response.headers.get('content-type') ?? '').split(';')[0]!.trim()
    return { bytes: new Uint8Array(await response.arrayBuffer()), mime }
  }
  throw new Error(`unresolvable media reference (browser-only?): ${ref.slice(0, 48)}`)
}

/**
 * Resolve a reference into a base64 `data:` URI (the DashScope multimodal seam).
 * @param ref - a `data:` / `http(s):` / `mxc://` reference.
 * @param mxc - the Matrix downloader (required for `mxc://` refs).
 * @returns a `data:<mime>;base64,<...>` URI.
 */
export async function refToDataUri(ref: string, mxc?: MxcDownloader): Promise<string> {
  if (ref.startsWith('data:')) return ref
  const { bytes, mime } = await fetchRefBytes(ref, mxc)
  return `data:${mime === '' ? 'image/png' : mime};base64,${Buffer.from(bytes).toString('base64')}`
}
