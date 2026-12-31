# DSH-Movie consumer contract (mirrored, normative)

> **Status: finalized at M7.** This is the **consumer-side mirror** of the
> normative contract authored in the bridge repo at
> `matrix-china-im/docs/dsh-movie-contract.md` (DESIGN.md Part J nuance 4 /
> G.6 #6). A contract that binds the consumer must live where its implementers
> see it. Both copies are proven against the **same golden vectors**
> (`matrix-china-im/packages/core/test/fixtures/{backfill,notice,portal-state}`,
> AMSS `BACKFILL-*` / `NOTICE-*` / `PORTAL-STATE-*`): the bridge side by a stub
> responder, this side by `test/contract.ts`.

## The invariant (DESIGN.md Part J, D6)

From DSH-Movie's perspective there is **only Matrix**. The `dsh-matrix-chat` bot
connects to the local Synapse, is auto-invited to portal rooms, reads the
canonical event graph, and replies into rooms. It contains **zero**
WeChat/WeCom/DingTalk code and **never branches on platform**. Adding, removing,
or upgrading a bridge never touches DSH-Movie.

## Where the rules live in this plugin

The relay decision is a single pure function,
[`decideRelay`](../src/relay.ts) in `src/relay.ts` — deliberately free of
`matrix-js-sdk` / Cordis imports so the offline contract-test drives the exact
logic the live transport applies. `src/index.ts`'s `relayableMessage` extracts
the SDK event fields (including the bot's own join ts for the freshness gate) and
delegates to it, returning `null` for any non-relayed verdict.

## The four consumer obligations

### 1. Ignore all `m.notice` — never an actionable turn (`NOTICE-*`)

Every bridge-generated system/placeholder message uses `msgtype: "m.notice"`
(**NOTICE-1**): media-error placeholders, back-pressure / rate-limit notices, and
control-room `!status` feedback. The consumer **MUST** ignore all `m.notice`
events and never treat them as user input (**NOTICE-2**). Together NOTICE-1/2
prevent bot↔bot and bridge↔bridge feedback loops (**NOTICE-3**).

### 2. Backfill is delivered-but-never-a-turn (`BACKFILL-*`)

Historical messages replayed into a portal carry the content marker
**`"im.matrix_china.backfill": true`** (**BACKFILL-1**) and use historical
`origin_server_ts` (**BACKFILL-3**). The consumer **MUST** treat them as
history/context only — readable, but **never** an actionable turn: do not
re-trigger a workflow or generate a reply (**BACKFILL-2**).

**Freshness-gate fallback (**BACKFILL-4**):** if the marker is absent or
stripped, the consumer **MUST** still ignore any event whose `origin_server_ts`
predates the bot's own join into the room:

```ts
const joinedAt = instance
  .getRoom(roomId)
  ?.getMember(config.botUserId)
  ?.events?.member?.getTs() // the m.room.member event's origin_server_ts
if (joinedAt !== undefined && event.getTs() < joinedAt) return null // stale
```

`decideRelay` implements this as the `stale` verdict (applied only when
`botJoinedAt` is known — degrade-safe when the join time cannot be resolved).

> The default-off `backfill_on_create` **producer** (the bridge emit path that
> would stamp historical events) is **deferred**; the marker, the consumer-side
> decision, and the fixtures exist now, so a future producer is drop-in.

### 3. Auto-accept invitations from a bridge AS bot (Part J "Does")

The bridge AS bot (e.g. `@matrix-china-wechat:localhost`) invites DSH-Movie's
Matrix user to new portal rooms. An invite only sets `invite` membership state,
so the consumer **MUST auto-accept invitations from a bridge AS bot** and join.
Without auto-join, the **G.1 step-4a** re-invite cannot restore continuity after
an accidental leave: on every inbound for an existing portal the owning bridge
diffs the desired roster (`auto_invite_users`) against current members and
re-invites the DSH-Movie bot **without cap** until it rejoins (human operators
with a bounded backoff; a **banned** member is never re-invited).

### 4. Portal-state is a hint, not routing truth (`PORTAL-STATE-*`)

The `im.matrix_china.portal` state event (`state_key: ""`, one per room) is a
**best-effort hint**, **NOT** routing truth (**PORTAL-STATE-1**). The consumer:

- **MAY** opportunistically read the `platform` field, but under
  `neutral_room_names` it is `null` (**PORTAL-STATE-2**, opacity mode);
- **MUST** define default behaviour for when the event is **absent or `null`**
  (**PORTAL-STATE-3**) — mirroring works identically without any platform field,
  so DSH-Movie never *needs* to branch;
- **MUST** treat tampering/superseding by a non-bridge sender as degrade-safe
  (**PORTAL-STATE-4**): malformed fields fall back to `null`.

Because the whole event is a non-`m.room.message`, `decideRelay` returns
`non_message` for it unconditionally — a tampered hint (even one carrying a
spoofed `msgtype`/`body`) can never become an actionable turn.

## The reference decision (normative order)

Identical to the bridge's `decideRelay`
(`matrix-china-im/packages/core/src/consumer-semantics.ts`). The order is
normative:

1. own sender → **ignore** (echo/loop guard);
2. `type !== "m.room.message"` → **ignore** (never a turn; includes portal-state);
3. `im.matrix_china.backfill === true` → **ignore_backfill** (BACKFILL-1/2);
4. `msgtype === "m.notice"` → **ignore_notice** (NOTICE-2/3);
5. `msgtype` not in `{m.text, m.image, m.video, m.audio, m.file}` → **ignore_msgtype**;
6. `botJoinedAt` set **and** `origin_server_ts < botJoinedAt` → **ignore_stale** (BACKFILL-4);
7. `m.text` with an empty/whitespace body → **ignore_empty** (media may carry an empty caption);
8. otherwise → **relay** (an actionable turn).

## Proof harness (G.6 #6, two-sided)

| Side | Where | What it proves |
| --- | --- | --- |
| Consumer (real) | `test/contract.ts` (this plugin) | The **real** consumer applies the rules to the mirrored vectors — no spurious agent replies for backfill / `m.notice` / tampered portal-state / echo / stale. |
| Bridge (stub responder) | `matrix-china-im/packages/core/test/dsh-movie-contract.test.ts` | A stub consumer obeying this contract replies only to actionable turns over the shared fixtures. |
| End-to-end mirror | `matrix-china-im/packages/core/test/e2e-mirror.test.ts` | The full bridge mirrors both directions offline. |

Run the consumer side offline from `server/`:

```sh
node plugins/dsh-matrix-chat/test/contract.ts   # or: npm run test:matrix-chat-contract
```

---

_DSH-Movie runs no IM logic; the bridges run no AI/workflow/video logic. Keep this
mirror in sync with `matrix-china-im/docs/dsh-movie-contract.md`; a drift on either
side fails the respective contract-test (Part J nuance 4)._
