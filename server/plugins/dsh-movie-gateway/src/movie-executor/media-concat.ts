/**
 * Real montage assembly — ffmpeg concat of the cached clip files.
 *
 * The `MediaConcat` node used to return a canned placeholder
 * (`[concat N media part(s)] …`), so a multi-clip film never assembled: the
 * chatroom saw N separate clips and a confusing text echo instead of one
 * playable movie. This module turns the ordered clip references into a single
 * faststart mp4 by shelling out to ffmpeg (the same binary the room notifier
 * already uses for poster/faststart work).
 *
 * Clip references arrive in two shapes depending on how the upstream
 * `VideoGenerator` persisted its output:
 *  - a workspace-relative `artifacts/<file>` path (bytes were echoed into the
 *    room workspace) — resolved to an absolute path through the injected
 *    `resolveLocal` seam (the {@link WorkspaceStore#artifactPath} resolver);
 *  - a remote `http(s)` URL (a URL-only provider returned a signed backend link
 *    with no bytes) — downloaded to a temp file before concatenation.
 *
 * Assembly tries a lossless stream-copy first (fast; works when every clip
 * shares codecs/parameters) and falls back to a video-only H.264 re-encode when
 * the clips are heterogeneous. Any failure (no ffmpeg, no resolvable source,
 * undecodable input) resolves to `undefined` so the caller degrades to its
 * placeholder rather than hanging or failing the whole run.
 *
 * @module dsh-movie-gateway/movie-executor/media-concat
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** The ffmpeg binary (parity with the room notifier's poster/faststart calls). */
const FFMPEG = 'ffmpeg'

