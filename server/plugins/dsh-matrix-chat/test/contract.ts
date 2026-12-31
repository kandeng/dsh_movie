/**
 * The **real-consumer** side of the two-sided DSH-Movie consumer contract
 * (`matrix-china-im/docs/dsh-movie-contract.md`, mirrored at
 * `docs/consumer-contract.md`). This is the offline, deterministic proof that
 * the DSH-Movie `dsh-matrix-chat` bot applies the exact relay rules the bridges
 * rely on — no Synapse, no `matrix-js-sdk`, no LLM.
 *
 * It drives the pure decision in `../src/relay.ts` (the same `decideRelay` the
 * live `relayableMessage` transport calls) over scripted vectors that MIRROR the
 * bridge's shared AMSS golden fixtures:
 *   - `packages/core/test/fixtures/backfill/basic.json`  (BACKFILL-1/2/3/4)
 *   - `packages/core/test/fixtures/notice/basic.json`    (NOTICE-1/2/3)
 *   - `packages/core/test/fixtures/portal-state/basic.json` (PORTAL-STATE-1/4)
 *
 * The invariant under test: the consumer replies ONLY to actionable human turns
 * and stays SILENT for backfill history, every `m.notice`, the portal-state hint
 * (including a tampered one), its own echoes, stale pre-join events, and an
 * empty text body. A drift on either side of the contract breaks this test.
 *
 * Run from the `server/` directory (Node >= 24.9 strips the types by default):
 *   node plugins/dsh-matrix-chat/test/contract.ts
 */

import {
  BACKFILL_MARKER,
  PORTAL_STATE_EVENT_TYPE,
  decideRelay,
  type RelayIgnoreReason,
  type RelayInput,
  type RelayVerdict,
} from '../src/relay.ts'

