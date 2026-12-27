/**
 * Phase-5 D15/D8 room notifier — the `customer_service` voice of the executor.
 *
 * Two room-facing messages originate from a graph run:
 *  - **D15 unavailable-model notice:** when a generator whose modality has no
 *    configured model is executed, `customer_service` posts
 *    {@link MODEL_UNAVAILABLE_NOTICE} into the room so the user knows to add a
 *    model in Settings rather than seeing a silent placeholder.
 *  - **D8 artifact echo:** every successfully `executed` output is posted into
 *    the room so the Chat stage shows each step's representation regardless of
 *    which page triggered the run.
 *
 * The notifier is deliberately decoupled from `dsh-matrix-chat`: it depends only
 * on a minimal {@link RoomPoster} (`postText`), which `ctx.matrixChat` satisfies
 * structurally. When no poster is injected or the run carries no room (the Leg B
 * `/prompt` surface is room-agnostic until the client threads `room_id`), every
 * post degrades to a log line — the run still behaves correctly, it just has
 * nowhere to speak. This keeps the isolated verifier (matrix-chat disabled)
 * green while exercising the seam with a fake poster.
 *
 * @module dsh-movie-gateway/movie-executor/room-notifier
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { MODEL_UNAVAILABLE_NOTICE } from './model-catalog.ts'
import { t } from './bot-i18n.ts'
import { txnNarrationBody } from '@dsh-movie/protocol'

const execFileAsync = promisify(execFile)

/** ffmpeg/ffprobe binaries used for the chatroom poster frame + duration. */
const FFMPEG = 'ffmpeg'
const FFPROBE = 'ffprobe'

/** Matrix echo retry policy: warn-only, never fails the generating node. */
const MATRIX_ECHO_ATTEMPTS = 3
const MATRIX_ECHO_BACKOFF_MS = [5_000, 30_000]

