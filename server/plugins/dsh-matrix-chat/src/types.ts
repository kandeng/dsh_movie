/**
 * Public contract of the `dsh-matrix-chat` plugin: the `ctx.matrixChat` service,
 * the room-message/reply value shapes, and the typed events it emits.
 *
 * The plugin owns a single long-lived matrix-js-sdk bot client (the "transport")
 * that syncs its joined rooms, relays human `m.text` messages into a per-room
 * serialized DSH agent inbox, and posts the agent's reply back into the room.
 * Bot lifecycle (start/stop, reconnect/backoff) is a reversible Cordis effect, so
 * a host reload or Synapse blip never leaks a client or drops the process.
 *
 * @module dsh-matrix-chat/types
 */

import type { MatrixRoomId, MatrixUserId } from 'dsh-matrix-identity/types'

export type { MatrixRoomId, MatrixUserId }

/** A human room message relayed into the agent inbox. */
export interface RoomMessage {
  /** Room the message arrived in. */
  roomId: MatrixRoomId
  /** Sender's Matrix user id. */
  senderId: MatrixUserId
  /** Sender's resolved display name (falls back to the mxid). */
  senderName: string
  /** Trimmed message body (the caption for media, may be empty). */
  body: string
  /** The Matrix event id, used for reply-threading and de-duplication. */
  eventId: string | null
  /**
   * The Matrix `msgtype`. Absent (or `'m.text'`) for plain text; set to
   * `'m.image'`/`'m.video'`/`'m.audio'`/`'m.file'` for relayed media so a
   * consumer can wrap the body in an envelope utterance.
   */
  msgtype?: string
  /** The `mxc://` content uri for a relayed media message (absent for text). */
  mediaUrl?: string
  /**
   * The control-plane reconciliation key carried on a command line the web UI
   * also invoked over `room/command` (content field `dsh.cmdId`). When present
   * and already executed by the gateway, the Matrix ingress skips re-running the
   * slash command so a dual-ingress command produces exactly one reply.
   */
  cmdId?: string
  /**
   * The resolved quote/reply relation (`m.relates_to.m.in_reply_to`): the quoted
   * event's id + its sender's display name + a single-lined body summary, plus
   * the quoted `mxc://` content uri when the quoted event was media. Lets a
   * consumer anchor a message to the exact historic item it references (df20
   * per-frame discussion). Absent when the message carries no relation or the
   * quoted event is not in the bot's local timeline (degrade, never fabricated).
   */
  quote?: { eventId: string; senderName: string; body: string; mxc?: string }
}

/** An agent reply posted back into a room. */
export interface RoomReply {
  /** Room the reply was posted into. */
  roomId: MatrixRoomId
  /** The human message event id this reply responds to, when known. */
  inReplyTo: string | null
  /** The reply body that was posted. */
  body: string
  /** Whether the post succeeded (false when the transport degraded). */
  ok: boolean
}

/** Options for posting into a room. */
export interface PostOptions {
  /** User ids to `m.mentions`; the body should carry the matching `@name` text. */
  mentions?: MatrixUserId[]
  /** Optional HTML rich-text body (`org.matrix.custom.html`). */
  html?: string
  /** Optional event id to reply to (renders as a quote/thread). */
  replyTo?: string
  /**
   * Extra top-level event content fields merged into the `m.room.message`
   * (e.g. `{ 'dsh.cmdId': id }`). Used by the slash control plane so a mirrored
   * bot reply carries its reconciliation key into durable room history.
   */
  customContent?: Record<string, unknown>
  /**
   * Media posts only: the human-facing caption shown under the image/video in
   * chat (the event `body`, i.e. its alt text). The upload name and the event's
   * `filename` field stay `PostFile.filename`, so downloads keep the real file
   * name while the room reads prose (e.g. a storyboard frame's shot-plan line).
   * Absent/blank → the event body falls back to the filename (legacy look).
   */
  caption?: string
}

/** A file to post into a room. */
export interface PostFile {
  /** Filename reported to the media store and the `m.file` event. */
  filename: string
  /** MIME type of the bytes. */
  mimetype: string
}

/** Media bytes downloaded server-side from an `mxc://` content URI. */
export interface MatrixMedia {
  /** The raw media bytes. */
  bytes: Uint8Array
  /** The MIME type reported by the homeserver (empty when unknown). */
  mime: string
}

/**
 * Payload of the rich workspace-ref video event (the chatroom "gadget").
 * Playback rides the gateway Range route over `workspace`; Matrix carries only
 * the poster thumbnail (and, under the size threshold, the clip itself) so
 * foreign clients still see a normal-looking video bubble.
 */
export interface VideoRefPost {
  /** Room-relative workspace path (`artifacts/<file>`); the playback source. */
  workspace: string
  /** Human-readable fallback body (foreign clients render it as plain text). */
  body: string
  /** Clip file name. */
  filename: string
  /** Clip MIME type. */
  mime: string
  /** Clip size in bytes. */
  size: number
  /** Clip duration in seconds (ffprobe); omitted when unknown. */
  durationSec?: number
  /** JPEG poster-frame bytes, uploaded into `info.thumbnail_url`. */
  posterBytes?: Uint8Array
  /** Full clip bytes; uploaded (real `m.video`) when the caller's size cap allows. */
  clipBytes?: Uint8Array
}

