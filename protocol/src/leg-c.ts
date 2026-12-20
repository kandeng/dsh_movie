/**
 * Leg C contract: the direct browser-to-host RPC channel.
 *
 * Leg C carries everything Matrix chat and the ComfyUI execution channel do
 * not: agent control, asset repository CRUD, registry manifests, workspace
 * files, and quota. In Phase 1 we proved DSH's native Typert `@Remote` gateway
 * cannot be fed by an out-of-tree from-source plugin, so Leg C is served by a
 * plugin-owned HTTP + WS gateway that generalizes the Phase-1 `/auth` listener.
 *
 * Wire shape:
 * - Request/response: `POST /api/<namespace>/<method>` with a JSON params body,
 *   returning an {@link ApiResult} (tagged `ok`/`error`). Every call carries the
 *   caller's Matrix access token (Authorization header) which the host maps to a
 *   {@link Principal} via cached `whoami`.
 * - Streams: a multiplexed WebSocket at `/ws` carrying {@link StreamFrame}s,
 *   each tagged with a `stream` id so many logical streams share one socket.
 *
 * The namespace method maps below are the single source of truth shared by the
 * host gateway (which dispatches on `<ns>/<method>`) and the browser SDK (which
 * exposes one typed method per entry). Phase 2 M1 ships `auth`, `registry`, and
 * `assets` (the latter two as stubs); `agent`, `workspace`, and `quota` are
 * typed now and implemented later.
 *
 * @module @dsh-movie/protocol/leg-c
 */

import type { MatrixRoomId, MatrixUserId, Principal, RoomRole } from './principal.ts'
import type { WorkflowGraph } from './leg-b.ts'
import type { OpResult } from './op-script.ts'
import type { MoviePipelineStatus } from './movie.ts'
import type { CommitMeta, DraftState } from './workspace.ts'

/* -------------------------------------------------------------------------- */
/* Request / response envelope                                                 */
/* -------------------------------------------------------------------------- */

/** A successful API result carrying the method's response payload. */
export interface ApiOk<R> {
  ok: true
  result: R
}

/** A machine-readable error code used across Leg C. */
export type ApiErrorCode =
  | 'bad-request'
  | 'missing-token'
  | 'invalid-token'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  | 'unimplemented'
  | 'internal'

/** A failed API result. */
export interface ApiError {
  ok: false
  error: { code: ApiErrorCode; message: string }
}

/** The response envelope returned by every `POST /api/<ns>/<method>` call. */
export type ApiResult<R> = ApiOk<R> | ApiError

/**
 * Narrow an unknown response body to a successful {@link ApiOk} result.
 * @param value - the parsed response body.
 * @returns true when the body is an `ok` result.
 */
export function isApiOk<R>(value: ApiResult<R>): value is ApiOk<R> {
  return value.ok === true
}

/* -------------------------------------------------------------------------- */
/* WebSocket stream mux                                                        */
/* -------------------------------------------------------------------------- */

/** A frame on the multiplexed `/ws` stream socket. */
export interface StreamFrame {
  /** Logical stream id this frame belongs to. */
  stream: string
  /** Frame kind: payload, normal end, or terminal error. */
  type: 'data' | 'end' | 'error'
  /** Frame payload (`data`), or an error descriptor (`error`). */
  payload?: unknown
}

/** Client -> server control message to open a stream on the mux. */
export interface StreamOpen {
  /** Request to subscribe to a named stream. */
  op: 'open'
  /** Logical stream id chosen by the client. */
  stream: string
  /** The server channel to open, e.g. `leg-b/exec` or `agent/events`. */
  channel: string
  /** Optional channel parameters (e.g. `{ roomId }`). */
  params?: Record<string, unknown>
}

/** Client -> server control message to close a stream on the mux. */
export interface StreamClose {
  /** Request to unsubscribe from a stream. */
  op: 'close'
  /** Logical stream id to close. */
  stream: string
}

/** Any client -> server control message on the mux. */
export type StreamControl = StreamOpen | StreamClose

/* -------------------------------------------------------------------------- */
/* Namespace method contracts                                                  */
/* -------------------------------------------------------------------------- */

/** A method contract: its request params and its response payload. */
export interface Method<Req, Res> {
  req: Req
  res: Res
}

