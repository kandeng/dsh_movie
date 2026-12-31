/**
 * The pure consumer relay decision for `dsh-matrix-chat` (the DSH-Movie side of
 * the two-sided consumer contract, `matrix-china-im/docs/dsh-movie-contract.md`).
 *
 * A China-IM bridge portal emits an ordinary Matrix event stream. Most events are
 * actionable human turns the agent should answer, but some MUST be ignored:
 *  - the bot's own posts (echo/loop guard);
 *  - non-`m.room.message` events (state, the `im.matrix_china.portal` hint, ...);
 *  - **`im.matrix_china.backfill: true`** history — delivered-but-never-a-turn
 *    (AMSS BACKFILL-1/2);
 *  - **`m.notice`** — every bridge system/placeholder message (media-error,
 *    back-pressure, control-room feedback); never actionable, and ignoring it
 *    prevents bot↔bot / bridge↔bridge loops (AMSS NOTICE-1/2/3);
 *  - a msgtype outside the relayable set;
 *  - a **stale** event predating the bot's own join — the BACKFILL-4 freshness
 *    gate, the fallback for when the backfill marker was stripped;
 *  - an `m.text` with an empty body (media may carry an empty caption).
 *
 * This module is deliberately free of `matrix-js-sdk` / Cordis imports so the
 * exact decision the live `relayableMessage` applies can be driven offline by the
 * consumer contract-test (`test/contract.ts`) over scripted vectors that mirror
 * the bridge's shared AMSS fixtures. The normative order matches the bridge's
 * reference `decideRelay` in `matrix-china-im/packages/core/src/consumer-semantics.ts`.
 *
 * @module dsh-matrix-chat/relay
 */

/** BACKFILL-1: the content marker a bridge stamps on a historical event. */
export const BACKFILL_MARKER = 'im.matrix_china.backfill'

/** PORTAL-STATE-1: the best-effort portal hint state event type (never a turn). */
export const PORTAL_STATE_EVENT_TYPE = 'im.matrix_china.portal'

/** The msgtypes a consumer relays (`m.notice` is excluded — NOTICE-2). */
export const RELAYABLE_MSGTYPES: readonly string[] = ['m.text', 'm.image', 'm.video', 'm.audio', 'm.file']

/** Why an event was NOT relayed (the shared consumer decision vocabulary). */
export type RelayIgnoreReason =
  | 'own_sender'
  | 'non_message'
  | 'backfill'
  | 'notice'
  | 'msgtype'
  | 'stale'
  | 'empty'

/** The outcome of the relay decision for one timeline event. */
export type RelayVerdict =
  | { relay: false; reason: RelayIgnoreReason }
  | { relay: true; msgtype: string; isMedia: boolean; body: string }

/** The already-extracted event fields the decision needs (SDK-agnostic). */
export interface RelayInput {
  /** The event sender's MXID (`null` when the SDK could not resolve one). */
  sender: string | null
  /** This bot's own MXID (the echo/loop guard). */
  botUserId: string
  /** The event type (`m.room.message`, `im.matrix_china.portal`, ...). */
  eventType: string
  /** The event content (msgtype, body, the BACKFILL-1 marker, ...). */
  content: Record<string, unknown>
  /** The event's `origin_server_ts` (BACKFILL-3/4 freshness gate). */
  originServerTs: number
  /**
   * The `origin_server_ts` of the bot's own join into the room, or `null` when
   * unknown. When known, an event predating it is stale (BACKFILL-4).
   */
  botJoinedAt: number | null
}

/**
 * Decide whether one timeline event is an actionable human turn. Pure and total:
 * no I/O, no clock — the caller supplies the extracted fields, so the same
 * vectors run in the live transport and the offline contract-test. The order is
 * normative and mirrors the bridge's reference `decideRelay`:
 *  1. own sender → ignore (echo guard);
 *  2. non-`m.room.message` → ignore (includes the portal-state hint);
 *  3. BACKFILL-1/2 marker → ignore (delivered-but-never-a-turn);
 *  4. NOTICE-2 `m.notice` → ignore (loop prevention);
 *  5. msgtype outside {@link RELAYABLE_MSGTYPES} → ignore;
 *  6. BACKFILL-4 freshness gate → ignore when predating the bot's join;
 *  7. empty `m.text` body → ignore (media may carry an empty caption);
 *  8. otherwise → relay.
 * @param input - the extracted event fields.
 * @returns the relay verdict.
 */
export function decideRelay(input: RelayInput): RelayVerdict {
  if (input.sender === input.botUserId) return { relay: false, reason: 'own_sender' }
  if (input.eventType !== 'm.room.message') return { relay: false, reason: 'non_message' }

  const content = input.content
  // BACKFILL-1/2: a bridge-stamped historical event is never an actionable turn.
  if (content[BACKFILL_MARKER] === true) return { relay: false, reason: 'backfill' }

  const msgtype = typeof content.msgtype === 'string' ? content.msgtype : undefined
  // NOTICE-2: ignore every m.notice (loop prevention, NOTICE-3).
  if (msgtype === 'm.notice') return { relay: false, reason: 'notice' }
  const isMedia = msgtype === 'm.image' || msgtype === 'm.video' || msgtype === 'm.audio' || msgtype === 'm.file'
  if (msgtype === undefined || !RELAYABLE_MSGTYPES.includes(msgtype)) return { relay: false, reason: 'msgtype' }

  // BACKFILL-4 freshness gate (only when the bot-join time is known): drop an
  // event predating the join — the stripped-marker fallback for history replay.
  if (input.botJoinedAt !== null && input.originServerTs < input.botJoinedAt) return { relay: false, reason: 'stale' }

  const body = typeof content.body === 'string' ? content.body.trim() : ''
  // A text turn needs a non-empty body; media is relayed even with no caption.
  if (msgtype === 'm.text' && body === '') return { relay: false, reason: 'empty' }

  return { relay: true, msgtype, isMedia, body }
}