/** Live transport status, for a settings/status surface. */
export interface MatrixChatStatus {
  /** Whether the bot client is started and syncing. */
  running: boolean
  /** The bot's Matrix user id, or null when unconfigured. */
  botUserId: MatrixUserId | null
  /** Current matrix-js-sdk sync state name, or null when not syncing. */
  syncState: string | null
  /** Number of rooms with a live agent inbox. */
  rooms: number
  /** Number of Matrix rooms the bot client has actually joined. */
  joinedRooms: number
}

/**
 * Matrix chat transport (Cordis service key `ctx.matrixChat`).
 *
 * The bot client lifecycle is owned by the plugin as a reversible effect; these
 * methods are the imperative surface other plugins (and later the `@Remote`
 * gateway) use to post into rooms and inspect the transport.
 */
export interface MatrixChat {
  /** Current transport status. */
  status(): MatrixChatStatus
  /** Idempotently ensure the bot has joined a room. */
  ensureJoined(roomId: MatrixRoomId): Promise<boolean>
  /**
   * Synchronously report whether the bot has ALREADY joined a room (membership
   * `join`), per the last sync. The slash control plane uses this to decide
   * whether to post a reply now or queue it for the join-time mirror flush.
   */
  isJoined(roomId: MatrixRoomId): boolean
  /** Post an `m.text` message into a room as the bot. */
  postText(roomId: MatrixRoomId, body: string, options?: PostOptions): Promise<boolean>
  /** Upload bytes and post an `m.file` message into a room as the bot. */
  postFile(roomId: MatrixRoomId, bytes: Uint8Array, file: PostFile, options?: PostOptions): Promise<boolean>
  /**
   * Phase 8 P8-M3: upload media bytes and post them with the MIME-appropriate
   * message type (`m.image` / `m.video` / `m.file`).
   * @returns the uploaded `mxc://` content URI, or `undefined` when the
   * transport is absent or the post failed.
   */
  postMedia(roomId: MatrixRoomId, bytes: Uint8Array, filename: string, mime: string, options?: PostOptions): Promise<string | undefined>
  /**
   * Like {@link MatrixChat.postMedia} but ALSO returns the posted event's Matrix
   * `event_id`, so the movie executor can stamp a per-item anchor (df20 frame
   * discussion: a quoted frame image resolves back to its storyboard index).
   * Degrades to `{ uri: '', eventId: '' }` when the transport is absent or the
   * post failed (never throws).
   */
  postMediaStamped(roomId: MatrixRoomId, bytes: Uint8Array, filename: string, mime: string, options?: PostOptions): Promise<{ uri: string; eventId: string }>
  /**
   * Download `mxc://` media bytes server-side through the bot's authenticated
   * media endpoint. Synapse 1.157 disables the legacy unauthenticated
   * `/_matrix/media` route, so a reference the browser can only hand over as an
   * `mxc://` content URI (a canvas image upload / chat pick) is resolved here
   * with the bot's Bearer token. This is how the movie executor's generation
   * legs fetch reference images the DashScope/ComfyUI hosts can never reach.
   * @returns the bytes + mime, or `undefined` when the transport is absent, the
   * URI is malformed, or the download failed (degrade, never throw).
   */
  downloadMedia(mxc: string): Promise<MatrixMedia | undefined>
  /**
   * Post the rich workspace-ref video event (chatroom "gadget"): one
   * `m.room.message` carrying `dsh.workspace`, an `info.thumbnail_url` poster
   * and — when `ref.clipBytes` is present — a real `mxc` url (`m.video`);
   * without clip bytes the msgtype is `dsh.video` and our own client renders
   * the gadget while foreign clients show the fallback body.
   * @returns true when the event was posted.
   */
  postVideoRef(roomId: MatrixRoomId, ref: VideoRefPost, options?: PostOptions): Promise<boolean>
  /**
   * M4 supply-admin: send a direct `m.text` message to a user as the bot.
   * Reuses the existing DM room from the bot's `m.direct` account data when
   * one is present, else creates a fresh `is_direct` room with the invitee and
   * records it best-effort. OPTIONAL so existing implementers (verifier stubs,
   * the gateway's RoomPoster bridge) keep compiling untouched.
   * @returns true when the message was sent; false when the transport is
   * absent or the create/send failed (degrade, never throw).
   */
  dmText?(userId: MatrixUserId, body: string): Promise<boolean>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Matrix chat transport; see {@link MatrixChat}. */
    matrixChat: MatrixChat
  }

  interface Events {
    /**
     * A human `m.text` room message was relayed into the agent inbox. Emitted
     * before the agent runs, so observers can log/annotate inbound traffic.
     * @param message - the relayed human message.
     * @mode emit
     */
    'matrix/room-message'(message: RoomMessage): void

    /**
     * An agent reply was posted back into a room (or the post degraded).
     * @param reply - the reply and its post outcome.
     * @mode emit
     */
    'matrix/room-reply'(reply: RoomReply): void

    /**
     * The bot transport changed running state (started, stopped, or reconnected).
     * @param status - the transport status snapshot at the transition.
     * @mode emit
     */
    'matrix/bot-state'(status: MatrixChatStatus): void

    /**
     * The bot just joined a room (membership transitioned to `join`). Emitted so
     * the gateway can flush any slash replies mirrored/queued while the room was
     * still pre-join. A join-time catch-up scan replays pre-join human messages
     * for non-web ingresses.
     * @param payload - the room that was joined.
     * @mode emit
     */
    'matrix/room-joined'(payload: { roomId: MatrixRoomId }): void
  }
}