/** `auth.*` - principal introspection and room-role resolution. */
export interface AuthNamespace {
  'auth/principal': Method<{ token: string }, { principal: Principal; principalId: string }>
  'auth/role': Method<{ token: string; roomId: MatrixRoomId }, { role: RoomRole }>
}

/** A registry manifest entry (node/tool/plugin descriptors for the canvas). */
export interface RegistryEntry {
  /** Stable entry id. */
  id: string
  /** Human-readable label. */
  name: string
  /** Entry category, e.g. `node`, `tool`, `model`. */
  kind: string
  /** Schema/version for the entry payload. */
  version: string
  /** The entry descriptor (ComfyUI `/object_info`-style for nodes). */
  data: Record<string, unknown>
}

/** `registry.*` - read-only manifests the canvas/agent surface consumes. */
export interface RegistryNamespace {
  'registry/list': Method<{ kind?: string }, { entries: RegistryEntry[] }>
  'registry/get': Method<{ id: string }, { entry: RegistryEntry | null }>
}

/** An asset-repository record (media/artifacts with lineage). */
export interface AssetRecord {
  /** Stable asset id. */
  id: string
  /** Owning room, when the asset is room-scoped. */
  roomId: MatrixRoomId | null
  /** Asset media kind. */
  kind: 'image' | 'video' | 'audio' | 'file'
  /** `mxc://` uri or an https URL. */
  uri: string
  /** Display label / filename. */
  name: string
  /** Producing principal, when known. */
  createdBy: MatrixUserId | null
  /** Creation timestamp (epoch ms). */
  createdAt: number
  /** Free-form lineage/provenance metadata. */
  meta: Record<string, unknown>
}

/** `assets.*` - asset repository CRUD (Phase 2 M1 ships read stubs). */
export interface AssetsNamespace {
  'assets/list': Method<{ roomId?: MatrixRoomId }, { assets: AssetRecord[] }>
  'assets/get': Method<{ id: string }, { asset: AssetRecord | null }>
}

/**
 * A persisted workflow graph (Phase-2 M6): one room-scoped editor graph plus
 * its optimistic-concurrency revision and last-writer lineage. The host is the
 * authority; the browser saves/loads through `workflow/put` + `workflow/get`.
 */
export interface WorkflowRecord {
  /** Stable record id (currently the room id). */
  id: string
  /** The room this graph belongs to. */
  roomId: MatrixRoomId
  /** The serialized ComfyUI-style editor graph. */
  graph: WorkflowGraph
  /** Monotonic revision; a stale `baseRev` on put is rejected `conflict`. */
  rev: number
  /** Last-write timestamp (epoch ms). */
  updatedAt: number
  /** Last writer, when known. */
  updatedBy: MatrixUserId | null
}

/** `workflow.*` - the room-scoped workflow graph store (Phase-2 M6).
 *
 * P3-M5 makes the graph host-authoritative in the strict sense: `workflow/get`
 * reads the committed HEAD (any room seat), while `workflow/put` is the host-only
 * commit primitive (a non-host writer is refused `forbidden`). The richer draft /
 * undo-redo / history / revert surface lives in {@link WorkspaceNamespace}; live
 * convergence is pushed on the `workflow/watch` mux channel (see
 * `@dsh-movie/protocol/workspace` {@link WorkflowWatchFrame}).
 */
export interface WorkflowNamespace {
  'workflow/get': Method<{ roomId: MatrixRoomId }, { workflow: WorkflowRecord | null }>
  'workflow/put': Method<
    { roomId: MatrixRoomId; graph: WorkflowGraph; baseRev?: number | undefined },
    { workflow: WorkflowRecord }
  >
}

/**
 * One artifact inside a Cache node card. The Cache node records every arriving
 * upstream artifact; a single arrival from one upstream node is ONE card that
 * may hold several pieces (e.g. another Cache replaying its whole card list).
 */
export interface CachePiece {
  /** The artifact as produced by the source: literal text, http(s)/data URL, or `mxc://` URI. */
  artifact: string
  /**
   * The source's declared output slot type at arrival time (`TEXT`, `IMAGE`,
   * `CLIP`, `*`, …) — the client's media-renderer hint; `undefined` when the
   * source class is not protocol-declared.
   */
  sourceType?: string | undefined
  /**
   * Storyboard bundle index (0-based) this piece belongs to; `undefined` for
   * untagged scalar deliveries. Part of the bundle-as-token contract
   * (Phase 3 §7.3): producers stamp it, the batch assemble policy and the
   * dataflow i2v core zip/validate by it. Canonical role values live in
   * `PIECE_ROLE` (`@dsh-movie/protocol/token`).
   */
  bundle?: number | undefined
  /** Role within the bundle (`FIRST`/`LAST`/`PROMPT`/`SKILL`, …). */
  role?: string | undefined
}

