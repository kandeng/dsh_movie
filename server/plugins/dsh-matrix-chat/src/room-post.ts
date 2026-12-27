/**
 * Room poster: sends `m.text` and `m.file` events into a room as the bot, with
 * optional `m.mentions`, HTML rich text, and reply-threading.
 *
 * Ported from the vidsay read-only source `apps/server/src/matrix/roomPost.ts`.
 * Two matrix-js-sdk v42 quirks are preserved deliberately:
 * - `sendEvent` must be `.bind(client)`-ed: internally it relies on `this`
 *   (`addThreadRelationIfNeeded`), so destructuring/assigning loses the receiver
 *   and throws a TypeError at runtime.
 * - v42 types `sendEvent`'s content by `msgtype` strictly, so custom fields
 *   (`m.mentions`, `m.relates_to`) are passed through a loosened signature.
 *
 * @module dsh-matrix-chat/room-post
 */

import * as sdk from 'matrix-js-sdk'
import type { PostFile, PostOptions, VideoRefPost } from './types.ts'

/** The chatroom "gadget" msgtype: a workspace-ref video our client renders rich. */
const VIDEO_REF_MSGTYPE = 'dsh.video'

/** Bound on one best-effort media upload so a hung homeserver/proxy can never block the event. */
const UPLOAD_TIMEOUT_MS = 60_000

/**
 * Race one upload against a wall clock. The losing promise is deliberately
 * left to settle on its own: poster/clip mxc are courtesy payloads for foreign
 * clients, and the rich `dsh.video` event (workspace path) must post even when
 * an upload hangs or the homeserver rejects a large body.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`upload timed out after ${ms}ms`)), ms)
      timer.unref?.()
    }),
  ])
}

/** The imperative poster bound to one bot client. */
export interface RoomPoster {
  /** Send an `m.text` message. */
  sendText(roomId: string, body: string, options?: PostOptions): Promise<void>
  /** Upload bytes and send an `m.file` message. */
  sendFile(roomId: string, bytes: Uint8Array, file: PostFile, options?: PostOptions): Promise<void>
  /**
   * Phase 8 P8-M3: upload media bytes and send the MIME-appropriate message
   * (`m.image` for image/*, `m.video` for video/*, else `m.file`).
   * @returns the uploaded `mxc://` content URI.
   */
  sendMedia(roomId: string, bytes: Uint8Array, file: PostFile, options?: PostOptions): Promise<string>
  /**
   * Like {@link RoomPoster.sendMedia} but ALSO returns the posted event's Matrix
   * `event_id` (df20 per-item frame anchor). `eventId` is '' when the send did
   * not report one.
   */
  sendMediaStamped(roomId: string, bytes: Uint8Array, file: PostFile, options?: PostOptions): Promise<{ uri: string; eventId: string }>
  /**
   * Send the rich workspace-ref video event: poster into
   * `info.thumbnail_url`, optional clip into `url` (`m.video`), and always
   * `dsh.workspace` so our client streams from the gateway Range route.
   */
  sendVideoRef(roomId: string, ref: VideoRefPost, options?: PostOptions): Promise<void>
}

/** Build the optional relation/mention/custom fields shared by text and file posts. */
function relate(options?: PostOptions): Record<string, unknown> {
  return {
    ...(options?.mentions?.length ? { 'm.mentions': { user_ids: options.mentions } } : {}),
    ...(options?.html ? { format: 'org.matrix.custom.html', formatted_body: options.html } : {}),
    ...(options?.replyTo ? { 'm.relates_to': { 'm.in_reply_to': { event_id: options.replyTo } } } : {}),
    ...(options?.customContent ?? {}),
  }
}

/**
 * Create a room poster over a live bot client.
 * @param client - the started matrix-js-sdk client (the bot).
 * @returns the imperative poster.
 */
