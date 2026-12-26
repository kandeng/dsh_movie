# dsh_movie System Architecture

- Nature: conceptual design and decision rationale — **not** an implementation or code-detail reference.
- Synthesizes the four phase design documents in `doc/design/` (Phase 1 feasibility, Phase 2 client & protocol, Phase 3 canvas & agent scripting, Phase 4 canvas & shell port).
- Audience: a reader who wants to understand *why the system is shaped the way it is*, and the trade-offs behind its arguable choices.

## 0. At a glance

dsh_movie is a collaborative, chat-driven movie-production system. A browser client talks to a **DeepSeek Harness (DSH)** host that is built almost entirely out of plugins, with **Matrix/Synapse** as the single identity and chat authority and **all model inference delegated off-host**. Three communication "legs" carry every client↔server interaction behind one typed SDK.

```mermaid
graph TB
    subgraph Browser
        UI[Vue client: app shell, chat, canvas]
        SDK[Client SDK: one typed surface, one auth principal]
        UI --> SDK
    end
    SDK --> A[Leg A: Matrix CS API]
    SDK --> B[Leg B: ComfyUI-protocol execution channel]
    SDK --> C[Leg C: DSH gateway RPC + WS mux]
    A --> SY[(Synapse homeserver: identity + chat + media)]
    B --> HOST[DSH host, movie profile: plugins]
    C --> HOST
    HOST --> INF[Off-host inference providers over HTTPS]
    HOST --> SY
```

The rest of this document expands the framing (plugins), then authentication, the three legs, the canvas, the session/governance model, the server and client loops, and the movie pipeline.

## 1. Framing: DSH/Cordis — everything is a plugin

DSH is built on the **Cordis plugin kernel**. The defining idea is that *there is no privileged core*: the agent loop, session log, tool registry, model adapters, identity, and gateway are all plugins. A plugin is an object that injects services and applies itself to a context; services claim stable keys (`ctx.sessions`, `ctx.llm`, `ctx.tools`, `ctx.credentials`, `ctx.subagents`, `ctx.jobs`, …); events are typed with dispatch modes; and every registration is a **reversible effect** (clean teardown on unload).

A running `dsh` is a **plugin tree composed at boot from ordered layers** — a *profile* stacks *bundles* plus `cordis.patch.yml` overrides plus out-of-tree plugins. dsh_movie defines a `movie` profile = `dsh-base` + our own plugins (`dsh-matrix-identity`, `dsh-matrix-chat`, `dsh-movie-gateway`).

**Why this matters conceptually:** it explains every downstream decision. Identity, chat transport, the canvas protocol, and the RPC gateway are not "features of a monolith" — they are independent plugins that can be added, replaced, or removed without touching a kernel. It also explains a recurring constraint: an **out-of-tree, run-from-source plugin cannot always use DSH's native generated surfaces** (see the `@Remote` fallback in §2 and §6). This single framing is the reason the system could adopt Synapse, ComfyUI's protocol, and a Vue canvas as *swappable adapters* rather than core rewrites.

## 2. Identity & authentication: Synapse as the sole authority

### 2.1 The identity gap and the inversion

DSH ships **no user-account subsystem** — its `identity` package provides only an anonymous per-installation correlation id. dsh_movie therefore does not build accounts; it **fills the gap with Synapse** (Matrix), adapted into a plugin.

This is a deliberate **inversion of the common pattern** in which a web-app account store (such as `better-auth`) is primary and Matrix is only a shadow identity. In dsh_movie, **Synapse is the only identity store** and there is no separate website-account layer. The decision: *no JavaScript "FastAPI-Users" equivalent is needed* — Synapse's Client-Server API + Admin API + `homeserver.yaml` policy already cover registration, login, password hashing/reset, email verification, user CRUD, and rate limiting; MAS/OIDC covers future SSO. The plugin does **only adaptation**: provisioning idempotency, token introspection/brokering, principal mapping, and events.

### 2.2 Where credentials live

| Field | Source of truth | Notes |
|---|---|---|
| User ID | Synapse | Matrix `@localpart:server`; UI shows bare localpart |
| Password | **Synapse only** | Hashed in Synapse's DB; **never leaves Synapse**, never stored by us |
| Nickname / Avatar | Synapse | `m.profile` (displayname, `mxc://` avatar); no duplicate profile store |
| Email | Synapse | `threepids`; enforced by homeserver policy |
| Secrets (admin token, brokered tokens) | DSH | `ctx.credentials` = `credentials-local` private YAML readable only by the same OS user; config holds **names, never values** |
| AI provider credentials (LLM / video / image / TTS keys) | `.env` + `provider-registry.json` | Resolved **by name** (`apiKeyEnv`) through the credentials seam / launch env — never by value; brand-neutral name (`LLM_API_KEY`, …) with a `BAILIAN_*` fallback. See §6.5 |
| Product extras (quota/ownership/billing) | dsh_movie | Deferred; not part of the identity story |

**Explicitly — where the data physically lives:** all user-facing identity data (login name, password, and profile) is stored by the **Matrix/Synapse homeserver, not by DSH**. It lives in **Synapse's own database** — SQLite in development, a self-provisioned **PostgreSQL** in production (the dev→prod switch is a one-way `synapse_port_db` migration, not a config flip). That PostgreSQL belongs to Synapse. **DSH runs no relational database of its own for identity** and never stores a login name, password, or profile field; passwords are hashed inside Synapse and never leave it. 

The only things DSH persists are *non-user* operational secrets (the Synapse admin registration token and any brokered tokens) in the `ctx.credentials` local YAML file, plus non-identity durable state (append-only session logs and per-room workspace files). A future separate PostgreSQL schema may hold product extras (quota/ownership/billing) — but never credentials or profile data, and Synapse's schema is never shared or touched.

Rejected alternatives for auth: (a) a DSH-native account store (re-implements hashing/reset/email and loses Matrix integration); (b) MAS/OIDC as the product IdP now (a valid *later* upgrade; the plugin seam is unchanged); (c) keeping a separate web-app account store such as `better-auth` (explicitly excluded).

### 2.3 Two authentication modes

- **Mode A (brokered):** client calls a login method; the plugin logs into Synapse, stores the brokered Matrix token as a credential, and returns an opaque DSH session token.
- **Mode B (direct — the default):** the **browser logs into Synapse itself** (matrix-js-sdk) and presents the **Matrix access token** with every DSH call; the host **introspects it via `whoami` (cached)** and maps the Matrix user to a principal `matrix:<mxid>`.

Mode B makes the browser the trust anchor and means there is **no second login and no JWT of our own** — one credential (the Matrix token) authenticates all three legs.

**Single entry point:** in dsh_movie the **only** surface where a user registers or logs in is the **Account page** — there is no separate login dialog, pop-up, deep-link, or any other route that authenticates. Both registration and login go straight from that page to Synapse (Mode B). Mode A is defined only as a brokered-token variant for completeness; it is **not** an additional user-facing access path.

### 2.4 The `@Remote` fallback (an arguable decision)

DSH's native API surface is the **Typert `@Remote` gateway**: services mark methods `@Remote`/`@RemoteScope`, a build step generates strict Host/Client contracts, and calls flow over `POST /api/<ns>/<method>` + a multiplexed WebSocket, each naming a **Peer** principal, gated by `ctx.remoteAccess.decide()` role policies.

The catch: **native `@Remote` generation cannot be fed by an out-of-tree, run-from-source plugin** — the Connection client requires pre-generated `lib/typert.remote-client.*` artifacts and refuses to mount source (SRC) descriptors that lack strict codecs.