/** One recorded arrival in a Cache node's persistent card list. */
export interface CacheCard {
  /** Per-node monotonic arrival number (never reused after deletes); the card is displayed as «sourceName» «seq». */
  seq: number
  /** The source node's canvas title at arrival time (`_meta.title`, else its class display name). */
  sourceName: string
  /** Arrival timestamp (epoch ms). */
  arrivedAt: number
  /** The artifact(s) delivered by that arrival, in delivery order. */
  pieces: CachePiece[]
}

/**
 * `cache.*` - the room-scoped Cache-node card store. Reads are open to any
 * room seat (mirroring `workflow/get`); the reorder/delete mutations are
 * host-only (mirroring `workflow/put`). Cards are APPENDED by the executor at
 * run time (each connected upstream delivery = one card) and persist with the
 * room across runs and reloads.
 */
export interface CacheNamespace {
  'cache/get': Method<{ roomId: MatrixRoomId; nodeId: string }, { cards: CacheCard[] }>
  'cache/reorder': Method<
    { roomId: MatrixRoomId; nodeId: string; order: number[] },
    { cards: CacheCard[] }
  >
  'cache/delete': Method<{ roomId: MatrixRoomId; nodeId: string; seq: number }, { cards: CacheCard[] }>
}

/**
 * `workspace.*` - the host-owned per-room workspace (Phase-3 P3-M5): an
 * uncommitted `draft` with a server-side undo/redo snapshot stack, plus an
 * append-only committed history of full-fledged graph snapshots (GitHub-style).
 *
 * Write operations (`draft.put`, `undo`, `redo`, `commit`, `revert`) are
 * host-only; reads (`draft.get`, `history.list`, `history.get`) are open to any
 * room seat. `commit` promotes the current draft (or an explicit graph) to a new
 * revision; `revert` is a FORWARD commit restoring an old snapshot.
 */
export interface WorkspaceNamespace {
  'workspace/draft.get': Method<{ roomId: MatrixRoomId }, DraftState>
  'workspace/draft.put': Method<{ roomId: MatrixRoomId; graph: WorkflowGraph }, DraftState>
  'workspace/undo': Method<{ roomId: MatrixRoomId }, DraftState>
  'workspace/redo': Method<{ roomId: MatrixRoomId }, DraftState>
  'workspace/commit': Method<
    { roomId: MatrixRoomId; message?: string | undefined },
    { workflow: WorkflowRecord }
  >
  'workspace/history.list': Method<{ roomId: MatrixRoomId }, { commits: CommitMeta[] }>
  'workspace/history.get': Method<{ roomId: MatrixRoomId; rev: number }, { commit: CommitMeta; graph: WorkflowGraph }>
  'workspace/revert': Method<
    { roomId: MatrixRoomId; rev: number; message?: string | undefined },
    { workflow: WorkflowRecord }
  >
  /** Per-room workspace file listing (typed stub; not yet implemented). */
  'workspace/list': Method<{ roomId: MatrixRoomId; path?: string }, { entries: string[] }>
}

/**
 * The transient inbound-turn status surfaced out-of-band by `room/agent-state`.
 * `received` = the gateway accepted a genuine user message (it may still be
 * queued behind a prior pass); `thinking` = the movie agent is running the turn;
 * `idle` = no turn in flight. It drives the web's ephemeral status bubble and is
 * NEVER a Matrix event, so nothing is persisted in the homeserver.
 */
export type AgentTurnStatus = 'idle' | 'received' | 'thinking'

/**
 * `room.*` - room-seat governance (Phase-3 P3-M5). `room/transferHost` lets the
 * current host hand the host seat to another member by editing the room's
 * `m.room.power_levels` (successor -> 100, prior host -> 50) using the caller's
 * own token; the gateway then broadcasts the new host on `workflow/watch`.
 */