export function createRoomPoster(client: sdk.MatrixClient): RoomPoster {
  // Must stay bound to the client; see the module note on the v42 `this` quirk.
  const sendRoomMessage = client.sendEvent.bind(client) as unknown as (
    roomId: string, eventType: string, content: Record<string, unknown>,
  ) => Promise<unknown>
  /**
   * Upload + post one media event, returning BOTH the `mxc://` content uri and
   * the posted event's Matrix `event_id` (df20 frame anchor). Shared by
   * `sendMedia` (uri only) and `sendMediaStamped`.
   */
  async function postMediaEvent(roomId: string, bytes: Uint8Array, file: PostFile, options?: PostOptions): Promise<{ uri: string; eventId: string }> {
    const uploaded = await client.uploadContent(bytes, { name: file.filename, type: file.mimetype })
    const msgtype = file.mimetype.startsWith('image/')
      ? sdk.MsgType.Image
      : file.mimetype.startsWith('video/')
        ? sdk.MsgType.Video
        : sdk.MsgType.File
    // The caption (when carried) becomes the event body — the alt text clients
    // render under the media — while `filename` keeps the real download name.
    const caption = (options?.caption ?? '').trim()
    const sent = await sendRoomMessage(roomId, sdk.EventType.RoomMessage, {
      msgtype,
      body: caption === '' ? file.filename : caption,
      filename: file.filename,
      url: uploaded.content_uri,
      info: { mimetype: file.mimetype, size: bytes.byteLength },
      ...relate(options),
    }) as { event_id?: unknown } | undefined
    const eventId = typeof sent?.event_id === 'string' ? sent.event_id : ''
    return { uri: uploaded.content_uri, eventId }
  }
  return {
    async sendText(roomId, body, options) {
      await sendRoomMessage(roomId, sdk.EventType.RoomMessage, {
        msgtype: sdk.MsgType.Text, body, ...relate(options),
      })
    },
    async sendFile(roomId, bytes, file, options) {
      const uploaded = await client.uploadContent(bytes, { name: file.filename, type: file.mimetype })
      await sendRoomMessage(roomId, sdk.EventType.RoomMessage, {
        msgtype: sdk.MsgType.File,
        body: file.filename,
        filename: file.filename,
        url: uploaded.content_uri,
        info: { mimetype: file.mimetype, size: bytes.byteLength },
        ...relate(options),
      })
    },
    async sendMedia(roomId, bytes, file, options) {
      const { uri } = await postMediaEvent(roomId, bytes, file, options)
      return uri
    },
    async sendMediaStamped(roomId, bytes, file, options) {
      return postMediaEvent(roomId, bytes, file, options)
    },
    async sendVideoRef(roomId, ref, options) {
      // Both uploads are best-effort: playback rides the gateway workspace Range
      // route, so a failed/hung poster or clip upload must degrade the event
      // (no thumbnail / no mxc url) instead of aborting it entirely.
      let thumbnailUrl: string | undefined
      if (ref.posterBytes !== undefined) {
        try {
          const poster = await withTimeout(client.uploadContent(ref.posterBytes, { name: `${ref.filename}.jpg`, type: 'image/jpeg' }), UPLOAD_TIMEOUT_MS)
          thumbnailUrl = poster.content_uri
        } catch {
          thumbnailUrl = undefined
        }
      }
      let clipUrl: string | undefined
      if (ref.clipBytes !== undefined) {
        try {
          const clip = await withTimeout(client.uploadContent(ref.clipBytes, { name: ref.filename, type: ref.mime }), UPLOAD_TIMEOUT_MS)
          clipUrl = clip.content_uri
        } catch {
          clipUrl = undefined
        }
      }
      const info: Record<string, unknown> = {
        mimetype: ref.mime,
        size: ref.size,
        ...(ref.durationSec === undefined ? {} : { duration: Math.round(ref.durationSec * 1000) }),
        ...(thumbnailUrl === undefined ? {} : { thumbnail_url: thumbnailUrl }),
      }
      await sendRoomMessage(roomId, sdk.EventType.RoomMessage, {
        msgtype: clipUrl === undefined ? VIDEO_REF_MSGTYPE : sdk.MsgType.Video,
        body: ref.body,
        filename: ref.filename,
        ...(clipUrl === undefined ? {} : { url: clipUrl }),
        info,
        'dsh.workspace': ref.workspace,
        ...relate(options),
      })
    },
  }
}