/** Per-clip remote download cap (courtesy guard); default 200 MB. */
function downloadCapBytes(): number {
  const raw = Number.parseInt(process.env['DSH_CONCAT_DOWNLOAD_MAX_BYTES'] ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : 200 * 1024 * 1024
}

/**
 * Per-clip remote download timeout (ms). A dead/expiring signed URL must never
 * stall the final assembly, so each fetch is bounded; default 60s. The isolated
 * verifier sets this low so its canned `https://…` clip refs fast-fail instead
 * of hanging on the sandbox proxy.
 */
function downloadTimeoutMs(): number {
  const raw = Number.parseInt(process.env['DSH_CONCAT_DOWNLOAD_TIMEOUT_MS'] ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000
}

/**
 * Link an outer abort signal with a fresh timeout into ONE controller signal.
 * @param outer - the run's abort signal (cancel/watchdog), or undefined.
 * @param timeoutMs - the bounded lifetime of the linked signal.
 * @returns the combined signal plus a `dispose` to clear the timer/listener.
 */
function linkedSignal(outer: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const timer = setTimeout((): void => controller.abort(), timeoutMs)
  const onOuter = (): void => controller.abort()
  if (outer !== undefined) {
    if (outer.aborted) controller.abort()
    else outer.addEventListener('abort', onOuter, { once: true })
  }
  return {
    signal: controller.signal,
    dispose(): void {
      clearTimeout(timer)
      outer?.removeEventListener('abort', onOuter)
    },
  }
}

/** The assembled montage: raw mp4 bytes plus naming for the room echo. */
export interface ConcatResult {
  /** The concatenated mp4 bytes (faststart-remuxed). */
  bytes: Uint8Array
  /** Suggested file name for the produced bytes. */
  filename: string
  /** MIME type of the produced bytes (always `video/mp4`). */
  mime: string
}

/**
 * Resolve ONE clip reference to a local file ffmpeg can read.
 * @param ref - the clip reference (workspace-relative path, absolute path, or URL).
 * @param resolveLocal - optional seam mapping a workspace-relative artifact to
 * an absolute path (the {@link WorkspaceStore#artifactPath} resolver).
 * @param temps - accumulator for temp files the caller must delete afterwards.
 * @returns an absolute local path, or `null` when the ref is unresolvable.
 */
async function prepareSource(
  ref: string,
  resolveLocal: ((ref: string) => string | null) | undefined,
  temps: string[],
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (ref === '') return null
  if (signal?.aborted === true) return null
  // 1. A workspace artifact resolved through the room store.
  const local = resolveLocal === undefined ? null : resolveLocal(ref)
  if (local !== null && local !== undefined && existsSync(local)) return local
  // 2. Already an absolute/relative path on disk.
  if (existsSync(ref)) return ref
  // 3. A remote signed URL — download it (URL-only providers return no bytes).
  //    Bounded by a timeout AND the run's abort signal so a dead/expiring link
  //    can never stall the final assembly.
  if (/^https?:\/\//i.test(ref)) {
    const linked = linkedSignal(signal, downloadTimeoutMs())
    try {
      const response = await fetch(ref, { signal: linked.signal })
      if (!response.ok) return null
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.byteLength === 0 || buffer.byteLength > downloadCapBytes()) return null
      const temp = join(tmpdir(), `dsh-concat-src-${randomUUID()}.mp4`)
      writeFileSync(temp, buffer)
      temps.push(temp)
      return temp
    } catch {
      return null
    } finally {
      linked.dispose()
    }
  }
  return null
}

/**
 * Assemble an ordered list of clip references into ONE mp4 via ffmpeg.
 * @param refs - the clip references, in montage order (duplicates ignored).
 * @param resolveLocal - optional workspace-artifact → absolute-path resolver.
 * @param filename - the produced file's name (defaults to `montage.mp4`).
 * @param signal - optional run abort signal (cancel/watchdog); bounds every
 * download and ffmpeg call so a cancelled run never leaves work in flight.
 * @returns the assembled bytes, or `undefined` when nothing could be concat'd.
 */
export async function assembleMontage(
  refs: readonly string[],
  resolveLocal?: (ref: string) => string | null,
  filename = 'montage.mp4',
  signal?: AbortSignal,
): Promise<ConcatResult | undefined> {
  // De-duplicate while preserving montage order (a streaming fan-out can replay
  // the same clip more than once into the accumulator).
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const ref of refs) {
    if (typeof ref !== 'string' || ref === '' || seen.has(ref)) continue
    seen.add(ref)
    ordered.push(ref)
  }
  if (ordered.length === 0) return undefined

  const temps: string[] = []
  const stem = join(tmpdir(), `dsh-concat-${randomUUID()}`)
  const listPath = `${stem}.txt`
  const outputPath = `${stem}.mp4`
  try {
    const files: string[] = []
    for (const ref of ordered) {
      const prepared = await prepareSource(ref, resolveLocal, temps, signal)
      if (prepared !== null) files.push(prepared)
    }
    if (files.length === 0) return undefined

    // concat-demuxer list: one `file '<abs>'` line per input, single-quoted so
    // spaces survive; embedded single quotes are escaped for the ffmpeg parser.
    const list = files.map((file): string => `file '${file.replace(/'/g, `'\\''`)}'`).join('\n')
    writeFileSync(listPath, list)

    // Attempt 1: lossless stream-copy (fast; homogeneous clips share codecs).
    let copied = false
    try {
      await execFileAsync(FFMPEG, [
        '-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-c', 'copy', '-movflags', '+faststart', outputPath,
      ], signal === undefined ? undefined : { signal })
      copied = existsSync(outputPath) && readFileSync(outputPath).byteLength > 0
    } catch {
      copied = false
    }

    // Attempt 2: heterogeneous clips (differing codecs/params/containers) — the
    // concat FILTER re-encodes to a common H.264 video-only mp4 so the montage
    // still assembles (AI clips are typically silent; audio is not required).
    if (!copied) {
      rmSync(outputPath, { force: true })
      const inputs: string[] = []
      for (const file of files) inputs.push('-i', file)
      const labels = files.map((_file, index): string => `[${index}:v]`).join('')
      const filter = `${labels}concat=n=${files.length}:v=1:a=0[outv]`
      await execFileAsync(FFMPEG, [
        '-y', '-v', 'error', ...inputs, '-filter_complex', filter,
        '-map', '[outv]', '-c:v', 'libx264', '-preset', 'veryfast',
        '-movflags', '+faststart', outputPath,
      ], signal === undefined ? undefined : { signal })
    }

    if (!existsSync(outputPath)) return undefined
    const bytes = readFileSync(outputPath)
    if (bytes.byteLength === 0) return undefined
    return { bytes, filename, mime: 'video/mp4' }
  } catch {
    return undefined
  } finally {
    rmSync(listPath, { force: true })
    rmSync(outputPath, { force: true })
    for (const temp of temps) rmSync(temp, { force: true })
  }
}