export interface RoomNamespace {
  'room/transferHost': Method<{ roomId: MatrixRoomId; targetUserId: MatrixUserId }, { host: MatrixUserId }>
  /**
   * Phase-10 step 1: publish the caller's UI locale (the client `Locale` union,
   * e.g. `zh-TW`) as the room's bot conversation language. The gateway persists
   * it in the room's session memory and the conversation controller renders
   * every posted line into it via a prompt directive. Any room seat may set it.
   */
  'room/locale.put': Method<{ roomId: MatrixRoomId; locale: string }, { locale: string }>
  /** Read the room's current bot locale (`'en'` when never set). */
  'room/locale.get': Method<{ roomId: MatrixRoomId }, { locale: string }>
  /**
   * Direct control-plane slash-command invocation (browser -> gateway). The
   * browser NEVER executes slash logic; it posts the raw composer line and the
   * gateway (the single executor) parses/runs it and returns the reply body so
   * the web UI can render it immediately, even before the bot has joined the
   * room. `cmdId` is a client-generated idempotency key: the gateway records it
   * and skips re-executing the same command when it later arrives over the
   * Matrix ingress (the web also persists the command line into the room).
   * `notACommand` tells the client to fall back to a plain Matrix send.
   */
  'room/command': Method<
    { roomId: MatrixRoomId; body: string; cmdId: string },
    { cmdId: string; reply: string | null; mirrored: boolean; notACommand: boolean }
  >
  /**
   * Out-of-band bot-transport readiness for one room (the pre-join banner).
   * Read over the control plane (never Matrix) so the web UI can show "bot not
   * joined yet" during the boot/cold-start window instead of silent nothing.
   */
  'room/bot-state': Method<
    { roomId: MatrixRoomId },
    { running: boolean; syncState: string | null; joinedRooms: number; joined: boolean }
  >
  /**
   * Out-of-band transient turn status for one room (the web's ephemeral
   * "received"/"thinking" bubble). Read over the control plane (never Matrix) so
   * the status can be shown, then dropped when the real reply lands, without
   * persisting anything in the homeserver.
   */
  'room/agent-state': Method<{ roomId: MatrixRoomId }, { status: AgentTurnStatus }>
}

/**
 * `canvas.*` - the agent op-script channel (Phase-3 P3-M3). `canvas/script`
 * submits a natural-language intent; the server agent generates a validated
 * {@link CanvasScript} and streams it back on the `canvas/script` mux channel
 * (the POST only acknowledges acceptance with the transaction id). The client
 * executor applies it and reports per-op outcomes via `canvas/result`.
 *
 * P3-M4 adds the observe->re-plan loop: when a transaction did not commit (or
 * any op failed), `canvas/result` may carry a fresh `replanTxnId` for a
 * corrective script the client pulls on the same `canvas/script` mux channel;
 * `canvas/replan` lets the client request that corrective pass explicitly.
 */
export interface CanvasNamespace {
  'canvas/script': Method<{ roomId: MatrixRoomId; intent: string }, { txnId: string; accepted: boolean }>
  'canvas/result': Method<
    { roomId: MatrixRoomId; txnId: string; committed: boolean; opResults: OpResult[] },
    { accepted: boolean; replanTxnId?: string | undefined }
  >
  'canvas/replan': Method<{ roomId: MatrixRoomId; txnId: string }, { txnId: string; accepted: boolean }>
}

/**
 * `movie.*` - the six-step movie pipeline channel (Phase-3 P3-M4). `movie/run`
 * submits an intent; the director agent runs the script->shot-plan->asset->
 * storyboard->clip->assemble pipeline (real Bailian text for the text steps,
 * canned media for the rest) and streams step progress on the `movie/run` mux
 * channel. The POST only acknowledges acceptance with the run id; `movie/status`
 * reads the last {@link MoviePipelineStatus} for a run.
 */
export interface MovieNamespace {
  'movie/run': Method<{ roomId: MatrixRoomId; intent: string }, { runId: string; accepted: boolean }>
  'movie/status': Method<{ roomId: MatrixRoomId; runId: string }, { pipeline: MoviePipelineStatus | null }>
}

/** `agent.*` - steer/stop/approve a running room agent (typed now, impl later). */
export interface AgentNamespace {
  'agent/status': Method<{ roomId: MatrixRoomId }, { running: boolean; turn?: string }>
  'agent/stop': Method<{ roomId: MatrixRoomId }, { stopped: boolean }>
  'agent/steer': Method<{ roomId: MatrixRoomId; message: string }, { accepted: boolean }>
}