dsh_movie therefore uses the documented **fallback**: a **plugin-owned `/auth/*` loopback HTTP listener** (port 8787). The browser presents its Matrix token; the host introspects it and maps it to a principal, and resolves the caller's **room role** (`host` / `member` / `none`, **fail-closed**). Production front-names this listener behind Caddy and tightens the allowed origin; **the endpoint contract stays the same**. This preserves Synapse as the sole identity authority and leaves the native-`@Remote` seam unchanged for a future upgrade.

### 2.5 Isolation & access control (per-room, server-side)

The isolation unit is the **room**, not the user: **one chatroom == one session == one per-room workspace directory on the host** (committed graph history + the host's uncommitted draft), and the chat relay serializes each room's messages into its own agent inbox.

Access control is a **two-step, per-room** mechanism — authenticate, then authorize — enforced by the plugin-owned gateway (§2.4) rather than by DSH's native Typert scoping:

1. **Step 1 — Identity (authentication).** The gateway introspects the caller's Matrix access token to a **principal `matrix:<mxid>`**. This establishes *who* is calling.
2. **Step 2 — Authorization (per-room permission).** Every graph/workspace/movie call is then gated by the caller's **room role** (`host` / `member` / `none`) resolved from Matrix power levels. This establishes *what* that principal may do in that room.

The two steps are tied together by a **fail-closed** default: if the token cannot be introspected, or the role cannot be resolved from power levels, the result is `none` (deny). So no call passes without both a resolved identity and a resolved room role — which is why this replaces DSH's native Typert scoping rather than layering on top of it.

There is **no per-user workspace and no `@RemoteScope('user')` scoped Context** in the as-built system — those were Phase-1 feasibility aspirations that the native-`@Remote` fallback (§2.4) made moot. (This room-level model — not the browser cache — is the real isolation boundary; see §5 and §7.3.)

## 3. Three legs, one SDK

Two questions drove the protocol design.

**Q1 — Do we need a direct client↔server channel in addition to Matrix chat?** Yes. Matrix's CS API is purpose-built for chat/rooms/media/presence, but is a poor fit for canvas control, agent steer/stop/approval, asset CRUD, registry manifests, and quota/billing. Those need a direct RPC/WS channel — **Leg C**.

**Q2 — Can Matrix + ComfyUI be unified into one protocol?** Feasible as a **composition**, but **not sufficient as a literal merge**. Matrix contributes identity/session/chat/media; ComfyUI contributes the workflow-graph interchange shape and the execution-lifecycle envelope. Neither covers agent control, asset CRUD + lineage, registry, workspace files, or quota — hence the third leg is **mandatory**.

**The key decision:** unification happens **at the client SDK layer, not on the wire.** One typed SDK (`client/sdk`) multiplexes three legs behind a single surface over shared contract types in the `protocol` package, with **one auth principal** (the Matrix token). Merging the wire protocols themselves would mean re-implementing Matrix sync/federation and ComfyUI execution semantics for no gain.

**Zoom-in of the at-a-glance diagram (§0).** The SDK / leg / Synapse nodes below carry the *same labels* as in §0; the only difference is that §0's single `DSH host` node is opened here into a box showing which host component serves each leg.

```mermaid
graph TB
    SDK[Client SDK: one typed surface, one auth principal] --> A[Leg A: Matrix CS API]
    SDK --> B[Leg B: ComfyUI-protocol execution channel]
    SDK --> C[Leg C: DSH gateway RPC + WS mux]
    A --> SY[(Synapse homeserver: identity + chat + media)]
    subgraph HOST[DSH host, movie profile: plugins]
        EX[Leg B subset: ComfyUI protocol served on the host]
        GW[Leg C gateway: workflow, canvas, movie, assets]
    end
    B --> EX
    C --> GW
```

- **Leg A (Matrix CS API, matrix-js-sdk in browser):** login/whoami/refresh, room sync, messages/state, media upload + authenticated media download, presence/typing. The chat UI speaks this directly.
- **Leg B (ComfyUI-compatible):** graph interchange = **ComfyUI-style workflow JSON** (nodes/links/widget values); live channel = a **WS envelope mirroring ComfyUI message types** (`status`, `executing`, `progress`, `executed`, binary preview). The DSH host itself implements this protocol subset (**frontend-only ComfyUI — no Python server**). Because all inference is delegated off-host, the same envelope can also proxy a real ComfyUI API worker if one is ever run on a GPU server.
- **Leg C (DSH gateway RPC + WS mux):** `POST /api/<ns>/<method>` + a multiplexed WS for streams, one Matrix-token principal. Namespaces include `auth.*`, `workflow.*`, `workspace.*`, `canvas.*`, `movie.*`, `room.*`, `assets.*`, `registry.*`. Realized as a **plugin-owned loopback HTTP+WS gateway** (port 8788), not native Typert — for the same out-of-tree-plugin reason as §2.4. The wire contract is unchanged; only the hosting mechanism differs.

**Contract-as-code:** the `protocol` package is a shared TypeScript catalog (Leg B message set, Leg C interfaces, the bridge postMessage contract, the workflow-JSON schema, the op-script catalog, and the movie-step node-schema registry). It is imported by **both** client and server and contains **no runtime proxies** — a single source of truth.

## 4. The canvas: from ComfyUI iframe to Toonflow UI (Path B)

### 4.1 Why we replaced ComfyUI's frontend UI

ComfyUI's whole UI is built around **typed ports and diffusion computation nodes**. If our infinite canvas embedded ComfyUI's UI, it would force its users to think in terms of **KSampler, VAE, and latent tensors** — which is exactly what our canvas tries to hide for its target creative workflow. 

Our use scenario is different: we generate **movies**. Toonflow's UI — its components, including tags — is ready to use for movie generation out of the box. So we replace the frontend UI with Toonflow's own in-app UI (a Vue Flow canvas), and keep ComfyUI's protocol and backend underneath.

This is **Path B — client-only**. The three backend legs (Leg A chat, Leg B execution + status, Leg C server-authoritative `WorkflowGraph`) are unchanged. Only the canvas view and the app shell were ported.

### 4.2 Why we keep ComfyUI's protocol

ComfyUI's community has many useful tools and assets: custom nodes, models, and workflows. With the ComfyUI protocol, we can use those community-developed tools and assets easily. The protocol is the contract between our client and the ComfyUI server: a graph JSON plus an HTTP/WebSocket API. By speaking the protocol, we inherit the whole community ecosystem without forking it — and we never vendor or copy ComfyUI's code into our bundle; we only talk to it over the wire.

### 4.3 The APIs of ComfyUI's protocol

**Submit & control (HTTP)**
- `POST /prompt` — Send a workflow (graph) to the server and ask it to run. The body is the graph as JSON.
- `GET /queue` — Ask what is waiting to run and what is running right now.
- `POST /interrupt` — Stop the run that is currently in progress.
- `POST /free` — Tell the server to release memory it no longer needs.

**Inspect results (HTTP)**
- `GET /history` — Ask for past runs and their outputs (images, values).
- `GET /view` — Download or display one output image or file.
- `GET /object_info` — Ask what node types the server knows and what inputs/outputs each has.

**Real-time progress (WebSocket)**
- `GET /ws` — A live channel that tells the client, moment by moment, which node is running and how far along the run is.

**Files & users (HTTP)**
- `POST /upload/image` — Send an input image to the server.
- `GET /userdata` — Read and write the user's saved workflows.
- `GET /system_stats` — Ask basic facts about the server's hardware and versions.

### 4.4 Graph model: server-authoritative ComfyUI graph

The graph (workflow) is a JSON object of nodes + links. **Server-authoritative** means the server owns, validates, and executes the graph; the client only edits and submits it. The client never executes the graph itself, so the server remains the single source of truth for what actually ran. Persisting the client's Vue Flow view natively was rejected because it would force a protocol and governance re-do for no backend benefit.

### 4.5 The CanvasBridge seam

The CanvasBridge is the seam between the Toonflow UI (canvas) and the ComfyUI protocol. It is a thin adapter that translates UI events into protocol calls, so the rest of the app never talks to the protocol directly. Because it is an interface, every downstream consumer (the op-script executor, the execution-status watcher, the persistence/governance composables) works unchanged when the underlying canvas is swapped. Keeping the seam thin means the UI can change without touching the protocol, and the protocol can change without touching the UI.

### 4.6 Node card vs. docked editor (Phase 6)

The node's two former jobs — *being present on the canvas* and *being read/edited* — are split across two surfaces:

- **The card (`MovieNode.vue`) is a presence token**: modality icon + localized type, the user-editable **name**, a small **read-only content stub**, and execution status carried only by the border/ring color plus one corner dot. It is never an editing surface; it renders the same content the modality widget already holds, so it needs no separate data.
- **The docked editor (`pages/studio/index.vue`) is the single read/edit surface**: a ~400px right-docked aside (replacing the old floating inspector) with rows for type, name, description, content source, the content/output area, and a minimal status line. It is opened by double-click (cursor mode) or the toolbar **Edit Node** button.
- **Edit lock** is orthogonal to selection: a single `editingNodeId` plus a full-canvas **scrim** freeze interaction while the editor is open (one editor instance at a time; remote deletion of the edited node auto-closes it with a toast).
- **Content provenance (`contentRef`)** records `{ origin: upload | market | chat | inline, uri?, mime?, name?, text?, msgId? }`. It round-trips additively through the ComfyUI node's `properties` (no wire-shape change), while the canonical content (URL/text) stays in the source node's single modality widget so runs and the card stub are driven with no protocol change. Uploads reuse the chat media pipeline (`uploadContent` → authenticated-media blob URL) *without* posting a room message; "pick from chat" references an existing room message.
- **Draft → publish governance**: the editor edits a **private draft buffer**; **Save** publishes atomically through the bridge (`setNodeMeta` + `node.setWidget`), all synchronous, so the two-stage debounce (bridge `graphChanged` → `workspace.autosave` → one `workspace/draft.put`) coalesces the whole Save into **one** server-side undo entry and **one** room sync. Publishing stays **host-exclusive** (§5.2): guests open the same editor **read-only** behind a banner and propose changes in chat, so there is still exactly one writer.

## 5. Session model & graph governance

### 5.1 One session = one room = one agent inbox = one workspace

The unit of the system is the **Matrix room**:

> one session = one chatroom = one per-room serialized DSH agent inbox (surfaced as the client chatbox) = one per-room workspace directory on the host.

A nuance on "one agent": the relayed room inbox feeds a **DSH Cordis agent**, and the room is the boundary of isolation and serialization (messages are processed one at a time per room). In practice several server-side agents may act within a room's scope — the chat relay, the **canvas-agent** (chat→op-script), and the **movie director** (§8) — but they all operate on that room's single workspace and graph authority.

### 5.2 Host-exclusive writes (single writer by construction)

The committed graph lives in a **per-room, file-backed workspace store** on the host (Leg C). Exactly one member is the room **host** — the single user at or above `HOST_POWER_LEVEL = 100` in `m.room.power_levels` (tie-broken by mxid, creator fallback), **resolved server-side on every request**.

**Only the host may write.** A member's graph-mutating call (`canvas/script`, `workspace/draft.*`/`undo`/`redo`/`commit`/`revert`, `workflow/put`) is rejected `forbidden`; members receive the **read-only converged HEAD** via `workflow/get` plus a live `workflow/watch` snapshot. This deliberately replaces an earlier "stale writer re-bases / clobbers" model: **with one writer there is no concurrent-merge problem to solve** — no CRDT, no rebase, no conflict resolution.

**Host transfer:** `room/transferHost` edits `m.room.power_levels` **signed with the acting host's own token** — the successor is raised to 100, every prior holder demoted to 50 — then fans a `{stage:'role'}` frame to all watchers so the old host flips to read-only **live**.

### 5.3 Version control: full snapshots, no diff

The host's uncommitted working graph is a server-side **draft** with an **undo/redo stack**. **Commit** appends the current graph as a **FULL snapshot** to a GitHub-style **append-only history** (rev N+1); **revert** re-applies a prior snapshot as a **new forward commit**. Committed revisions are **immutable**; history is **never rewritten**. There is **no diffing** — each commit is a whole-graph snapshot file.

**Why full snapshots are the right call here:** because writes are host-exclusive (§5.2), there is no merge/rebase need, so the simplest correct model — a whole-graph snapshot — wins. The trade-off (storage cost, no deltas) is acceptable at this scale; a 200-node commit/read-back/watch round-trip measured ~19ms.

### 5.4 Live convergence

Every draft/commit/transfer broadcasts over the `workflow/watch` mux channel (`{stage: 'snapshot' | 'committed' | 'draft' | 'role', …}`). The **snapshot frame is always sent on subscribe** (even for an empty room, where HEAD is null) so a late subscriber anchors before any commit broadcast it must not miss.

### 5.5 Durability scoping (honest boundaries)

- Committed history is **file-backed** and survives reloads and multiple clients.
- The **live workflow store is intentionally volatile** — it survives across clients/reloads but **resets on a gateway restart**.
- **Durable Matrix room-state consensus is deferred**: the host seat is resolved from power levels *on demand* rather than persisted as a governance event.
- Members currently see the **committed HEAD + role**, not the host's *uncommitted* draft.

## 6. Server side: agent loop, HTTP engine, CPU-only host

### 6.1 No pi-coding agent — DSH's native Cordis loop

dsh_movie uses **DSH's native Cordis agent loop**, *not* a pi-coding agent (pi belongs to the abandoned Toonflow stack). The **intelligent supervision** — observe → re-plan → act — stays **server-side**: the canvas-agent evaluates `opResults` + Leg B execution events against the step rubric and issues fix-up op-scripts (capped re-plans per transaction). The evaluate/iterate loop runs where the model and the skills live.

### 6.2 The HTTP engine

DSH's own web engine, `@deepseek-ai/dsh-host-webserver`, is built directly on **Node's `node:http`** (upgrading to `node:https` when TLS is configured), with **`ws`** for WebSocket upgrades, a Fetch-style request handler, and fixed route matching (exact → longest-prefix → fallback). It serves browsers only and holds no files itself — plugins register their routes.

dsh_movie follows the **same engine choice** for its custom legs, but does **not** front them with `dsh-host-webserver`/native Typert. As established in §2.4, an out-of-tree from-source plugin cannot bind the native `@Remote` surface, so dsh_movie runs **plugin-owned loopback HTTP+WS gateways on Node `http` + `ws`**: the identity `/auth` listener (8787) and the movie gateway (8788, Leg C dispatcher + `/api/ws` mux + the Leg B ComfyUI-protocol subset). Production places these behind Caddy; the contracts are unchanged.

### 6.3 CPU-only host, inference delegated off-host

A central decision: the **DSH host runs zero Python and zero model code.** All inference — text, image, video — is **delegated off-host over HTTPS** to OpenAI-compatible (or provider-native) endpoints (a cloud provider such as Bailian, or a self-hosted service on the company GPU server inside the firewall), reached through DSH `ctx.llm` / `ctx.credentials`. A `MediaProvider` seam abstracts the media legs and a pi-ai adapter the text leg; **which** provider, model, and credential each uses is resolved entirely from config (§6.5), never hardcoded. The host is pure orchestration: queue = `ctx.jobs`, progress = the Leg B emitter.

### 6.4 Orchestration primitives

The director runs on **`ctx.subagents` + `ctx.jobs`** (§8). The shared task-DAG board `ctx.agentTeams` is **deliberately not used** — in the pinned DSH version it lives in an experimental bundle that also disables standard subagent tools and injects experimental UI globally. To keep the host composition stable, the step DAG is held in **gateway-owned pipeline state** instead. `ctx.jobs` requires an attached controller, so the gateway attaches one for its lifetime and detaches on teardown.

**Durable server state** = append-only session logs + credentials YAML + revision-gated per-room file stores. Phase 1 deliberately runs **no relational DB**; a separate Postgres schema (asset lineage/billing/ownership) is a later concern, and Synapse's schema is never shared or touched.

### 6.5 The AI provider seam (registry-authoritative, brand-neutral)

Every AI provider and model default — the conversational **text** (LLM) route and the **video / image / TTS** legs — is resolved from exactly two config files, with **no provider, model, base URL, or credential hardcoded in source or in `cordis` YAML**:

- **`server/provider-registry.json`** — the provider catalog: per-provider, per-modality bindings (`api` wire protocol, `baseUrl`, the env-var *names* for the key/URL, and the model `catalog`), plus the top-level `defaults` preferred-provider block. A compiled-in fallback in `movie-executor/provider-registry.ts` mirrors it, so a missing/malformed file can never break boot.
- **`server/.env`** — the credentials, referenced **by name** (`apiKeyEnv`) and resolved through the `ctx.credentials` seam / launch environment; the secret *value* is never read by the resolver.

`provider-registry.ts` is the single reader for both the media and text legs. It ingests **arbitrary JSON-only providers** (merged over the compiled defaults), so adding a provider needs no code. `resolveProviderConnection` applies one precedence ladder per leg — **neutral env name (`VIDEO_API_KEY`, `LLM_BASE_URL`, …) → provider-wide `BAILIAN_*` fallback → compiled default** — and merges the default URL's path suffix (`/api/v1` for video/image, `/compatible-mode/v1` for text, none for audio).

The **text (LLM) route is decoupled from the media routing tag.** `ProviderTag` (`'comfy' | 'bailian'`) is a closed union used only for media backend dispatch, so the LLM provider is chosen by an open-string `preferredTextProvider(env)`: `LLM_PROVIDER` → `defaults.text.provider` → compiled `'bailian'`, validated against the registry. The `dsh-llm-registry` home plugin calls `resolveTextRoute(undefined, process.env)` at boot, mounts the generic pi-ai adapter for that one route, and provides `agentDefaultModel` from the registry's preferred head (`LLM_MODEL` overrides). It hardcodes **no** provider name, and `cordis.patch.yml` now carries **zero** LLM data — it only disables the dormant bundle `llm-pi-ai` / `agent-default-model` entries and inserts this plugin.

Because pi-ai's `api` field is pure data (`openai-completions`, `anthropic-messages`, `google-generative-ai`, `bedrock-converse-stream`, `mistral-conversations`, …), **swapping the LLM brand is a registry + `.env` edit with no code change**. The env names are deliberately **non-`DSH_`**: `dsh-app-boot` rejects `DSH_*` from `.env` (it treats them as launch-control), so neutral names let the credential live in `.env` and resolve for both the gateway and headless runs — genuine launch-control (`DSH_COMFY_*` / `DSH_ZEROTIER_*`) stays in `server/comfy.env`. See README §3.1.1 and `server/.env.example`.

## 7. Client side: deterministic executor, supervision split, client cache

### 7.1 No pi-core in the browser

Running an in-browser LLM agent loop (pi-core, as Toonflow's canvas did) is **technically feasible but rejected** for four reasons:
1. It re-imports the pi/Toonflow stack we deliberately abandoned.
2. An in-browser LLM loop needs server-proxied model keys plus duplicated prompt/skill infrastructure for no gain, since every decision still needs server context.
3. The supervision required here is **deterministic verification**, which a small transactional executor does more reliably and testably than an LLM loop.
4. Stack unity: DSH's own `sdk`/web profile is the sanctioned path if a genuine in-browser agentic feature ever appears.

### 7.2 The deterministic executor/verifier loop

The client's "loop" is a **deterministic, LLM-free transactional executor**:

> receive `canvasScript{txnId, ops}` over a Leg C stream → snapshot the graph → apply ops through the bridge → check postconditions (node exists, edge connected, widget value, status painted) → retry with capped-exponential backoff on transient bridge errors → **rollback to the snapshot on hard failure** → stream `opResults` back to the server.

The server agent emits a **constrained op-script** (a JSON op sequence over the command catalog), **never eval-able arbitrary JavaScript** — this avoids executing untrusted/LLM-hallucinated code in the user's browser, keeps transactions verifiable, and makes replays/diffs testable. The result is a clean **supervision split**: *deterministic verification on the client, intelligent re-planning on the server.*

### 7.3 Client-side cache/state (simple)

The browser persists a small amount of state in `localStorage`; this is a **persistence convenience, not an isolation mechanism**:

- **Settings:** one self-contained blob (key `dsh-movie.settings`) with **no server round-trip** — theme, language, primary color, font scale, radius. Individual Pinia stores persist *inside* this blob via a custom storage adapter, so top-level keys are not scattered.
- **Auth:** only the **Matrix half-session** is persisted (key `dsh-movie.auth`, picking just `session`). On reload, `restore()` re-verifies the token via `whoami`; a lighter `revalidate()` runs on tab-focus/visibility and a periodic timer, and **a network blip is not treated as a dead token**.
- **Ephemeral in-memory caches:** the avatar `mxc://` is resolved to a **blob URL held in memory** (not persisted); chat media uses object URLs.

**Honest caveat:** these keys are **not namespaced per user** — there is one active session per browser profile, and switching accounts overwrites the same keys. Genuine isolation lives **server-side** and is **per room** (one chatroom == one session == one per-room workspace directory, gated by principal + room role; §2.5). So the client "cache" is best described as a short tutorial in browser state persistence, not a security boundary.

## 8. The movie pipeline: what the system actually produces

The product domain is a **six-step movie production pipeline**. Historically the six steps were the *only* node class types, in a shared registry (`MOVIE_NODES`) that simultaneously feeds the ComfyUI `/object_info`, the graph validator, and the canvas node palette. **Phase-5 generalizes this into a two-layer palette** (§8.4): the six step class types are retained as **deprecated, still-executable aliases** (flagged `deprecated: true` in `/object_info`; removed in Phase 6) while a catalog of **11 functional primitives** (`FUNCTIONAL_NODES`, role × modality) becomes the forward path. Both catalogs feed the same `/object_info`, validator, and palette:

1. **MovieScript** — the literary script (text).
2. **MovieShotPlan** — the shot breakdown (text).
3. **MovieAsset** — character/scene assets (media).
4. **MovieStoryboard** — storyboard frames (media).
5. **MovieClip** — generated clips (media).
6. **MovieAssemble** — the assembled movie (media).

### 8.1 The director

A **per-room serialized `MovieDirector`** creates a director agent and runs the six steps **in order**:
- The **two text steps** (script, shot plan) run as **real spawned subagents** (`ctx.subagents`) on the registry-selected LLM route (§6.5 — no provider hardcoded), each artifact fed into the next step's prompt.
- The **four media steps** in this legacy director pipeline still run through the **canned provider** — the director has deliberately *not* been cut over to the real media legs. Those legs **do ship now** and are wired into the Leg B graph executor (§8.2): a routing `MediaProvider` dispatches image/video/audio to the ComfyUI GPU backend and the Bailian video/image/TTS legs when they are configured, gated by the D15 availability check (a modality with no ready leg fails closed with `model-unavailable`). So real media generation is config-gated and live on canvas graph runs; only the six-step director path remains canned.

It emits **incremental pipeline-status stages**; an upstream failure **short-circuits dependents to `skipped`**. Gateway surface: `POST /api/movie/run` (role-gated) returns `{runId, accepted}`; the `movie/run` mux channel re-authenticates, **replays progress-so-far**, then fans `{stage:'step'}` → `{stage:'done'}` → `end`; `POST /api/movie/status` reads the last pipeline.

### 8.2 The Leg B executor

When a graph is run, the executor performs: **registry** lookup (merge the six movie nodes into `/object_info`) → **validation** (ComfyUI-shaped `node_errors`: unknown class type, unknown node keys, link to a missing node, out-of-range source slot) → **topological sort** (Kahn + cycle detection) → a **runner** that registers one job and walks nodes in topo order, emitting the Leg B lifecycle (`executing → progress → executed → execution_success`; `execution_error`/`execution_interrupted` on failure/abort) over the shared broadcast. Media steps dispatch through a routing `MediaProvider` (§6.5): the node's configured model pin selects a real leg — the ComfyUI GPU backend or a Bailian video/image/TTS leg — when that leg is configured and the D15 availability gate passes; an unbacked modality fails closed with `model-unavailable` (and `customer_service` posts the notice), while the canned provider stays the offline fallback.

### 8.3 Chat-driven canvas scripting

The user "directs" the graph **conversationally**: a chat intent → the DSH canvas-agent analyzes intent → emits a **validated op-script** → streamed to the client executor (§7.2) → applied through the bridge → `opResults` streamed back → the server **evaluates and re-plans** if ops failed. Each pipeline step also **paints its canvas node badge** by reusing the Leg B status-paint semantics, so the user watches the graph light up step by step.

```mermaid
graph LR
    Chat[Chat intent, Leg A] --> Agent[DSH canvas-agent / director]
    Agent --> Script[Validated op-script, Leg C stream]
    Script --> Exec[Client deterministic executor]
    Exec --> Bridge[CanvasBridge -> Vue Flow view]
    Exec --> Results[opResults back to server]
    Results --> Agent
    Agent --> LegB[Leg B lifecycle -> node badges]
```

### 8.4 The two-layer palette (Phase-5)

The node registry now has **two layers** sharing one `class_type` namespace and one `/object_info` projection:

- **Functional primitives** (`FUNCTIONAL_NODES`): 12 classes spanning 3 roles (`source`, `generator`, `combiner`) × 4 modalities (`text`, `image`, `video`, `audio`), each carrying a `family` (role) and `modality`. The **typed media slot system** is the contract: slot types `TEXT|IMAGE|VIDEO|AUDIO` plus a subtype lattice (`SUBTYPE_OF`) and a wildcard `*`, with `slotCompatible(source, target)` governing legal connections (e.g. `TextInput`, `TextGenerator`, `ImageGenerator`, `VideoGenerator`, `MediaConcat`, `Cache`, `SaveOutput`).
- **Step macros** (`templates.ts`, D6): the six single-step `WorkflowTemplate`s (`step-script` … `step-montage`) plus `movie-pipeline` (their composition). A template is **pure client-side data** — local node keys, functional class types, canvas offsets, widget overrides, internal links — expanded **eagerly at drop** into ordinary graph nodes with fresh ids (`expandTemplate.ts`). The server never sees templates: the persisted `WorkflowGraph` and the submitted `PromptGraph` always contain expanded functional nodes, so validation/topo/runner/governance never learn templates exist. After the drop the inserted nodes are indistinguishable from hand-placed ones (rewire, edit, delete, branch freely).

The final assembly node **displays as “Effect”** (renamed from “Montage”; the `step-montage` template keeps its “Montage” label) while its `class_type` stays the technical `MediaConcat` (D10) — names live in display/template data, never in `class_type`, so persisted graphs stay stable. The palette shows the `combiner` family as **“Utilities” (实用工具)**, which now also carries the **Cache** node: a real, clickable class with one variadic `*` input drop zone (it accepts an edge from every node that has an output — all Input Sources, all Generators, Effect, and other Caches; Save Output is excluded by construction since it has no output) and one variadic `media` output. Mental model: *families/classes are the alphabet, templates are pre-written sentences, the conversation (D7) is the editor that revises them.*

### 8.5 Family dispatch (Phase-5 D4)

Execution collapses the six bespoke step handlers into **one adapter per family**. The runner resolves `class_type → handler` through a **handler-registry** (D1) populated at plugin activation (`registerNodeHandlers(BUILTIN_NODE_HANDLERS)`), dispatching on `schema.family`:

- **`source`** — pass-through: the widget payload (or a resolved upstream link) becomes the node's single typed output.
- **`generator`** — `text` rides the LLM seam; `image|video|audio` first hit the **D15 availability gate** (an unbacked modality throws `ModelUnavailableError`, so `customer_service` posts the “no such model” notice instead of a silent placeholder), then the media seam (video rides Bailian).
- **`combiner`** — pure functions, no model call: `TextMerge` concatenates in slot order, `MediaConcat` (Effect) forwards slot-ordered references, `SaveOutput` passes the linked artifact through as the run output. **`Cache`** records every arriving upstream artifact as a persistent *card* (one arrival from one upstream node = one card holding all its pieces) in a per-room `cache.json` sidecar, keyed by a per-node monotonic seq that is never reused; cards **accumulate across runs** and are editable in the node editor (drag-shuffle reorder + delete, host-only over the `cache/*` Leg C methods). Its variadic `media` output replays **all cards in current card order** as an ordered array, which `resolveSlotValues` splices element-wise into any downstream consumer (so Cache→Effect, Cache→Cache, Cache→TextGenerator work with no per-handler change). Without a room-bound store (offline verification) the run's arrivals degrade into ephemeral cards numbered from 1.

The per-node lifecycle broadcast (`executing → progress → executed → execution_success`) is unchanged; the executor's per-run output table (`nodeId → slotIndex → artifact`) lets each adapter resolve upstream artifacts in topo order.

### 8.6 Chat ⇄ graph convergence (Phase-5 D7/D9)

Chat → graph now also travels **server-side** (D7): `customer_service` mines a room conversation for graph-edit intents (a cheap router LLM), invokes the canvas planner, and applies the resulting op-script to the **authoritative** `WorkflowGraph` (`apply-ops.ts`) — then commits, fans the new HEAD out to `workflow/watch` subscribers, and **narrates once** (D9). Graph → chat travels as **artifact echoes** (D8) plus **one batched, collapsible narration system message per committed txn** (e.g. `+ ImageGenerator #7; edge #3→#7`, sentinel-prefixed so the timeline renders it as a system entry, never a chat bubble). Per-keystroke or per-op mirroring is deliberately rejected: the conversation stays the audit log, the graph stays the executable projection of current intent (R4 drift guard: the chat path and the template path source from the same functional catalog, so they produce equivalent pipelines).

## 9. Plugins marketplace & the SPR supervisor (Phase 7)

Phase 7 adds a **plugins marketplace**: a way to discover, install, and use external *skills* (and the *tools* that carry them) to empower the generators, without ever letting third-party code run inside the DSH host process. It is one first-party Cordis plugin, `dsh-movie-market`, plus a `plugins/*` Leg C namespace, a Plugins web page, and the editor **Import**/**Run** flow.

### 9.1 Tools, skills, and the two-trigger model

- **A tool is an MCP server** (`ToolRecord`), installed **server-globally** and visible to all users — a built-in first-party adapter shipped in-repo, or a third-party/user-provided stdio server. Every tool, first-party or not, runs as a **sandboxed OS child** (§9.2); nothing external executes in the host.
- **A skill is a `SKILL.md` bundle** following the ecosystem front-matter standard. A masonry **card is profile-only** (`SkillProfile`); the **full content** exists in dsh_movie only after download, as a per-room workspace file `<roomDir>/skills/<id>.md`.
- **Two triggers move a skill into a node** (D7): **mode 1** — the editor **Import** button stashes the pick context, routes to the Plugins page in pick-mode, **Confirm** downloads the body into the room workspace and pastes it into the node's text widget (one draft-preserving commit); **mode 2** — if the file is missing at graph **Run**, the runner **re-fetches** automatically before executing. Skill bodies are folded into generator prompts as a bounded, **quoted-as-untrusted** `## Craft skills` section.
- **Executable skills** (D9): a bundle declaring `executable` + `entrypoint` runs as its providing tool's MCP `tools/call` **inside the already-sandboxed process**; text/file results land as node content and room artifacts under `<roomDir>/artifacts/<safeId>/<name>`. Two run triggers share one gate (`SkillIndex.run`): explicit card/chip **Run**, and director-agent invocation during a generator run.

### 9.2 The SPR supervisor: every tool runs in an OS sandbox, automatically

DSH cannot sandbox (Cordis is in-process DI), so the **Source-Plugin-Runtime (SPR) supervisor** uses the OS, entirely server-side and automatic — the user never runs a command. The default spawn wrapper (verified on Ubuntu 22.04 / systemd 249) is `systemd-run --user --scope` supplying **cgroup** enforcement (`MemoryMax=`, the mandatory `MemorySwapMax=0` swap-escape fix, `CPUQuota=`, `TasksMax=`, `TimeoutStopSec=`, best-effort `IPAddressAllow=`/`IPAddressDeny=any`) wrapping **`bwrap`** supplying **namespace** isolation (`--ro-bind / /`, `--tmpfs /tmp`, `--unshare-all`; `--share-net` only when the manifest declares network). A scope rejects the FS/exec service properties, so FS/net isolation comes from bwrap inside the scope. **bwrap-alone** is the fallback where no user systemd instance is reachable; **docker/podman** is an operator-selected stronger runtime (env switch `DSH_MARKET_SANDBOX`); `auto` probes strongest-first. Children are health-checked, **idle-reaped** past a TTL, and **transparently re-spawned** if killed — killing a fixture never affects the host. Manifest **network allow-lists and resource caps** (D3) bound every search, download, and execution.

### 9.3 The trust ladder (D8)

Every profile carries `warningLevel = max(scanner, blocklist→red, flagStore)`, a **server-global** verdict surfaced as a badge on each card:

- **clean** — first-party/curated or nothing flagged; auto-imports and auto-runs.
- **yellow** — heuristic scanner raises it for URLs / install steps / service coupling; a one-time **unaudited-content banner** covers the open registries (enabled by default).
- **orange** — credential-shaped text, `curl | sh`, or a bundled binary; **execution is gated behind explicit consent**, recorded server-globally in the `consentStore` (the orange-consent dialog). Import is still allowed; *run* requires the recorded grant.
- **red** — blocklist seed or an explicit user **report** (`flagStore`); **blocks both import and run**.

The scanner only ever raises yellow/orange; **red comes only from the blocklist or a flag**. `SkillIndex.run` is the single enforcement point both run triggers share: tool installed+enabled (else `not-found`), profile executable (else `not-executable`), red → `blocked`, orange-without-consent → `consent-required`, else execute → `ok`. The client switches on this **typed status** channel — never on error strings.

### 9.4 Skill index: fan-out, merge/rank, cache-first under rate limits

The host `SkillIndex` fans a query out to every enabled tool in parallel, **merges/dedups** (`provider::title`), and **ranks** (`relevance·0.35 + lexical·0.3 + trust·0.2 + target·0.15`). A **TTL cache** (`cacheTtlMs`, default 5 min) serves a fresh entry without a fan-out. Each tool has a **per-tool fan-out timeout** (`searchPerToolTimeoutMs`, default 12 s — tuned *above* the adapters' 9 s internal HTTP timeout so a slow-but-rate-limited registry surfaces its structured `rateLimited` verdict rather than a bare host timeout). On a rate-limit/error the source serves its **last-good cache** (even stale) and is marked **`degraded`** — never overwritten with an empty payload (R11). A disabled/uninstalled tool is treated as an **unavailable source**: it is never re-spawned, so import/run proceed skill-less or return `not-found`.

### 9.5 The vendored suite & adapters (license/attribution)

The offline **zero-config floor** is a vendored suite of **9 first-party curated `SKILL.md`** files (`skills/`), all `license: MIT`, `provider: dsh_movie` — entirely first-party, so there are **no third-party attribution obligations**. The four open-registry adapters (`clawhub`, `github`, `directory` → skills.sh/lobehub, `gitrepo`) are first-party MCP stdio code that **call public registry APIs over an allow-list**; they **vendor no third-party source**. The GitHub adapter treats `GITHUB_TOKEN` as **optional** (it only lifts the 10 req/min unauthenticated cap), so GitHub stays usable unauthenticated and degrades to cache-first when the budget is exhausted.

```mermaid
graph LR
    UI[Plugins page / editor Import + Run] --> LegC[plugins/* Leg C handlers]
    LegC --> Index[SkillIndex: fan-out, merge/rank, TTL cache, trust]
    LegC --> Bridge[gateway skill-import bridge]
    Index --> SPR[SPR supervisor]
    Bridge --> SPR
    SPR --> Tools[Sandboxed MCP tool children]
    Bridge --> WS[Per-room workspace: skills/ + artifacts/]
    Index --> Trust[consentStore + flagStore + blocklist]
```

## 10. Conversation controller & graph builder facade (Phase 9)

Phase 9 targets a **non-professional user chatting from a phone** (WeChat/Telegram-style) who rarely or never opens the canvas. The canvas graph stays the executable projection of intent (§8.6), but the *conversation* becomes the primary surface. The design question is **“when to say what”** — and the answer is a deterministic decision core, not a freer-wheeling LLM. The whole path is opt-in behind the `MOVIE_AI_VOICE` master switch (default off), so the shipped director behaviour (§8.1, §8.6) is unchanged until the switch is enabled.

### 10.1 The ECA rule table: “LLM proposes, template state disposes”

A **ConversationController** supervises two coupled states — a persisted per-room `DialogueState` (phase, selected template, slot valuation, open question, pending checkpoint) and the existing `PlanRecord` + graph HEAD (§5) — and reacts to **three event sources**: inbound `message`, `timer`, and `graph` (node lifecycle). Every turn is a pure transition `delta(state, event) -> (decision, effects, state')` decided by a **priority-ordered Event-Condition-Action rule table** (11 rules), producing SILENT / ANSWER / ASK / ACT plus heartbeat, expiry re-prompt, and idle nudge.

The **LLM is demoted to a classifier + slot-extractor**: `classifyTurn` returns one of six kinds (`chatter | question | intent | answer | approve | reject`) with optional extracted slot values, and the rule table — not the model — decides the action. This is the deliberate guard against the misclassification disaster (free synthesis triggered by idle chatter): ACT fires only on a confirmed template with all required slots filled.

```mermaid
graph TB
    M[Inbound message, Leg A] --> Q[Per-room controller queue]
    T[Timer sweep, gateway-level interval] --> Q
    G[Graph lifecycle, Leg B exec frames] --> Q
    Q --> C[LLM classifier: kind + slot values]
    C --> E[ECA rule table over DialogueState + PlanRecord]
    E --> D{Decision}
    D -->|SILENT| X[No output]
    D -->|ANSWER/ASK| N[Notifier posts to room]
    D -->|ACT| B[Template instantiate -> graph builder -> PlanExecutor]
    E --> S[Persist DialogueState]
```

### 10.2 Template-first, and the graph builder facade

The agent **selects a pre-defined, pre-validated template** from a finite catalog and **parameterizes its slots**, rather than synthesizing a graph freely. Templates are the runtime backbone precisely because the graph is hidden — it must be correct-by-construction. A required slot marked `enrichable` (e.g. a cultural subject) is expanded by ONE `llm-text` enrichment call into structured descriptors; there is no web retrieval and no Search node, and enrichment failure degrades to a bounded question rather than a block. Free macro-synthesis is a deferred fallback (`selectTemplate` returning null is the hook).

Graph construction flows through a **typed `WorkflowGraphBuilder` facade** — OO-*ergonomic* methods (`addNode`/`connect`/`setWidget`/`group`/`validate`/`commit`) over the **unchanged data-oriented core** (`apply-ops` + `registry` + `validate`). This answers the recurring “should the graph be an object-oriented system?” question: the *representation* stays declarative JSON shared with the client (§3, §4.4), because an OO wire format would fork the server/client models and contradict Phase-5 D1 (node classes are registry data; execution semantics are per-family adapters). The facade is the **single construction path**, so it cannot diverge from the client mapper — a parity test asserts `commit()` is byte-identical to the hand-assembled `applyOpsToGraph` result.

### 10.3 Proactive machinery, queue separation, and consumer persona

- **One gateway-level interval, no per-room timers.** A single `setInterval` sweeps an `activeRooms` set and injects `timer` turns (heartbeat / expiry re-prompt / idle nudge); it is cleared and the set emptied in `stop()`. The tick does **no synchronous IO** and never blocks the event loop (the cold-boot-freeze lesson). Graph events are turned into synthetic controller turns by tapping the existing `broadcastExec` lifecycle — an exec frame's prompt-node id equals the workflow-node id, so title/classType are resolved from the room HEAD.
- **Queue separation avoids deadlock.** Controller turns serialize on the per-room controller queue (reusing the director's per-room queue), while gate/step effects **delegate to `PlanExecutor`'s own queue** — the shipped separation that prevents a deadlock when a gate answer arrives as a message.
- **One consumer persona.** Default `actPolicy` is `auto`; per-node permission gates are replaced by **template-declared checkpoints** as the only interactive gates (avoiding step fatigue); one question per turn. Host authority is preserved underneath and collapses to plain confirmations for a solo user (who is the room host), while collaborative rooms keep host-only authority (§5.2) via the executor's gate host-check + `postMention`.

All new types stay **server-local** — no `protocol/` edits — sidestepping the Vite `/@fs` stale-module pitfall (§3 contract-as-code). Verification is offline-first: `verify-builder.ts`, `verify-controller.ts`, and extended `verify-director.ts` drive synthetic events against a fake notifier/store; live end-to-end still requires Synapse + ComfyUI.

## 11. The unified movie agent: conversation, belief, and the four modes (Phase 10)

Phase 9 (§10) built a conversation controller, and an earlier effort built a separate belief-card "clarify" controller, and the original director was a third path. They were switched on and off by environment flags and slowly drifted apart. Phase 10 folds all three into **one per-room agent** — the *MovieAgent* — that behaves like a filmmaking version of a coding agent: it takes a vague idea, thinks about it privately, asks the user only what it must, and then runs the plan. This section describes how it holds a conversation, how it keeps track of what it believes the user wants, how it decides what to do next, and how the prompt it sends to the model is assembled from reusable pieces.

### 11.1 The four modes

At any moment the agent is in exactly one of four modes. They are not a separate piece of state that can get out of sync — they are **read directly off the one durable belief card** (§11.2) plus any live approval gate, so the mode always tells the truth:

- **IDLE** — there is no card yet, or the last idea is finished or was declined. The agent is waiting for a new goal or a reply.
- **THINKING** — a card exists and there is *no* open question on the table. The agent is privately working: figuring out what is still uncertain, re-scoring, deciding whether to ask, draft, or run.
- **TALKING** — a card exists and the agent *has asked something* and is waiting for the user's answer.
- **EXECUTING** — the idea has been committed and a plan is running, under review, or waiting at a host approval gate.

```mermaid
graph LR
    IDLE --> THINKING
    THINKING --> TALKING
    TALKING --> THINKING
    THINKING --> EXECUTING
    EXECUTING --> THINKING
    EXECUTING --> IDLE
```

A useful way to hold this: the four **modes** describe *where the agent is*, and each turn also produces one small **decision** — stay silent, answer, ask, or act. The decision is what actually causes a message to be posted or a plan to start; the mode is the bigger picture those decisions move through. THINKING→TALKING is an "ask", a review verdict is an "answer", EXECUTING is an "act", and most idle chatter is simply "stay silent".

### 11.2 The belief card: what the agent thinks the user wants

The heart of the agent is a single per-room, per-film **belief card**. Think of it as the agent's private notebook about the current idea. It holds the user's original goal, the story text, any hard constraints ("no dialogue", "vertical video"), the outline candidates it drafted, and — most importantly — one **uncertainty score per question axis**.

Each axis (for a film: *story*, *visual style*, *number of shots*) starts uncertain and, as the user answers, becomes confident. An axis the user answered explicitly is **locked**; an axis the agent filled in from a sensible default is marked **assumed**. This is the "belief dissolving" idea in plain terms: **a conversation is just the process of driving uncertainty down toward zero**, one answer at a time. When enough axes are resolved (past a threshold declared by the family), the card is ready to commit.

The card is updated by **pure code, not by the model**. The model only proposes ("I think this message sets style = noir"); deterministic code disposes (it folds that into the axis, re-scores, and decides the next action). This is the same "LLM proposes, state disposes" guard from §10.1 and it is what keeps a stray bit of small talk from accidentally triggering a full render.

### 11.3 The blackboard: one shared, honest snapshot

The **blackboard** is a read-mostly snapshot of everything the agent currently knows about a film, gathered into one place so any part of the system (and later, other agents) can read the same picture. Its sections are:

| Section | What it shows |
|---|---|
| intent | the goal, the family, and the card's status |
| preferences | the committed answers, one per question (and whether the user or the agent supplied each) |
| uncertainties | every still-open axis, worst-first — this is the "belief dissolving" view |
| story | the story text, outline candidates, the user's pick, and open constraints |
| assets | the artifacts the film has produced so far |
| plan | the live step list, its mode, and where it is gated |
| progress | a simple tally: how many steps are done / running / failed / pending |
| lifecycle | an append-only history the blackboard itself owns: created, stopped, resumed |

Two rules keep the blackboard trustworthy, and both are deliberate:

1. **One writer.** Only the room's agent writes it. There is no multi-writer merge problem to solve — the same single-writer discipline as the graph (§5.2).
2. **Projected, not copied.** Every section *except* lifecycle is a **projection** — it is recomputed from the component that truly owns the fact (the belief card, the plan record, the artifact index). The blackboard never stores its own copy of a fact someone else owns, so it can never drift out of sync. If the snapshot file is ever corrupt, it is simply rebuilt from the owners on the next turn.

### 11.4 How a turn is classified, and how the mode is chosen

When a message arrives the agent makes **exactly one small, bounded model call**, and that call is only ever a *classifier and extractor* — it never writes prose to the user and never builds a graph. The model returns a compact JSON verdict: a **kind** plus any values it spotted. The kinds are:

- **goal** — a brand-new idea worth its own card.
- **answer** — a reply to the question currently on the table.
- **chatter** — small talk; the agent stays silent.
- **approve / reject** — a yes/no to a proposal or a host gate.
- **question** — the user is asking *us* something.
- **revise** — change exactly one produced frame or clip ("make frame 2 night").
- **discuss / apply** — the multi-turn refinement of one quoted item, covered in §12.

Once the verdict is parsed (a malformed reply safely degrades to "chatter"), a **deterministic policy ladder** — not the model — picks the action: ask the most valuable open question, draft outline candidates, commit and run, or decline honestly. The chosen action is what moves the agent between the four modes. The model is used for three things only: reading a message into the belief card, drafting creative text (outlines, a restyled script), and giving a review verdict.

```mermaid
graph TB
    Msg[Inbound message] --> Resolve[Resolve any quoted anchor]
    Resolve --> Classify[One bounded model call: kind + values]
    Classify --> Fold[Pure code folds verdict into the belief card]
    Fold --> Ladder[Deterministic policy ladder]
    Ladder --> Decision{Decision}
    Decision -->|answer| Answer[Post a reply]
    Decision -->|ask| Ask[Post one question]
    Decision -->|act| Act[Commit and run the plan]
    Decision -->|silent| Nothing[Do nothing]
    Fold --> Board[Re-project the blackboard]
```

### 11.5 skill.md and the family template: how the prompt is built

The prompt the agent sends to the model is **assembled from reusable pieces**, not hand-written per call. Three kinds of pieces come together:

1. **The family schema (a `SKILL.md`-shaped markdown file).** Each kind of job has one file — `movie.md` for short films, `_universal.md` as the honest fallback for anything we cannot build yet. The file has two halves: a human-readable half (**classifier guidance** and **question phrasings**, e.g. "map 'cinematic' onto the realistic style"; "a hard requirement is a constraint, not an axis answer") and a machine-readable half (a fenced JSON block declaring the axes, their weights and costs, the ask/preview budget, the commit thresholds, and which plan template to instantiate). Adding a new kind of job is mostly writing a new markdown file, not new code.

2. **Lenses (composable prompt regions).** A lens is a small, named reasoning move — extract belief, check for contradictions, read an open item against the current turn — that switches itself on depending on the card's state. The composer stacks the active lenses into a single prompt in a fixed **trust-graded order**:
   - **Region A (trusted):** the role, the family guidance, the questionnaire axes, and the output contract.
   - **Region B (trusted):** the current card state and the user's message.
   - **Region C (untrusted, optional):** quoted craft material, admitted only when an active lens explicitly allows it.

3. **Craft skills (`SKILL.md` bodies from the marketplace, §9).** A downloaded skill can *advise* a reasoning call, but only through a narrow, guarded binding, and only ever inside the quoted, capped, treated-as-untrusted Region C. A skill can suggest; it can never take over the authoritative belief path. This keeps third-party text from steering the agent's core decisions.

The same family file's JSON block also names a **plan template**, so once a card commits, the template — pre-validated, correct-by-construction (§10.2) — expands into the actual steps. In short: *the family markdown is the questionnaire and the voice, the lenses are the reasoning moves, the skills are optional quoted advice, and the template is the executable plan.*

## 12. A git-like conversation tree: quoting, branching, and knowing when to execute

A phone chat is not really a straight line. A user replies to an old message, quotes one picture and keeps talking about it, forks off a side topic, then comes back. This section describes how we model that as a **tree** the way git models commits, how we find the right branch when the user quotes something from history, how we decide which branch a new message belongs to, and how we know a discussion is finished and it is time to act.

### 12.1 Why a tree and not a flat log

Today the room's conversation memory is a **flat, append-only log**: every inbound message, outbound reply, and execution marker is stamped with a time and appended in order. That is simple and it is enough for a single linear thread, but it cannot express "this message is a reply to *that* one from twenty messages ago". The good news is that we do not have to invent the parent link — **Matrix already carries it**: every reply/quote includes an `in_reply_to` event id pointing at the message it answers. That pointer is exactly a git-style parent reference, so the raw material for a tree is already in every message.

### 12.2 Organizing the conversation as a tree

The intended model mirrors git: each message is a **node** with a pointer to its **parent**. A message sent with no quote continues the current line; a message that quotes an older one **branches** off that older node. The main storyline is the trunk, and each quoted digression is a side branch that can be picked up, extended, and later merged back (its conclusion folded into the trunk's memory).

```mermaid
graph TB
    A[goal: a short film at dusk] --> B[story + style answered]
    B --> C[storyboard produced]
    C --> D[quote frame 2: make it dusk]
    D --> E[the sky should be warmer]
    E --> F[also add a bird]
    F --> G[apply it]
    C --> H[unrelated: change the music]
    G --> I[frame 2 regenerated]
```

In the diagram, D–E–F–G are a side branch hanging off the produced storyboard (C), refined over several messages, and G merges the result back. H is a different branch entirely and does not interfere.

### 12.3 Finding the related branch when the user quotes a historic topic

When a message arrives carrying a quote, we take its `in_reply_to` event id and **resolve it to an anchor**. The shipped example is the produced-frame case: as each storyboard frame is posted to the room, the agent records a small **stamp** — "this event id is frame #2" — in a per-room map. So when the user quotes that picture, resolving the event id tells the agent *exactly which item* the user means, with no guessing and no reliance on message order. The map is kept small and self-cleaning: re-posting the same item updates its stamp (latest event wins), and clearing the room clears the map.

The general shape is the same for any historic topic: follow the quote's parent pointer to the node it references, and read that node's branch as the context for the new message. Frames and clips are the authoritative, fully-supported anchors today; anchoring to an arbitrary earlier *topic* is the natural extension of the same mechanism.

### 12.4 Deciding which branch an incoming message belongs to

For every message the agent applies a simple, ordered rule:

1. **It quotes something** → resolve the anchor (§12.3) and treat the message as continuing *that* branch. If the anchor is a frame or clip, the message opens (or continues) a focused discussion about that one item.
2. **It quotes nothing, but a discussion is already open** → treat the message as the next note on that same open branch. This is what lets a user refine across several messages without re-quoting every time.
3. **Neither** → the message belongs to the trunk: read it as a new goal, an answer to the open question, chatter, and so on (§11.4).

The classifier is told which situation it is in — the composed prompt surfaces the open item and its notes so far (§11.5, Region B) — so a note like "warmer sky" is read against the quoted frame instead of being mistaken for a brand-new idea. If a quote cannot be resolved (the event is unknown, or the map was cleared), the agent **fails safe**: it does not open a discussion and simply reads the message on the trunk.

### 12.5 Knowing when the discussion ends and execution begins

A discussion branch stays open while the user is *adding notes* (`discuss`). It ends when the user signals **intent to apply** in natural language — "apply it", "regenerate", "looks good, do it", "go ahead and change it". We deliberately chose a natural-language trigger over a button or a magic word, because a phone user should be able to say "do it" the way they would to a person.

When that apply intent is recognized, the agent does not act on just the last message. It **distills the whole branch**: the buffered notes are reduced — by one small model call — into a single coherent instruction, resolving self-corrections so that **later notes win** ("make it dusk" then "actually keep it bright" ends up bright). If that distill call fails, the agent degrades to simply joining the notes rather than blocking. The distilled instruction is then turned into a normal regenerate step and run through the **same host approval gate** as any other plan (§11.1, EXECUTING), so nothing bypasses the single approval surface. Once it fires, the discussion buffer is cleared and the branch is closed.

**Honest boundaries.** What is shipped today is the single-item case: quoting one produced frame or clip, refining it across messages, and applying it — with a bounded note buffer and the trunk as the authoritative line. The **full tree-aware log** (giving every memory entry a parent/thread id and assembling a branch's whole ancestry as context, so several items can be discussed in parallel) is the designed next step, not yet built. It is worth adopting only when parallel multi-item discussions become a real usage pattern; until then the flat log plus per-item anchors covers the stated scenario.