/** Full-clip mxc upload cap (foreign-client courtesy); default 40 MB. */
function matrixMediaCapBytes(): number {
  const raw = Number.parseInt(process.env['DSH_MATRIX_MEDIA_MAX_BYTES'] ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : 40 * 1024 * 1024
}

/**
 * Structural payload of the rich workspace-ref video event (mirrors
 * `dsh-matrix-chat`'s VideoRefPost without a cross-plugin type import).
 */
export interface VideoRefEcho {
  /** Room-relative workspace path (`artifacts/<file>`); the playback source. */
  workspace: string
  /** Human-readable fallback body for foreign Matrix clients. */
  body: string
  filename: string
  mime: string
  size: number
  durationSec?: number
  posterBytes?: Uint8Array
  clipBytes?: Uint8Array
}

/** Options for a room text post (mention pills + rich html). */
export interface PostTextOptions {
  /** Matrix user ids to `@`-mention (notify) alongside the message. */
  mentions?: string[]
  /**
   * Extra top-level `m.room.message` content fields (e.g. `{ 'dsh.cmdId': id }`)
   * merged into the event. The slash control plane uses it so a mirrored reply
   * carries its reconciliation key into durable room history; structurally
   * satisfied by `ctx.matrixChat.postText`'s `customContent`.
   */
  customContent?: Record<string, unknown>
}

/** Options for a room media post. */
export interface PostMediaOptions {
  /**
   * Human-facing caption: the event `body` (alt text) clients render under the
   * image/video — e.g. a storyboard frame's shot-plan paragraph. The event's
   * `filename` (and the upload name) stay the real file name, so downloads are
   * unaffected. Absent/blank → the body falls back to the filename.
   */
  caption?: string
}

/** The minimal room-posting seam (`ctx.matrixChat` is structurally compatible). */
export interface RoomPoster {
  /**
   * Post an `m.text` message into a room.
   * @param roomId - the target room.
   * @param body - the message text.
   * @param options - optional mention/html payload.
   * @returns true when the post succeeded.
   */
  postText(roomId: string, body: string, options?: PostTextOptions): Promise<boolean>
  /**
   * Phase 8 P8-M3: upload media bytes and post them as an `m.image`/`m.video`/
   * `m.file` message. Optional — posters without media support keep text-only.
   * @param roomId - the target room.
   * @param bytes - the raw media bytes.
   * @param filename - the file name presented in the room.
   * @param mime - the media MIME type (selects the message type).
   * @returns the uploaded `mxc://` content URI, or `undefined` on failure.
   */
  postMedia?(roomId: string, bytes: Uint8Array, filename: string, mime: string, options?: PostMediaOptions): Promise<string | undefined>
  /**
   * df20: like {@link postMedia} but ALSO returns the posted message's Matrix
   * `event_id`, so the caller can anchor a storyboard frame to the exact room
   * event a later quote will reference. Optional — falls back to `postMedia`.
   * @returns the uploaded `mxc://` uri plus the `event_id` (blank on failure).
   */
  postMediaStamped?(roomId: string, bytes: Uint8Array, filename: string, mime: string, options?: PostMediaOptions): Promise<{ uri: string; eventId: string }>
  /**
   * Rich workspace-ref video event (chatroom "gadget"): poster thumbnail +
   * `dsh.workspace` path, plus a real `mxc` url only when `clipBytes` rides
   * along. Optional — posters without it keep the legacy `postMedia` echo.
   * @returns true when the event was posted.
   */
  postVideoRef?(roomId: string, ref: VideoRefEcho): Promise<boolean>
}

/**
 * Phase 8 P8-M3: persists generated media bytes under the room's workspace
 * directory (`<roomDir>/artifacts/`). `workspaceStore.writeArtifact` satisfies
 * this; absent in the isolated verifier (media then rides Matrix only).
 */
export interface ArtifactWriter {
  /**
   * Write bytes to a room-relative path (zip-slip guarded by the store).
   * @returns true when the file was written.
   */
  writeArtifact(roomId: string, relPath: string, bytes: Uint8Array): boolean
}

/**
 * df20: one echoed frame/clip anchored to its Matrix `event_id`, so a later
 * quote of that media resolves back to its render index. The gateway sink adds
 * the (best-effort) `filmId` and persists it via `WorkspaceStore.recordPostedFrame`.
 */
export interface FrameStampRecord {
  /** The Matrix `event_id` of the posted media message. */
  eventId: string
  /** The 1-based render index of the item within its storyboard/reel. */
  index: number
  /** Whether the item is a storyboard `frame` or a rendered `clip`. */
  kind: 'frame' | 'clip'
  /** The producing node id (informational). */
  nodeId: string
  /** The posted `mxc://` uri (or workspace-relative path) of the media. */
  uri: string
}

/** Sink invoked once per successfully-anchored frame echo (df20). */
export type FrameStampSink = (roomId: string, record: FrameStampRecord) => void

/** Minimal diagnostics sink (matches `ctx.logger`). */
export interface NotifierLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** The artifact kind being echoed (D8), chosen for the room message framing. */
export type EchoKind = 'text' | 'media'

/** The executor's room-facing message seam. */
export interface RoomNotifier {
  /**
   * Post the D15 unavailable-model notice for one generator node.
   * @param roomId - the room to notify (empty → log-only degrade).
   * @param classType - the generator class that was executed.
   * @param modality - the unbacked modality.
   */
  notifyModelUnavailable(roomId: string, classType: string, modality: string): Promise<void>
  /**
   * Echo one executed artifact into the room (D8).
   * @param roomId - the room to post into (empty → log-only degrade).
   * @param classType - the producing node class.
   * @param artifact - the artifact text (or media reference/URL).
   * @param kind - whether the artifact is text or media.
   */
  echoArtifact(roomId: string, classType: string, artifact: string, kind: EchoKind): Promise<void>
  /**
   * Post a HUMAN, localized progress line into the room (Phase-10). Unlike
   * {@link echoArtifact} this carries NO `[classType]` machine framing and NO
   * raw artifact reference — the caller supplies a canonical English `key`
   * (localized through the room's bot locale via the injected `localeOf`) and
   * its positional `{0}`/`{1}` args. Used for the friendly node-progress
   * messages that replace the incomprehensible machine-tag echoes.
   * @param roomId - the room to post into (empty → log-only degrade).
   * @param key - the canonical English source text (the i18n key).
   * @param args - values for the key's positional placeholders.
   */
  echoHuman(roomId: string, key: string, ...args: (string | number)[]): Promise<void>
  /**
   * Phase 8 P8-M3: echo real generated media bytes into the room — upload to
   * Matrix (when the poster supports media) and persist a local copy under the
   * room's `artifacts/` directory (when a writer is injected).
   * @param roomId - the room to post into (empty → no-op).
   * @param classType - the producing node class.
   * @param nodeId - the producing node id (names the local artifact file).
   * @param bytes - the raw media bytes.
   * @param filename - the backend's file name.
   * @param mime - the media MIME type.
   * @param frameIndex - df20: the 1-based render index of this item within its
   * storyboard fanout (omitted for non-fanout echoes). When present AND the
   * media is anchored to a Matrix `event_id`, the `frameStamp` sink records the
   * event_id -> index anchor so a later quote resolves back to this frame.
   * @returns the posted `mxc://` uri and/or room-relative path (plus the Matrix
   * `eventId` when captured), or `undefined` when neither sink was available
   * (the run still succeeds). Video media with a workspace sink returns the
   * path SYNCHRONOUSLY (fail-closed) while the Matrix echo (poster + rich event)
   * proceeds on a background queue.
   * @param frameIndex - 1-based fan-out position (df20 frame anchor stamp).
   * @param caption - optional human caption (the shot-plan paragraph a
   *   storyboard frame illustrates): becomes the Matrix event body so the room
   *   reads prose under the image; the filename stays the download name.
   */
  echoMediaFile(roomId: string, classType: string, nodeId: string, bytes: Uint8Array, filename: string, mime: string, frameIndex?: number, caption?: string): Promise<{ uri?: string | undefined; path?: string | undefined; eventId?: string | undefined } | undefined>
  /**
   * Resolve once every queued background Matrix echo has settled (test and
   * graceful-shutdown seam; playback never waits on this).
   */
  flushMediaEcho(): Promise<void>
  /**
   * Narrate one committed op-script transaction into the room (D9).
   *
   * Posts a SINGLE batched, collapsible system message summarizing every op the
   * transaction applied (e.g. `+ ImageGenerator #7; edge #3→#7`) — never one
   * message per op or per keystroke. The body carries the shared
   * {@link TXN_NARRATION_PREFIX} sentinel so the client timeline renders it as a
   * collapsible system entry. An empty summary posts nothing.
   * @param roomId - the room to narrate into (empty → log-only degrade).
   * @param summary - the one-line op summary produced by the op applier.
   */
  narrateTxn(roomId: string, summary: string): Promise<void>
  /**
   * Post a plain narration line into the room. Unlike {@link narrateTxn} this
   * carries NO system sentinel, so it renders as an
   * ordinary bot message the user reads as progress / result chatter.
   * @param roomId - the room to post into (empty → log-only degrade).
   * @param body - the message text (empty → no-op).
   */
  postText(roomId: string, body: string): Promise<void>
  /**
   * Post the agent's per-turn THINKING trace (the compact one-sentence summary)
   * into the room as a collapsible system entry. The body carries a
   * `dsh.kind:'thinking'` marker (via `customContent`) so the client timeline
   * renders it as a foldable thinking block instead of an ordinary bubble, and
   * each user independently shows/hides it. The verbose chain-of-thought is NOT
   * posted here — it stays server-side (diagnostics log).
   * @param roomId - the room to post into (empty → log-only degrade).
   * @param compact - the one-sentence reasoning summary (empty → no-op).
   */
  postThinking(roomId: string, compact: string): Promise<void>
  /**
   * Post a narration line that `@`-mentions (notifies) one or more members,
   * used for host-only permission requests. The mention is delivered via the
   * Matrix `m.mentions` field (a pill in supporting clients); the plain body is
   * the fallback for clients that render neither. Degrades to {@link postText}
   * semantics when no poster/room is available.
   * @param roomId - the room to post into (empty → log-only degrade).
   * @param body - the message text (empty → no-op).
   * @param mxids - the Matrix user ids to mention (empty → plain post).
   */
  postMention(roomId: string, body: string, mxids: readonly string[]): Promise<void>
}

/**
 * Build the room notifier.
 * @param poster - the room-posting seam (`ctx.matrixChat`), or `undefined` when
 * the chat transport is absent (e.g. the isolated verifier).
 * @param logger - diagnostics sink.
 * @param artifactWriter - optional Phase-8 local artifact persistence seam.
 * @param frameStamp - optional df20 sink: invoked when a fanout frame echo is
 * anchored to a Matrix `event_id`, so the host can persist the event_id -> index
 * map. Absent in the isolated verifier (frames then cannot be quote-anchored).
 * @param localeOf - optional Phase-10 resolver mapping a room to its bot locale
 * (client `Locale` id) so {@link RoomNotifier.echoHuman} and the video-gadget
 * body post localized human lines. Absent → English (the identity catalog).
 * @returns the notifier; every post degrades to a log line without a poster/room.
 */
export function createRoomNotifier(poster: RoomPoster | undefined, logger: NotifierLogger, artifactWriter?: ArtifactWriter, frameStamp?: FrameStampSink, localeOf?: (roomId: string) => string | undefined): RoomNotifier {
  /** Post one body into a room, degrading to a log line when there is nowhere to speak. */
  async function post(roomId: string, body: string, what: string, options?: PostTextOptions): Promise<void> {
    if (poster === undefined || roomId === '') {
      logger.info('[movie-executor] %s skipped (no room/poster): %s', what, body.slice(0, 120))
      return
    }
    try {
      const ok = await poster.postText(roomId, body, options)
      if (!ok) logger.warn('[movie-executor] %s degraded for room %s', what, roomId)
    } catch (error) {
      logger.warn('[movie-executor] %s failed for room %s: %s', what, roomId, error instanceof Error ? error.message : String(error))
    }
  }

  /* --- Background Matrix echo for workspace-backed video (the "gadget") --- */

  /** Sequential queue so echoes post in generation order and never overlap. */
  let mediaEchoQueue: Promise<void> = Promise.resolve()

  /** Queue one warn-only Matrix echo with bounded retries. */
  function enqueueVideoEcho(roomId: string, classType: string, relPath: string, bytes: Uint8Array, filename: string, mime: string, caption?: string): void {
    mediaEchoQueue = mediaEchoQueue
      .then(async () => {
        for (let attempt = 1; attempt <= MATRIX_ECHO_ATTEMPTS; attempt += 1) {
          try {
            await postVideoEcho(roomId, classType, relPath, bytes, filename, mime, caption)
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            if (attempt === MATRIX_ECHO_ATTEMPTS) {
              logger.warn('[movie-executor] matrix video echo gave up after %d attempts for %s in room %s: %s', MATRIX_ECHO_ATTEMPTS, relPath, roomId, detail)
              return
            }
            logger.warn('[movie-executor] matrix video echo attempt %d failed for %s in room %s: %s; retrying', attempt, relPath, roomId, detail)
            await new Promise<void>((resolve) => setTimeout(resolve, MATRIX_ECHO_BACKOFF_MS[attempt - 1] ?? 30_000))
          }
        }
      })
      .catch(() => {
        /* the loop above never throws; belt-and-braces for queue integrity */
      })
  }

  /** One Matrix echo: ffmpeg poster + duration, then the rich room event. */
  async function postVideoEcho(roomId: string, _classType: string, relPath: string, bytes: Uint8Array, filename: string, mime: string, caption?: string): Promise<void> {
    if (poster?.postVideoRef === undefined) {
      // Poster without rich-event support: keep the legacy media message.
      if (poster?.postMedia !== undefined) {
        const uri = await poster.postMedia(roomId, bytes, filename, mime)
        if (uri === undefined) throw new Error('legacy media post returned no uri')
      }
      return
    }
    const { posterBytes, durationSec } = await probePoster(bytes)
    const megabytes = (bytes.byteLength / (1024 * 1024)).toFixed(1)
    // The shot-plan paragraph (when carried) LEADS the body as the clip's title,
    // mirroring the frame caption; the ready/saved line stays as the detail.
    const readyLine = t(localeOf?.(roomId), 'Video ready — {0} ({1} MB), saved in the room.', filename, megabytes)
    const trimmedCaption = (caption ?? '').trim()
    const body = trimmedCaption === '' ? readyLine : `${trimmedCaption}\n${readyLine}`
    const posted = await poster.postVideoRef(roomId, {
      workspace: relPath,
      body,
      filename,
      mime,
      size: bytes.byteLength,
      ...(durationSec === undefined ? {} : { durationSec }),
      ...(posterBytes === undefined ? {} : { posterBytes }),
      ...(bytes.byteLength <= matrixMediaCapBytes() ? { clipBytes: bytes } : {}),
    })
    if (!posted) throw new Error('postVideoRef reported failure')
  }

  /**
   * Remux an mp4 so the `moov` index atom precedes `mdat` (`+faststart`).
   * Bailian/Wan clips ship moov-at-end, which forces the browser to fetch the
   * file tail before the first frame and turns every seek into a
   * non-sequential jump — the intermittent stall spinner even when the file
   * streams from localhost over the gateway Range route. Stream-copy (no
   * re-encode, ~100ms for a 14MB clip); any failure keeps the original bytes.
   */
  async function faststart(bytes: Uint8Array, mime: string): Promise<Uint8Array> {
    if (!mime.startsWith('video/')) return bytes
    const stem = join(tmpdir(), `dsh-faststart-${randomUUID()}`)
    const input = `${stem}.in`
    const output = `${stem}.mp4`
    try {
      writeFileSync(input, bytes)
      await execFileAsync(FFMPEG, ['-y', '-v', 'error', '-i', input, '-c', 'copy', '-movflags', '+faststart', output])
      return existsSync(output) ? readFileSync(output) : bytes
    } catch {
      return bytes
    } finally {
      rmSync(input, { force: true })
      rmSync(output, { force: true })
    }
  }

  /**
   * ffprobe the duration and extract a 640-wide JPEG poster frame from the
   * in-memory clip (spilled to a temp file for ffmpeg). Both are best-effort:
   * a missing ffmpeg or an undecodable clip yields an event without them.
   */
  async function probePoster(bytes: Uint8Array): Promise<{ posterBytes?: Uint8Array | undefined; durationSec?: number | undefined }> {
    const stem = join(tmpdir(), `dsh-echo-${randomUUID()}`)
    const input = `${stem}.in`
    const posterPath = `${stem}.jpg`
    try {
      writeFileSync(input, bytes)
      let durationSec: number | undefined
      try {
        const probed = await execFileAsync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input])
        const value = Number.parseFloat(probed.stdout.trim())
        if (Number.isFinite(value) && value > 0) durationSec = value
      } catch {
        durationSec = undefined
      }
      let posterBytes: Uint8Array | undefined
      for (const seek of ['0.5', '0']) {
        try {
          await execFileAsync(FFMPEG, ['-y', '-v', 'error', '-ss', seek, '-i', input, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', posterPath])
          if (existsSync(posterPath)) {
            posterBytes = readFileSync(posterPath)
            break
          }
        } catch {
          /* try the next seek position */
        }
      }
      return { posterBytes, durationSec }
    } finally {
      rmSync(input, { force: true })
      rmSync(posterPath, { force: true })
    }
  }

  return {
    async notifyModelUnavailable(roomId: string, classType: string, modality: string): Promise<void> {
      await post(roomId, `${MODEL_UNAVAILABLE_NOTICE} (node "${classType}", ${modality})`, 'model-unavailable notice (D15)')
    },
    async echoArtifact(roomId: string, classType: string, artifact: string, kind: EchoKind): Promise<void> {
      if (artifact === '') return
      const body = kind === 'media' ? `[${classType}] ${artifact}` : artifact
      await post(roomId, body, 'artifact echo (D8)')
    },
    async echoHuman(roomId: string, key: string, ...args: (string | number)[]): Promise<void> {
      if (key === '') return
      await post(roomId, t(localeOf?.(roomId), key, ...args), 'human progress echo')
    },
    async echoMediaFile(roomId: string, classType: string, nodeId: string, bytes: Uint8Array, filename: string, mime: string, frameIndex?: number, caption?: string): Promise<{ uri?: string | undefined; path?: string | undefined; eventId?: string | undefined } | undefined> {
      if (roomId === '') return undefined
      const result: { uri?: string | undefined; path?: string | undefined; eventId?: string | undefined } = {}
      // The shot-plan paragraph (when carried) rides as the media event's body
      // (alt text under the image); blank/absent keeps the filename body.
      const trimmedCaption = (caption ?? '').trim()
      const mediaOptions: PostMediaOptions | undefined = trimmedCaption === '' ? undefined : { caption: trimmedCaption }
      // Faststart the clip BEFORE persistence so every consumer (gateway Range
      // route, optional clip mxc) serves a browser-friendly container.
      const stored = await faststart(bytes, mime)
      // Local copy under <roomDir>/artifacts/ (P8-M3): the file name is
      // sanitized and the store guards the room-relative path (zip-slip).
      let relPath: string | undefined
      if (artifactWriter !== undefined) {
        const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_')
        relPath = `artifacts/${nodeId.replace(/[^A-Za-z0-9._-]/g, '_')}-${safeName}`
        try {
          if (artifactWriter.writeArtifact(roomId, relPath, stored)) result.path = relPath
        } catch (error) {
          logger.warn('[movie-executor] artifact write failed for room %s: %s', roomId, error instanceof Error ? error.message : String(error))
          relPath = undefined
        }
      }
      const isVideo = mime.startsWith('video/')
      if (isVideo && result.path !== undefined && relPath !== undefined) {
        // Video with a workspace sink: playback rides the gateway Range route,
        // so the Matrix leg (poster upload + rich event + optional clip mxc)
        // becomes a warn-only background echo — a slow or dead homeserver can
        // no longer delay or fail the generating node.
        enqueueVideoEcho(roomId, classType, relPath, stored, filename, mime, trimmedCaption)
      } else if (poster?.postMediaStamped !== undefined || poster?.postMedia !== undefined) {
        // Non-video media (chat-inline images/audio) and video WITHOUT a
        // workspace sink keep the legacy synchronous Matrix media message.
        // Prefer the stamped seam so a fanout frame can be anchored to its
        // event_id (df20); fall back to plain postMedia when unavailable.
        try {
          if (poster?.postMediaStamped !== undefined) {
            const stamped = await poster.postMediaStamped(roomId, bytes, filename, mime, mediaOptions)
            if (stamped.uri !== '') result.uri = stamped.uri
            if (stamped.eventId !== '') result.eventId = stamped.eventId
          } else if (poster?.postMedia !== undefined) {
            const uri = await poster.postMedia(roomId, bytes, filename, mime, mediaOptions)
            if (uri !== undefined && uri !== '') result.uri = uri
          }
        } catch (error) {
          logger.warn('[movie-executor] media post failed for room %s: %s', roomId, error instanceof Error ? error.message : String(error))
        }
      }
      // df20: anchor an image fanout frame to its event_id so a later quote of
      // that media resolves back to this render index. Clips are NOT anchored
      // here (their Matrix echo is a background queue with no event_id yet).
      if (frameStamp !== undefined && typeof frameIndex === 'number' && frameIndex >= 1 && result.eventId !== undefined && result.eventId !== '') {
        try {
          frameStamp(roomId, { eventId: result.eventId, index: frameIndex, kind: 'frame', nodeId, uri: result.uri ?? '' })
        } catch (error) {
          logger.warn('[movie-executor] frame stamp failed for room %s: %s', roomId, error instanceof Error ? error.message : String(error))
        }
      }
      if (result.uri === undefined && result.path === undefined) {
        logger.info('[movie-executor] media echo skipped (no media sinks) for %s in room %s', classType, roomId)
        return undefined
      }
      logger.info('[movie-executor] media echo (P8-M3) %s in room %s: uri=%s path=%s', classType, roomId, result.uri ?? '-', result.path ?? '-')
      return result
    },
    async flushMediaEcho(): Promise<void> {
      await mediaEchoQueue
    },
    async narrateTxn(roomId: string, summary: string): Promise<void> {
      if (summary === '') return
      await post(roomId, txnNarrationBody(summary), 'txn narration (D9)')
    },
    async postText(roomId: string, body: string): Promise<void> {
      if (body === '') return
      await post(roomId, body, 'plain narration')
    },
    async postThinking(roomId: string, compact: string): Promise<void> {
      if (compact === '') return
      await post(roomId, compact, 'thinking trace', { customContent: { 'dsh.kind': 'thinking' } })
    },
    async postMention(roomId: string, body: string, mxids: readonly string[]): Promise<void> {
      if (body === '') return
      if (mxids.length === 0) {
        await post(roomId, body, 'host-permission request (no mention target)')
        return
      }
      await post(roomId, body, 'host-permission request', { mentions: [...mxids] })
    },
  }
}