/** `quota.*` - usage/quota reporting (typed now, impl later). */
export interface QuotaNamespace {
  'quota/get': Method<{ userId?: MatrixUserId }, { used: number; limit: number }>
}

/* -------------------------------------------------------------------------- */
/* Plugins marketplace (Phase-7)                                               */
/* -------------------------------------------------------------------------- */

/**
 * The community-content warning ladder (Phase-7 D8): heuristic scans default
 * to `clean`; user/operator flags raise yellow/orange/red. `red` blocks
 * import and execution; `orange` gates execution behind explicit consent.
 */
export type WarningLevel = 'clean' | 'yellow' | 'orange' | 'red'

/** The generator target a skill serves (Phase-7 D1). */
export type SkillTarget = 'script' | 'shot-plan' | 'text' | 'review' | 'any'

/**
 * A skill-card profile (Phase-7 D1): SKILL.md front-matter only - the masonry
 * card never carries the body. Full content exists in dsh_movie only after
 * `plugins/skills/download` writes it into the room's workspace directory.
 */
export interface SkillProfile {
  /** Stable skill id (unique across tools, e.g. `<toolId>:<slug>`). */
  id: string
  /** The tool (MCP server) providing this skill. */
  toolId: string
  /** Human-readable title (front-matter `name`). */
  title: string
  /** One-line summary (front-matter `description`). */
  description: string
  /** The generator target the skill serves. */
  target: SkillTarget
  /** Upstream version string, pinned at download time. */
  version: string
  /** SPDX-style license label, when known. */
  license: string | null
  /** Provider/author display name. */
  provider: string
  /** Server-global warning-ladder level (D8). */
  warningLevel: WarningLevel
  /** True when the skill declares an executable entrypoint (Phase-7 D9). */
  executable?: boolean | undefined
  /** The MCP tool name of the executable entrypoint, when declared (D9). */
  entrypoint?: string | undefined
  /** Last index update (epoch ms). */
  updatedAt: number
}

/** Tool process lifecycle state shown on Tools cards (Phase-7 D3). */
export type ToolStatus = 'running' | 'stopped' | 'degraded' | 'error' | 'disabled'

/**
 * The non-secret sandbox manifest a tool declares (Phase-7 D3). The spawn
 * command stays server-side; credential entries are env-var NAMES only -
 * values live in `server/.env`.
 */
export interface ToolManifest {
  /** Egress allow-list (hosts/CIDRs) enforced by the sandbox. */
  networkAllowlist: readonly string[]
  /** Memory cap in MB enforced by the sandbox. */
  memoryMaxMb?: number | undefined
  /** CPU quota percent enforced by the sandbox. */
  cpuQuotaPct?: number | undefined
  /** Env-var names whose values the tool needs (operator-configured). */
  credentialsEnv?: readonly string[] | undefined
}

/** Install spec for a third-party/user-provided tool (host-only action). */
export interface ToolInstallSpec {
  /** Requested tool id; the server assigns one when omitted. */
  id?: string | undefined
  /** Display name. */
  name: string
  /** The executable speaking MCP over stdio. */
  command: string
  /** Command arguments. */
  args?: readonly string[] | undefined
  /** Extra non-secret env (secrets go through `credentialsEnv`). */
  env?: Readonly<Record<string, string>> | undefined
  /** The sandbox manifest. */
  manifest: ToolManifest
}

/**
 * One tool = one sandboxed MCP server (Phase-7 D2). Tools are installed
 * server-globally and are visible to every user; `pricing` is declarative
 * only (payment/entitlement mechanics are out of scope).
 */
export interface ToolRecord {
  /** Stable tool id. */
  id: string
  /** Display name. */
  name: string
  /** Provider/author. */
  provider: string
  /** Where the tool came from. */
  kind: 'builtin' | 'third-party' | 'user'
  /** Transport contract (Phase-7 D3: MCP over stdio for every tool). */
  transport: 'mcp-stdio'
  /** The sandbox manifest (non-secret subset). */
  manifest: ToolManifest
  /** Whether the tool is installed on this host. */
  installed: boolean
  /** Whether the supervisor may spawn/query it. */
  enabled: boolean
  /** True while `credentialsEnv` entries are still unset. */
  requiresCredentials: boolean
  /** Declarative pricing note, when the provider charges. */
  pricing?: string | undefined
  /** Current lifecycle state. */
  status: ToolStatus
  /** Highest warning level flagged against this tool (D8). */
  warningLevel: WarningLevel
}

