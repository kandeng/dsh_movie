# Phase 12 Design: `matrix-china-im` — WeChat / WeCom / DingTalk ↔ Synapse portal rooms

- Status: **FROZEN (final spec) — v1.0.1 (frozen v1.0.0 2026-08-09; amended 2026-08-09)** (rewritten 2026-12-29; supersedes the earlier "evaluate the Gemini→Doubao
  proposals" draft). This is now a **decided design**, not a proposal review. It records the final
  architecture and the decision log (Part A) reached across the design conversation, then specifies
  the monorepo, the three appservices, adapter sourcing, the Matrix core, deployment, DSH-Movie
  integration, licensing, milestones, and verification.
- Depends on: `phase1-dsh-matrix-feasibility.md` (Synapse + appservice/bot model),
  `phase9-conversation-controller.md` (DSH-Movie consumes a room event stream; the persona is a
  phone chat user — WeChat/WeCom/DingTalk-style), `phase10-unified-movie-agent-hsm.md`, and the
  shipped Matrix plugins
  [dsh-matrix-chat](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-chat/src/index.ts) +
  [dsh-matrix-identity](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-identity/src/types.ts).
- Scope: a **NEW standalone GitHub monorepo** named **`matrix-china-im`** (NOT inside
  `dsh_movie`), polyglot (Rust + TypeScript), producing **three Matrix Application Services** that
  mirror personal-WeChat / WeCom / DingTalk conversations bidirectionally into Synapse "portal
  rooms". Long-term goal: list on https://matrix.org/ecosystem/bridges/.
- Explicitly NOT in scope: `wechat-mp` (公众号 — dropped, see D5); any change to
  `dsh-movie-gateway` planning/execution; **reimplementing the WeChat protocol** (rejected, see D4);
  committing/pushing (gated — awaiting explicit approval).

> **Repository location & housekeeping.** All bridge source code lives in the **new, separate GitHub
> repository `matrix-china-im`** — it is **NOT** stored under the `dsh_movie/` directory tree.
> The only DSH-Movie-side artifact is this design doc (`dsh_movie/doc/design/phase12-matrix-im-bridge.md`);
> `dsh_movie` consumes the bridges purely as an external, platform-agnostic Matrix client (Part J). If
> any **early-stage / exploratory bridge source** was accidentally left inside `dsh_movie/`, we will
> **detect and remove** it: sweep for stray bridge code (e.g. `git ls-files` plus a content search for
> `matrix-china`, `wechat-bridge`, `appservice`, or vendored `openclaw-china`/`agent-wechat` copies
> under `dsh_movie/`), confirm each hit is misplaced scratch rather than a real DSH-Movie dependency,
> then delete it so the two repositories stay cleanly separated. Any such deletion is reported first;
> no commit/push without explicit approval (gated).

> **Spec status & sign-off gate.** This document is **FROZEN (final spec) v1.0.0** (frozen 2026-08-09,
> solo sign-off by Kan Deng). It reached freeze when: (a) every **Part O** open decision was resolved
> or explicitly accepted as a v1 non-goal; (b) the pre-M0 gates below were checked off; and (c) the
> stakeholder(s) below signed off. **Now frozen:** any change goes through a **change-request /
> amendment** process (a dated `## Amendments` entry + a version-tag bump per K.1) — **no ad-hoc
> editing** of frozen sections.
>
> | Sign-off | Name | Date |
> |---|---|---|
> | Design owner | Kan Deng | 2026-08-09 |
> | DSH-Movie integration | Kan Deng *(solo sign-off)* | 2026-08-09 |
> | Ops / deployment | Kan Deng *(solo sign-off)* | 2026-08-09 |
>
> **Pre-M0 resolution checklist (Part O):**
> ☑ **O4** portal-state JSON-Schema fixed (E.2) — *resolved*.
> ☑ **O5** operator MXIDs = deployment-time parameter (Part O #5) — *resolved-as-documented*.
> ☑ **O1** WeChat-shape **decision rule + both paths locked** (Part O #1) — *primary = native embed,
>    pre-authorized fallback = daemon; the final embed-vs-daemon **selection is inherently an M4.0 #10
>    gate (post-M0)** and cannot be pre-decided — both deployment shapes are fully specified so M0 is
>    consistent either way*.
> ☑ **O3** names — *final: GitHub repo **`kandeng/matrix-china-im`** (personal account `kandeng`); npm
>    scope `@matrix-china-im/*`; crates.io `matrix-china-wechat`. Locked by the design owner
>    2026-08-09; npm/crates slugs re-confirmed at M0 (first-come-first-served). See Part O #3.*
> **Final spec version tag:** `v1.0.0` (assigned 2026-08-09).

---

## Part A. Decision log (the calls this design is built on)

- **D1 — Standalone monorepo, not in DSH-Movie.** The bridges live in a new repo
  `matrix-china-im`, following `matrix-appservice-bridge` / matrix-rust-sdk community
  conventions to ease review and ecosystem listing. DSH-Movie consumes the bridges **only** as an
  external Matrix client (see D6/Part J). No IM-bridge code is added to DSH-Movie.
- **D2 — Three dedicated bridges = three appservices = three processes = three systemd units.**
  Each platform is its own Matrix Application Service (own `registration.yaml`, `as_token`/`hs_token`,
  exclusive ghost namespace, transaction port, state DB). This is the standard Matrix pattern
  (cf. running `mautrix-whatsapp` + `mautrix-telegram` + `mautrix-signal` side by side). Synapse
  hosts many appservices at once; clients see one uniform room space (Part E, Part J).
- **D3 — Language split by "best reusable source", with a shared TS core.**
  - **WeChat bridge → Rust**: natively links the MIT `agent-wechat` crates (no daemon, no FFI/WASM,
    no rewrite). Matrix side via `matrix-sdk-appservice`.
  - **WeCom bridge → TypeScript** and **DingTalk bridge → TypeScript**: reuse the MIT
    `openclaw-china` transports **as-is** (they are already TS/ESM), on `matrix-appservice-bridge`.
  - The two TS bridges **share one TS Matrix core** (`packages/core`). The Rust bridge has its own
    Rust core. Net: **two core implementations (TS + Rust)** — the accepted cost of the language
    split (a shared core library cannot span two languages).
- **D4 — Personal WeChat reuses `agent-wechat` (MIT); do NOT reimplement.**
  [agent-wechat](https://github.com/thisnick/agent-wechat) is **MIT-licensed** (this corrects the
  earlier note that it had restrictive "own terms"). It is a Rust client that "talks to WeChat
  directly in Rust — no GUI/RPA/hooks", based on the official WeChat-for-Linux implementation. A
  Rust→TS or clean-room rewrite is **infeasible**: the protocol is reverse-engineered, spec-less,
  encrypted (MMTLS/Hybrid), a moving target, and its crypto/SQLCipher/SILK internals push you back
  to native code anyway. Since the WeChat bridge is Rust, we **link the crates natively**
  (`wechat-protocol`, `wechat-hub`, `wechat-media`, `wechat-profile`).
- **D5 — Drop `wechat-mp`.** Supported platforms are exactly: `wechat_personal`, `wecom`, `dingtalk`.
  MP (公众号) is a broadcast/CS shape, not a group mirror; removing it sharpens scope.
- **D6 — DSH-Movie is Matrix-only / platform-agnostic.** From DSH-Movie's perspective there is only
  Matrix (Synapse rooms/users/events); it never branches on WeChat vs WeCom vs DingTalk. Synapse is
  the abstraction boundary; portal rooms are the single source of truth. (Full invariant + three
  nuances in Part J.)
- **D7 — Simplicity-first failure model, but replay-safe.** Each bridge is a single process; a truly
  fatal error exits and **systemd restarts the whole bridge**. We avoid per-adapter sandboxing /
  in-process self-restart. But transient adapter errors must be contained (try/catch event loops,
  bounded reconnect, circuit-breaker) so one platform's hiccup does not crash the others, and the
  **durable custody journal + idempotent sends** are retained so a crash/restart never loses or
  duplicates a message. Health/logs clearly mark which adapter is connected/stalled/erroring.
- **D8 — Licensing.** The whole monorepo is **MIT**. Attribution is retained for the MIT-derived
  code: `openclaw-china` (WeCom + DingTalk transports) and `agent-wechat` (WeChat protocol) via
  copyright headers + `THIRD_PARTY_NOTICES`.

---

## Part B. Architecture overview

```
  personal WeChat ──► [ wechat-bridge  (Rust) ]  ──AS──┐
      (agent-wechat crates linked natively)            │
                                                        ▼
  WeCom (企业微信) ──► [ wecom-bridge   (TS) ]  ──AS──►  Synapse (local, loopback :8008)
      (@wecom/aibot-node-sdk, WS + crypto)              │   portal rooms = source of truth
                                                        ▲        │
  DingTalk ────────► [ dingtalk-bridge (TS) ]  ──AS──────┘        ▼
      (dingtalk-stream SDK, Stream mode)             DSH-Movie (dsh-matrix-chat bot) + human
      wecom-bridge & dingtalk-bridge share            operators (Element) — speak ONLY Matrix
      packages/core (one TS Matrix core)
```

- Three independent appservices, three processes, three systemd units (Part I).
- Two Matrix-core implementations: **TS** (`packages/core`, shared by WeCom + DingTalk) and
  **Rust** (inside the WeChat bridge, on `matrix-sdk-appservice`).
- All platform quirks (auth, media expiry, quoting, rate limits, crypto) are encapsulated inside
  each bridge. The bridges run **no AI/workflow/video logic**; DSH-Movie runs **no IM logic**.

---

## Part C. Repository layout (`matrix-china-im` monorepo)

```
matrix-china-im/
├── packages/                       # TypeScript side (pnpm workspace)
│   ├── core/                       # @matrix-china-im/core — shared TS Matrix core
│   │                               #   (matrix-appservice-bridge): portals, ghosts, mapping,
│   │                               #   dedup, outbox FIFO, m.relates_to replies, media/MXC,
│   │                               #   control room, health, registration helper, verifiers
│   ├── wecom/                      # @matrix-china-im/wecom    — thin adapter on core (TS)
│   └── dingtalk/                   # @matrix-china-im/dingtalk — thin adapter on core (TS)
├── crates/
│   └── wechat-bridge/              # matrix-china-wechat (crates.io) — Rust bridge
│                                   #   matrix-sdk-appservice + agent-wechat crates + its own core
├── vendor/                         # MIT-derived transport (see Part D), headers + NOTICE retained
│   ├── openclaw-china/{dingtalk,wecom}/   # TS transport kept; Moltbot shell stripped
│   ├── UPSTREAM.md               # forked upstream repo/SHA/tag/date/license + re-sync log (D.2.1)
│   └── (agent-wechat consumed as crates.io deps, not vendored)
├── deploy/
│   ├── systemd/                    # wechat-bridge.service, wecom-bridge.service,
│   │                               # dingtalk-bridge.service, im-bridges.target
│   ├── env/                        # *.env.example templates (real *.env are 0600, gitignored — I.3)
│   ├── scripts/                    # wait-for-synapse.sh (ExecStartPre gate — I.2), stop.sh (safe
│   │                               # port-sweep — I.5), check-deps.sh (ffmpeg — I.4)
│   ├── docker-compose.yml          # optional: 3 services + shared config/data volumes
│   └── synapse/                    # registration.yaml ×3 (0600) + homeserver.yaml snippet
├── docs/                           # install, appservice registration, config schema,
│                                   # per-platform caveats, security notes, systemd example,
│                                   # adapter-message-semantics.md (AMSS — Part F.2),
│                                   # dsh-movie-contract.md (consumer-side contract: m.notice-ignore,
│                                   #   backfill non-actionable, auto-accept invites, portal-state hint
│                                   #   — Part J nuance 4; mirror into dsh_movie's dsh-matrix-chat docs),
│                                   # deployment-ops.md (systemd/secrets/FFmpeg/stop.sh/metrics/
│                                   #   backup/log-rotation/multi-host — I.2–I.9),
│                                   # wechat-crates-pins.md (exact agent-wechat crate pins + upgrade
│                                   #   procedure + regression checklist — D.3.1),
│                                   # SMOKE.md per bridge (live smoke-test checklist — M.2),
│                                   # extending.md (add a new IM platform: implement RemoteAdapter,
│                                   #   reuse the core, add AMSS fixtures + a minimal skeleton — M8.1)
├── .github/                        # ISSUE_TEMPLATE/{bug_report,feature_request,config.yml}, CI workflows
│                                   #   (CI prereqs: ffmpeg on BOTH TS + Rust jobs, Node/pnpm + Rust
│                                   #   toolchains; git-LFS only if large fixtures — M.4)
├── README.md                       # install steps + per-bridge quickstart (ecosystem listing — O3/M8.1);
│                                   #   "Supported vs Experimental" (DingTalk/WeCom prod, personal-WeChat
│                                   #   experimental) + a consolidated "Non-goals (v1)" section + mautrix
│                                   #   comparison (M8.1)
├── SECURITY.md                     # private vuln-disclosure policy; never paste secrets/as_token
├── CONTRIBUTING.md                 # build/test/verify conventions
├── THIRD_PARTY_NOTICES.txt         # openclaw-china (MIT), agent-wechat (MIT)
└── LICENSE                         # MIT
```

Package/AS identities (disjoint, as Synapse requires):

| Bridge | Language | Package / crate | AS `id` | Ghost namespace | AS port (example) |
|---|---|---|---|---|---|
| WeChat | Rust | `matrix-china-wechat` | `matrix-china-wechat` | `@wechat_*` | `127.0.0.1:9001` |
| WeCom | TS | `@matrix-china-im/wecom` | `matrix-china-wecom` | `@wecom_*` | `127.0.0.1:9002` |
| DingTalk | TS | `@matrix-china-im/dingtalk` | `matrix-china-dingtalk` | `@dingtalk_*` | `127.0.0.1:9003` |

---

## Part D. Adapter sourcing & extraction

### D.1 DingTalk (TS) — reuse `openclaw-china`, strip the Moltbot shell
Source: [extensions/dingtalk](file:///home/robot/openclaw-china-main/extensions/dingtalk) (MIT).

| KEEP (transport, MIT) | STRIP / REPLACE (Moltbot coupling) |
|---|---|
| `client.ts` (wraps the official `dingtalk-stream` npm SDK: `DWClient`, AppKey/Secret, token cache, keep-alive/auto-reconnect — **Stream mode = outbound-connected, no public webhook**), `bot.ts`, `bot-gateway.ts`, `bot-stream-handler.ts`, `bot-inbound.ts`, `outbound.ts`, `send.ts`, `media.ts`, `card.ts`, `monitor.ts`, `types.ts`, `config.ts` (re-wired to bridge config), `logger.ts` + their `*.test.ts` | `channel.ts` (ChannelPlugin), `runtime.ts` (`setDingtalkRuntime`), `onboarding.ts`, `index.ts`, `openclaw.plugin.json`, deps on `@openclaw-china/shared` + `packages/channels` |

Wrap the KEEP set behind the `RemoteAdapter` interface (Part F) and run **in-process as a library**.

### D.2 WeCom (TS) — reuse `openclaw-china`, strip the Moltbot shell
Source: [extensions/wecom](file:///home/robot/openclaw-china-main/extensions/wecom) (MIT; deps
`@wecom/aibot-node-sdk`, `ws`).

| KEEP (transport, MIT) | STRIP / REPLACE (Moltbot coupling) |
|---|---|
| `ws-gateway.ts` (`WSClient` long-connection), `ws-protocol.ts`, `ws-media.ts`, `ws-reply-context.ts`, `crypto.ts` (signing/encryption), `bot.ts`, `outbound-reply.ts`, `monitor.ts`, `status.ts`, `types.ts`, `config.ts`, `test-sdk-mock.ts` + tests | `channel.ts`, `runtime.ts`, `mcp-config.ts` (Moltbot MCP tools), `onboarding.ts`, `index.ts`, `openclaw.plugin.json`, `@openclaw-china/shared` |

Also **in-process as a library**, behind `RemoteAdapter`.

**Reconnect & inbound back-pressure (DingTalk-stream + WeCom WS).** These are **live-push** transports,
not journaled replay: the server does **not** queue-and-replay the disconnect gap, so on reconnect we
resume live and events during the gap are **missed, not backfilled** (contrast WeChat's durable journal
+ 15-min catch-up, D.3.1). Upstream already bounds the reconnect storm — WeCom WS uses **exponential
backoff** (`reconnectInitialDelayMs` 1s → `reconnectMaxDelayMs` 30s) + a **30s heartbeat**
(`config.ts`); DingTalk delegates to the `dingtalk-stream` SDK's `autoReconnect` + `keepAlive`
ping/pong — we surface these as bridge config, not reimplement. The residual memory-spike risk is our
**own** inbound buffering during a post-reconnect burst or a slow Synapse, so the adapter enforces a
**bounded inbound queue** `inbound_queue_max` (e.g. 1000) with `inbound_overflow_policy: drop_oldest`
(metric + counted `m.notice`), bounded-concurrency Matrix sends (a Synapse 429 slows us instead of
ballooning memory), existing dedup (Part H.4) to swallow reconnect duplicate pushes, and **no history
re-fetch on reconnect** (backfill stays opt-in via `backfill_on_create`, default off).

### D.2.1 Vendored-code adaptation seam (logging / config / errors) — wrap, don't rewrite

The KEEP files carry their own logger, config model, and error types. To keep the MIT upstream
**re-syncable**, adapt at the seams — never bulk-edit call sites:

| Concern | Approach |
|---|---|
| **Logging** | The shared `createLogger(prefix, {log?,error?})` returns a tiny injectable `Logger` (`{debug,info,warn,error}`). Ship a **shim** of `@openclaw-china/shared`'s `createLogger` (~20 lines) that returns a **pino child** (`pino.child({component:prefix, platform, accountId})`), mapping the four methods → pino levels. **Zero transport call sites change.** Where a logger/`log?` callback is injectable (`ws-gateway` `params.logger`, `card.ts` `log?`), pass a context-bound pino child. Add a `no-console` lint rule on `vendor/`. |
| **Structured fields** | Vendored logs are plain strings; **our adapter wrapper** emits the structured fields (`remoteMessageId`, `conversationId`, `matrixEventId`, `direction`, `errorCode`). |
| **Errors** | Don't replace their error types (plain `Error`, media error classes). **Classify at the boundary**: `classifyError(err) → SendResult{ok:false, errorCode, retriable}` / `AdapterStatus.lastError` (retriable vs fatal vs rate-limited). |
| **Config** | Keep their `config.ts` types internally; populate from **one** bridge config via a mapper (`BridgeCfg → DingtalkConfig`/`WecomConfig`). Single source of truth = Part N flags. |

The raw `console.*` noise lives in `channel.ts`/`runtime.ts` — both in the STRIP set, so it disappears
with the Moltbot shell.

**Upstream re-sync procedure + provenance.** `vendor/UPSTREAM.md` records, per vendored package, the
upstream **repo, forked git SHA, semver tag (if any), fork date, and MIT license** — the "which version
did we fork" source of truth (THIRD_PARTY_NOTICES carries attribution; UPSTREAM.md carries the *ref*).
Each vendored file is stamped `// vendored from openclaw-china@<sha> (<date>), MIT — see
vendor/UPSTREAM.md`. Because we adapt only at the seams (never bulk-edit call sites), an upstream patch
applies cleanly. Re-sync is a **deliberate, gated PR** (never automatic): (1) `git fetch` upstream, note
the target SHA; (2) `git diff <fork-sha>..<target> -- vendor/` and classify (bug-fix / security /
breaking / irrelevant); (3) overwrite the transport files, then re-apply only the seam points (our
`createLogger` shim import, `classifyError` wrapper, config mapper — all in *our adapter wrapper*, so
overwrite is safe); (4) update `vendor/UPSTREAM.md` + `THIRD_PARTY_NOTICES.txt`; (5) re-run the TS suite
**+ the cross-language AMSS fixtures (M.1)** and the affected DingTalk/WeCom `SMOKE.md` (M.2); (6) merge
only when green. **Security advisories** trigger an expedited re-sync (same steps); the recorded SHA lets
us match GHSA advisories to our exact forked state.

### D.3 WeChat (Rust) — link `agent-wechat` crates natively (no rewrite, no daemon required)
- Consume the MIT crates directly: **`wechat-protocol`** (async, pure Rust, no OpenSSL,
  wasm32-compatible, pluggable transports), **`wechat-hub`** (embed the full `wx serve` backend in
  our own binary), plus `wechat-media` / `wechat-profile` as needed. Because the bridge is Rust,
  this is a native `cargo` dependency — the "in-process library, no separate daemon" goal is met
  *without* a rewrite and *without* FFI/WASM.
- Reliability prior art: [openclaw-wechat-native](file:///home/robot/openclaw-wechat-native)
  (`core.mjs` custody `Journal` + `Adapter`, replay-safe idempotent sends) is the **pattern** to
  mirror in Rust — but we do NOT reuse its TS code (it targets the daemon over HTTP/SSE). Its
  `daemon.mjs` loopback client remains the fallback if we ever choose the daemon shape instead of
  embedding (see Part O).
- Retain the ToS/ban warning: WeChat "may restrict accounts that use unofficial clients." Personal
  WeChat stays gated behind `allow_personal_wechat` (Part N).
- **One account per process (multi-account is a NON-GOAL, M1–M8).** A single `wechat-bridge` process
  serves **exactly one** personal-WeChat account — one embedded `wechat-hub` backend, one SQLCipher
  profile, one `@wechat_*` namespace, one AS registration/port. The hard blocker for same-Synapse
  multi-account is **namespace exclusivity**: a WeChat remote id is globally unique, so two accounts
  map the same remote user to the same MXID, and Synapse allows **only one AS per `exclusive:true`
  namespace** — two bridges cannot both own `@wechat_.*`. Running N accounts therefore requires N
  isolated instances (own systemd unit, AS `id`/tokens/port/`sender_localpart`, state root, profile
  root) **each on its own homeserver**, or a future per-account namespace design (Part O #6). This is
  WeChat-personal-specific: WeCom/DingTalk are corp-level multi-tenant APIs.

#### D.3.1 Embedded `wechat-hub` vs the standalone daemon (resolves O1)

`wx serve` **is** `wechat-hub`: the daemon is the `wechat-hub` backend fronted by an HTTP/SSE/WS
server. Embedding therefore links **the same backend** — protocol, reconnect state machine, QR/login
flow, profile+credential persistence, SILK (via `wechat-media`), logout/kick events are identical.
Embedding removes **only** the transport + CLI/Docker/token-scoping shell:

| Concern | Daemon mode | Embedded mode |
|---|---|---|
| Reconnection | backend-internal; client reconnects SSE | backend-internal; subscribe to its in-process event/status stream. The **catch-up window** (`daemon.mjs` `CATCHUP_MS=15min`, `origin: live\|catchup`) must be **re-implemented in Rust** |
| QR login | `wx auth login` draws QR + saves a private PNG | backend emits a scan/QR event → **we** surface it (control-room `!wechat login` posts the QR to a room / writes the PNG) |
| Session persistence | daemon default paths | **same two stores** (*Profile* + *Credentials/jobs/events*); **we** choose paths |
| SILK voice | `wechat-media`; bug agent-wechat#277 (`VoiceFormat=4`, `CancelFlag=0`) | identical — **pin a fixed crate version** |
| Logout/kick | event on stream | identical event → map to `AdapterStatus` + control-room alert |

**Crate pinning & upgrade procedure.** Pin `agent-wechat` crates to an **exact crates.io semver**
(`wechat-hub = "=1.4.2"`, leading `=`) — never a floating range, so `cargo update` cannot silently
bump the SILK `#277` fix; commit `Cargo.lock`. Centralize pins in a root `[workspace.dependencies]`
block (all crates `workspace = true`) mirrored by `docs/wechat-crates-pins.md` (exact versions + reason
+ last-verified date). Use a **rev-pinned git dep** (`git=…, rev="<sha>"`) *only* if the fix is
unreleased on `main`. Because pins are exact, upstream breaking changes never arrive automatically; a
bump is a deliberate, gated PR: change the pin → `cargo update -p wechat-hub` → full Rust suite **+ the
cross-language AMSS golden fixtures (M.1)** → the WeChat regression checklist (QR login + session
restore; reconnect + 15-min catch-up `origin:live|catchup`; **SILK voice decode `#277`**
`VoiceFormat=4`/`CancelFlag=0` round-trips uncorrupted; image/video/file up+download within limits;
logout/kick → `AdapterStatus` + alert; mention-only gate still drops non-mentions; pacing/`dailyCap`
honored; SQLCipher profile still readable; no new watchdog panics I.1) → re-run **M4.0 #10** (still
pure-Rust v2, no container/Xvfb) → merge only after the M.2 WeChat live smoke passes. The `wechat-hub`
seam is isolated in `crates/wechat-bridge/src/adapter/`, so any adaptation is contained there
(wrap-at-the-seam, as in D.2.1).

**QR-login lifecycle (ephemeral, single-use).** The QR is a short-lived login-credential surface:
write `qr-login.png` (0600) with `qr_generated_at`/`qr_expires_at` (`wechat_qr_ttl_sec`, ~180s) tracked
in `adapter_session`; **delete the PNG immediately** on the backend's scan/login/fail event; and run a
janitor that removes any `qr-login.png` older than TTL on each `!wechat login`, on startup, and on a
periodic tick. **`!wechat login` never serves a stale QR** — if a valid unexpired unscanned QR exists it
MAY re-post that same live one (idempotent), otherwise it regenerates fresh (deleting any stale PNG
first) and replies with an "expires in ~Ns" hint. Never committed/logged; posted only to the restricted
control room, optionally auto-redacted after TTL.

**Verification caveat (M4.0 #10).** Upstream has two generations: an *older* Docker/Xvfb/AT-SPI/Frida
container that automates the official binary, and the *current v2* pure-Rust protocol backend
("no GUI/RPA/container"). `openclaw-wechat-native` still targets the **Dockerized daemon**. Before M4
we must confirm the *published* `wechat-hub` is the pure-Rust v2 backend and that embedding needs **no
container / Xvfb / official binary**. If it still shells out to a containerized client, native
single-process embedding is impossible → fall back to the daemon shape (O1).

**On-disk layout & permissions** (only a cursor mirrors to SQLite `adapter_session`, Part H.6):

```
~/.local/share/agent-wechat/          # 0700 — authoritative WeChat state (confirm exact env/default in M4.0)
  profile/…                           #   SQLCipher DBs (encrypted messages), WeChat-for-Linux-compatible
  credentials/…  jobs/…  events/…     #   0600 — session keys, job queue, event log
  media-cache/…  qr-login.png         #   downloaded media; QR PNG (0600)
~/.local/share/matrix-china-wechat/   # 0700 — our bridge state
  bridge.sqlite3                      #   Part H (portal_rooms, ghost_users, event_mapping, dedup, outbox, adapter_session cursor)
  custody.jsonl  pacing.json  access.json  names.json  diag.log   # 0600
```

Permission rules mirror `core.mjs` `Journal` (dir `0700`, file `0600`, fsync + atomic tmp-rename): the
SQLCipher profile holds decryption keys → **never world-readable, never in the repo, never logged**;
the daemon token (daemon shape only) is a file/secret-ref, never inline config.

**`media-cache/` eviction (bounded, configurable).** agent-wechat's `media-cache/` is owned by the
`wechat-hub`/`wechat-media` backend; whether it self-evicts is **confirmed in M4.0 #13** (don't assume).
If it grows unbounded, the bridge runs a **janitor** (hourly + on startup) enforcing
`wechat_media_cache_max_bytes` (e.g. 512 MiB) and/or `wechat_media_cache_max_age_sec` (e.g. 7 days),
evicting **oldest-first** until under the cap. It is **identity-gated** (like the I.5 stop-sweep): touch
only files under the known `media-cache/` subtree — **never** `profile/`, `credentials/`, or the
`jobs/`/`events/` journal — and skip files modified within `wechat_media_cache_grace_sec` (~300s) to
avoid racing an in-flight download/upload. `wechat_media_cache_max_bytes: 0` disables the janitor (defer
to upstream); optional `media_cache_min_free_bytes` adds a disk-pressure backstop. Current cache size is
logged at startup + shown in control-room `!status`. (Our bridge-side transient buffers are ephemeral —
freed right after upload→MXC or send; the TS bridges keep **no** on-disk media cache, bounded instead by
`inbound_queue_max`, D.2.)

---

## Part E. Matrix Application Service model (×3)

Each bridge registers with the **local** Synapse (loopback `:8008`) as an independent appservice.
Per-AS checklist:

| Item | Requirement |
|---|---|
| `registration.yaml` | unique `id`, `as_token`, `hs_token`; `url` = the bridge's transaction endpoint |
| Ghost namespace | **exclusive & disjoint**: `namespaces.users` regexes `@wechat_.*`, `@wecom_.*`, `@dingtalk_.*`, each **`exclusive: true`** — the literal prefix + `_` delimiter is pairwise non-overlapping (`@wechatx_…` does *not* match `@wechat_.*`), and Synapse reserves them so no other AS (nor normal registration) can claim a matching ID. Ghost localparts are `@<prefix>_<encoded_remote_id>` (remote id encoded to a Matrix-legal, collision-free suffix). AS bot is separate via `sender_localpart: matrix-china-{wechat,wecom,dingtalk}`. Portals carry no canonical alias → no `aliases` namespace needed. Startup asserts `exclusive:true` + anchored form + Synapse acceptance + a pairwise-overlap test (M.3 #1/#7). |
| Transaction endpoint | own loopback port (`:9001`/`:9002`/`:9003`); Synapse pushes `PUT /transactions/{txnId}` |
| State store | own SQLite (Part H) — never shared across bridges |
| `homeserver.yaml` | all three files listed under `app_service_config_files` |
| Registration gen | CLI `--generate-registration` emits the YAML with the namespace regex + tokens |

Media flows as `mxc://` (upload via intent/client API; download for outbound). Replies/quotes use
`m.relates_to` (`m.in_reply_to`). Portal rooms are created idempotently (Part G).

### E.1 `matrix-sdk-appservice` maturity — capability → provider → fallback (resolves O2)

The crate is a **thin wrapper around the mature `matrix-sdk` `Client`** (its own docs say so). It adds
only (a) the transaction receiver `PUT /transactions/{txnId}`, (b) registration/namespace handling,
and (c) a factory for identity-asserted virtual clients (`client_with_identity_assertion(localpart)`
→ a normal `Client` acting as a ghost). Everything else is plain, mature `matrix-sdk`:

| Capability | Actual provider | Maturity | Fallback if broken |
|---|---|---|---|
| Portal room creation | `matrix-sdk` `Client::create_room()` (as AS bot) | Mature | none needed |
| Ghost provisioning | AS identity-asserted virtual client + `register`/profile | Stable | hand-roll `PUT /register` (`type: m.login.application_service`) + `POST /profile/{uid}/{displayname,avatar_url}` |
| Send events as ghost | virtual client `Room::send()` | Mature | direct `PUT /rooms/{id}/send/...?user_id=` |
| MXC media upload | `Client::media().upload()` | Mature | direct `POST /_matrix/media/v3/upload?user_id=` |
| Persistent bridge store | **neither** (#228 TODO #315) | Absent by design | **our own SQLite (Part H)** — no SDK dependency |

Known-experimental surface, all mitigated: **namespace regex escaping** → we generate
`registration.yaml` ourselves with escape-free `@wechat_*` regexes and validate against Synapse at
startup; **txn processed twice / txn-vs-sync token** (#560/#853) → our own `txnId` LRU + `dedup`
(Part H.4) makes delivery idempotent; **room-state sync on first encounter** (#303) → we *create*
portals and store mappings in SQLite, never rely on SDK state reconstruction; **sub-path routing**
(#304) → non-issue (root on loopback); **E2EE** (blocked, MSC3202) → non-issue, portals are
unencrypted (E.2).

**Ultimate escape hatch:** if only the crate's *server* is unusable, drop that layer and hand-roll an
`axum` route for `PUT /_matrix/app/v1/transactions/{txnId}` (verify `hs_token`, dedup `txnId`,
deserialize `ruma` events, dispatch) — ~200 lines — keeping the mature `matrix-sdk` clients. This is
bounded, not a rewrite. **Gate:** the P12-M4.0 spike checklist (Part L) must be fully green before
M4 proper.

### E.2 Portal room creation settings (concrete defaults, config-overridable)

Created with preset `private_chat` and this fixed `m.room.power_levels`:

```jsonc
{
  "ban": 50, "kick": 50, "invite": 50, "redact": 50,
  "events_default": 0,     // ghosts + humans send messages at PL 0
  "state_default": 50,     // only trusted members change room state
  "users_default": 0,
  "users": {
    "@matrix-china-wechat:domain": 100,   // AS bot = room creator (wecom/dingtalk equivalents)
    "@dsh-movie-bot:domain": 50,          // DSH-Movie service (trusted; invite/redact)
    "@operator_alice:domain": 50          // human operators, from config autoInviteUsers PL map
  }
}
```

- **Ghosts (remote senders): PL 0** (least privilege — send `m.room.message` only, never state).
- **DSH-Movie bot: PL 50** · **human operators: PL 50** · **AS bot: PL 100** (creator).

Other fixed state on creation:

| Setting | Default | Rationale |
|---|---|---|
| `m.room.history_visibility` | **`shared`** | late-joining operators + the DSH-Movie bot read prior portal history (Part J) |
| `m.room.join_rules` | **`invite`** | portals are invite-only; bridge auto-invites `autoInviteUsers` |
| `m.room.guest_access` | `forbidden` | no guests |
| `m.room.encryption` | **not enabled** | local Synapse; AS E2EE blocked (MSC3202); keeps DSH-Movie a plain client |
| `m.room.name` | `WeChat · <conversationName>` | `neutral_room_names` toggles opacity (Part J nuance 1) |
| `m.room.topic` | `<platform> · <remoteConversationId>` | internal correlation |
| `im.matrix_china.portal` (state) | `{platform, remote_conversation_id, is_group, bridge_version}` | authoritative room-level platform marker for DSH-Movie policy (Part J nuance 1); sent by the AS bot (PL 100); **`platform: null` when `neutral_room_names` is on**; gated by `emit_portal_state` (on) |

`autoInviteUsers` is an ordered MXID → power-level map: the DSH-Movie bot (**always**, at
`dsh_bot_power_level`) plus zero or more human operator MXIDs (at `operator_power_level`) — the human
supervision layer (Part J). Invites are idempotent; an unknown-MXID invite failure is non-fatal (log +
continue, never block portal creation). This set is the portal's **desired membership**: it is
**reconciled on every inbound** (G.1 step 4a), not just applied once at creation, so an accidental
leave by the DSH-Movie bot self-heals.

**Aliases:** portals carry **no bridge-created canonical alias** and reserve no `aliases` namespace —
they are addressed by room ID + the `im.matrix_china.portal` state event. A human/operator MAY set an
alias manually; the bridge **ignores** alias state (routing is by `matrix_room_id` only) and never
reverts it. Because `join_rules: invite`, an alias is a *pointer, not an access grant* — it cannot be
used to join a portal. (A deferred, additive `portal_alias_template` flag — default off — could mint
aliases later; enabling it would then require an exclusive `aliases` namespace.)

**Tampered/superseded portal-state:** the `im.matrix_china.portal` state event is a **best-effort hint,
not routing truth** — the bridge routes by `matrix_room_id` ↔ its SQLite `portal_rooms` mapping (Part H
#1) and **never reads the state event to route**, so admin tampering/deletion has **zero effect on
message flow**. It is emitted by the AS bot at **PL 100**, so overwriting it needs PL ≥ `state_default`
(100) — only a PL-100 admin or the AS bot; Matrix state is append-only, so "deletion" = superseding with
a new `(type, state_key:"")` event. **Bounded self-heal (never a war):** the bridge re-asserts the
correct state at portal creation (always) and opportunistically on the next inbound if it detects drift
(current room state missing, or `platform`/`remote_conversation_id` ≠ SQLite truth), gated by
`portal_state_reassert` (**on**) with a `portal_state_reassert_cooldown_ms` (~5 min) cooldown; on
repeated conflict it logs a warning + increments a metric and **leaves it** (no room lock, no
escalation) — mirroring the alias rule above. **Tamper-resistant fallback:** even if corrupted,
DSH-Movie's platform resolution (Part J nuance 1) falls through to layer (b), the **AS-bot creator MXID
namespace** (`@matrix-china-wechat:`), which an admin cannot rewrite. AMSS `PORTAL-STATE-*`.

**Final `im.matrix_china.portal` state-event schema (fixed before M1; the normative copy lives in the
AMSS `PORTAL-STATE-*` + `docs/dsh-movie-contract.md`).** `state_key` is always `""` (one per room):

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "im.matrix_china.portal",
  "title": "Matrix-China IM portal marker",
  "type": "object",
  "additionalProperties": false,
  "required": ["platform", "remote_conversation_id", "is_group", "bridge_version"],
  "properties": {
    "platform": {
      "description": "Source IM platform; null when neutral_room_names is on (opacity mode).",
      "enum": ["wechat", "wecom", "dingtalk", null]
    },
    "remote_conversation_id": {
      "description": "Platform-native conversation id (sanitized, G.3); opaque correlation key.",
      "type": "string", "minLength": 1, "maxLength": 256
    },
    "is_group": { "type": "boolean", "description": "true = group/room chat, false = 1:1 DM." },
    "bridge_version": { "type": "string", "description": "Semver of the bridge that created the room (K.1)." }
  }
}
```

Consumer contract: DSH-Movie **MUST** tolerate a missing event and `platform: null` (default-to-unknown
behaviour, `PORTAL-STATE-*`), and **MUST ignore** unknown future fields (additive changes are
non-breaking, K.1). The bridge never reads this event to route (SQLite `portal_rooms` is truth), so it is
a best-effort hint only.

Flags: `portal_history_visibility` (shared), `portal_join_rules` (invite), `neutral_room_names`
(off), `operator_power_level` (50), `dsh_bot_power_level` (50), `emit_portal_state` (on),
`autoinvite_operators` (on), `reinvite_on_leave` (on), `portal_alias_template` (off, deferred) — see
Part N.

---

## Part F. Shared TS Matrix core (`packages/core`) + typed contracts

The TS core implements everything common so `wecom` and `dingtalk` are thin adapters. The Rust
WeChat bridge implements the **same contracts natively** (it cannot share the TS library — that is
the accepted two-core cost of D3).

```ts
type Platform = "wechat_personal" | "wecom" | "dingtalk";

interface RemoteAdapter {
  readonly platform: Platform;
  readonly capabilities: AdapterCapabilities;   // group, media, replies, cards, maxMediaBytes, transport
  start(): Promise<void>;
  stop(): Promise<void>;
  on(event: "message", h: (m: InboundMessage) => void): void;
  on(event: "status",  h: (s: AdapterStatus) => void): void;
  send(out: OutboundMessage): Promise<SendResult>;
  getStatus(): AdapterStatus;
}

interface AdapterCapabilities {
  group: boolean; media: boolean; replies: boolean; cards: boolean;
  maxMediaBytes: number; transport: "stream" | "websocket";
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

Core responsibilities (per bridge, own DB): portal management; ghost provisioning + profile sync;
event mapping; two-layer dedup (adapter echo + bridge replay); per-conversation **FIFO outbox**
(ordering + retry/backoff + circuit-breaker); `m.relates_to` reply threading; media upload/download;
control room; `/health`; registration helper; verifier utilities. The Matrix core never branches on
platform beyond the adapter's `capabilities`.

### F.1 Media pipeline cross-spec (TS ⇄ Rust) — normative

The TS `MediaAttachment.data: Buffer` cannot be reused in Rust; the pipeline is specified
language-agnostically and each core maps to native types. Parity is enforced by the shared
conformance suite (Part M.1), not by code sharing.

| Concept | TS (`packages/core`) | Rust (`crates/wechat-bridge`) |
|---|---|---|
| media bytes | `Buffer` | `bytes::Bytes` |
| mimetype | `string` | `mime::Mime` |
| size | `number` | `u64` |
| MXC URI | `string` | `ruma::MxcUri` |
| upload | appservice-bridge media helper | `Client::media().upload()` |
| download MXC | client API GET | `Client::media().get_media_content()` |
| transcode | `fluent-ffmpeg` | `tokio::process::Command("ffmpeg")` (agent-wechat already needs FFmpeg) |
| WeChat codec | n/a | `wechat-media` crate (SILK voice, thumbnails) |

**Inbound (remote → Matrix):** (1) fetch/decrypt remote media *promptly* (WeChat URLs/keys expire)
via `wechat-media`; (2) validate `size <= media_max_size_bytes` + magic-byte mime sniff, reject
disallowed cleanly (log + control-room notice); (3) transcode to Matrix-friendly (SILK→Opus/OGG
`m.audio`, video thumbnail, image normalize); (4) upload → `mxc://` as the ghost's identity-asserted
client; (5) emit `m.image`/`m.video`/`m.audio`/`m.file` with `url=mxc`, `body=filename`,
`info={mimetype,size,w/h,duration,thumbnail_url}`.

**Outbound (Matrix → remote):** (1) take `mxc://`; (2) download via `get_media_content()`;
(3) validate + transcode to WeChat limits (Opus/OGG→SILK; image/video size+duration caps);
(4) upload via `wechat-media` → media id, send referencing it; (5) oversize/unsupported → reject
cleanly (no partial send), surface via `getStatus()`.

### F.2 Adapter Message Semantics Spec (AMSS) — the cross-language source of truth

Part F fixes the *shapes*; the *semantics* live in a normative, language-neutral spec
**`docs/adapter-message-semantics.md`** (RFC-2119 MUST/SHOULD) so the Rust bridge cannot drift from
the TS core. Both the TS interfaces and the Rust structs are **projections of the AMSS**, and every
M.1 conformance fixture is tagged with an AMSS **rule ID** for traceability. Rule catalog:

| ID group | Pins down |
|---|---|
| **TS-\*** (timestamp) | unit = **ms since epoch UTC**; source = remote `createdAt` else local receive time; **reject future beyond +60 s skew**; **15-min catch-up window** (from `daemon.mjs` `admitOrigin`); per-conversation ordering |
| **QUOTE-\*** | `replyToRemoteMessageId` → `m.relates_to`/`m.in_reply_to`; outbound reverse-map; **fallback when the referenced message is absent from `event_mapping`** (prepend quoted text vs drop relation); quote-to-self = implicit @-mention |
| **MEDIA-\*** | F.1 pipeline; multi-attachment ordering; **caption coalescing** (`mediaCaptionWindowMs:5000`, `textMediaWindowMs:1500`); mime sniffing; filename defaults; size limits; **thumbnail failure = skip-only** (never reject the attachment); **bridge never deletes uploaded MXC** |
| **TEXT-\*** | `mentions.{state,self,userIds}`; whether remote @-markup is stripped or kept in `text`; display-name resolution → **G.4** |
| **ID-\*** | `remoteSenderId ↔ ghost MXID`; `conversationId ↔ portal`; `isGroup` derivation (DingTalk `conversationType "1"/"2"`; WeChat `@chatroom` suffix) |
| **DEDUP-\*** | dedup key `(platform, remoteMessageId)`; send idempotency key `sha256(scope+peerId+logicalId)` (from `core.mjs`) |
| **ERR-\*** | error taxonomy → `SendResult.errorCode` + `retriable` |
| **CAP-\*** | how `capabilities.{group,media,replies,cards}` gate behaviour |
| **CARD-\*** | DingTalk card / richText normalization → **G.5** |
| **BACKFILL-\*** | `"im.matrix_china.backfill": true` marker (G.6) = delivered-but-never-a-turn; historical `origin_server_ts`; **freshness-gate fallback** (ignore events predating bot join) when the marker is stripped; **DSH-Movie MUST NOT generate a reply** for a backfill event |
| **NOTICE-\*** | every bridge system/placeholder message uses msgtype **`m.notice`** (media-error placeholder F.3, back-pressure/rate-limit notices); **DSH-Movie MUST ignore all `m.notice`** (never an actionable turn) — prevents bot↔bot feedback loops |
| **PORTAL-STATE-\*** | the `im.matrix_china.portal` state event (E.2) is a **best-effort hint**, not routing truth; `platform: null` under `neutral_room_names`; consumer **MUST define default behaviour when absent/null**; tamper/supersede → bounded self-heal re-assert (E.2), creator-MXID namespace is the tamper-resistant fallback (Part J nuance 1) |
| **SANITIZE-\*** | normalization of **remote-supplied strings** (`conversationName`, `senderName`, room name/topic, ghost display_name) at ingress: strip C0/C1 control + bidi-override chars (U+202A–202E, U+2066–2069), collapse newlines/whitespace, NFKC-normalize, length-cap + ellipsis, **HTML-escape** when placed in a `format:`-HTML body, **prefix-spoofing guard** (a `senderName` cannot reproduce the `]:`/bracket prefix delimiter), empty → safe fallback (G.3/G.4) |

Authored in **M1** (with the core); the Rust core (M4) implements against it, and CI fails any fixture
whose two implementations disagree.

### F.3 Media failure & partial-send policy (normative, all three bridges)

**Governing rule: a media failure never silently drops the whole message.** Text/context always
survives; the failure is made **visible in-room** via an `m.notice` placeholder (msgtype `m.notice`, so
humans see it but DSH-Movie/bots do not treat it as an actionable turn — same contract as G.6 backfill)
carrying a human reason + a machine field
`im.matrix_china.media_error{code, remoteMessageId?, sizeBytes?, limitBytes?}`. Error-code enum:
`expired`, `download_failed`, `corrupt`, `unsupported_codec`, `oversize`, `transcode_failed`,
`upload_failed`.

**Inbound (remote → Matrix):**
- **Expired URL** (404/403/timeout on the prompt download, G.1 step 7): 1–2 bounded retries (usually
  permanent) → placeholder `code:"expired"`; the text part still emits.
- **Corrupt/undecodable payload**: quarantine — never upload a broken MXC; placeholder `code:"corrupt"`;
  `media_passthrough_on_transcode_failure` (default **off**) may instead attach the raw bytes as
  `m.file`.
- **Exceeds homeserver max upload**: downscale/transcode images (`media_downscale_oversize`, on for
  images, off for video); still over → placeholder `code:"oversize"`.

**Outbound (Matrix → remote):**
- **MXC download fails/expired**: retry with backoff (MXC usually still live); after `media_retry_max`
  attempts → send **text-only** + a remote-appropriate note, outbox item done-degraded
  (`errorCode:"download_failed"`).
- **Transcode-to-remote fails** (e.g. Opus→SILK): drop that attachment, send the rest + note
  (`code:"transcode_failed"`); never send a broken file.
- **Exceeds remote max size**: reject **that attachment** cleanly (F.1 step 5), send remaining
  parts/text + note; never partial-upload a truncated file.

**Cross-cutting:** per-attachment independence by default (one bad attachment doesn't block others;
`media_all_or_nothing` default **off**); validate before upload/send (never emit a broken/empty event);
bounded retry (transient → retry, permanent → placeholder); every failure increments the M6
`media failures` metric + logs remote+Matrix ids.

**Thumbnail failure is non-fatal (skip-only).** A thumbnail is *optional metadata*, not the payload. If
generation (FFmpeg frame-grab / `wechat-media`) fails or exceeds `thumbnail_gen_timeout_ms` (~5000),
**emit the media event with the primary `url` intact and omit `info.thumbnail_url`/`thumbnail_info`** —
do **not** emit a media_error placeholder and do **not** drop the attachment. This is a *degradation*,
not an F.3 failure: log at warn + increment a `thumbnail_failures` metric (subset of M6). Thumbnailing
is best-effort and must never block or slow the primary emit (generate after/parallel to upload; attach
if ready in time, else omit). Video with a failed frame-grab still sends `m.video` with
`info.duration/w/h` from container metadata; audio carries no thumbnail; outbound never generates one.

**MXC media retention is an explicit NON-GOAL — delegated to Synapse.** Once uploaded to the Synapse
media store, the bridge **never deletes** MXC media: an MXC URI is referenced by a permanent event in
the portal graph (deleting it would orphan history, exactly like the Part H ghost-GC non-goal), the
bridge is only an appservice *client* (Synapse owns the store + the only safe refcounting, since one MXC
may be referenced by many events/rooms), and homeserver admin tooling (`media_retention` policies, the
admin media-delete API) is the right lever. The bridge cleans up only its **own local scratch** (the
WeChat `media-cache` janitor D.3.1, temp transcode files, the QR PNG, `dedup`/`outbox` TTL pruning) —
never the Synapse store. `docs/deployment-ops.md` states "media lifecycle is a homeserver
responsibility; the bridges never delete MXC media" (deleting a portal room leaves its media orphaned
unless Synapse retention reaps it — acceptable).

---

## Part G. Message flow

### G.1 Remote → Synapse (inbound)
1. Adapter connection (DingTalk Stream / WeCom WS / WeChat crate) receives a validated event;
   signature/crypto verified inside the adapter.
2. Normalize to `InboundMessage` (validated).
3. **Dedup**: reject if `(platform, remoteMessageId)` already seen (`dedup` table + in-mem LRU;
   WeChat additionally relies on the durable custody journal).
4. **Portal resolve-or-create (idempotent)**: transactional upsert on
   `portal_rooms(platform, remote_conversation_id)` UNIQUE — first writer creates the room
   (fixed name/topic/power-levels/history_visibility), inserts the row, invites `autoInviteUsers`
   (incl. the DSH-Movie bot); concurrent racers re-read the winner. No double portals.
4a. **Membership reconciliation (re-invite)**: on every inbound, diff the portal's desired membership
   (`autoInviteUsers`) against current joined/invited; re-invite anyone missing (idempotent). Gated by
   `reinvite_on_leave` (on). **DSH-Movie bot** (service account): re-invite until rejoined (high/no
   cap) — its absence breaks the core function. **Human operators**: gentle backoff —
   `reinvite_max_attempts` (3) with `reinvite_cooldown_ms` (10 min); after the cap, stop + raise a
   control-room/`/health` alert instead of an invite war. **Banned** members are never auto-re-invited
   (a ban is an explicit operator decision) — detect `membership: ban`, stop, alert. (An invite only
   sets `invite` state; continuity also requires DSH-Movie to auto-accept — Part J.)
5. **Ghost resolve-or-create**: `ghost_users(platform, remote_user_id)` UNIQUE → provision
   `@<prefix>_<remote_user_id>:<domain>`, sync display name/avatar. **Only reached for admitted
   messages** — under WeChat `wechat_group_mode: mention-only` the admission gate drops non-mention
   group messages *before* this step, so those senders are **never ghosted** (by design; deferred flag
   `mention_only_track_participants` could roster-ghost them instead).
6. **Reply/quote**: if `replyToRemoteMessageId`, look up its Matrix event id → `m.relates_to`
   (gated by `enable_replies`). If the referenced message was **never emitted** (e.g. dropped under
   `mention-only`, so no `event_mapping` row), use the **QUOTE-\* text fallback** (inline `> [Name]: …`
   attribution / "replying to an unmirrored message" note) — never a broken `m.relates_to`, and never
   retroactively create a ghost just to attribute it.
7. **Media**: download promptly (remote URLs expire), validate size/type, transcode if needed,
   upload → MXC.
8. **Emit** the Matrix event (text/image/video/audio/file) into the portal.
9. **Persist** `event_mapping(platform, remote_message_id ↔ matrix_event_id, direction=inbound)`.

### G.2 Synapse → Remote (outbound)
1. Appservice transaction arrives.
2. **Filter**: keep only `m.room.message`; **skip** the bridge's own ghosts AND its AS bot sender
   (echo guard); skip non-bridged rooms. **Do forward** the DSH-Movie bot + human Matrix senders.
3. Resolve `matrix_room_id → (platform, remote_conversation_id)`; drop if unknown.
4. Resolve sender display name and apply `sender_prefix` per the normative algorithm in **G.4**.
5. **Reply/quote**: reverse-map `m.relates_to` → remote message id → native quote (gated).
6. **Media**: download MXC → remote-compatible format, respect remote size/format limits.
7. Enqueue to the **per-conversation FIFO outbox** (ordering + retry/backoff), then adapter `send`.
8. Record the outbound remote message id in `dedup` to swallow the platform's echo push.

### G.3 Boundary rules
- No reactions/redactions/edits/threads unless the matching flag is on (default off).
- No AI/workflow/video/agent logic in any bridge — mirroring only.
- **Alias state is ignored**: routing is by `matrix_room_id` only; the bridge never reads, creates, or
  reverts `m.room.canonical_alias`/`m.room.aliases`. With `join_rules: invite`, an alias is a pointer,
  not an access grant (E.2).
- **Remote-supplied strings are sanitized at ingress** (AMSS `SANITIZE-*`): `conversationName`,
  `senderName`, and any remote-derived text embedded into `m.room.name`/`m.room.topic`, ghost
  `display_name`, or the `[name]:` outbound prefix are stripped of control/bidi-override characters,
  newline-collapsed, NFKC-normalized, length-capped, and HTML-escaped when placed in a `format:`-HTML
  body — so a hostile remote name can never corrupt room-name rendering, spoof a prefix boundary, or
  inject markup. Sanitize **once at the boundary** (D.2.1 seam) so every downstream consumer sees clean
  strings; empty-after-sanitize → safe fallback (MXID localpart / `remote_conversation_id`).
- Every error is logged (with remote+Matrix ids), retried with bounded backoff + circuit-breaker,
  surfaced via `getStatus()` / control-room `!status`.

### G.4 Sender display-name resolution & prefixing (normative, all three bridges)

The Rust WeChat bridge cannot reuse the TS core, so this is specified as an algorithm both must
implement identically, verified by the shared conformance suite (Part M.1).

```
resolveSenderDisplayName(roomId, senderMxid):
  1. displayname from the room's m.room.member state for senderMxid   (room-specific; highest fidelity)
  2. else global profile displayname   GET /_matrix/client/v3/profile/{senderMxid}/displayname
  3. else MXID localpart               (@dsh-movie-bot:dom -> "dsh-movie-bot")

formatOutbound(body, displayName, isGroup, cfg):
  if cfg.sender_prefix AND (isGroup OR platform lacks native per-sender attribution):
      return "[" + displayName + "]: " + body
  return body
```

- **Echo guard first** (G.2 step 2): skip the bridge's own ghosts + AS bot; forward the DSH-Movie
  bot and human operators.
- **DSH-Movie bot** is an ordinary Matrix sender — its display name is whatever its Matrix profile
  sets (e.g. the persona name); no special-casing.
- **Group vs DM**: prefix defaults **on** for group portals; **off** for 1:1 DMs where the remote
  already knows the single counterpart. Personal-WeChat groups have no rich per-sender attribution,
  so the `[name]:` prefix is mandatory there.
- **Prefix-spoofing guard (AMSS `SANITIZE-*`)**: because the outbound format is `[displayName]: body`,
  a remote-controlled `displayName` is sanitized so it **cannot contain the `]:` delimiter or brackets**
  that would let a crafted name forge extra fake `[other]:` segments; the plain `body` stays sanitized
  text and the HTML variant is HTML-escaped.

Rust signatures:
```rust
// crates/wechat-bridge/src/core/outbound.rs
fn resolve_sender_display_name(room: &RoomState, mxid: &UserId, profile: &ProfileClient) -> String;
fn format_outbound(body: &str, display_name: &str, cfg: &BridgeCfg, is_group: bool) -> String;
```

**Profile-fetch cache & rate-limit (step 2 fallback).** Step 1 (room `m.room.member` state) is served
from the bridge's **local room-state cache** — no network; the global-profile GET is a rare fallback.
To avoid Synapse rate-limits under high throughput:
- **Cache** `mxid → {displayname, avatar_url, fetched_at}` with `profile_cache_ttl_ms` (~15 min) for
  hits and `profile_negative_ttl_ms` (~5 min) for 404/no-profile misses; **stale-while-revalidate**
  (serve cached, refresh async — never block emission); **single-flight** coalescing so a burst from
  one new sender triggers ONE fetch.
- **Rate-limit**: bounded concurrency `profile_fetch_max_concurrency` (4) + `profile_fetch_rate_per_sec`
  (~10); honor Synapse **429 / `retry_after_ms`** with exponential backoff; on saturation or persistent
  429, **fall through to step 3 (MXID localpart)** and mark the entry stale.
- **Avatars** (inbound ghosts) are set at provisioning and refreshed only on an adapter-signalled
  profile change — never per-message; outbound needs only the display name.

### G.5 DingTalk card & richText normalization (the `cards` capability)

In `openclaw-china`, DingTalk "cards" are an **outbound streaming AI Card** construct
(`card.ts`: `createAICard`→`streamAICard`→`finishAICard`) — there is **no inbound card message
type**; inbound types are `text/audio/image/file/picture/video/richText` (`types.ts`). So
`capabilities.cards` means "can *send* rich/streaming cards", and normalization is two-directional:

- **Inbound (DingTalk → Matrix), rule CARD-1:** `richText`/structured content → a **standard
  `m.room.message`** with `msgtype: m.text` + `format: org.matrix.custom.html` formatted body;
  embedded `picture` elements (via `downloadCode`) become separate `m.image` events. **No custom
  event type as the primary form.**
- **Outbound (Matrix → DingTalk), rule CARD-2:** when `capabilities.cards` **and** config
  `dingtalk_render_cards` are on, render a bot/DSH-Movie reply as a streaming AI Card; otherwise send
  plain markdown text.

**Decision — formatted standard text is the default; a custom type is additive-only:**
1. The **Part J invariant** requires DSH-Movie (a plain Matrix client) to see standard
   `m.room.message`; Element and all standard clients render `m.text`/HTML but **ignore unknown
   custom types**.
2. A custom event (e.g. `im.matrix_china.card`) may be emitted **in addition to** the text fallback,
   **never instead of it** — default **off**, to keep the event graph clean.
3. **Streaming:** Matrix appservices have no native streaming; send the **final** card content as one
   text message. Live streaming via `m.replace` edits is a future flag (gated by `enable_edits`, off).
   **Stream-collection force-flush (card mode only).** Upstream `card.ts` gives each
   `createAICard`/`streamAICard`/`finishAICard` call its own **30s `AbortController` timeout**, and
   `streamAICard` sends `isFull:true` (each chunk is a full-content replace, so "accumulated" = latest
   snapshot) — but it has **no overall stream deadline**, so the adapter adds one: an **overall
   deadline** `dingtalk_card_stream_max_ms` (120s), an **idle timeout** `dingtalk_card_stream_idle_ms`
   (30s — the backstop for a stream that *never* sends `finish`), and an **accumulation cap**
   `dingtalk_card_stream_max_chars` (20000). On any of these, **force-flush**: emit the latest
   accumulated content as the final Matrix message marked truncated (`…` +
   `im.matrix_china.card {truncated:true}`), and **always best-effort `finishAICard`** (or set the card
   `FAILED`) so the DingTalk side reaches a terminal state instead of a perpetual "typing" spinner.
4. **Text fallback is mandatory** even in card mode (`card_fallback_to_text` forced on): a card-render
   failure degrades to text rather than dropping the message (rule CARD-3).

### G.6 Backfill semantics (`backfill_on_create`, default off)

When backfill is enabled, historical remote messages populate the portal at creation (or on-demand via
the control room) — **one-time, not continuous**. Normative rules:

1. **Delivered, but never a turn.** Backfilled events are emitted as ghost events into the room, so
   DSH-Movie (joined, `history_visibility: shared`) receives/reads them — but they **must not trigger
   the agent reply/HSM path**. Feeding them as live turns would cause a reply storm over stale
   messages.
2. **Historical `origin_server_ts`.** Each backfilled event carries the remote message's real
   timestamp (AMSS `TS-*`), so it sorts correctly in the timeline.
3. **Explicit marker (authoritative).** Content field `"im.matrix_china.backfill": true` — **uniform
   across all three bridges** (a bridge-lifecycle signal, not a platform branch), additive, ignored by
   clients that don't know it. **DSH-Movie contract:** treat `backfill: true` as history/context only —
   readable, not actionable. (Custom-field-free fallback: a freshness gate ignoring events whose
   `origin_server_ts` predates the bot's join; the marker is the reliable path.)
4. **Inbound-only.** Backfill never enters the outbound/outbox/echo pipeline (G.2) — it only populates
   the room; it cannot loop back to the remote IM.
5. **Bounded + ordered.** Oldest → newest, capped by `backfill_limit`, optionally rate-limited.
6. **Consumer contract-test requirement (two-sided contract).** Rules 1–3 bind **DSH-Movie**, so they
   need an **executable consumer-side proof**, not just bridge prose. A **contract test** stands up a
   **simulated portal** injecting a scripted sequence — normal `m.room.message`, some with
   `"im.matrix_china.backfill": true`, some `m.notice` — against a stub (or the real `dsh-matrix-chat`)
   responder, and asserts **zero agent replies for any backfill event and any `m.notice`**, while normal
   events do get replies. It also asserts the **freshness-gate fallback** (no reply to events whose
   `origin_server_ts` predates bot join) so DSH-Movie stays safe even if the marker is stripped. The
   test lives with the consumer (dsh_movie) but asserts against the shared **AMSS `BACKFILL-*`/`NOTICE-*`
   fixtures**; tracked as the M.7 contract harness and `docs/dsh-movie-contract.md`.

---

## Part H. Persistence schema (SQLite, per bridge)

Secrets (DingTalk AppKey/Secret, WeCom corp id/secret/token/AES keys, WeChat profile/storage keys)
live in `.env` / secret files, **never** in the DB. Each bridge owns its own DB file.

1. `portal_rooms(platform, remote_conversation_id, matrix_room_id, created_at)` — UNIQUE
   `(platform, remote_conversation_id)`; creation is a transaction (idempotent, race-safe).
2. `ghost_users(platform, remote_user_id, matrix_user_id, display_name, avatar_url, updated_at,
   last_seen_at)` — UNIQUE `(platform, remote_user_id)`. `last_seen_at` enables future admin tooling
   (see the GC non-goal below) without schema churn.
3. `event_mapping(platform, remote_message_id, matrix_event_id, direction, created_at)` — indexes
   on both `(platform, remote_message_id)` and `matrix_event_id`.
4. `dedup(platform, remote_message_id, direction, seen_at)` — TTL prune job.
5. `outbox(id, platform, remote_conversation_id, payload_json, attempts, next_attempt_at,
   created_at)` — per-conversation FIFO + retry/backoff.
6. `adapter_session(platform, account_id, state_json, updated_at)` — non-secret session cache.
   (WeChat: the agent-wechat profile/storage + custody journal live in the crate's durable root;
   only a cursor/mirror is stored here.)

**Ghost GC is an explicit NON-GOAL** (mautrix-* convention): ghost users are **persistent and never
garbage-collected** in normal operation. The ghost MXID is deterministic from
`(platform, remote_user_id)` (so re-provisioning is idempotent), deactivating a Matrix user would
**orphan historical events** and break portal attribution, and virtual AS-owned ghosts cost ~nothing at
rest. The table grows monotonically but is bounded by *distinct remote users ever seen*. What we DO
prune is unrelated transient state: the `dedup` TTL job (item 4) and completed/failed `outbox` rows
(item 5); `event_mapping` is retained for quote reverse-map. Deactivation happens **only on explicit
admin command** (e.g. a remote account deleted), never automatically.

---

## Part I. Failure & deployment model (three services)

- **Three systemd units** (`wechat-bridge.service`, `wecom-bridge.service`,
  `dingtalk-bridge.service`), grouped by an `im-bridges.target` for one-shot start/stop. Each
  restarts independently; a fatal error in one process exits that process and systemd relaunches it.
- This host's known gotchas apply: `systemctl --user` services need `loginctl enable-linger` to
  survive SSH disconnect; and because `systemctl --user stop` is a **no-op for hand-started
  processes**, any `stop.sh` must include a **port sweep** for `:9001`/`:9002`/`:9003`.
- **Replay-safety on restart** (D7): durable custody journal + idempotent sends (WeChat), and
  `dedup`/`outbox` state (all) ensure a crash/restart never duplicates or drops a message and never
  corrupts `portal_rooms`.
- **Isolation without sandboxing**: transient adapter errors are caught inside each adapter's event
  loop (bounded reconnect + circuit-breaker); only truly unrecoverable states exit the process.
- **Alternative packaging**: `docker-compose.yml` with three services + shared config/data volumes
  (WeChat additionally needs FFmpeg for voice/video, per agent-wechat).
- Health/logs must identify which adapter is connected/stalled/erroring so operators know which
  platform triggered a restart.

### I.1 Liveness: panics, silent stalls, watchdog & `/health`

> **Failure-mode matrix (consolidated in `docs/deployment-ops.md`):** each major scenario — **Synapse
> downtime** (I.2: start-anyway + in-process retry + `/health synapse:false`), **IM platform
> disconnect** (recovery ladder below + D.2 reconnect/back-pressure), **credential/session expiry**
> (D.3.1 QR-login lifecycle; logout/kick → `AdapterStatus` + control-room alert), **silent stall**
> (watchdog below), **disk-full / oversized media** (F.3 + D.3.1 media-cache janitor) — maps to
> *detected-how → bridge behaviour → operator signal*, all **fail-closed** (never silently corrupt or
> spam; bounded retry + circuit-breaker, never infinite).

- **Panic/abort (process dies → systemd restarts, per D7).** A Rust `panic!` unwinds only its worker
  thread (process survives) unless `panic=abort`/main-thread; `abort()`/OOM/SIGSEGV kills the whole
  process. Run the backend on a **supervised task**, wrap the boundary in `catch_unwind`/inspect the
  `JoinHandle`, and convert a caught panic into `AdapterStatus{connected:false,lastError}` + a
  control-room alert; let truly-fatal crashes fall through to `Restart=always`.
- **Silent stall / deadlock (process alive, WeChat stuck) — systemd `Restart=` will NOT fire.**
  Detect actively: (1) track `lastEventAt`/`lastAckAt` (in `AdapterStatus`); (2) because WeChat is
  legitimately quiet, do **not** alert on silence alone — poll the backend's own auth/connection
  status (in-process equivalent of `GET /api/status/auth`) every `probe_interval_ms` and watch stream
  keep-alive gaps; (3) `/health` returns degraded (503 / `status:"stalled"`) when not connected **OR**
  logged-out **OR** (`lastEventAt` older than `health_stall_threshold_ms` **AND** probe failing), and
  exposes per-adapter `connected, lastEventAt, lastError, accounts, cursorLag, outboxDepth,
  inflightJobs`.
- **systemd `WatchdogSec=` + `sd_notify(WATCHDOG=1)`**: the bridge pings systemd on a healthy loop; if
  our *own* health thread deadlocks, systemd force-restarts — the backstop internal `/health` cannot
  self-report.
- **Recovery ladder**: stall detected → bounded in-adapter reconnect → still stalled past threshold →
  **self-exit(nonzero)** so systemd restarts (keeps D7's uniform "fatal → restart" model). The custody
  journal + idempotent sends make that restart replay-safe (no loss/dup).

### I.2 systemd operational model & Synapse readiness gate

- **Independent control; the target is a convenience, not a coupling.** `im-bridges.target` just
  `Wants=` the three units for one-shot start/stop; each `.service` stays independently controllable
  (`systemctl --user start dingtalk-bridge`). Operators may run any subset (e.g. WeCom+DingTalk only,
  since `allow_personal_wechat` defaults off). **No `After=`/`Wants=` between bridges** — they are
  disjoint (D2); ordering them would create false coupling.
- **Synapse readiness = bounded probe + in-process retry, NOT a hard dependency.** If bridges run
  under `systemctl --user` while Synapse is a **system** service, cross-scope
  `After=matrix-synapse.service` **silently does nothing** — so gate on reachability instead:
  `After=/Wants=network-online.target`; `ExecStartPre=deploy/scripts/wait-for-synapse.sh` polling
  `http://127.0.0.1:8008/_matrix/client/versions` until `200` or `synapse_ready_timeout_sec` (~60),
  with `TimeoutStartSec=90`.
- **On timeout, start anyway** and retry Synapse in-process with exponential backoff. Appservice
  registration is idempotent (PUT-by-id) and Synapse pushes transactions to our listener, so a Synapse
  restart must never wedge a bridge; `/health` reports `synapse:false` until connected.
- `Restart=on-failure`, `RestartSec=3`, `StartLimitIntervalSec=`/`StartLimitBurst=` to avoid tight
  crash loops; `loginctl enable-linger` so `--user` units survive SSH disconnect.

### I.3 Secrets & file permissions

- **Per-bridge isolated env files; never one shared `.env`.** Different secret classes (DingTalk
  AppKey/Secret vs WeCom corp/AES/token vs WeChat profile keys) + each appservice's own
  `as_token`/`hs_token`. Per-unit `EnvironmentFile=`: `wechat-bridge.env`, `wecom-bridge.env`,
  `dingtalk-bridge.env`; a `common.env` holds **non-secret** shared values only (Synapse URL, DB paths).
- **Permissions:** env/secret files `0600`, their directory `0700`, owned by the service user.
  Registration YAML (holds `as_token`/`hs_token`) is `0600` and stored **outside the repo**
  (`~/.config/matrix-china/<bridge>/registration.yaml`), never committed. WeChat profile/credentials
  root stays `0700`/`0600` per D.3.1.
- Prefer systemd `LoadCredentialEncrypted=` (systemd ≥ 250) for AS tokens; else `EnvironmentFile=` at
  `0600`. The pino shim (D.2.1) **must redact** `*token*`, `*secret*`, `*key*`, `*password*`.
- Commit `.env.example` with placeholders; `.gitignore` the real files.

### I.4 Runtime dependencies (FFmpeg)

- The `ffmpeg` binary is required by **every transcoding bridge** — TS `fluent-ffmpeg` and Rust
  `tokio::process::Command("ffmpeg")` (F.1) — and is a **hard** dependency for WeChat SILK voice notes.
- Install `sudo apt-get install -y ffmpeg` (Ubuntu 22.04); ensure it is on the **service user's** PATH
  (systemd `Environment=PATH=…` or absolute path); the docker image must `apt-get install -y ffmpeg`.
- `ExecStartPre=deploy/scripts/check-deps.sh` verifies it; on a missing binary the bridge does **not**
  crash — `/health` flags `ffmpeg:false` and audio/video transcode degrades to pass-through where no
  transcode is needed.

### I.5 Safe `stop.sh` port-sweep (identify before kill)

Because `systemctl --user stop` is a no-op for hand-started processes, `stop.sh` sweeps
`:9001`/`:9002`/`:9003` — but a naive `kill $(lsof -tiTCP:9001)` could murder an unrelated process
that grabbed a freed port. Safe design:

1. **PID file is primary.** Each bridge writes `$XDG_RUNTIME_DIR/matrix-china/<bridge>.pid` on start;
   `stop.sh` reads it and **re-verifies `/proc/<pid>/cmdline` still matches** our binary (guards PID
   reuse) before signalling.
2. **Port sweep is fallback only** (hand-started procs that wrote no PID file): resolve via
   `ss -ltnp 'sport = :9001'` / `fuser 9001/tcp`.
3. **Identity gate — never kill on port number alone.** Signal only if the cmdline matches the expected
   bridge (`pgrep -f 'wechat-bridge'` ∩ port holder) **and** the process is owned by the current user.
   A foreign holder → **skip + warn loudly** ("port 9001 held by PID X comm=nginx — not a bridge;
   refusing to kill"), never kill it.
4. **Signal ladder:** `SIGTERM` → `stop_grace_sec` (~10, lets the WeChat bridge flush its custody
   journal/outbox per D.3.1) → `SIGKILL` only if still alive. Never lead with SIGKILL (breaks
   replay-safety).
5. Provide `--dry-run` and log every action.

### I.6 Observability & metrics exposition (tiered)

- **Tier 1 — always on, zero extra deps:** structured **pino logs** (NDJSON) + the **`/health`** JSON
  (I.1: per-adapter `connected/lastEventAt/lastError/outboxDepth/cursorLag/inflightJobs`) +
  control-room **`!status`**. The M6 counters are emitted as periodic structured-log fields. This is
  the baseline; **no Prometheus required**.
- **Tier 2 — opt-in (`metrics_prometheus_enabled`, default on in production):** a **Prometheus
  text-format `GET /metrics`** served on the **existing loopback transaction listener**
  (`:9001/:9002/:9003`) — no new port. Deps: **`prom-client`** (TS bridges) / the **`prometheus`**
  crate or a ~50-line hand-rolled text serializer (Rust bridge). Optional `metrics_port` isolates it.
  - **Counters:** `matrix_china_messages_total{platform,direction}`,
    `matrix_china_media_failures_total{platform,code}`, `matrix_china_thumbnail_failures_total{platform}`,
    `matrix_china_disconnects_total{platform}`, `matrix_china_dedup_dropped_total{platform}`,
    `matrix_china_outbox_retries_total{platform}`.
  - **Gauges:** `matrix_china_connected{platform}` (0/1), `matrix_china_outbox_depth{platform}`,
    `matrix_china_inbound_queue_depth{platform}`, `matrix_china_cursor_lag_seconds{platform}`,
    `matrix_china_media_cache_bytes{platform}` (WeChat).
- **Binding:** `/metrics` stays **loopback-only** by default (Prometheus scrapes locally in the
  single-host v1); exposure over a network is a multi-host concern (I.9, non-goal). A scrape-config
  snippet lives in `docs/deployment-ops.md`.

### I.7 Backup & restore

- **Back up (per bridge):** (1) the **SQLite DB** (`bridge.sqlite3`) via **`sqlite3 .backup`** (online,
  consistent — never a raw copy of a live DB, which risks a torn write); (2) **`registration.yaml`**
  (`as_token`/`hs_token`, 0600 — re-generable, but keeping tokens avoids re-registration churn);
  (3) the **env/secret files** (via the operator's secret store); (4) **WeChat only:** the
  `~/.local/share/agent-wechat/` tree (SQLCipher profile + credentials + custody journal).
- **When:** **before every upgrade** (crate/npm/version bump) and any Part H **schema migration**, plus
  a **daily** schedule; quiesce or use the online `.backup`.
- **WeChat SQLCipher device-binding caveat (critical):** the profile DB is WeChat-for-Linux-compatible
  and **device-bound** — it **cannot be restored onto a different machine** (WeChat sees a new device →
  re-login/kick). A WeChat-profile backup is therefore **same-host restore only** (rollback after a
  failed upgrade), **not** a lift-and-shift; **migrating hosts = a fresh QR re-login**. The bridge
  **SQLite DB is portable**, so a host move = re-login WeChat, then optionally restore the DB to
  preserve room/ghost mappings.
- **Restore:** stop bridge → restore SQLite → restore `registration.yaml` + env → (WeChat same-host)
  restore the agent-wechat tree at 0700/0600 → start → verify `/health`. Replay-safety (D7: custody
  journal + dedup) makes restore dup/loss-safe within the journal window. **Not backed up:** the
  Synapse media store/MXC (non-goal, F.3), the regenerable `media-cache`, temp files. Full procedure in
  `docs/deployment-ops.md`.
- **Upgrade runbook (consolidated in `docs/deployment-ops.md`):** (1) read the `CHANGELOG`/migration
  note for the target version (K.1); (2) **back up** (above) — mandatory before any upgrade or Part H
  schema migration; (3) `systemctl --user stop <bridge>`; (4) swap the binary/bundle (or pull the new
  release artifact / docker image); (5) apply any schema migration; (6) `--check-config` (I.10) then
  start; (7) verify `/health` + the M.2 smoke subset. **Rollback:** stop → restore the pre-upgrade
  backup → start the previous version. **Personal-WeChat:** the SQLCipher profile is device-bound
  (above) — an upgrade on the **same host** preserves the session, but a rollback that touched the
  profile may force a **QR re-login**; never move the profile to a different host expecting it to work.

### I.8 Log rotation

- **Default — journald (recommended):** pino → stdout, unit sets `StandardOutput=journal`; journald
  rotates via `/etc/systemd/journald.conf` (`SystemMaxUse=` e.g. 500M–1G, `MaxRetentionSec=` e.g.
  2wk–1mo, `Compress=yes`). Query `journalctl --user -u wechat-bridge -f`. `--user` units log to the
  *user* journal → `loginctl enable-linger` (I.2) keeps it persistent; vacuum with
  `journalctl --user --vacuum-size=500M`.
- **Alternative — file + logrotate:** if pino writes a file, ship a logrotate config (`size 100M`,
  `rotate 7`, `compress`, `delaycompress`, `missingok`, `notifempty`, **`copytruncate`** — the bridge
  holds the FD open and won't reopen on rename). *Or* implement **reopen-on-SIGHUP** + `create` +
  `postrotate kill -HUP`; `copytruncate` is the simpler default.
- **Structured-log notes:** NDJSON is byte/line-safe to rotate (no multi-line records); **no
  pretty-print in production**; level via `LOG_LEVEL` (default `info`). Guidance in
  `docs/deployment-ops.md`.

### I.9 Multi-host deployment (bridge ≠ Synapse host) — NON-GOAL for v1

- **v1 assumes a single host over loopback:** bridges bind `127.0.0.1:900X`, Synapse is at
  `127.0.0.1:8008`. Several items are "non-issues on loopback" (e.g. `#304 root-on-loopback`, Part E)
  precisely because nothing is network-exposed.
- **Running a bridge on a separate host is out of scope for v1** (configurable later, not
  designed/tested now). If pursued, the expected changes are: (1) **expose the AS transaction
  endpoint** — bind `0.0.0.0:900X` and set the registration `url` to a reachable **HTTPS** URL;
  (2) **TLS in front** (Caddy/nginx or native) — the endpoint carries `hs_token` + inbound events/media;
  (3) **`as_token`/`hs_token` become network-bearer credentials** — strong random tokens, TLS both
  directions, a rotation procedure, never logged (I.3 redaction covers `*token*`), firewall the
  transaction port to the Synapse host, consider mTLS; (4) **bridge→Synapse client API** crosses the
  network (`homeserver.url` → `https://synapse-host:8008`, same TLS bar); (5) **NTP/chrony mandatory**
  (the AMSS TS-* +60s skew rejection); (6) **media latency/size** — tune MXC upload/download timeouts;
  (7) **threat-model re-eval** — the exposed port is a new surface and the `#304 root-on-loopback`
  non-issue **becomes a real issue**. Checklist in `docs/deployment-ops.md`; tracked as Part O #7.

### I.10 Config loading & validation (fail-fast)

- **Validate once at startup, before binding any port or registering the appservice.** Schema-validate
  with `zod`/`ajv` (TS) or `serde` + range checks (Rust): types, required fields, enum membership
  (`wechat_group_mode ∈ {mention-only, all}`), numeric ranges (`media_max_size_bytes > 0`,
  delays/caps/TTLs ≥ 0, ports 1024–65535), path existence/writability (DB dir, `media-cache` root), and
  cross-field invariants (`pacing.minDelayMs ≤ maxDelayMs`).
- **Invalid config = hard exit, never a silent fallback.** A bridge is a long-running privileged
  service (credentials, routing, DB paths); silently defaulting over a misconfiguration risks data loss
  (wrong SQLite path) or an unbounded limit (`media_max_size_bytes < 0`). On any invalid value, log a
  **single aggregated, human-readable** error listing **all** offending keys with reason + expected
  range (not just the first) and the config-file path, then **`exit(EX_CONFIG = 78)`** before opening
  listeners. The unit sets `Restart=on-failure` + `StartLimitBurst` + **`RestartPreventExitStatus=78`**
  so a config error stops instead of tight-crash-looping.
- **Absent-optional vs present-invalid:** a flag that is **absent** uses its documented Part N default
  (safe); a flag **present with an invalid value** always hard-fails. Unknown/extra keys **warn**
  (forward-compat), not fail, unless `config_strict_unknown` is on.
- **Secrets** are validated for presence/non-empty at startup (fail if a required secret is missing)
  but **never logged** (I.3 redaction).
- **`--check-config` dry-run:** load + validate + print the resolved config and exit `0`/`78` without
  starting — for CI and the `check-deps.sh` `ExecStartPre` (I.4).

### I.11 Control-room command authorization

The control room can trigger privileged actions (`!wechat login` posts a QR, `!retry-failed` re-drives
the outbox, `!list-portals` enumerates mappings), so it needs explicit authz — **not "any user in the
room."**

- **Dedicated control room ≠ portals.** A private, invite-only room owned by the AS bot (PL 100);
  members are the AS bot + explicitly-invited operator MXIDs only. Ghosts and the DSH-Movie bot are
  **not** members (unless deliberately added as an operator).
- **Two-layer authz per command:** (1) **power-level minimum** — read-only/diagnostic (`!status`,
  `!list-portals`) and state-changing (`!wechat login`, `!retry-failed`) → **PL ≥
  `control_room_min_pl_write`** (50); destructive (`!deactivate-ghost`, `!reset-portal`, any
  `!config set`) → **PL 100** (`control_room_min_pl_destructive`); never PL 0. (2) **MXID allowlist**
  (`control_room_admins`) — even at PL ≥ 50 the sender must be on the configured operator list,
  defending against a planted high-PL user and making authz explicit/auditable.
- **Commands honored ONLY in `control_room_ids`** — never in portal rooms, so a remote IM user cannot
  inject `!retry-failed` via a bridged message.
- **Reject + log + alert** on unauthorized attempts: refuse the action, log the sender MXID + command,
  emit a control-room security `m.notice` + increment a metric — never silently ignore (an unauthorized
  admin attempt is a signal).
- **No secret echo** in responses (I.3 redaction covers control-room output); `!wechat login` posts a
  single-use/TTL'd/redactable QR (D.3.1) into the invite-only room. Command args carrying MXIDs/paths
  are validated (ties into I.10 + `SANITIZE-*`).

---

## Part J. DSH-Movie integration — the platform-agnostic invariant (D6)

**Invariant:** from DSH-Movie's perspective there is **only Matrix**. DSH-Movie connects to the
local Synapse via the existing
[dsh-matrix-chat](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-chat/src/index.ts) bot, is
auto-invited to portal rooms, reads the canonical event graph, and replies into rooms. It contains
**zero** WeChat/WeCom/DingTalk code and never branches on platform. Identity/whoami conventions
follow
[dsh-matrix-identity](file:///home/robot/dsh_movie/server/plugins/dsh-matrix-identity/src/types.ts).

- **Sees (all Matrix-native):** rooms, users (ghosts + humans), `m.room.message`, media as
  `m.image`/`m.video`/`m.audio`/`m.file` with `mxc://` URIs, replies as `m.relates_to`.
- **Does:** join invited portals, read history/quotes/media, post replies. **Contract: the DSH-Movie
  bot auto-accepts invitations from a bridge AS bot** to portal rooms (an invite only sets `invite`
  state; without auto-join the G.1 step-4a re-invite cannot restore continuity after an accidental
  leave). The owning bridge forwards DSH-Movie's room messages to the remote IM (bridge-side echo
  filtering forwards the DSH-Movie bot + humans, skips its own ghosts/AS-bot).
- **Does NOT:** run any platform SDK/protocol, per-platform branching, or daemon management.
  Adding/removing/upgrading a bridge never touches DSH-Movie.

Four nuances that keep the model exact:
1. **Origin is inferable but not coupled.** Ghost IDs carry a namespace prefix
   (`@wechat_*`/`@wecom_*`/`@dingtalk_*`), so platform is visible in metadata — but DSH-Movie treats
   all as ordinary Matrix users and need not branch on it. (Bridges may set neutral display names to
   make it fully opaque.) Platform is a **room-level** property, so DSH-Movie resolves "which platform
   is this portal?" in this order (most → least authoritative): (a) the `im.matrix_china.portal` state
   event's `platform` (E.2); (b) the portal's AS-bot/creator MXID namespace (`@matrix-china-wechat:`,
   always present — the owning bridge created the room); (c) the ghost MXID prefix of bridged members
   (heuristic); (d) the room-name prefix unless `neutral_room_names` is on. Per-message MXID parsing is
   **not** the contract (bot/operator messages carry no prefix). **Capability vs policy:** mirroring
   works identically *without* any platform field — DSH-Movie never *needs* to branch; a policy layer
   *may* opportunistically read the optional state field and **must** define default behaviour when it
   is absent or `null` (neutrality mode). Room **account data is the wrong tool** for this — it is
   per-user private, not a shared room fact.
2. **Capability richness varies by origin.** Bridges normalize to a lowest-common-denominator Matrix
   event stream; a platform lacking a feature (e.g., quotes) simply won't emit that relation.
   DSH-Movie must handle presence/absence gracefully and not assume a capability exists everywhere.
3. **One portal = one remote conversation, owned by exactly one bridge.** No co-bridged room spans
   two platforms. DSH-Movie sees N rooms, each backed by a single platform conversation.
4. **The consumer-side contract is published, not assumed.** Everything DSH-Movie *owes* the bridges is
   collected in a normative **`docs/dsh-movie-contract.md`** (bridge repo): **ignore all `m.notice`**
   msgtype events (never an actionable turn — media-error placeholders, back-pressure notices); treat
   **`im.matrix_china.backfill: true`** as history/context only (readable, not actionable, G.6);
   **auto-accept invitations from a bridge AS bot** (so G.1 step-4a re-invite restores continuity); and
   **may opportunistically read `im.matrix_china.portal`** but **must define default behaviour when it is
   absent or `null`** (neutrality mode; it is a best-effort hint, E.2). These are tagged AMSS
   `NOTICE-*`/`BACKFILL-*`/`PORTAL-STATE-*` and proven by the M.7 consumer contract harness. Because a
   contract that binds the consumer must live where its implementers see it, **this doc must be mirrored
   into dsh_movie's own `dsh-matrix-chat` plugin docs** (a separate dsh_movie-side change) — it is not a
   bridge-only assumption.

---

## Part K. Licensing, attribution & versioning

- Monorepo license: **MIT**.
- `THIRD_PARTY_NOTICES.txt` + retained copyright headers for: **openclaw-china** (MIT — WeCom +
  DingTalk transport) and **agent-wechat** (MIT — WeChat protocol crates).
- **Two distinct consumption models — keep the wording precise:**
  - **`openclaw-china` (WeCom + DingTalk transport) = *vendored source*.** The TS files are **copied
    into the repo** under `packages/*/vendor/` with **MIT copyright headers retained** + a
    `THIRD_PARTY_NOTICES.txt` entry + provenance in `vendor/UPSTREAM.md` (D.2.1). This is *derivation*,
    so the MIT license text + copyright notice must ship in the distributed source.
  - **`agent-wechat` (WeChat protocol) = *crates.io dependency*.** The Rust bridge **links** the
    published crates at build time (exact-`=semver`-pinned, D.3.1) — **not vendored source**, so it is
    *consumption, not derivation*; attribution is the dependency's own MIT license, surfaced via a
    `cargo-deny`/`cargo-about` license report + `THIRD_PARTY_NOTICES.txt`.
- Add the standard "not affiliated with Tencent / DingTalk / WeChat" disclaimer; document the
  personal-WeChat ToS/ban risk prominently (Part N).

### K.1 Versioning & compatibility policy

- **Semver per bridge package** (`@matrix-china-im/*`, `matrix-china-wechat`); the monorepo tags
  releases `vMAJOR.MINOR.PATCH`. The portal state event already carries `bridge_version` (E.2) so a
  room records which bridge built it.
- **The stable contract surface = the AMSS (F.2) + `docs/dsh-movie-contract.md` (Part J nuance 4).**
  DSH-Movie depends only on the Matrix event contract, so **compatibility is judged against that
  surface**, not internal code.
- **Non-breaking (MINOR/PATCH):** additive `im.matrix_china.*` fields, new optional flags with safe
  defaults, new AMSS rule IDs, bug fixes that don't change the documented event shape. DSH-Movie must
  ignore unknown fields (it already does — Part J), so additive changes never break it.
- **Breaking (MAJOR):** removing/renaming a contract field, changing `m.notice`/backfill/portal-state
  semantics, altering ghost-MXID or namespace schemes, or any change requiring a DSH-Movie code change.
  Every MAJOR bump ships a **`CHANGELOG.md` entry marked `BREAKING`** + a **migration note** in
  `docs/dsh-movie-contract.md`, and the M.7 consumer contract-test is updated in the same PR.
- **`CHANGELOG.md`** (Keep-a-Changelog format) per release; `SECURITY.md` lists **supported versions**
  (M8.1). Vendored `openclaw-china` provenance + the agent-wechat crate pins are versioned separately
  (D.2.1 `vendor/UPSTREAM.md`, D.3.1 `docs/wechat-crates-pins.md`).

---

## Part L. Milestones (P12-M0 … M8)

- **P12-M0 — This design doc** (done on authoring) + create the `matrix-china-im` repo
  skeleton (pnpm workspace + cargo workspace + deploy/ + docs/ + LICENSE + NOTICE).
- **P12-M1 — Shared TS Matrix core** (`packages/core`): **author the AMSS (Part F.2,
  `docs/adapter-message-semantics.md`) first**, then typed contracts, portal/ghost management,
  mapping store (atomic transactional upserts), two-layer dedup, FIFO outbox, `m.relates_to`,
  media/MXC helpers, control room, `/health`, `--generate-registration`. Verifier:
  `verify-core-mapping.ts` (portal idempotency under race, dedup TTL, reply reverse-map, echo
  filter). Publishes the golden conformance fixtures (Part M.1, tagged with AMSS rule IDs) later
  consumed by the Rust core.
- **P12-M2 — DingTalk bridge (TS).** Extract KEEP files (D.1), strip the Moltbot shell, wrap behind
  `RemoteAdapter`, carry over vitest suites. Verifier: `verify-adapter-dingtalk.ts` (recorded
  fixtures, offline).
- **P12-M3 — WeCom bridge (TS).** Same against D.2. Verifier: `verify-adapter-wecom.ts`.
- **P12-M4.0 — `matrix-sdk-appservice` feasibility spike (GATE for M4).** Against a throwaway local
  Synapse + scratch registration, prove green (built-in or hand-rolled fallback) each of:
  (1) `--generate-registration` `@wechat_*` namespace accepted by Synapse; (2) transaction receiver
  fires + replayed `txnId` ignored; (3) portal creation with the exact E.2 settings; (4) ghost
  provisioning + display_name/avatar; (5) ghost text send; (6) media upload → mxc → `m.image`;
  (7) auto-invite DSH-Movie bot + operators; (8) outbound sender display-name read (G.4);
  (9) SQLite mapping survives a full restart; (10) the *published* `wechat-hub` is the pure-Rust v2
  backend — embedding needs **no container/Xvfb/official binary** (else fall back to the daemon shape,
  O1/D.3.1); (11) QR login surfaced in-process (control-room `!wechat login`); (12) pacing + 15-min
  catch-up window ported to Rust; (13) confirm whether agent-wechat's `media-cache/` **self-evicts**
  (bounded) or grows unbounded → if unbounded, the bridge media-cache janitor is required (D.3.1).
  Any FAIL with no fallback → escalate to the `axum`
  hand-rolled transaction path (Part E.1) and re-run. **M4 starts only when 1–13 are green.**
- **P12-M4 — WeChat bridge (Rust).** Stand up `matrix-sdk-appservice` + the Rust core equivalents;
  link `wechat-hub`/`wechat-protocol`; port the custody-journal/idempotent-send pattern to Rust.
  Tests: `cargo test` (protocol fixtures, mapping idempotency, echo/dedup) **plus the shared
  cross-language conformance suite (Part M.1: sender-prefix + media vectors)** + a synthetic-account
  smoke (no live WeChat).
- **P12-M5 — Appservice wiring ×3 against local Synapse.** Register all three, prove transactions
  arrive, inbound portal creation + ghost provisioning + media upload; outbound filter + loop guard +
  MXC download; retries/backoff/circuit-breaker.
- **P12-M6 — Operator control & observability.** Control-room commands per bridge (`!status`,
  `!dingtalk login`, `!wecom login`, `!wechat login`, `!list-portals`, `!retry-failed`); `/health`;
  structured logs with remote+Matrix ids; metrics markers (msg count, media failures, disconnects).
- **P12-M7 — DSH-Movie integration + e2e.** Auto-invite the DSH-Movie bot to portals; prove it
  reads/replies as a normal Matrix client (Part J). Author **`docs/dsh-movie-contract.md`** (Part J
  nuance 4) + a simulated end-to-end harness (fake adapter ⇄ fake appservice) proving the full mirror
  before any live IM test. **Consumer contract-test (G.6 #6):** the simulated portal injects backfill +
  `m.notice` + tampered-portal-state events and asserts DSH-Movie generates **no spurious replies**
  (AMSS `BACKFILL-*`/`NOTICE-*`/`PORTAL-STATE-*`); mirror the contract into dsh_movie's
  `dsh-matrix-chat` docs.
- **P12-M8 — Deployment, hardening, acceptance.** systemd units + `im-bridges.target` (+ port sweep
  in stop), optional docker-compose, Synapse `homeserver.yaml` instructions, ecosystem docs.
  Reconnect-without-corruption, oversized-media reject, duplicate/echo suppression under load,
  personal-WeChat opt-in path behind its warning. Flip Status → IMPLEMENTED once verifiers +
  typecheck + `cargo test` are green.
- **P12-M8.1 — Ecosystem/community release artifacts** (required for the matrix.org/ecosystem/bridges
  listing, O3): public MIT repo; root + per-bridge **README** with real install steps (prereqs,
  `--generate-registration`, `homeserver.yaml` wiring, systemd/docker, first-run login) **and a
  "Supported vs Experimental" + consolidated "Non-goals (v1)" section** (multi-account, multi-host,
  per-conversation override, MXC retention, ghost GC, fuzz/chaos, no-OpenClaw-migration — see Part O);
  **`.github/ISSUE_TEMPLATE/`** (`bug_report.md`, `feature_request.md`, `config.yml`); **`SECURITY.md`**
  (private vuln-disclosure, supported versions, "never paste secrets/`as_token`/`registration.yaml`",
  personal-WeChat ToS/ban warning); **`CONTRIBUTING.md`** (build/test/verify + the CI prereqs, M.4);
  **`docs/extending.md`** (add a new IM platform: implement `RemoteAdapter`, reuse the Matrix core,
  add AMSS conformance fixtures — with a minimal adapter skeleton); **`CHANGELOG.md`** + committed
  `Cargo.lock`/`pnpm-lock.yaml` (K.1/M.4); a **mautrix comparison** paragraph for reviewers (polyglot
  Rust+TS, Chinese-IM-specific, shared-core parity enforced by the AMSS rather than a shared library);
  committed `.env.example` + `.gitignore` (`*.env`, `registration.yaml`, `*.sqlite3`); and the
  **listing PR** to `matrix-org/matrix.org`.

---

## Part M. Verification & acceptance

Verifier convention (offline + deterministic), per repo:
- TS: `verify-core-mapping.ts`, `verify-adapter-dingtalk.ts`, `verify-adapter-wecom.ts`; plus
  `pnpm -r typecheck` and the carried-over vitest suites.
- Rust: `cargo test` (protocol/mapping/echo fixtures) + `cargo clippy -D warnings`.
- Appservice smoke: register against local Synapse, assert transactions + portal creation.
- End-to-end mirror: fake adapter ⇄ bridge ⇄ local Synapse ⇄ fake Matrix client, both directions.

### M.1 Cross-language conformance suite (TS ⇄ Rust parity)

Because the Rust WeChat bridge cannot reuse the TS core, behavioral parity is guaranteed by **shared
golden fixtures**, not shared code. Fixtures live once under
`packages/core/test/fixtures/{sender-prefix,media,pacing,group-admission,card}/*.json` (inputs +
expected outputs), **each tagged with the AMSS rule ID it verifies (Part F.2)**, and are
asserted by **both** `vitest` (TS) and `cargo test` (Rust); any divergence fails CI.

- **sender-prefix vectors:** `{ room member state, sender MXID, event body, config } → { expected
  outbound text }` (covers the G.4 resolution order + group/DM prefixing).
- **media vectors:** fixed input asset + expected transformed `{ mimetype, size, w/h, info }`
  (covers F.1 transcode/validate; Rust reads the same binaries into `Bytes`).
- **pacing vectors:** `{ chars, config, rng-seed } → { expected delay within band }` and
  `{ day, count, dailyCap } → { send | SendCapError }` (covers the ported `pacing.mjs`, D.3.1/Part N).
- **group-admission vectors:** `{ isGroup, mentions, quoteToSelf, wechat_group_mode } → { admit | drop }`
  (covers the @-mention / quote-reply gate and `mention-only` vs `all`).
- **card vectors:** `{ dingtalk richText / card input, dingtalk_render_cards } → { expected Matrix
  event(s): m.text+html body, m.image parts, optional custom event }` (covers G.5 CARD-1/2/3).
- **media-failure vectors:** `{ direction, failure injection (expired/corrupt/oversize/transcode),
  config } → { expected events: text part + m.notice placeholder + media_error code }` (covers F.3).
- **sanitize vectors:** `{ remote conversationName / senderName carrying control chars, newline,
  RTL/bidi override, oversize, `]:`-injection, HTML } → { expected sanitized room name / topic /
  display_name / prefixed body }` (covers G.3/G.4 `SANITIZE-*`; asserted by both TS and Rust).
- **Fixture-asset management (no git-LFS by default):** the media vectors use **small, generated,
  deterministic** assets (few-KB PNG, sub-second WAV/OGG, 1-frame MP4, tiny SILK/AMR) committed as
  normal git blobs; the oversized-media reject case **generates** its large file at test time
  (`dd`/`truncate`/in-memory `Bytes`), never a committed blob. git-LFS is a documented fallback only if
  real recorded platform media must later be committed — full policy + CI prereqs in **M.4**.

### M.2 Live smoke-test checklist (per bridge, pre-release)

Offline fixtures prove logic; this **manual** checklist proves the real platform handshake + real-Synapse
registration, run against a real Synapse + Element on the target host (WeChat: a dedicated replaceable
account — ban risk). Captured as a per-bridge `SMOKE.md` + `docs/deployment-ops.md`.

- **A. Registration/boot:** `--generate-registration` accepted by Synapse (namespace regex OK); bridge
  boots; `/health` 200 with `synapse:true`; AS-bot MXID provisioned; a replayed `txnId` ignored.
- **B. Auth/login:** real login per platform (DingTalk Stream / WeCom WSClient / WeChat QR via
  `!wechat login`); brief network kill → auto-reconnect, `/health` recovers, **no duplicate portal**.
- **C. Inbound:** 1:1 message → correct ghost sender + name/avatar; a group message respects
  `wechat_group_mode`; each media type (image/voice/video/file) → playable `m.*` with `mxc://`; a
  remote quote → `m.relates_to`.
- **D. Portal/membership:** exact E.2 power-levels/`history_visibility`/`join_rules`;
  `im.matrix_china.portal` state present with correct `platform`; DSH-Movie bot + operators auto-invited.
- **E. Outbound:** an Element (human) message → remote with `sender_prefix` (G.4); a DSH-Movie reply →
  remote; outbound `mxc://` media → viewable remotely; outbound quote → native remote quote; **echo
  guard** (own ghost/AS-bot not re-forwarded → no loop).
- **F. Resilience:** duplicate platform push → single Matrix event; **full process restart
  mid-conversation** → no loss/dup, mappings intact.
- **G. Control/observability:** `!status`/`!list-portals`/`!retry-failed`/`!login` work; stall detection
  fires when the socket is wedged but the process is alive; **logs redact secrets**.
- **H. Cleanup:** `stop.sh` stops only the bridge (PID-file path); the port-sweep **refuses** to kill a
  foreign process on the port (I.5).

### M.3 Cross-bridge interference tests (concretizes acceptance #8)

1. **Namespace disjointness:** `@wechat_*`/`@wecom_*`/`@dingtalk_*` mutually exclusive; **negative** —
   provisioning `@wechat_x` with the *wecom* AS token is rejected.
2. **AS-token isolation:** bridge A's token cannot send as B's AS-bot or provision in B's namespace.
3. **Transaction routing:** an event in a WeChat portal is **not** pushed to WeCom/DingTalk
   `PUT /transactions`; each bridge's txn log only sees its own rooms.
4. **No room-sharing/routing leak:** the same remote conversation id on two platforms → **two distinct
   rooms**; an inbound on one portal never appears in the others.
5. **Outbound cross-delivery:** a Matrix message in the DingTalk portal is forwarded **only** to
   DingTalk; the other outboxes are untouched.
6. **Shared-resource contention:** separate SQLite/ports (9001-9003)/env → all three run concurrently
   with no collision; each `/health` independent.
7. **Regex over-match (E.1 bug):** regexes anchored/escaped so a localpart valid for one bridge is not
   valid for another.
8. **Dedup includes platform:** an identical `remoteMessageId` on two platforms does not collide
   (`(platform, remoteMessageId)`).
9. **Restart isolation:** restarting one bridge doesn't disturb the other two's portals/transactions.

**Acceptance criteria:**
1. A WeChat/WeCom/DingTalk message appears in its Synapse portal with correct ghost sender, text,
   media, and quote context.
2. A Matrix-client message in the portal is delivered back to the IM, prefixed per config.
3. Duplicate pushes / platform echoes never create duplicate Matrix events.
4. Media flows both directions within platform limits (oversized rejected cleanly).
5. Adapter disconnect/reconnect (and full-process restart) does not corrupt mappings or duplicate
   portals, and never loses/duplicates a message.
6. Each bridge is controllable from its control room; `/health` reflects adapter status.
7. The Synapse event graph is complete enough for DSH-Movie — which remains platform-agnostic — to
   retrieve history, quotes, and media.
8. Three appservices coexist on one Synapse with disjoint namespaces and no cross-bridge interference.
9. The TS and Rust cores pass the identical conformance fixtures (Part M.1) for sender-prefixing and
   media handling — byte-for-byte behavioral parity.
10. Portal rooms are created with the exact E.2 power-levels / `history_visibility` / `join_rules`,
    and the P12-M4.0 spike checklist is fully green before M4.
11. A media failure (expired/corrupt/oversize/transcode) never drops the whole message: the text part
    survives and an `m.notice` placeholder with `im.matrix_china.media_error{code}` is emitted (F.3);
    DSH-Movie does not treat it as an actionable turn.
12. The M.3 cross-bridge interference cases all pass: disjoint namespaces, no transaction/routing leak,
    no cross-delivery, platform-scoped dedup, and independent restart (acceptance #8, concretized).

### M.4 CI environment & prerequisites

- **FFmpeg on BOTH test jobs (hard prereq).** The M.1 media + media-failure vectors invoke the F.1
  transcode path, which shells out to `ffmpeg` (TS `fluent-ffmpeg`; Rust `tokio::process::Command`,
  I.4) — so **both the TS and the Rust CI job** must install it, not just WeChat/Rust. On
  `ubuntu-latest` (= the Ubuntu 22.04 target): `sudo apt-get update && sudo apt-get install -y ffmpeg`
  as a pre-test step; log `ffmpeg -version`.
- **Version-sensitivity caveat.** Transcode output can vary across ffmpeg majors, so media vectors
  assert on **stable metadata** (mimetype, w/h, duration, presence) rather than exact bytes where codec
  output is version-sensitive — or pin the CI ffmpeg to the fixture-generation version.
- **Toolchains.** TS jobs: Node + pnpm (`pnpm -r typecheck`, vitest); Rust job: stable toolchain +
  `cargo test` + `cargo clippy -D warnings`.
- **Job split — keep default CI offline + deterministic.** The conformance/unit jobs (M.1, M.3) need
  only ffmpeg + toolchains (no network, no Synapse). A **local Synapse** is required only for the
  heavier appservice-smoke (M.2/M.5 wiring) → run it as a **separate gated/manual job**, so the default
  PR CI stays fast and hermetic.
- **Fixture assets — git-LFS fallback only.** Default = small/synthetic blobs + generate-at-test-time
  for oversized (M.1). If real recorded platform media must be committed: `git lfs install` prereq +
  `.gitattributes` globs (`packages/core/test/fixtures/**/*.{png,jpg,mp4,ogg,wav,amr,silk,webm}`) +
  `actions/checkout` `lfs: true` + note the LFS quota. All prereqs documented in `CONTRIBUTING.md`.
- **Committed lockfiles (reproducible builds).** The bridges are **deployable apps, not libraries**, so
  **`Cargo.lock` + `pnpm-lock.yaml` are committed** and CI builds from them (`cargo test --locked`,
  `pnpm install --frozen-lockfile`). A lockfile change requires a green build + the vuln scan below.
  (The agent-wechat crates are additionally exact-`=semver`-pinned, D.3.1.)
- **Dependency vulnerability scanning (CI gate).** TS: `pnpm audit` (+ Dependabot/Renovate or OSV);
  Rust: `cargo-audit` (RustSec) + `cargo-deny` (advisories + license + duplicate-crate checks). Run on
  every PR and on a schedule; **fail the merge on a high/critical advisory** (or an approved
  `audit-ignore`/`deny.toml` exception with a tracked issue). Vendored `openclaw-china` security
  advisories are handled by the expedited D.2.1 re-sync path.

### M.5 Future testing — fuzz & chaos (out-of-scope for v1)

Deferred hardening track (v1 = deterministic fixtures + offline verifiers + manual smoke; fuzz/chaos is
non-deterministic and doesn't fit the offline CI default). Tracked as Part O #8.

- **Fuzzing — prove the boundary fails safe.** Inject **malformed inbound events** (truncated/invalid
  JSON, missing/wrong-typed fields, oversized strings, bad MXIDs, hostile mention structures) and
  **corrupted media payloads** (truncated files, wrong magic bytes, codec mismatch, oversized, malicious
  image headers); assert the adapter **never crashes the process and never corrupts mappings** —
  `classifyError` → drop/placeholder (hardens F.3 + the D.2.1 `classifyError` seam). Tools:
  `cargo fuzz`/libFuzzer (+ AFL++) for the Rust WeChat boundary; `fast-check` (property-based) /
  `jsfuzz` for the TS core.
- **Chaos — prove the recovery ladder + replay-safety.** Random socket kills mid-stream, Synapse
  429/5xx injection, clock-skew injection (exercises the AMSS `TS-*` +60s rule), disk-full on
  SQLite/`media-cache`, `SIGKILL` mid-outbox (exercises D7 replay-safety), transaction-replay storms —
  assert the I.1 recovery ladder holds and no loss/dup/corruption results.
- **Invariant:** against a hostile/buggy remote IM or homeserver the bridge **degrades gracefully**
  (placeholder + metric + alert), never crash-loops or corrupts state.

### M.6 Release criteria & per-platform maturity gate

A version is **production-ready** only when the offline verifiers (Part M), `pnpm -r typecheck`,
`cargo test` + `cargo clippy -D warnings`, the M.1 cross-language conformance suite, the M.3
cross-bridge interference cases, the dependency vuln scan (M.4), and the M.2 live smoke for the target
platform are all green. Maturity is **per-platform**, not per-repo:

| Platform | Maturity | Gate to ship as production-ready |
|---|---|---|
| **DingTalk** | **Production-ready** | official Stream API; M.2 smoke + conformance green; on by default |
| **WeCom (企业微信)** | **Production-ready** | official WS API; M.2 smoke + conformance green; on by default |
| **personal WeChat (个人微信)** | **Experimental — never production-ready in v1** | unofficial protocol + ToS/ban risk; stays behind `allow_personal_wechat` (**off**); lab/test only, dedicated disposable account |

- **Hard rule — experimental forever within v1:** personal-WeChat is **never** labeled production-ready
  for the entire v1 lifecycle, **no matter how well the code or tests pass** — its status is permanently
  capped at *experimental* because the risk is **account ban / ToS violation, not code quality**, and no
  amount of green tests reduces that risk. Promotion out of experimental is a **separate future
  decision** (a v2+ change-request), never a v1 release-gate outcome. The README "Supported vs
  Experimental" section (Part C) and the Part N risk register must agree with this table; the
  doc-header `Status:` flips to IMPLEMENTED only for the production-ready platforms (DingTalk/WeCom).
- **Per-bridge release:** each bridge is versioned + released independently (K.1); a green DingTalk
  release does not imply WeChat is shippable, and vice-versa.

---

## Part N. Feature flags & risk register

**Flag scope (v1): every flag is bridge-instance-global** — one value per process, applied uniformly to
all portals that bridge owns. Because each platform is its **own** bridge process with its **own**
config (D2), "per-platform" differences (e.g. replies on for DingTalk, off for WeCom) are achieved by
setting the flag differently in each bridge's config — **no override mechanism needed**.
**Per-conversation / per-room / per-account override within one bridge is a deferred NON-GOAL**
(Part O #9); it would need a persisted `portal_overrides` table + a control-room `!config set` command +
precedence (room > bridge > default).

Config flags (default in parentheses): `enable_replies` (on), `enable_edits` (off),
`enable_reactions` (off), `backfill_on_create` (off), `media_max_size_bytes` (platform default),
`sender_prefix` (on), `allow_personal_wechat` (**off**), `portal_history_visibility` (shared),
`portal_join_rules` (invite), `neutral_room_names` (off), `operator_power_level` (50),
`dsh_bot_power_level` (50). WeChat-bridge-only flags: `wechat_group_mode` (**mention-only** | `all`),
`pacing.minDelayMs` (1200), `pacing.maxDelayMs` (4000), `pacing.perCharMs` (20), `pacing.dailyCap`
(400), `media_caption_window_ms` (5000), `text_media_window_ms` (1500), `health_stall_threshold_ms`,
`probe_interval_ms`, `watchdog_sec`, `wechat_qr_ttl_sec` (180, QR-login expiry/cleanup — D.3.1),
`mention_only_track_participants` (**off**, deferred — roster-ghost dropped group senders, G.1 step 5).
Deployment flags (Part I.2–I.5): `synapse_ready_timeout_sec`
(60), `stop_grace_sec` (10). Pacing + group-mode are **WeChat-only** ban-risk mitigations
(DingTalk/WeCom are official APIs → pacing off). `wechat_group_mode: all` mirrors every group message
into the portal; `mention-only` (default) bridges only @-mention / quote-reply-to-bot, matching the
inherited `openclaw-wechat-native` gate — **non-mention senders are never ghosted**, and quotes to
unmirrored messages use the QUOTE-* text fallback (G.1 step 5/6). Receiving-all is low ban-risk (the
risk is outbound volume, handled by pacing + `dailyCap`). `agent-wechat` crates are pinned to an
**exact semver** (`=`) in `[workspace.dependencies]` + `docs/wechat-crates-pins.md` (D.3.1).
DingTalk-bridge-only flags: `dingtalk_render_cards` (**off**),
`card_fallback_to_text` (**on**, forced), `dingtalk_card_stream_max_ms` (120000),
`dingtalk_card_stream_idle_ms` (30000), `dingtalk_card_stream_max_chars` (20000) — see G.5.
TS-adapter inbound flags (D.2): `inbound_queue_max` (1000), `inbound_overflow_policy` (drop_oldest);
WeCom WS `reconnect_initial_ms` (1000) / `reconnect_max_ms` (30000) / `heartbeat_ms` (30000) surfaced
from upstream `config.ts`. Portal/integration flags: `emit_portal_state`
(**on** — the `im.matrix_china.portal` room state marker; forced `platform:null` under
`neutral_room_names`), `autoinvite_operators` (**on** — invite `autoInviteUsers` operator MXIDs at PL
`operator_power_level`), `backfill_limit` (e.g. 200 messages; caps `backfill_on_create` depth, G.6).
Media-failure flags (F.3): `media_downscale_oversize` (**on** for images, off for video),
`media_passthrough_on_transcode_failure` (**off**), `media_all_or_nothing` (**off**), `media_retry_max`
(3), `thumbnail_gen_timeout_ms` (5000, thumbnail failure = skip-only). WeChat media-cache flags (D.3.1,
bounded janitor; gated by M4.0 #13): `wechat_media_cache_max_bytes` (536870912 = 512 MiB; `0` disables),
`wechat_media_cache_max_age_sec` (604800 = 7d), `wechat_media_cache_grace_sec` (300), optional
`media_cache_min_free_bytes`. **MXC retention is a non-goal** — delegated to Synapse (F.3).
Profile-cache flags (G.4): `profile_cache_ttl_ms` (900000), `profile_negative_ttl_ms` (300000),
`profile_fetch_max_concurrency` (4), `profile_fetch_rate_per_sec` (10). Re-invite flags (G.1 step 4a):
`reinvite_on_leave` (**on**), `reinvite_max_attempts` (3, operators; high/unbounded for the DSH-Movie
bot), `reinvite_cooldown_ms` (600000). Observability flags (I.6/I.8): `metrics_prometheus_enabled`
(**on** in production — Prometheus `/metrics` on the loopback transaction listener), optional
`metrics_port` (default = same listener), `log_level` (`info`; pino NDJSON, no pretty-print in prod).
Portal-state flags (E.2): `portal_state_reassert` (**on** — bounded self-heal re-emit of
`im.matrix_china.portal` on detected drift), `portal_state_reassert_cooldown_ms` (300000 — anti
edit-war cooldown). Config-validation flags (I.10): `config_strict_unknown` (**off** — warn, don't
fail, on unrecognized keys); startup exits `EX_CONFIG=78` on any invalid present value (no silent
fallback). Control-room authz flags (I.11): `control_room_ids` (rooms where commands are honored),
`control_room_admins` (operator MXID allowlist), `control_room_min_pl_read` (50),
`control_room_min_pl_write` (50), `control_room_min_pl_destructive` (100). Deferred:
`portal_alias_template` (**off**, E.2).

| Platform | Group? | API type | Source | Risk |
|---|---|---|---|---|
| **DingTalk** | ✅ DM+group | ✅ official Stream | openclaw-china (MIT), in-process TS | Low — production adapter |
| **WeCom (企业微信)** | ✅ DM+group | ✅ official WS | openclaw-china (MIT), in-process TS | Low — production adapter |
| **personal WeChat (个人微信)** | ✅ DM+group (@-mention/quote) | ❌ unofficial (linked-device) | agent-wechat (MIT) linked into a Rust bridge | **High** — WeChat-ToS/account-ban; unofficial protocol can break; embedded-vs-daemon shape unverified (M4.0 #10); opt-in only |

Decision: **DingTalk + WeCom** are the two supported production adapters, on by default. Personal
WeChat is a real, buildable lane (native Rust reuse) but stays gated behind `allow_personal_wechat`
(**off**) with an explicit ToS/ban warning; enable only with a dedicated, replaceable account.

---

## Part O. Open decisions (before M1)

1. **WeChat integration shape**: embed `wechat-hub`/`wechat-protocol` natively in the Rust bridge
   (recommended — true single process, no daemon) vs run the `agent-wechat` daemon and keep a thin
   Rust/HTTP-SSE client. Native embedding is preferred now that the bridge is Rust, **but it is
   contingent on M4.0 #10** confirming the published `wechat-hub` is the pure-Rust v2 backend (no
   container/Xvfb/official binary); if not, fall back to the daemon shape (D.3.1).
   **Contingency if the M4.0 spike fails (timeline/milestone impact):** the daemon shape is a
   **first-class supported deployment option, not a setback** — the D.2.1/D.3.1 adapter seam isolates
   the WeChat backend behind `RemoteAdapter`, so **Parts F/G/H (core, AMSS, persistence) and the
   WeCom/DingTalk bridges are completely unaffected**. Only the WeChat *packaging* changes: M4 swaps
   "link `wechat-hub` in-process" for "spawn/supervise the `agent-wechat` daemon on loopback + a thin
   Rust HTTP-SSE client" (the daemon is already the upstream-supported path). Net effect: **no
   re-architecture, ~1–2 days of packaging/reconnect work added to M4**, plus one documented extra
   process + loopback port in `deployment-ops.md` (a systemd unit for the daemon, loopback-only, I.9).
   The decision point is **M4.0 #10**; the fallback is **pre-authorized** so the project is never
   blocked on the spike result.
   **Freeze resolution (O1):** the spec **locks the decision rule, not a premature single choice** —
   **primary = native embed**, **pre-authorized fallback = daemon-mode**, final selection at **M4.0
   #10**. Both shapes are already fully specified (adapter seam D.2.1/D.3.1; systemd unit + loopback
   port in I.2/I.9 + `deployment-ops.md`), so **M0 skeleton generation is identical either way** — the
   choice affects only M4 WeChat packaging. This is the correct freeze state: an evidence-gated
   decision with a pre-authorized fallback, not an unresolved design question.
2. **`matrix-sdk-appservice` maturity** — *resolved in Part E.1*: it is a thin wrapper over the
   mature `matrix-sdk` `Client`; room creation / ghost send / MXC upload come from `matrix-sdk`, the
   bridge store is our own SQLite, and the escape hatch is a ~200-line `axum` transaction route. The
   only residual open item is to **run the P12-M4.0 spike** to confirm green before M4.
3. **Repo home, names & ecosystem readiness**: confirm the GitHub org/owner for
   `matrix-china-im`, and verify availability of `@matrix-china-im/*` (npm) and
   `matrix-china-wechat` (crates.io) before M0. Name availability is necessary but **not sufficient**
   for the matrix.org/ecosystem/bridges listing — that also requires the public-repo + README(install)
   + issue-template + SECURITY.md artifact set, tracked as **M8.1**.
   **Hard pre-M0 gate + naming-fallback contingency.** M0 (repo skeleton) **cannot start** until the
   org/owner is chosen and all three name surfaces are confirmed free (GitHub org/repo, the npm
   `@matrix-china-im/*` scope, crates.io `matrix-china-wechat`). These names appear in the registration
   templates, `package.json`/`Cargo.toml`, systemd units, and docs, so a late rename is costly — if any
   surface is taken, adopt the **pre-agreed fallback scheme consistently across all of them**: npm scope
   `@<org>/matrix-china-*` (org-scoped, effectively always available), crates.io
   `matrix-china-im-wechat` or `<org>-matrix-china-wechat`, repo `<org>/matrix-china-im`. The
   chosen names are recorded here + in `docs/wechat-crates-pins.md` **before M0**. *Action owner: design
   owner, due before M0.*
   **Concrete names (final + fallback), locked for freeze** *(availability snapshot checked 2026-08-09;
   names are first-come-first-served, so the owner re-confirms live at M0)*:
   - **GitHub repo** — final `matrix-china-im`; fallback `<org>/matrix-china-im`.
     Snapshot: org/user `matrix-china-im` **free** (HTTP 404).
   - **npm scope** — final `@matrix-china-im/*`; fallback `@<org>/matrix-china-*`. Snapshot:
     `matrix-china-im-core` **free** (registry 404); the scope requires creating an npm org named
     `matrix-china-im`.
   - **crates.io** — final `matrix-china-wechat`; fallback `matrix-china-im-wechat` or
     `<org>-matrix-china-wechat`. Snapshot: **unverified** — the registry blocked the automated check
     (HTTP 403); no evidence it is taken, though a similar `matrix-bridge-wechat` v0.1.0 exists (no name
     conflict).
   **Owner action at M0:** pick the final GitHub org, re-confirm all three surfaces live, and record the
   confirmed values here + in `docs/wechat-crates-pins.md` before generating the skeleton.
   **FINAL (locked at freeze, 2026-08-09, Kan Deng):** GitHub owner = **`kandeng`** (personal account),
   repo = **`matrix-china-im`** → `https://github.com/kandeng/matrix-china-im`; npm scope
   **`@matrix-china-im/*`**; crates.io **`matrix-china-wechat`**. *Rename applied (amendment v1.0.1, 2026-08-09):* the body
   previously used a `-bridges` suffix for the monorepo; every occurrence is now renamed to the repo
   slug **`matrix-china-im`**, matching the created + verified public repo
   `https://github.com/kandeng/matrix-china-im`, so the frozen spec is internally consistent. The
   fallback scheme (above) applies if the npm or crates slugs are taken at M0.
4. **Ghost namespace regex** — *resolved (E registration checklist)*: `namespaces.users` =
   `@wechat_.*`, `@wecom_.*`, `@dingtalk_.*`, each `exclusive: true`; the literal prefix + `_`
   delimiter is pairwise non-overlapping, remote ids are encoded to a Matrix-legal collision-free
   suffix, the AS bot uses `sender_localpart`, and startup validates exclusivity + a pairwise-overlap
   test (M.3 #1/#7). Still open: whether to set **neutral display names** (Part J nuance 1) — platform
   exposure is layered via the `im.matrix_china.portal` state event (`emit_portal_state`, on),
   suppressed to `platform:null` under `neutral_room_names`. **Resolved:** the exact
   `im.matrix_china.portal` JSON-Schema is now fixed in **E.2** (normative copy in the AMSS
   `PORTAL-STATE-*` + `docs/dsh-movie-contract.md`); `neutral_room_names` defaults **off** and only
   nulls `platform`, it never removes the event.
5. **DSH-Movie auto-invite list** — *resolved in E.2*: `autoInviteUsers` is an ordered MXID → PL map =
   the DSH-Movie bot (always) + operator MXIDs (at `operator_power_level`, gated by
   `autoinvite_operators`). **The concrete operator MXIDs are a deployment-time parameter, not a
   design-time constant** — they are unknown until a real homeserver/domain exists, so the spec fixes
   only the *structure* and defers the *values*. `deployment-ops.md` documents how to populate
   `autoInviteUsers` per environment (the DSH-Movie bot MXID + each operator's full MXID `@user:domain`,
   ordered, with the PL each gets), the unknown-MXID-is-non-fatal rule (E.2), and that the list is
   reconciled on every inbound (G.1 step 4a). No design change is needed once the values are known.
   *Action owner: ops, at deploy time.* **Freeze: resolved-as-documented** — the structural contract is
   final and no hard-coded MXIDs belong in the spec; checkbox marked done.
6. **Personal-WeChat multi-account** — *non-goal for M1–M8 (D.3)*: one bridge process = one account;
   the blocker is `@wechat_.*` namespace exclusivity on a shared Synapse. Open for a future cycle:
   whether to support N accounts via per-account namespace suffixes (`@wechat_<acct>_*`) + one shared
   binary, or keep the N-isolated-instances-per-homeserver model. Defer unless a concrete need appears.
7. **Multi-host deployment (bridge ≠ Synapse host)** — *non-goal for v1 (I.9)*: v1 is single-host over
   loopback. Open for a future cycle: formally support a remote bridge (exposed HTTPS transaction
   endpoint + TLS, network-bearer `as_token`/`hs_token` hardening, NTP, threat-model re-eval of the
   loopback "non-issues"). Defer unless a concrete need appears.
8. **Fuzz & chaos testing** — *out-of-scope for v1 (M.5)*: v1 relies on deterministic fixtures +
   offline verifiers + manual smoke. Open for a future hardening cycle: property/fuzz testing
   (`cargo fuzz`/libFuzzer, `fast-check`/`jsfuzz`) of malformed inbound events + corrupted media, and
   chaos injection (socket kills, Synapse 429/5xx, clock-skew, disk-full, SIGKILL mid-outbox,
   txn-replay storms) to prove the boundary fails safe and the I.1 recovery ladder + D7 replay-safety
   hold. Defer unless robustness gaps appear.
9. **Per-conversation flag override** — *non-goal for v1 (Part N flag scope)*: flags are
   bridge-instance-global; cross-platform differences use separate per-process configs. Open for a
   future cycle: per-room/per-account overrides via a persisted `portal_overrides` table
   (`(platform, remote_conversation_id) → {flag: value}`) + a control-room `!config set <room> <flag>
   <value>` admin command (PL 100, I.11) + precedence room > bridge > default. Defer unless a concrete
   need appears.
10. **No migration from a prior OpenClaw IM deployment (greenfield non-goal).** These bridges are
    **greenfield / fresh-start only**: they **will not import or migrate any existing OpenClaw portal,
    ghost, or room-mapping data** — there is no legacy bridge state to carry over. `openclaw-china` is
    the *vendored transport source* (D.1/D.2), not a prior deployment of these bridges, and DSH-Movie is
    **already Matrix-only** (Part J invariant) so it needs no migration either. A fresh deploy
    provisions all portals/ghosts/mappings from scratch (first inbound message → resolve-or-create,
    G.1). Documented as a README non-goal; revisit only if a real prior-bridge install base appears.

---

## Amendments (post-freeze change log)

> Once this spec is **FROZEN**, every change is recorded here as a dated entry (newest first) with the
> affected Part(s), the reason, and the approver — **no ad-hoc editing of frozen sections** (see the
> header sign-off gate). Pre-freeze edits are not logged here.

| Date | Spec version | Parts affected | Change | Requested by | Approved by |
|---|---|---|---|---|---|
| 2026-08-09 | `v1.0.1` | title, Scope, Part C, Part D, Part L (M0), Part O #3 | **Repo rename** `matrix-china-im-bridges` → `matrix-china-im` throughout the body to match the created GitHub repo `kandeng/matrix-china-im` (verified public 2026-08-09); doc-only, non-breaking. | Kan Deng | Kan Deng |
| 2026-08-09 | `v1.0.0` | header, Part O, Part C | **Freeze**: PROPOSED → FROZEN (final spec). Solo sign-off (Kan Deng) across all three roles; all Part O items resolved or accepted as v1 non-goals (#6–#10 accepted); O3 final names locked (GitHub `kandeng/matrix-china-im`, npm `@matrix-china-im/*`, crates `matrix-china-wechat`). | Kan Deng | Kan Deng |
