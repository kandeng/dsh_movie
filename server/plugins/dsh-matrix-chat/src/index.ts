/**
 * `dsh-matrix-chat`: a long-lived matrix-js-sdk bot transport exposed as the
 * Cordis service `ctx.matrixChat`. It logs the bot in with a token brokered by
 * `ctx.matrixIdentity`, syncs its joined rooms, relays human `m.text` messages
 * into a per-room serialized DSH agent inbox, and posts the agent's reply back
 * into the room (optionally mentioning the sender and threading to their
 * message).
 *
 * Lifecycle is a reversible Cordis effect: activation starts the client,
 * disposal stops it and disposes the inbox, so a host reload or Synapse blip
 * never leaks a client. A light supervisor restarts the sync loop with bounded
 * backoff if the client stops unexpectedly. Every network path degrades rather
 * than throws — a Synapse outage logs and idles, it never crashes the host.
 *
 * @module dsh-matrix-chat
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as sdk from 'matrix-js-sdk'
// Type-only import loads the ctx.matrixIdentity service-key + event merges.
import type {} from 'dsh-matrix-identity/types'
import { AgentInbox } from './agent-inbox.ts'
import { decideRelay } from './relay.ts'
import { createRoomPoster, type RoomPoster } from './room-post.ts'
import { createSdkLogger } from './sdk-logger.ts'
import type {
  MatrixChat, MatrixChatStatus, MatrixMedia, MatrixRoomId, MatrixUserId, PostFile, PostOptions, RoomMessage, RoomReply, VideoRefPost,
} from './types.ts'

export type {
  MatrixChat, MatrixChatStatus, MatrixMedia, PostFile, PostOptions, RoomMessage, RoomReply, VideoRefPost,
} from './types.ts'

/** Stable Loader identity. */
export const name = 'matrix-chat'

/** The identity service brokers the bot token; the agent runtime drives replies. */
export const inject = ['matrixIdentity', 'agents', 'agentDefaultModel', 'sessions']

/** Plugin configuration. */
export interface Config {
  /** The bot's fully qualified Matrix user id, e.g. `@dsh_bot:localhost`. */
  botUserId: string
  /** Rooms the bot joins at boot (idempotent). */
  autoJoinRooms: string[]
  /** Timeline events pulled on the initial sync. */
  initialSyncLimit: number
  /** Whether inbound human messages drive the DSH agent inbox (else events only). */
  agentEnabled: boolean
  /** Whether replies `m.mention` and thread to the requesting sender. */
  replyWithMentions: boolean
  /** Cap on reconnect backoff, in milliseconds. */
  maxReconnectDelayMs: number
}

/** Schemastery validation + defaults for {@link Config}. */
export const Config: z<Config> = z.object({
  botUserId: z.string().default(''),
  autoJoinRooms: z.array(z.string()).default([]),
  initialSyncLimit: z.number().min(1).default(30),
  agentEnabled: z.boolean().default(true),
  replyWithMentions: z.boolean().default(true),
  maxReconnectDelayMs: z.number().min(0).default(30_000),
})

/** How far back a catch-up scan may look for missed human messages, in ms. */
const CATCH_UP_WINDOW_MS = 10 * 60_000

/** Cap on messages relayed by a single catch-up scan, to bound replay storms. */
const CATCH_UP_MAX_MESSAGES = 20

/**
 * Watermark state file (mirrors the market plugin's `<server>/.dsh/<feature>`
 * convention). Persisting the last relayed message ts lets a fresh process
 * recover human messages that arrived while the previous process was down.
 */
const catchUpStateFile = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '.dsh', 'matrix-chat', 'catchup.json')

/** Extract the bare localpart from a fully qualified `@local:server` id. */
function localpartOf(userId: MatrixUserId): string {
  const withoutAt = userId.startsWith('@') ? userId.slice(1) : userId
  const colon = withoutAt.indexOf(':')
  return colon < 0 ? withoutAt : withoutAt.slice(0, colon)
}