/** Per-tool health row driving badges/chips (Phase-7 D5). */
export interface SourceStatus {
  /** The tool this row describes. */
  toolId: string
  /** Lifecycle state. */
  status: ToolStatus
  /** Last error message, when degraded/errored. */
  lastError?: string | undefined
  /** Last fan-out query latency in ms. */
  latencyMs?: number | undefined
  /** Skill profiles currently indexed from this tool. */
  skillCount: number
}

/** The result of one `plugins/skills/download` (Phase-7 D7 mode 1). */
export interface SkillDownload {
  /** Workspace-relative path written: `skills/<skillId>.md`. */
  path: string
  /** The sanitized SKILL.md body (also pasted into the node). */
  body: string
  /** The version-pinned profile that was downloaded. */
  profile: SkillProfile
}

/**
 * One raw file produced by an executable-skill run (Phase-7 D9), before the
 * gateway maps it onto a room-relative workspace path. The market returns these;
 * the gateway writes them under `<roomDir>/artifacts/` and reports the path.
 */
export interface SkillRunFile {
  /** Source-provided file name (the gateway sanitizes + maps it to a path). */
  name: string
  /** The file text content. */
  body: string
}

/**
 * The market's discriminated run outcome (Phase-7 D9), consumed by the gateway.
 * `ok` carries the text content + raw files; `consent-required` means the skill
 * is orange with no recorded consent yet; `blocked` means red (never runs);
 * `not-found` / `not-executable` are self-explanatory. The trust + consent gate
 * lives in the market so BOTH run triggers (card Run and director-agent) share
 * one enforcement point.
 */
export type SkillRunOutcome =
  | { status: 'ok'; content: string; files: SkillRunFile[]; warningLevel: WarningLevel }
  | { status: 'consent-required'; warningLevel: WarningLevel }
  | { status: 'blocked'; warningLevel: WarningLevel }
  | { status: 'not-found' }
  | { status: 'not-executable' }

/**
 * One file artifact written into a room by an executable-skill run (Phase-7 D9).
 * `path` is workspace-relative (`artifacts/<skill>/<file>`); `body` is the text
 * the gateway wrote, returned so the client can preview without a second read.
 */
export interface SkillArtifact {
  /** Workspace-relative path written under the room dir. */
  path: string
  /** The artifact text content. */
  body: string
}

/** The successful payload of one `plugins/skills.run` (Phase-7 D9). */
export interface SkillRunResult {
  /** The primary text output (lands in the node / prompt). */
  content: string
  /** Files written into the room workspace dir. */
  artifacts: SkillArtifact[]
  /** The warning level the run was gated at. */
  warningLevel: WarningLevel
}

/**
 * The outcome discriminator of a run attempt surfaced to the client (Phase-7
 * D9). `ok` carries a {@link SkillRunResult}; `consent-required` means the skill
 * is orange and the client must show the consent dialog (then record consent via
 * `plugins/skills.consent` and retry); `blocked` means red; the rest map to a
 * disabled/refused Run button.
 */
export type SkillRunStatus = 'ok' | 'consent-required' | 'blocked' | 'not-found' | 'not-executable'

/**
 * A node-property reference recorded when a skill is imported (Phase-7 D7),
 * persisted additively under `WorkflowNode.properties.importedSkills`.
 */
export interface ImportedSkillRef {
  /** Skill id. */
  id: string
  /** Providing tool id. */
  toolId: string
  /** Version pinned at download time. */
  version: string
  /** Workspace-relative path of the downloaded body. */
  path: string
  /** Download timestamp (epoch ms). */
  downloadedAt: number
}

/**
 * `plugins.*` - the plugins marketplace namespace (Phase-7 D5): server-global
 * tool lifecycle plus skill search/profile/download/flag. There is deliberately
 * no `plugins/apply`: node mutation stays a client-side draft + workspace
 * commit, so P3-M5 host-only publish governance is untouched. Method names use
 * the dotted two-segment convention (`plugins/tools.list`, same as
 * `workspace/draft.get`) because `methodFromApiPath` splits exactly
 * `<ns>/<method>`. Typed in P7-M1; gateway handlers land in P7-M4 (until then
 * the switch default answers `unimplemented`).
 */