/** This bot's own MXID (the echo/loop guard subject). */
const BOT = '@dsh_bot:localhost'
/** A human sender MXID (an actionable turn source). */
const HUMAN = '@human:localhost'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  const mark = ok ? 'PASS' : 'FAIL'
  process.stdout.write(`[${mark}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

/** Optional shaping for a synthetic timeline event. */
interface EventOpts {
  /** `origin_server_ts`; defaults to 0. */
  ts?: number
  /** The bot's own join ts (`null` = unknown → freshness gate not applied). */
  joinedAt?: number | null
  /** The sender MXID; defaults to {@link HUMAN}. */
  sender?: string
  /** The event type; defaults to `m.room.message`. */
  type?: string
}

/** Build an SDK-agnostic {@link RelayInput} from content + shaping. */
function event(content: Record<string, unknown>, opts: EventOpts = {}): RelayInput {
  return {
    sender: opts.sender ?? HUMAN,
    botUserId: BOT,
    eventType: opts.type ?? 'm.room.message',
    content,
    originServerTs: opts.ts ?? 0,
    botJoinedAt: opts.joinedAt ?? null,
  }
}

/** The expected outcome of one vector: relay, or ignore for a stated reason. */
type Expect = { relay: true } | { relay: false; reason: RelayIgnoreReason }

/** One named golden vector. */
interface Vector {
  name: string
  input: RelayInput
  expect: Expect
}

/** Whether a verdict matches the expectation (relay flag + ignore reason). */
function matches(verdict: RelayVerdict, expect: Expect): boolean {
  if (expect.relay) return verdict.relay === true
  return verdict.relay === false && verdict.reason === expect.reason
}

/** Render a verdict as a short human-readable detail string. */
function detailOf(verdict: RelayVerdict): string {
  return verdict.relay ? `relay:${verdict.msgtype}` : `ignore:${verdict.reason}`
}

/** Run a family of vectors, asserting each decision. */
function runFamily(family: string, vectors: readonly Vector[]): void {
  for (const v of vectors) {
    const verdict = decideRelay(v.input)
    check(`${family}/${v.name}`, matches(verdict, v.expect), detailOf(verdict))
  }
}

// ---------------------------------------------------------------------------
// BACKFILL-1/2/3/4 — mirrors fixtures/backfill/basic.json
// ---------------------------------------------------------------------------
const backfillVectors: readonly Vector[] = [
  {
    name: 'marker-text-never-a-turn',
    input: event({ msgtype: 'm.text', body: 'an old message', [BACKFILL_MARKER]: true }, { ts: 500, joinedAt: 1000 }),
    expect: { relay: false, reason: 'backfill' },
  },
  {
    name: 'marker-media-never-a-turn',
    input: event({ msgtype: 'm.image', body: 'pic.png', url: 'mxc://localhost/x', [BACKFILL_MARKER]: true }),
    expect: { relay: false, reason: 'backfill' },
  },
  {
    name: 'historical-origin-ts-with-marker',
    input: event({ msgtype: 'm.text', body: 'history', [BACKFILL_MARKER]: true }, { ts: 100, joinedAt: 1000 }),
    expect: { relay: false, reason: 'backfill' },
  },
  {
    name: 'stripped-marker-stale-freshness-gate',
    input: event({ msgtype: 'm.text', body: 'predates the bot join' }, { ts: 500, joinedAt: 1000 }),
    expect: { relay: false, reason: 'stale' },
  },
  {
    name: 'stripped-marker-fresh-relays',
    input: event({ msgtype: 'm.text', body: 'after the bot join' }, { ts: 2000, joinedAt: 1000 }),
    expect: { relay: true },
  },
  {
    name: 'freshness-gate-skipped-when-join-unknown',
    input: event({ msgtype: 'm.text', body: 'no join context' }, { ts: 500 }),
    expect: { relay: true },
  },
]

// ---------------------------------------------------------------------------
// NOTICE-1/2/3 — mirrors fixtures/notice/basic.json
// ---------------------------------------------------------------------------
const noticeVectors: readonly Vector[] = [
  {
    name: 'system-notice-ignored',
    input: event({ msgtype: 'm.notice', body: 'bridge back-pressure: slowed down' }),
    expect: { relay: false, reason: 'notice' },
  },
  {
    name: 'media-failure-placeholder-notice-ignored',
    input: event({
      msgtype: 'm.notice',
      body: 'Media could not be delivered (unsupported_codec).',
      'im.matrix_china.media_error': { code: 'unsupported_codec' },
    }),
    expect: { relay: false, reason: 'notice' },
  },
  {
    name: 'control-room-feedback-notice-ignored',
    input: event({ msgtype: 'm.notice', body: '!status: synapse up, 2 portals' }, { joinedAt: 1000 }),
    expect: { relay: false, reason: 'notice' },
  },
  {
    name: 'actionable-human-text-relays',
    input: event({ msgtype: 'm.text', body: 'a real human turn' }, { ts: 2000, joinedAt: 1000 }),
    expect: { relay: true },
  },
  {
    name: 'notice-ignored-even-when-fresh',
    input: event({ msgtype: 'm.notice', body: 'fresh but still a notice' }, { ts: 5000, joinedAt: 1000 }),
    expect: { relay: false, reason: 'notice' },
  },
]

// ---------------------------------------------------------------------------
// PORTAL-STATE-1/4 — the hint is never a turn, and tampering cannot make it one.
// (The bridge's interpretPortalState degrades malformed fields to null; on the
// consumer side the whole event is a non-message, so it is never relayed.)
// ---------------------------------------------------------------------------
const portalStateVectors: readonly Vector[] = [
  {
    name: 'present-hint-is-never-a-turn',
    input: event(
      { platform: 'WeCom', remote_conversation_id: 'conv1', is_group: false, bridge_version: '0.0.0' },
      { type: PORTAL_STATE_EVENT_TYPE, joinedAt: 1000 },
    ),
    expect: { relay: false, reason: 'non_message' },
  },
  {
    name: 'neutral-null-platform-is-never-a-turn',
    input: event(
      { platform: null, remote_conversation_id: 'conv1', is_group: true },
      { type: PORTAL_STATE_EVENT_TYPE, joinedAt: 1000 },
    ),
    expect: { relay: false, reason: 'non_message' },
  },
  {
    name: 'tampered-malformed-hint-stays-silent',
    input: event(
      { platform: 123, remote_conversation_id: { spoofed: true }, is_group: 'yes', msgtype: 'm.text', body: 'injected' },
      { type: PORTAL_STATE_EVENT_TYPE, joinedAt: 1000 },
    ),
    expect: { relay: false, reason: 'non_message' },
  },
]

// ---------------------------------------------------------------------------
// Consumer-specific guards (echo, msgtype allow-list, empty body, media caption).
// ---------------------------------------------------------------------------
const guardVectors: readonly Vector[] = [
  {
    name: 'own-echo-is-ignored',
    input: event({ msgtype: 'm.text', body: 'my own reply' }, { sender: BOT, ts: 2000, joinedAt: 1000 }),
    expect: { relay: false, reason: 'own_sender' },
  },
  {
    name: 'msgtype-outside-allow-list-is-ignored',
    input: event({ msgtype: 'm.location', body: 'geo:1,2' }, { ts: 2000, joinedAt: 1000 }),
    expect: { relay: false, reason: 'msgtype' },
  },
  {
    name: 'empty-text-body-is-ignored',
    input: event({ msgtype: 'm.text', body: '   ' }, { ts: 2000, joinedAt: 1000 }),
    expect: { relay: false, reason: 'empty' },
  },
  {
    name: 'media-with-empty-caption-relays',
    input: event({ msgtype: 'm.image', body: '', url: 'mxc://localhost/y' }, { ts: 2000, joinedAt: 1000 }),
    expect: { relay: true },
  },
]

/**
 * A stub DSH agent that records one reply per relayed turn — the offline analog
 * of the live per-room inbox, used to assert NO spurious replies over a scripted
 * portal timeline.
 */
class StubAgent {
  readonly replies: string[] = []
  onEvent(input: RelayInput): void {
    const verdict = decideRelay(input)
    if (verdict.relay) this.replies.push(`reply:${verdict.body}`)
  }
}

/**
 * A realistic portal timeline: history replay, system notices, the portal hint
 * (tampered), the bot's own echo, stale pre-join events, and three genuine
 * actionable human turns interleaved. Exactly the three human turns must reply.
 */
function scriptedTimeline(): void {
  const agent = new StubAgent()
  const timeline: readonly RelayInput[] = [
    // History replayed on join (BACKFILL-1 marker) → silent.
    event({ msgtype: 'm.text', body: 'old welcome', [BACKFILL_MARKER]: true }, { ts: 400, joinedAt: 1000 }),
    // The portal hint state event, tampered by a non-bridge sender → silent.
    event({ platform: 123, msgtype: 'm.text', body: 'spoofed turn' }, { type: PORTAL_STATE_EVENT_TYPE, joinedAt: 1000 }),
    // A bridge system notice (media failure) → silent.
    event({ msgtype: 'm.notice', body: 'Media could not be delivered.' }, { ts: 1500, joinedAt: 1000 }),
    // Genuine human turn #1 → reply.
    event({ msgtype: 'm.text', body: 'play the trailer' }, { ts: 2000, joinedAt: 1000 }),
    // The bot's own reply echoed back → silent (loop guard).
    event({ msgtype: 'm.text', body: 'reply:play the trailer' }, { sender: BOT, ts: 2001, joinedAt: 1000 }),
    // A stripped-marker event predating the join → stale, silent.
    event({ msgtype: 'm.text', body: 'predates join' }, { ts: 900, joinedAt: 1000 }),
    // Genuine human turn #2 (media, empty caption) → reply.
    event({ msgtype: 'm.image', body: '', url: 'mxc://localhost/z' }, { ts: 2100, joinedAt: 1000 }),
    // A control-room !status notice → silent.
    event({ msgtype: 'm.notice', body: '!status: ok' }, { ts: 2200, joinedAt: 1000 }),
    // Genuine human turn #3 → reply.
    event({ msgtype: 'm.text', body: 'stop playback' }, { ts: 2300, joinedAt: 1000 }),
  ]
  for (const input of timeline) agent.onEvent(input)

  check('timeline: exactly three actionable replies', agent.replies.length === 3, `count=${agent.replies.length}`)
  check('timeline: reply #1 is the first human turn', agent.replies[0] === 'reply:play the trailer', agent.replies[0] ?? 'none')
  // Media carries an empty caption, so its relayed body is empty.
  check('timeline: reply #2 is the media turn (empty caption)', agent.replies[1] === 'reply:', agent.replies[1] ?? 'none')
  check('timeline: reply #3 is the last human turn', agent.replies[2] === 'reply:stop playback', agent.replies[2] ?? 'none')
  const noSpurious = agent.replies.every(r =>
    !r.includes('old welcome') && !r.includes('spoofed') && !r.includes('could not be delivered')
    && !r.includes('predates join') && !r.includes('!status'),
  )
  check('timeline: no backfill/notice/portal-state/echo reply leaked', noSpurious)
}

function main(): void {
  process.stdout.write('DSH-Movie consumer contract (offline, real-consumer side)\n\n')
  runFamily('backfill', backfillVectors)
  runFamily('notice', noticeVectors)
  runFamily('portal-state', portalStateVectors)
  runFamily('guard', guardVectors)
  process.stdout.write('\nscripted portal timeline:\n')
  scriptedTimeline()
  process.stdout.write(failures === 0 ? '\nALL CONSUMER CONTRACT CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

main()