/**
 * Activate the chat transport: provide `ctx.matrixChat`, then start the bot as a
 * reversible effect with a bounded reconnect supervisor.
 * @param ctx - host context with `matrixIdentity` and the agent runtime.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  let client: sdk.MatrixClient | null = null
  let poster: RoomPoster | null = null
  let syncState: string | null = null
  let running = false
  let prepared = false
  let disposed = false
  let reconnectAttempts = 0
  let reconnectTimer: NodeJS.Timeout | null = null
  /** Event ids already relayed (live or catch-up) so a message is handled once. */
  const processedEventIds = new Set<string>()
  /** Watermark: human messages at/after this ts are catch-up candidates. */
  let catchUpFromTs = 0
  /** ts of the newest relayed human message, persisted across restarts. */
  let lastProcessedTs = 0

  const inbox = new AgentInbox({
    agents: ctx.agents,
    agentDefaultModel: ctx.agentDefaultModel,
    sessions: ctx.sessions,
    ...ctx.get('subagents') === undefined ? {} : { subagents: ctx.get('subagents') },
    cwd: process.cwd(),
    logger: ctx.logger,
  })

  const status = (): MatrixChatStatus => ({
    running,
    botUserId: config.botUserId === '' ? null : config.botUserId,
    syncState,
    rooms: inbox.roomCount,
    joinedRooms: client === null
      ? 0
      : client.getRooms().filter((room) => room.getMyMembership() === 'join').length,
  })

  /** Handle one inbound human text message: relay, run the agent, post the reply. */
  async function handleMessage(message: RoomMessage): Promise<void> {
    ctx.emit('matrix/room-message', message)
    if (!config.agentEnabled) return
    // Media is relayed for the director's envelope routing but never fed to the
    // text inbox agent (it has no media perception); skip the agent turn.
    if (message.msgtype !== undefined && message.msgtype !== 'm.text') return
    let replyText: string
    try {
      replyText = await inbox.run(message.roomId, message.body)
    } catch (error) {
      ctx.logger.warn('[matrix-chat] agent turn failed in %s: %s', message.roomId, String(error))
      return
    }
    if (replyText.trim() === '' || poster === null) return
    const options: PostOptions = {
      ...(message.eventId !== null ? { replyTo: message.eventId } : {}),
      ...(config.replyWithMentions ? { mentions: [message.senderId] } : {}),
    }
    const ok = await service.postText(message.roomId, replyText, options)
    const reply: RoomReply = { roomId: message.roomId, inReplyTo: message.eventId, body: replyText, ok }
    ctx.emit('matrix/room-reply', reply)
  }

  /**
   * Map a timeline event to a relayable human message, or null when the event is
   * not an inbound human message (the bot's own posts, non-message events).
   * Plain `m.text` is relayed as before; `m.image`/`m.video`/`m.audio`/`m.file`
   * are relayed with their `msgtype` + `mxc` url so a consumer (the movie
   * director) can route on a media envelope. A media caption may be empty.
   */
  function relayableMessage(instance: sdk.MatrixClient, event: sdk.MatrixEvent): RoomMessage | null {
    const roomId = event.getRoomId()
    if (roomId === null || roomId === undefined) return null
    const content = event.getContent<{ msgtype?: string; body?: string; url?: string; 'dsh.cmdId'?: string; 'im.matrix_china.backfill'?: unknown; 'm.relates_to'?: { 'm.in_reply_to'?: { event_id?: string } } }>() ?? {}
    // BACKFILL-4 freshness-gate context: when this bot itself joined the room
    // (null when unknown → the gate is not applied). Degrade-safe on any miss.
    const joinedEvent = instance.getRoom(roomId)?.getMember(config.botUserId)?.events?.member
    const botJoinedAt = joinedEvent?.getTs() ?? null
    // The pure consumer decision (echo guard + BACKFILL-*/NOTICE-*/msgtype/empty/
    // stale). Extracted into `relay.ts` so the offline contract-test drives the
    // exact same logic the live transport applies (two-sided consumer contract).
    const verdict = decideRelay({
      sender: event.getSender() ?? null,
      botUserId: config.botUserId,
      eventType: event.getType(),
      content: content as Record<string, unknown>,
      originServerTs: event.getTs(),
      botJoinedAt,
    })
    if (!verdict.relay) return null
    const { isMedia, msgtype, body } = verdict
    const senderId = event.getSender() ?? ''
    const senderName = instance.getRoom(roomId)?.getMember(senderId)?.name ?? senderId
    const message: RoomMessage = { roomId, senderId, senderName, body, eventId: event.getId() ?? null }
    if (isMedia) {
      message.msgtype = msgtype
      if (typeof content.url === 'string' && content.url !== '') message.mediaUrl = content.url
    }
    // Control-plane reconciliation key: the web UI stamps `dsh.cmdId` on a slash
    // line it also invoked over `room/command`, so the gateway can skip
    // re-executing an already-run command that arrives here over Matrix.
    if (typeof content['dsh.cmdId'] === 'string' && content['dsh.cmdId'] !== '') {
      message.cmdId = content['dsh.cmdId']
    }
    // df20 quote anchor: resolve an `m.relates_to.m.in_reply_to` relation to the
    // quoted event (sender + single-lined body + its `mxc` when media) so a
    // consumer can bind this message to the exact historic item it references.
    // Degrade-safe: an absent relation, an unknown event id, or a non-message
    // quoted event simply leaves `quote` unset (never fabricated).
    const quotedEventId = content['m.relates_to']?.['m.in_reply_to']?.event_id
    if (typeof quotedEventId === 'string' && quotedEventId !== '') {
      const room = instance.getRoom(roomId)
      const quoted = room?.findEventById(quotedEventId)
      if (quoted !== undefined && quoted.getType() === 'm.room.message') {
        const quotedContent = quoted.getContent<{ body?: string; url?: string }>() ?? {}
        const quotedSender = quoted.getSender() ?? ''
        const quote: { eventId: string; senderName: string; body: string; mxc?: string } = {
          eventId: quotedEventId,
          senderName: room?.getMember(quotedSender)?.name ?? quotedSender,
          body: (quotedContent.body ?? '').replace(/\s+/g, ' ').trim(),
        }
        if (typeof quotedContent.url === 'string' && quotedContent.url !== '') quote.mxc = quotedContent.url
        message.quote = quote
      }
    }
    return message
  }

  /** Read the persisted relay watermark; 0 when absent (first boot). */
  async function readCatchUpWatermark(): Promise<number> {
    try {
      const raw = await readFile(catchUpStateFile, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      const ts = typeof parsed === 'object' && parsed !== null
        ? (parsed as { lastProcessedTs?: unknown }).lastProcessedTs
        : undefined
      return typeof ts === 'number' && Number.isFinite(ts) ? ts : 0
    } catch {
      return 0
    }
  }

  /** Advance and persist the relay watermark so restarts resume after it. */
  function noteProcessed(ts: number): void {
    if (ts <= lastProcessedTs) return
    lastProcessedTs = ts
    void mkdir(dirname(catchUpStateFile), { recursive: true })
      .then(() => writeFile(catchUpStateFile, JSON.stringify({ lastProcessedTs: ts }), 'utf8'))
      .catch((error: unknown) => {
        ctx.logger.warn('[matrix-chat] catch-up watermark persist failed: %s', String(error))
      })
  }

  /**
   * Relay human messages that landed while the bot was offline or reconnecting.
   * Such messages arrive inside the next initial sync's timeline, which the
   * live listener (correctly) treats as history and drops; without this scan a
   * message sent during a boot/reconnect window would be lost forever. The
   * scan is bounded by {@link CATCH_UP_WINDOW_MS} and {@link CATCH_UP_MAX_MESSAGES}.
   */
  async function relayMissedMessages(instance: sdk.MatrixClient): Promise<void> {
    const fromTs = Math.max(catchUpFromTs, Date.now() - CATCH_UP_WINDOW_MS)
    const missed: Array<{ ts: number; message: RoomMessage }> = []
    for (const room of instance.getRooms()) {
      if (room.getMyMembership() !== 'join') continue
      for (const event of room.getLiveTimeline().getEvents()) {
        const ts = event.getTs()
        if (ts < fromTs) continue
        const message = relayableMessage(instance, event)
        if (message === null || message.eventId === null) continue
        if (processedEventIds.has(message.eventId)) continue
        processedEventIds.add(message.eventId)
        noteProcessed(ts)
        missed.push({ ts, message })
      }
    }
    if (missed.length === 0) return
    missed.sort((a, b) => a.ts - b.ts)
    const batch = missed.slice(0, CATCH_UP_MAX_MESSAGES)
    // console.log (not ctx.logger.info): the host log surface shows these lines,
    // matching the [movie-gateway] boot lines operators watch.
    console.log('[matrix-chat] catch-up: relaying %d missed message(s)', batch.length)
    for (const { message } of batch) {
      await handleMessage(message).catch((error: unknown) => {
        ctx.logger.warn('[matrix-chat] catch-up relay failed in %s: %s', message.roomId, String(error))
      })
    }
  }

  const service: MatrixChat = {
    status,
    async ensureJoined(roomId: MatrixRoomId): Promise<boolean> {
      if (client === null) return false
      try {
        await client.joinRoom(roomId)
        return true
      } catch (error) {
        ctx.logger.warn('[matrix-chat] joinRoom %s failed: %s', roomId, String(error))
        return false
      }
    },
    isJoined(roomId: MatrixRoomId): boolean {
      if (client === null) return false
      return client.getRoom(roomId)?.getMyMembership() === 'join'
    },
    async postText(roomId: MatrixRoomId, body: string, options?: PostOptions): Promise<boolean> {
      if (poster === null) return false
      try {
        await poster.sendText(roomId, body, options)
        return true
      } catch (error) {
        ctx.logger.warn('[matrix-chat] postText %s failed: %s', roomId, String(error))
        return false
      }
    },
    async dmText(userId: MatrixUserId, body: string): Promise<boolean> {
      if (client === null || poster === null) return false
      const own = client
      try {
        // Reuse an existing DM room from the bot's `m.direct` account data…
        // (cast: the SDK's AccountDataEvents map has no `m.direct` key.)
        const getAccountData = own.getAccountData.bind(own) as (type: string) => { getContent(): unknown } | undefined
        const setAccountData = own.setAccountData.bind(own) as (type: string, content: unknown) => Promise<unknown>
        const direct = getAccountData('m.direct')?.getContent() as Record<string, string[] | undefined> | undefined
        let roomId = direct?.[userId]?.find((id): boolean => own.getRoom(id)?.getMyMembership() === 'join')
        // …else create a fresh direct room and record it best-effort.
        if (roomId === undefined) {
          // `.bind`: the v42 client throws when its methods are detached (`this`
          // quirk), same guard as the identity plugin's createRoom call.
          const created = await own.createRoom.bind(own)({
            is_direct: true,
            invite: [userId],
            preset: sdk.Preset.TrustedPrivateChat,
          }) as { room_id: string }
          roomId = created.room_id
          const next = { ...(direct ?? {}), [userId]: [...(direct?.[userId] ?? []), roomId] }
          await setAccountData('m.direct', next).catch((error: unknown): void => {
            ctx.logger.warn('[matrix-chat] m.direct update failed: %s', String(error))
          })
        }
        await poster.sendText(roomId, body)
        return true
      } catch (error) {
        ctx.logger.warn('[matrix-chat] dmText %s failed: %s', userId, String(error))
        return false
      }
    },
    async postFile(roomId: MatrixRoomId, bytes: Uint8Array, file: PostFile, options?: PostOptions): Promise<boolean> {
      if (poster === null) return false
      try {
        await poster.sendFile(roomId, bytes, file, options)
        return true
      } catch (error) {
        ctx.logger.warn('[matrix-chat] postFile %s failed: %s', roomId, String(error))
        return false
      }
    },
    async postMedia(roomId: MatrixRoomId, bytes: Uint8Array, filename: string, mime: string, options?: PostOptions): Promise<string | undefined> {
      if (poster === null) return undefined
      try {
        return await poster.sendMedia(roomId, bytes, { filename, mimetype: mime }, options)
      } catch (error) {
        ctx.logger.warn('[matrix-chat] postMedia %s failed: %s', roomId, String(error))
        return undefined
      }
    },
    async postMediaStamped(roomId: MatrixRoomId, bytes: Uint8Array, filename: string, mime: string, options?: PostOptions): Promise<{ uri: string; eventId: string }> {
      if (poster === null) return { uri: '', eventId: '' }
      try {
        return await poster.sendMediaStamped(roomId, bytes, { filename, mimetype: mime }, options)
      } catch (error) {
        ctx.logger.warn('[matrix-chat] postMediaStamped %s failed: %s', roomId, String(error))
        return { uri: '', eventId: '' }
      }
    },
    async downloadMedia(mxc: string): Promise<MatrixMedia | undefined> {
      // Synapse 1.157 authenticated media — the legacy unauthenticated
      // /_matrix/media route is disabled, so download via the client endpoint
      // with the bot's Bearer token. Degrades to undefined on any failure so a
      // generation leg falls back honestly instead of crashing the run.
      if (typeof mxc !== 'string' || !mxc.startsWith('mxc://')) return undefined
      const body = mxc.slice('mxc://'.length)
      const slash = body.indexOf('/')
      if (slash <= 0) return undefined
      const serverName = body.slice(0, slash)
      const mediaId = body.slice(slash + 1)
      if (serverName === '' || mediaId === '') return undefined
      const token = await botToken()
      if (token === null) {
        ctx.logger.warn('[matrix-chat] downloadMedia %s skipped: no bot token', mxc)
        return undefined
      }
      const url = `${homeserverUrlOf(ctx)}/_matrix/client/v1/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`
      try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
        if (!response.ok) {
          ctx.logger.warn('[matrix-chat] downloadMedia %s -> HTTP %s', mxc, String(response.status))
          return undefined
        }
        const mime = (response.headers.get('content-type') ?? '').split(';')[0]!.trim()
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (bytes.byteLength === 0) return undefined
        return { bytes, mime }
      } catch (error) {
        ctx.logger.warn('[matrix-chat] downloadMedia %s failed: %s', mxc, String(error))
        return undefined
      }
    },
    async postVideoRef(roomId: MatrixRoomId, ref: VideoRefPost, options?: PostOptions): Promise<boolean> {
      if (poster === null) return false
      try {
        await poster.sendVideoRef(roomId, ref, options)
        return true
      } catch (error) {
        ctx.logger.warn('[matrix-chat] postVideoRef %s failed: %s', roomId, String(error))
        return false
      }
    },
  }

  /** Broker (provisioning first if needed) the bot's client token. */
  async function botToken(): Promise<string | null> {
    const botUserId = config.botUserId
    if (botUserId === '') return null
    let creds = await ctx.matrixIdentity.brokerToken(botUserId)
    if (creds === null) {
      // The bot account may not exist yet in a fresh deployment: provision it
      // idempotently, then broker again.
      await ctx.matrixIdentity.provisionUser(localpartOf(botUserId), { displayName: 'DSH Bot' })
      creds = await ctx.matrixIdentity.brokerToken(botUserId)
    }
    return creds?.accessToken ?? null
  }

  /** Attach the timeline + sync listeners to a freshly created client. */
  function attachListeners(instance: sdk.MatrixClient): void {
    instance.on(sdk.RoomEvent.Timeline, (event, _room, toStartOfTimeline) => {
      // History replayed by an initial sync is handled (windowed) by
      // relayMissedMessages; the live path only takes events after PREPARED.
      if (!prepared || toStartOfTimeline) return
      const message = relayableMessage(instance, event)
      if (message === null || message.eventId === null) return
      if (processedEventIds.has(message.eventId)) return
      processedEventIds.add(message.eventId)
      noteProcessed(event.getTs())
      void handleMessage(message).catch((error: unknown) => {
        ctx.logger.warn('[matrix-chat] handleMessage failed: %s', String(error))
      })
    })

    instance.on(sdk.ClientEvent.Sync, (state: sdk.SyncState) => {
      syncState = state
      if (state === sdk.SyncState.Prepared) {
        prepared = true
        reconnectAttempts = 0
        // Pick up human messages that arrived while we were offline/reconnecting.
        void relayMissedMessages(instance).catch((error: unknown) => {
          ctx.logger.warn('[matrix-chat] catch-up scan failed: %s', String(error))
        })
      }
      if (state === sdk.SyncState.Error) {
        ctx.logger.warn('[matrix-chat] sync error; the sdk will retry')
      }
      ctx.emit('matrix/bot-state', status())
      // An unexpected stop (not disposal) triggers a supervised restart.
      if (state === sdk.SyncState.Stopped && !disposed) scheduleReconnect()
    })

    // Auto-accept invites: a human who creates a room and invites the bot pulls
    // it in without a host round-trip, which is how "bot joins provisioned
    // rooms" works for user-created rooms. Degrades (logs) rather than throws.
    // On the join transition itself we (a) signal `matrix/room-joined` so the
    // gateway can flush slash replies mirrored while the room was pre-join, and
    // (b) run the bounded+deduped catch-up scan so pre-join human messages from
    // NON-web ingresses (Element, a probe user) are replayed instead of dropped.
    instance.on(sdk.RoomEvent.MyMembership, (room, membership) => {
      if (disposed) return
      if (membership === 'join') {
        ctx.emit('matrix/room-joined', { roomId: room.roomId })
        void relayMissedMessages(instance).catch((error: unknown) => {
          ctx.logger.warn('[matrix-chat] join-time catch-up %s failed: %s', room.roomId, String(error))
        })
        return
      }
      if (membership !== 'invite') return
      void instance.joinRoom(room.roomId).catch((error: unknown) => {
        ctx.logger.warn('[matrix-chat] auto-accept invite %s failed: %s', room.roomId, String(error))
      })
    })
  }

  /** Start (or restart) the bot client; degrades to idle when unconfigured. */
  async function start(): Promise<void> {
    if (disposed || running) return
    // Watermark: human messages after the last relayed one (persisted across
    // restarts) are catch-up candidates. A first boot has no watermark, so it
    // looks back one bounded window instead of replaying unbounded history.
    const watermark = await readCatchUpWatermark()
    catchUpFromTs = watermark > 0 ? watermark + 1 : Date.now() - CATCH_UP_WINDOW_MS
    if (config.botUserId === '') {
      ctx.logger.warn('[matrix-chat] no botUserId configured; transport idle')
      return
    }
    const token = await botToken()
    if (token === null) {
      ctx.logger.warn('[matrix-chat] could not broker a token for %s; scheduling retry', config.botUserId)
      scheduleReconnect()
      return
    }
    const endpoint = await ctx.matrixIdentity.whoami(token)
    const deviceId = endpoint?.deviceId ?? null
    const instance = sdk.createClient({
      baseUrl: homeserverUrlOf(ctx),
      accessToken: token,
      userId: endpoint?.userId ?? config.botUserId,
      // Filtered sink: the SDK's unconditional MSC4143 RTC-transports probe 404s
      // on Synapse and would otherwise dump an error+stack on every boot.
      logger: createSdkLogger((...msg: unknown[]): void => ctx.logger.debug('[matrix-chat] %s', msg.join(' '))),
      ...(deviceId === null ? {} : { deviceId }),
    })
    client = instance
    poster = createRoomPoster(instance)
    attachListeners(instance)
    try {
      await instance.startClient({ initialSyncLimit: config.initialSyncLimit })
      running = true
      ctx.emit('matrix/bot-state', status())
      ctx.logger.info('[matrix-chat] bot started as %s', config.botUserId)
      for (const roomId of config.autoJoinRooms) {
        await service.ensureJoined(roomId)
      }
      // Accept any invites already pending from the initial sync (the live
      // MyMembership listener only catches invites that arrive after boot).
      for (const room of instance.getRooms()) {
        if (room.getMyMembership() === 'invite') await service.ensureJoined(room.roomId)
      }
    } catch (error) {
      ctx.logger.warn('[matrix-chat] startClient failed: %s', String(error))
      running = false
      scheduleReconnect()
    }
  }

  /** Schedule a bounded-backoff reconnect unless disposed. */
  function scheduleReconnect(): void {
    if (disposed || reconnectTimer !== null) return
    reconnectAttempts += 1
    const delay = Math.min(config.maxReconnectDelayMs, 1000 * 2 ** Math.min(reconnectAttempts, 5))
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (disposed) return
      teardownClient()
      void start()
    }, delay)
  }

  /** Stop and drop the current client without scheduling a reconnect. */
  function teardownClient(): void {
    prepared = false
    running = false
    if (client !== null) {
      try {
        client.stopClient()
      } catch (error) {
        ctx.logger.warn('[matrix-chat] stopClient failed: %s', String(error))
      }
      client.removeAllListeners()
    }
    client = null
    poster = null
  }

  ctx.provide('matrixChat', service)

  // Reversible lifecycle: start on activation, fully tear down on disposal.
  ctx.effect(() => {
    void ctx.get('loader')?.await().then(() => start()).catch((error: unknown) => {
      ctx.logger.warn('[matrix-chat] boot failed: %s', String(error))
    })
    return async () => {
      disposed = true
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      teardownClient()
      inbox.dispose()
    }
  })
}

/**
 * Resolve the homeserver base URL from the sibling identity plugin's config.
 * The identity row owns the endpoint coordinates; the chat row reads the same
 * value so the two never drift. Falls back to the local dev default.
 * @param ctx - host context.
 * @returns the homeserver base URL.
 */
function homeserverUrlOf(ctx: Context): string {
  const url = process.env.SYNAPSE_BASE_URL
  if (url !== undefined && url !== '') return url
  void ctx
  return 'http://127.0.0.1:8008'
}