export interface PluginsNamespace {
  'plugins/tools.list': Method<Record<string, never>, { tools: ToolRecord[] }>
  'plugins/tools.install': Method<{ spec: ToolInstallSpec }, { tool: ToolRecord }>
  'plugins/tools.uninstall': Method<{ toolId: string }, { removed: boolean }>
  'plugins/tools.enable': Method<{ toolId: string; enabled: boolean }, { tool: ToolRecord }>
  'plugins/tools.status': Method<{ toolId: string }, { status: SourceStatus | null }>
  'plugins/skills.search': Method<
    { q: string; target?: SkillTarget | undefined; toolId?: string | undefined },
    { skills: SkillProfile[] }
  >
  'plugins/skills.profile': Method<{ id: string }, { skill: SkillProfile | null }>
  'plugins/skills.download': Method<{ id: string; roomId: MatrixRoomId }, { download: SkillDownload }>
  'plugins/skills.flag': Method<
    { id: string; level: WarningLevel; reason: string },
    { warningLevel: WarningLevel }
  >
  'plugins/skills.run': Method<
    { id: string; roomId: MatrixRoomId; args?: Record<string, unknown> | undefined },
    { run: SkillRunResult | null; status: SkillRunStatus }
  >
  'plugins/skills.consent': Method<{ id: string; granted: boolean }, { consented: boolean }>
  'plugins/sources.status': Method<Record<string, never>, { sources: SourceStatus[] }>
}

/** Every Leg C namespace method map, keyed by namespace. */
export interface LegCNamespaces extends AuthNamespace, RegistryNamespace, AssetsNamespace, WorkflowNamespace, CacheNamespace, WorkspaceNamespace, RoomNamespace, CanvasNamespace, MovieNamespace, AgentNamespace, QuotaNamespace, PluginsNamespace {}

/** Every Leg C method name (`<namespace>/<method>`). */
export type LegCMethod = keyof LegCNamespaces

/** The request params type for a given Leg C method. */
export type LegCRequest<M extends LegCMethod> = LegCNamespaces[M]['req']

/** The response payload type for a given Leg C method. */
export type LegCResponse<M extends LegCMethod> = LegCNamespaces[M]['res']

/** The Leg C methods implemented by the Phase-2 M1 gateway (others are stubs). */
export const IMPLEMENTED_METHODS: readonly LegCMethod[] = [
  'auth/principal',
  'auth/role',
  'registry/list',
  'registry/get',
  'assets/list',
  'assets/get',
  'workflow/get',
  'workflow/put',
  'cache/get',
  'cache/reorder',
  'cache/delete',
  'workspace/draft.get',
  'workspace/draft.put',
  'workspace/undo',
  'workspace/redo',
  'workspace/commit',
  'workspace/history.list',
  'workspace/history.get',
  'workspace/revert',
  'room/transferHost',
  'room/locale.put',
  'room/locale.get',
  'room/command',
  'room/bot-state',
  'room/agent-state',
  'canvas/script',
  'canvas/result',
  'canvas/replan',
  'movie/run',
  'movie/status',
  // Phase-7 P7-M1: the plugins marketplace methods are enumerated up front;
  // the gateway answers `unimplemented` (switch default) until P7-M4 wires the
  // dsh-movie-market handlers.
  'plugins/tools.list',
  'plugins/tools.install',
  'plugins/tools.uninstall',
  'plugins/tools.enable',
  'plugins/tools.status',
  'plugins/skills.search',
  'plugins/skills.profile',
  'plugins/skills.download',
  'plugins/skills.flag',
  // Phase-7 P7-M6: executable-skill run + orange-consent recording (D9).
  'plugins/skills.run',
  'plugins/skills.consent',
  'plugins/sources.status',
] as const

/**
 * Split a `POST /api/<ns>/<method>` path into its namespace and method parts.
 * @param path - the URL path (with or without a leading `/api/`).
 * @returns the method name `<ns>/<method>`, or `null` when the path is malformed.
 */
export function methodFromApiPath(path: string): LegCMethod | null {
  const trimmed = path.replace(/^\/+/, '')
  const withoutApi = trimmed.startsWith('api/') ? trimmed.slice(4) : trimmed
  const parts = withoutApi.split('/').filter((p): boolean => p !== '')
  if (parts.length < 2) return null
  const candidate = `${parts[0]}/${parts[1]}` as LegCMethod
  return candidate
}
