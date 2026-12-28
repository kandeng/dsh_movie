# Phase 12 Proposal: Matrix IM Bridge — WeChat-family & DingTalk ↔ Synapse portal rooms

- Status: PROPOSED (draft, 2026-08-09). Not implemented. This document evaluates and then
  **corrects** the two external proposals (Gemini original → Doubao revision) for a "Custom
  Matrix Application Service bridge for WeChat & DingTalk", and re-specifies the work so it is
  buildable against the code that actually exists on this machine. The single most important
  correction: the extractable IM transport is **not** in upstream `github.com/openclaw/openclaw`
  — it is in the **`openclaw-china` ("Moltbot")** tree at `/home/robot/openclaw-china-main`
  (MIT-licensed `extensions/dingtalk`, `extensions/wecom`, `extensions/wechat-mp`).
- Depends on: `phase1-dsh-matrix-feasibility.md` (Synapse + appservice/bot model),
  `phase9-conversation-controller.md` (DSH-Movie consumes a room event stream; the persona is a
  phone chat user — WeChat/DingTalk-style), `phase10-unified-movie-agent-hsm.md`, and the shipped
  Matrix plugins [dsh-matrix-chat](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-chat/src/index.ts)
  + [dsh-matrix-identity](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-identity/src/types.ts).
- Scope: a NEW standalone pnpm-workspace package `server/plugins/dsh-im-bridge/` that runs as its
  **own process** (a Synapse Application Service), plus a deployment unit and docs. It mirrors
  WeChat-family/DingTalk conversations bidirectionally into Synapse "portal rooms". DSH-Movie
  (`dsh-movie-gateway` + `dsh-matrix-chat`) consumes those portal rooms as an ordinary Matrix
  client — the bridge runs no AI/workflow/video logic.
- Explicitly NOT in scope: any change to `dsh-movie-gateway` planning/execution; the OpenClaw
  Gateway / agent / LLM-routing layers (discarded); committing/pushing (gated — awaiting explicit
  approval). **Personal-WeChat (个人微信) is now a REAL, buildable opt-in lane** (updated
  2026-08-09 after inspecting `openclaw-wechat-native`, see Part A.2 / B.5 / H) — but it stays
  gated OFF by default behind `allow_personal_wechat` because it requires running a third-party
  Docker daemon (`agent-wechat`) and carries a WeChat-ToS/account-ban risk.

---

## Part A. Evaluation of the Gemini → Doubao proposals

### A.1 Verdict
The Doubao revision is a large improvement and its **bridge engineering is sound and idiomatic**
(`matrix-appservice-bridge`, ghost users, portal rooms, dedup, `m.relates_to` replies, feature
flags, control room). It is adoptable **as the bridge core**. However it still carries the one
fatal factual error from the Gemini original — *where the IM transport comes from* — and it
conflates three different "WeChat" surfaces into one.

### A.2 Evidence gathered on this machine (2026-08-09)
- **Upstream OpenClaw (`/home/robot/openclaw-main`, now removed; `github.com/openclaw/openclaw`)**:
  channels are Telegram/Discord/WhatsApp/Slack/Feishu/QQBot/Matrix/etc. WeChat is an **external**
  Tencent plugin `@tencent-weixin/openclaw-weixin` (docs: "the WeChat code does not live in the
  OpenClaw core repo", **DM-only**, group "not advertised"); DingTalk is only a **third-party
  community** plugin `@largezhou/ddingtalk`. → Nothing to "extract" upstream.
- **`openclaw-china` ("Moltbot") at `/home/robot/openclaw-china-main` (v2026.3.9-1)**: real,
  **MIT-licensed** in-repo transport for the China IM platforms —
  [extensions/dingtalk](file:///home/robot/openclaw-china-main/extensions/dingtalk),
  [extensions/wecom](file:///home/robot/openclaw-china-main/extensions/wecom),
  [extensions/wechat-mp](file:///home/robot/openclaw-china-main/extensions/wechat-mp), plus `feishu`,
  `qqbot`. Each extension has `src/` transport + a `vitest` suite.
- **DingTalk transport** wraps the official **`dingtalk-stream`** SDK (`DWClient`) in
  [client.ts](file:///home/robot/openclaw-china-main/extensions/dingtalk/src/client.ts) (AppKey/Secret,
  token cache, keep-alive/auto-reconnect) + `bot-stream-handler.ts` / `bot-gateway.ts` /
  `bot-inbound.ts` / `outbound.ts` / `send.ts` / `media.ts` / `card.ts`. **Stream mode =
  outbound-connected**, no public inbound webhook required (ideal behind NAT/loopback).
- **WeCom transport** = `ws-gateway.ts` / `ws-protocol.ts` / `ws-media.ts` / `ws-reply-context.ts`
  / `crypto.ts` (signing/encryption) / `bot.ts` / `outbound-reply.ts` / `monitor.ts` — also
  outbound-connected (WS), official Enterprise-WeChat API.
- **Coupling is a thin, isolatable shell**: `channel.ts` (Moltbot `ChannelPlugin`),
  `runtime.ts` (`setXRuntime` injection), `onboarding.ts`, `index.ts`, `openclaw.plugin.json`,
  and deps on `@openclaw-china/shared` + `packages/channels`. The protocol/transport sits
  *below* this shell.
- **License**: every extension `package.json` declares `"license": "MIT"` → extraction is
  permitted with attribution (keep copyright headers + ship a NOTICE).
- **NEW (2026-08-09) — personal WeChat DOES have an MIT in-repo channel plugin**:
  [openclaw-wechat-native](file:///home/robot/openclaw-wechat-native) (`github.com/alexdeg92/openclaw-wechat-native`,
  MIT, v0.1.0, HEAD `5b604f5`) is an OpenClaw channel for **personal WeChat (个人微信) on Linux** —
  the surface previously reported as absent from in-tree OpenClaw. It supports **private + group**
  chats (group fires only on @-mention or quote-reply of the bot), inbound/outbound media (images,
  files, voice notes/SILK, stickers→frame-grid), image+caption coalescing, owner access commands,
  and a restart-safe custody journal.
  - **Crucial architecture**: the WeChat *protocol* is **NOT** in this repo. It lives in a
    **separate daemon `agent-wechat`** (`github.com/thisnick/agent-wechat`, by @thisnick) that runs
    **natively on Linux x86-64 in Docker**, logs into WeChat as a **linked Linux device** (scan a QR
    once — the legitimate multi-device protocol, no Wine/VM/emulator/cloud relay), and exposes a
    small **HTTP + SSE API on `127.0.0.1` loopback only** (Bearer token). `agent-wechat` is a
    **separate project with its own terms — NOT redistributed** here; the plugin "only talks to its
    documented HTTP API". Its license/terms must be verified independently before production use.
  - **Transport split inside the repo** (verified by import scan):
    - OpenClaw-COUPLED (import `openclaw/plugin-sdk/*`) → **DISCARD/REPLACE**: `plugin.ts`,
      `host.ts`, `host-media.ts`, plus one dynamic import in `contacts.mjs`.
    - OpenClaw-FREE, dependency-free (node builtins + local imports only) → **KEEP behind
      `RemoteAdapter`**: `daemon.mjs` (loopback HTTP/SSE client: `/v1/accounts/{id}/events/stream`,
      `/sends`, `/messages/{id}`, `/media`, `/uploads`, `/contacts`, `/groups`, `/jobs`,
      `/consumers/.../ack`), `core.mjs` (custody `Journal` + `Adapter` = replay-safe dedup +
      idempotent send), `policy.mjs`, `inbound-media.mjs`, `outbound-media.mjs`, `decode-media.mjs`,
      `coalesce.mjs`, `pacing.mjs`, `authority.mjs`, `access.mjs`, `access-command.mjs`,
      `quote-mention.mjs`, `directory.mjs`, `sticker-grid.mjs`, `settle.mjs`, `multipart.mjs`.
  - This is an even **cleaner extraction than DingTalk/WeCom**: the transport is already isolated
    behind a loopback HTTP API, and the client (`daemon.mjs`/`core.mjs`) has **zero** OpenClaw
    imports. We discard the plugin shell and keep the daemon client + custody journal.

### A.3 What to keep from Doubao (unchanged)
3-layer separation (adapters ↔ mapping ↔ appservice); portal room = single source of truth;
typed `InboundMessage`/`OutboundMessage`/`MediaAttachment`; SQLite persistence with unique
constraints; two-layer dedup (adapter echo + bridge replay); `m.relates_to` reply threading;
media re-upload (remote URLs expire); feature flags; Matrix control room; acceptance criteria.

### A.4 What must be modified (the delta this plan applies)
1. **Source repo**: adapters are extracted from **`openclaw-china`**, not `openclaw/openclaw`.
2. **Disambiguate "WeChat"** → the platform union becomes
   `dingtalk | wecom | wechat_mp | wechat_personal`. Production adapters = **DingTalk + WeCom**.
   `wechat_mp` (公众号) is an optional broadcast/CS surface. `wechat_personal` is now a **real,
   buildable opt-in lane** (via `openclaw-wechat-native` + the `agent-wechat` daemon, Part B.5) —
   no longer "DM-only closed pkg" — but still gated OFF by default for ToS/ban risk (Part H).
3. **Transport is Stream/WS**, so the `fastify` webhook receiver is **optional** (only for a
   platform that needs inbound HTTP); DingTalk Stream + WeCom WS dial *out*.
4. **Add** per-conversation FIFO ordering; idempotent portal creation (transaction + unique key);
   secrets in `.env` (never in SQLite); MIT attribution on extracted files.
5. **Ground** the DSH-Movie integration + placement (Part I) and the verifier strategy (Part J)
   in this repo's conventions.

---

## Part B. Corrected adapter-sourcing strategy (the pivotal change)

Extract per platform: **KEEP** the transport (protocol client, connection/monitor, inbound
normalizer, outbound sender, media, crypto, types, config, tests); **STRIP/REPLACE** the Moltbot
channel-plugin shell with a thin `RemoteAdapter` (Part D).

### B.1 DingTalk — keep vs strip
| KEEP (transport, MIT) | STRIP / REPLACE (Moltbot coupling) |
|---|---|
| `client.ts` (DWClient over `dingtalk-stream`), `bot.ts`, `bot-gateway.ts`, `bot-stream-handler.ts`, `bot-inbound.ts`, `bot-handler.ts`, `inbound-context*.ts`, `outbound.ts`, `send.ts`, `media.ts`, `card.ts`, `monitor.ts`, `types.ts`, `config.ts` (re-wired to bridge config), `logger.ts` + their `*.test.ts` | `channel.ts` (ChannelPlugin), `runtime.ts` (`setDingtalkRuntime`), `onboarding.ts`, `index.ts`, `openclaw.plugin.json`, deps on `@openclaw-china/shared` + `packages/channels` |

### B.2 WeCom — keep vs strip
| KEEP (transport, MIT) | STRIP / REPLACE (Moltbot coupling) |
|---|---|
| `ws-gateway.ts`, `ws-protocol.ts`, `ws-media.ts`, `ws-reply-context.ts`, `crypto.ts`, `bot.ts`, `outbound-reply.ts`, `monitor.ts`, `status.ts`, `types.ts`, `config.ts`, `test-sdk-mock.ts` + tests | `channel.ts`, `runtime.ts`, `mcp-config.ts` (Moltbot MCP tools), `onboarding.ts`, `index.ts`, `openclaw.plugin.json`, `@openclaw-china/shared` |

### B.3 Runtime dependency to retain
`dingtalk-stream` (official DingTalk Stream SDK) stays — this is precisely the "don't rewrite the
protocol" win. WeCom's WS + `crypto.ts` are self-contained (no exotic native dep). Confirm both
extensions' `package.json` dependency sets during extraction and vendor only what the KEEP files
import.

### B.4 Getting "latest"
`/home/robot/openclaw-china-main` is a local snapshot (no git remote configured). For planning and
extraction the local MIT source is sufficient and authoritative. If a newer upstream is wanted,
locate it from the extension README/`package.json` (`@openclaw-china/*`) before extraction; do
**not** clone `openclaw/openclaw` for these channels — it does not contain them.

### B.5 Personal WeChat (个人微信) — keep vs strip vs run (NEW, opt-in lane)
Source: [openclaw-wechat-native](file:///home/robot/openclaw-wechat-native) (MIT) **+** the separate
`agent-wechat` daemon (`github.com/thisnick/agent-wechat`, own terms — verify before prod). Unlike
DingTalk/WeCom (in-process protocol SDKs), personal WeChat is a **two-process** design: the daemon
owns the WeChat protocol; our adapter is only its loopback HTTP/SSE client.

| KEEP (transport client, MIT, OpenClaw-free) | STRIP / REPLACE (OpenClaw coupling) | RUN (external, separate terms) |
|---|---|---|
| `daemon.mjs` (loopback HTTP/SSE client), `core.mjs` (custody `Journal` + `Adapter`: replay-safe dedup + idempotent send), `policy.mjs`, `inbound-media.mjs`, `outbound-media.mjs`, `decode-media.mjs`, `coalesce.mjs`, `pacing.mjs`, `authority.mjs`, `access.mjs`, `access-command.mjs`, `quote-mention.mjs`, `directory.mjs`, `sticker-grid.mjs`, `settle.mjs`, `multipart.mjs` | `plugin.ts` (ChannelPlugin shell), `host.ts` (`admitContext`/ingress), `host-media.ts`, the `openclaw/plugin-sdk/outbound-media` dynamic import in `contacts.mjs`, `openclaw.plugin.json` | `agent-wechat` daemon in **Docker**, loopback-only (`127.0.0.1:<port>`, never `0.0.0.0`), Bearer token; QR login once as a linked Linux device |

Adapter wiring: implement `RemoteAdapter(platform="wechat_personal")` by (1) consuming
`daemonClient(...).events(accountId, cursor)` SSE → `decode(...)`/`decodeInbound(...)` → normalize
to `InboundMessage`; (2) outbound `send()` → `core.Adapter.send` → `client.postSend` (text) /
`outbound-media.mjs` (image/video/SILK voice); (3) reuse `core.Journal` for the custody/dedup
semantics (it already gives crash-safe, replay-free delivery — stronger than the SQLite-only dedup
in Part F, so keep it and mirror its cursor into `adapter_session`). Constraints: Linux x86-64 +
Docker required; one bot account per daemon; unofficial protocol (can break on any WeChat change);
daemon voice-note bug `agent-wechat#277` needs `VoiceFormat=4`/`CancelFlag=0`; the plugin's
`openclaw>=2026.9.8` / Node `>=24.16` peer deps are **irrelevant to us** (we discard the shell and
keep only the dependency-free `.mjs` client).

---

## Part C. Architecture & formal message flow

Three layers, one process:

```
[ WeCom WS / DingTalk Stream ]  →  adapters/ (RemoteAdapter, MIT-extracted transport)
                                     │  InboundMessage / OutboundMessage (typed, zod-validated)
                                     ▼
                                  mapping/ (SQLite: portals, ghosts, events, dedup, outbox)
                                     │  per-conversation FIFO queue (ordering + backpressure)
                                     ▼
                                  matrix/ (matrix-appservice-bridge: intents, ghosts, media)
                                     │  portal rooms on LOCAL Synapse (loopback :8008)
                                     ▼
                              DSH-Movie (dsh-matrix-chat bot) — separate client, consumes portals
```

### C.1 Remote → Synapse (inbound)
1. Adapter connection (DingTalk Stream / WeCom WS) receives a validated event; signature/crypto
   verified inside the adapter (`crypto.ts` for WeCom; SDK handles DingTalk).
2. Normalize to `InboundMessage` (zod-validated).
3. **Dedup**: reject if `(platform, remoteMessageId)` already seen (`dedup` table + in-mem LRU).
4. **Portal resolve-or-create (idempotent)**: transactional upsert on
   `portal_rooms(platform, remote_conversation_id)` UNIQUE — first writer creates the room
   (`intent.createRoom` with fixed name/topic/power-levels/history_visibility), inserts the row,
   invites `autoInviteUsers` (incl. the DSH-Movie bot); concurrent racers re-read the winner. No
   double portals.
5. **Ghost resolve-or-create**: `ghost_users(platform, remote_user_id)` UNIQUE → provision
   `@<prefix>_<remote_user_id>:<domain>`, sync display name/avatar.
6. **Reply/quote**: if `replyToRemoteMessageId`, look up its Matrix event id, build `m.relates_to`
   (`m.in_reply_to`). Gated by `enable_replies`.
7. **Media**: download promptly (remote URLs expire), validate size/type against
   `media_max_size_bytes` + platform caps, transcode if needed, `intent.uploadContent` → MXC.
8. **Emit** the Matrix event (text/image/video/audio/file) into the portal.
9. **Persist** `event_mapping(platform, remote_message_id ↔ matrix_event_id, direction=inbound)`.

### C.2 Synapse → Remote (outbound)
1. Appservice transaction arrives (`bridge.run()` `onEvent`).
2. **Filter**: keep only `m.room.message`; **skip** the bridge's own ghost users AND the AS bot
   sender (echo loop guard); skip non-bridged rooms. **Do forward** DSH-Movie bot + human Matrix
   senders (that is the point — agent/operator replies reach the IM user).
3. Resolve `matrix_room_id → (platform, remote_conversation_id)`; drop if unknown.
4. Resolve sender display name; apply `sender_prefix` formatting (e.g. `[Alice]: …`) if enabled.
5. **Reply/quote**: reverse-map `m.relates_to` → remote message id → native quote (gated).
6. **Media**: download MXC, convert to the remote-compatible format, respect remote size/format.
7. Enqueue to the **per-conversation FIFO outbox** (ordering + retry/backoff), then adapter `send`.
8. Record the outbound remote message id in `dedup` to swallow the platform's echo push.

### C.3 Boundary rules
- No reactions/redactions/edits/threads unless the matching flag is on (default off).
- No AI/workflow/video/agent logic in the bridge — mirroring only.
- Every error is logged (pino, with remote+Matrix ids), retried with bounded exponential backoff
  + circuit breaker, and surfaced via `getStatus()` / control-room `!status`.

---

## Part D. Typed core interfaces (modified)

```ts
type Platform = "dingtalk" | "wecom" | "wechat_mp" | "wechat_personal";

interface RemoteAdapter {
  readonly platform: Platform;
  readonly capabilities: AdapterCapabilities;   // group, media, replies, cards, maxMediaBytes…
  start(): Promise<void>;
  stop(): Promise<void>;
  on(event: "message", h: (m: InboundMessage) => void): void;
  on(event: "status",  h: (s: AdapterStatus) => void): void;
  send(out: OutboundMessage): Promise<SendResult>;
  getStatus(): AdapterStatus;
}

interface AdapterCapabilities {
  group: boolean; media: boolean; replies: boolean; cards: boolean;
  maxMediaBytes: number; transport: "stream" | "websocket" | "webhook";
}

interface InboundMessage {
  platform: Platform;
  remoteConversationId: string; conversationName: string; isGroup: boolean;
  remoteSenderId: string; senderName: string; senderAvatarUrl?: string;
  remoteMessageId: string; text?: string; media?: MediaAttachment[];
  replyToRemoteMessageId?: string; timestamp: number;
}

interface OutboundMessage {
  platform: Platform; remoteConversationId: string;
  text?: string; media?: MediaAttachment[]; replyToRemoteMessageId?: string;
  senderDisplayName: string;
}

interface MediaAttachment { mimeType: string; filename: string; data: Buffer; }
interface SendResult { ok: boolean; remoteMessageId?: string; errorCode?: string; retriable: boolean; }
interface AdapterStatus { connected: boolean; lastEventAt?: number; lastError?: string; accounts: number; }
```

The `platform` field on `OutboundMessage` (added vs Doubao) lets one mapping store and one outbox
serve multiple adapters without ambiguity.

---

## Part E. Tech stack & dependencies (corrected)

- Runtime: Node 20+, TypeScript **strict**; ESM (matches `openclaw-china` `"type": "module"` and
  dsh_movie's plugin style). Build with `tsup` (the extensions already ship `tsup.config.ts`).
- Matrix: `matrix-appservice-bridge` (stable). Implements `RoomBridgeStore`/`UserBridgeStore`
  over SQLite (see Part F) — **no NeDB** in production.
- IM SDKs: `dingtalk-stream` (DingTalk); WeCom WS + `crypto.ts` are self-contained.
- Storage: `better-sqlite3` + a migration runner (synchronous, WAL mode).
- Validation: `zod` (config + payload). Logging: `pino` (structured).
- HTTP: `fastify` **optional** — only if a webhook-mode platform is enabled; DingTalk Stream +
  WeCom WS dial out, so the default build needs no inbound HTTP except the appservice transaction
  endpoint (served by `matrix-appservice-bridge`) and a small `/health`.
- Deployment: pnpm-workspace package + root `start.sh`/`stop.sh` integration + a systemd unit
  under `deployment/` (see Part I). Docker/compose optional.
- Topology constraint: Synapse is **LOCAL** (loopback `:8008`) on this host; the appservice binds
  loopback and Synapse pushes transactions to it. Any remote exposure goes through the existing
  ZeroTier/reverse-proxy path, not a new public ingress.

---

## Part F. Persistence schema (SQLite, refined)

Secrets (DingTalk AppKey/Secret, WeCom corp id/secret/token, AES keys) live in `.env`, **never**
in the DB — mirroring the admin-gated `.env` pattern already shipped for the Supply page. The
`adapter_session` table stores only non-secret runtime session/handshake state.

1. `portal_rooms(platform, remote_conversation_id, matrix_room_id, created_at)` — UNIQUE
   `(platform, remote_conversation_id)`; creation is a transaction (idempotent, race-safe).
2. `ghost_users(platform, remote_user_id, matrix_user_id, display_name, avatar_url, updated_at)`
   — UNIQUE `(platform, remote_user_id)`.
3. `event_mapping(platform, remote_message_id, matrix_event_id, direction, created_at)` — indexes
   on both `(platform, remote_message_id)` and `matrix_event_id` (reply threading + replay guard).
4. `dedup(platform, remote_message_id, direction, seen_at)` — TTL prune job; backs both echo
   suppression and inbound replay protection.
5. `outbox(id, platform, remote_conversation_id, payload_json, attempts, next_attempt_at,
   created_at)` — per-conversation FIFO + retry/backoff state; drained by a worker.
6. `adapter_session(platform, account_id, state_json, updated_at)` — non-secret session cache.

---

## Part G. Milestone breakdown (P12-M0 … M8)

- **P12-M0 — This design doc.** (done on authoring)
- **P12-M1 — Extract & validate adapters.** Copy the KEEP files from
  `openclaw-china/extensions/{dingtalk,wecom}` into `server/plugins/dsh-im-bridge/src/adapters/`,
  strip the Moltbot shell (Part B), retain MIT headers + add `NOTICE`. Wrap each behind
  `RemoteAdapter`. Carry over the vitest suites; add adapter-only tests (receive fixture → send →
  media download). Verifier: `scripts/verify-im-bridge-adapters.ts` runs against recorded
  fixtures (offline, no live IM).
- **P12-M2 — Config + scaffold.** zod config schema (homeserver, domain, AS port/bind, ghost
  prefixes per platform, `autoInviteUsers` incl. DSH-Movie bot, media limits, retry policy,
  feature flags, credentials-from-env). `registration.yaml` generation CLI
  (`--generate-registration`) with exclusive namespaces `@dingtalk_.*`, `@wecom_.*`, … . Add the
  package to `pnpm-workspace.yaml`.
- **P12-M3 — Persistence.** better-sqlite3 migration runner (Part F), mapping store with atomic
  transactional portal/ghost upserts, two-layer dedup, outbox + FIFO worker.
  Verifier: `scripts/verify-im-bridge-mapping.ts` (portal idempotency under race, dedup TTL,
  reply reverse-map, echo filter).
- **P12-M4 — Matrix appservice wiring.** Register with local Synapse; prove transactions arrive;
  inbound portal creation + ghost provisioning + profile sync; media upload/MXC; outbound filter +
  loop guard + MXC download; `m.relates_to` replies; retry/backoff/circuit-breaker.
- **P12-M5 — Operator control & observability.** Matrix control room commands (`!status`,
  `!dingtalk login`, `!wecom login`, `!list-portals`, `!retry-failed`); `/health` endpoint; pino
  logs with remote+Matrix ids/error codes; metrics markers (msg count, media failures, disconnects).
- **P12-M6 — DSH-Movie integration.** DSH-Movie bot (`dsh-matrix-chat`) is auto-invited to portals
  and consumes the canonical event graph as a normal Matrix client (read history/quotes/media;
  reply into the room). Contract doc + a simulated end-to-end harness (fake adapter ⇄ fake
  appservice) proving the full mirror before any live IM test.
- **P12-M7 — Deployment.** systemd unit in `deployment/`, root `start.sh`/`stop.sh` hooks
  (include a **port sweep** — `systemctl --user stop` is a no-op for hand-started services),
  Synapse `homeserver.yaml` `app_service_config_files` instructions, optional Dockerfile/compose.
- **P12-M8 — Hardening & acceptance.** Reconnect-without-corruption test, oversized-media reject,
  duplicate/echo suppression under load, personal-WeChat opt-in path (if enabled) behind its
  warning. Flip Status → IMPLEMENTED (gated OFF by default) once verifiers + typecheck are green.

---

## Part H. Feature flags & risk register

Config flags (default in parentheses): `enable_replies` (on), `enable_edits` (off),
`enable_reactions` (off), `backfill_on_create` (off), `media_max_size_bytes` (platform default),
`sender_prefix` (on), `allow_personal_wechat` (**off**).

| Surface | Group? | Official API? | Source | Risk |
|---|---|---|---|---|
| **DingTalk** | ✅ DM+group | ✅ Stream | openclaw-china (MIT) | Low — production adapter |
| **WeCom (企业微信)** | ✅ DM+group | ✅ WS | openclaw-china (MIT) | Low — production adapter |
| **wechat-mp (公众号)** | ❌ user↔account | ✅ | openclaw-china (MIT) | Medium — broadcast/CS shape, not group mirror |
| **personal WeChat (个人微信)** | ✅ DM+group (@-mention/quote) | ❌ unofficial (linked-device) | `openclaw-wechat-native` (MIT plugin) **+** `agent-wechat` daemon (separate terms) | **High** — WeChat-ToS/account-ban; needs third-party Docker daemon; unofficial protocol can break; opt-in only |

Decision: ship **DingTalk + WeCom** as the two supported production adapters. Treat "WeChat" in the
original proposals as **WeCom** by default; `wechat_mp` optional. **`wechat_personal` is now a
real, buildable lane** (Part B.5) — no longer blocked by "no source" — but it stays gated behind
`allow_personal_wechat` (**off**) with an explicit ToS/ban warning, and it additionally requires
standing up the `agent-wechat` Docker daemon (whose own license/terms must be verified first).

---

## Part I. Placement & DSH-Movie integration

- **Package**: `server/plugins/dsh-im-bridge/` (new pnpm-workspace member), own `bin`, own SQLite
  under a persistent data dir, own systemd unit. It is a **separate process** from
  `dsh-movie-gateway` (an appservice must own its transaction endpoint); it is *not* loaded as a
  gateway plugin.
- **Reuse, don't duplicate**: identity/whoami conventions follow
  [dsh-matrix-identity](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-identity/src/types.ts);
  the DSH-Movie side keeps using
  [dsh-matrix-chat](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-chat/src/index.ts)
  (bot client) to read/reply in portal rooms — no new Matrix stack on the DSH-Movie side.
- **Secrets**: bridge credentials in `server/.env` (gitignored), consistent with the admin-gated
  `.env` pattern; only non-secret session state in SQLite.
- **Lifecycle**: add start/stop to root `start.sh`/`stop.sh`; because `systemctl --user stop` is a
  no-op for hand-started services, `stop.sh` must include a port sweep for the appservice port.

---

## Part J. Verification & acceptance criteria

Following this repo's verifier convention (`server/scripts/verify-*.ts`, offline + deterministic):
- `verify-im-bridge-adapters.ts` — adapter contract over recorded fixtures (no live IM): inbound
  normalize, outbound send shape, media download, echo/dedup at adapter level.
- `verify-im-bridge-mapping.ts` — portal idempotency under concurrent create, dedup TTL prune,
  event/reply reverse-map, outbound filter (ghost + AS-bot skipped; DSH-Movie/human forwarded).
- Plus `pnpm --filter dsh-im-bridge typecheck` and the carried-over vitest suites green.

**Acceptance (from Doubao, retained):**
1. A DingTalk/WeCom message appears in its Synapse portal with correct ghost sender, text, media,
   and quote context.
2. A Matrix-client message in the portal is delivered back to the IM, prefixed per config.
3. Duplicate pushes / platform echoes never create duplicate Matrix events.
4. Media flows both directions within platform limits (oversized rejected cleanly).
5. Adapter disconnect/reconnect does not corrupt mappings or duplicate portals.
6. The bridge is controllable from a Matrix control room; `/health` reflects adapter status.
7. The Synapse event graph is complete enough for DSH-Movie to retrieve history, quotes, and media.

---

## Part K. Open decisions (need a call before M1)
1. **WeChat lane**: confirm WeCom as the default "WeChat" adapter. `wechat_personal` is now
   technically viable (Part B.5) — decide whether to stand up the `agent-wechat` Docker daemon and
   accept the ToS/ban risk, and whether `wechat_mp` is ever needed. (Recommendation: WeCom for v1;
   personal-WeChat as a documented, gated-off opt-in that can be enabled later without rework.)
2. **Placement**: `server/plugins/dsh-im-bridge/` standalone process (recommended) vs a top-level
   `bridge/` workspace package.
3. **Extract-vs-depend**: vendor the MIT transport into the repo (recommended — full control,
   attribution kept) vs depend on `@openclaw-china/*` npm packages at runtime.
4. **Fresh source**: extract from the local `openclaw-china` snapshot (v2026.3.9-1) now, or first
   fetch a newer upstream once the network is stable.
