/**
 * The Leg B/C gateway server: one loopback `node:http` server plus two
 * `noServer` WebSocket endpoints, generalizing the Phase-1 `/auth` listener.
 *
 * Surfaces:
 * - Leg C (JSON-RPC over HTTP): `POST /api/<ns>/<method>` dispatched through
 *   `@dsh-movie/protocol`'s {@link methodFromApiPath}. Every call presents the
 *   caller's Matrix access token (`Authorization: Bearer`, or a `token` body
 *   field) which the host maps to a {@link Principal} via `ctx.matrixIdentity`.
 *   `assets/list` is gated on the `host` room seat to prove the role policy.
 * - Leg C (stream mux over WS): `/api/ws` carries {@link StreamFrame}s keyed by
 *   a logical `stream` id; `open` on channel `leg-b/exec` replays the canned
 *   lifecycle as data frames, anything else errors `unimplemented` (M1 stub).
 * - Leg B (ComfyUI subset over HTTP): `GET /object_info`, `/system_stats`,
 *   `/queue`, `/history`, and `POST /prompt` which assigns an execution id and
 *   drives the lifecycle socket. No Python/model code runs on the host.
 * - Leg B (execution lifecycle over WS): `/ws` sends `status` on connect and
 *   broadcasts the {@link cannedLifecycle} for each submitted prompt.
 *
 * This is a local development prototype: it binds loopback only and answers CORS
 * with `*`. Production front-names it behind Caddy and tightens the origin; the
 * endpoint contract stays the same.
 *
 * @module dsh-movie-gateway/gateway-server
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, extname, join, normalize, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type {
  ApiError,
  ApiErrorCode,
  ApiOk,
  ApiResult,
  CanvasScript,
  ExecMessage,
  LegCMethod,
  LegCResponse,
  MoviePipelineStatus,
  OpResult,
  Principal,
  PromptGraph,
  PromptGraphNode,
  SkillProfile,
  SkillRunOutcome,
  SkillTarget,
  SourceStatus,
  StreamControl,
  StreamFrame,
  StreamOpen,
  ToolInstallSpec,
  ToolRecord,
  WarningLevel,
  WorkflowGraph,
  WorkflowWatchFrame,
  MatrixUserId,
  RoomRole,
} from '@dsh-movie/protocol'
import { IMPLEMENTED_METHODS, methodFromApiPath, initialPipelineStatus, parseTxnNarration } from '@dsh-movie/protocol'
import type { MatrixIdentity, MatrixPrincipal } from 'dsh-matrix-identity/types'
import {
  CANNED_ASSETS,
  CANNED_REGISTRY,
  CANNED_SYSTEM_STATS,
  cannedLifecycle,
  nodeIdsOf,
} from './fixtures.ts'
import { createWorkspaceStore } from './workspace-store.ts'
import { objectInfoFromMovieNodes } from './movie-executor/registry.ts'
// Activation: registers the built-in functional-node handlers (Phase-5 D1/D4).
import './movie-executor/adapters/index.ts'
import { validatePromptGraph } from './movie-executor/validate.ts'
import { setSupplyInventory, type SupplyInventoryEntry } from './movie-executor/model-routing.ts'
import { PROVIDER_REGISTRY_PATH } from './movie-executor/provider-registry.ts'
import {
  ADMIN_ENV_VAR,
  createSupplyFilesStore,
  isAdminMxid,
  parseAdminLocalparts,
  type SupplyFileTarget,
} from './supply-admin.ts'
import { topoSort, topoSortGuarded } from './movie-executor/topo.ts'
import { startPromptJob, type StepTextGenerator } from './movie-executor/runner.ts'
import { execRuntimeFromEnv, startDataflowPromptJob } from './movie-executor/dataflow/runner.ts'
import { SpawnToolStep } from './movie-executor/tool-step.ts'
import { cannedMediaProvider, type MediaProvider } from './movie-executor/media-provider.ts'
import { createRoomNotifier, type RoomPoster } from './movie-executor/room-notifier.ts'
import { parseClearCommand } from './movie-executor/chat-clear.ts'
import { buildHelpText, parseHelpCommand } from './movie-executor/chat-help.ts'
import { parseStatusCommand } from './movie-executor/chat-status.ts'
import { parseStopCommand } from './movie-executor/chat-stop.ts'
import { parseFilmsCommand, parseResumeCommand } from './movie-executor/chat-film.ts'
import { PlanExecutor } from './movie-executor/plan-executor.ts'
import { t } from './movie-executor/bot-i18n.ts'
import { applyOpsToGraph } from './movie-executor/apply-ops.ts'
import type { WorkspaceMemory } from './movie-executor/workspace-memory.ts'
import type { DirectorRouteResult } from './movie-executor/llm-text.ts'
import {
  graphEventFromExec,
  type ClassifyContext,
  type TurnClassification,
} from './movie-executor/conversation-controller.ts'
import { MovieAgent } from './movie-executor/movie-agent.ts'
import { createClarifyStore } from './movie-executor/clarify/store.ts'
import { createFilmStore } from './movie-executor/film-store.ts'
import { createBlackboardStore } from './movie-executor/blackboard.ts'
import { loadFamilySchemas } from './movie-executor/clarify/family-schema.ts'
import { availabilityFromInventory, type ModelAvailability } from './movie-executor/model-catalog.ts'
import { downloadSkillToRoom, resolveNodeSkills, executeSkillToRoom, executeNodeSkills, runControlVerdict } from './skill-import.ts'
import type { JobId, JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { MovieGatewayInfo } from './types.ts'
import type { CanvasScriptAgent, CanvasGenerateResult } from './canvas-agent.ts'
import type { MovieDirector, MovieRunListener } from './movie-team/director.ts'

/** Diagnostics sink the gateway writes to (matches `ctx.logger`). */
export interface GatewayLogger {
  /** Log an informational line. */
  info(message: string, ...args: unknown[]): void
  /** Log a warning line. */
  warn(message: string, ...args: unknown[]): void
}

/** What the gateway needs: where to bind and how to introspect tokens. */
export interface GatewayServerDeps {
  /** Loopback TCP port to bind. */
  port: number
  /** The identity service used to introspect tokens and resolve room roles. */
  identity: MatrixIdentity
  /** Diagnostics sink. */
  logger: GatewayLogger
  /**
   * Directory holding the pinned ComfyUI frontend build, served same-origin at
   * `/comfy/` (Phase-2 M5). When unset, `/comfy/` answers 503 so the Studio
   * canvas can show a clear "frontend not fetched" state instead of a blank 404.
   */
  staticDir?: string | undefined
  /**
   * Absolute path to the bridge extension JS we own, served at
   * `/comfy/extensions/dsh-movie-bridge.js` and listed by `/comfy/api/extensions`.
   */
  bridgeExtensionFile?: string | undefined
  /**
   * Optional real-LLM canvas op-script generator (Phase-3 P3-M3). When present,
   * `canvas/script` is accepted and streamed back over the mux; when absent it
   * answers `unimplemented` so the gateway boots without the agent runtime.
   */
  canvasAgent?: CanvasScriptAgent | undefined
  /**
   * Optional background-job registry (`ctx.jobs`, Phase-3 P3-M4). When present,
   * `POST /prompt` is validated, topo-sorted, and scheduled as a `movie-exec`
   * job that drives the lifecycle in dependency order; when absent the gateway
   * falls back to the canned lifecycle so `verify-comfy-bridge` stays green.
   */
  jobs?: JobRegistry | undefined
  /**
   * Optional media-artifact seam for the executor's non-text steps. Defaults to
   * {@link cannedMediaProvider}; in production the gateway injects a routing
   * provider that sends the functional `VideoGenerator` to Bailian "Happyhorse"
   * when configured and everything else to the canned fallback (D15).
   */
  mediaProvider?: MediaProvider | undefined
  /**
   * Optional real-text generator for the executor's text steps
   * (`MovieScript`/`MovieShotPlan`), wired to the Task-4 director. When absent,
   * text steps fall back to the canned provider.
   */
  stepText?: StepTextGenerator | undefined
  /**
   * Optional D15 model-availability gate. When absent the gateway derives a
   * conservative gate (text only when {@link GatewayServerDeps.stepText} is
   * wired; image/video/audio unavailable) so an unbacked modality never silently
   * succeeds.
   */
  availability?: ModelAvailability | undefined
  /**
   * Optional room-posting seam (`ctx.matrixChat`) for the `customer_service`
   * notices (D15) and artifact echo (D8). When absent — or when a run carries no
   * `room_id` — every room post degrades to a log line.
   */
  matrixChat?: RoomPoster | undefined
  /**
   * Optional six-step movie pipeline director (Phase-3 P3-M4). When present,
   * `movie/run` is accepted and streamed over the mux; when absent it answers
   * `unimplemented` so the gateway boots without the agent runtime.
   */
  director?: MovieDirector | undefined
  /**
   * Absolute directory holding the file-backed per-room workspaces (P3-M5):
   * each room gets a sub-directory of committed history + host draft. When
   * unset (verifiers/tests) the store falls back to a throwaway temp dir.
   */
  workspaceRoot?: string | undefined
  /**
   * Optional subscription to inbound human room messages. Returns an unsubscribe
   * function; `ctx.on('matrix/room-message', …)` satisfies it. The gateway
   * registers the unified {@link MovieAgent} listener (and the slash-command
   * listener) only when this is present.
   */
  onRoomMessage?: RoomMessageSubscribe | undefined
  /**
   * Optional plugins-marketplace bridge (`ctx.movieMarket`, Phase-7 D5). When
   * present the Leg C `plugins/*` namespace is served and `POST /prompt` arms
   * the D7 mode-2 run-time skill resolver; when absent every `plugins/*` method
   * answers `unimplemented` and runs proceed skill-less.
   */
  movieMarket?: MarketBridge | undefined
  /**
   * Optional Phase-8 P8-M5 pre-run gate. When present, `POST /prompt` awaits it
   * (handing over the validated graph) before scheduling the job; a throw
   * (e.g. the ComfyUI health probe failing closed) rejects the submit with 503
   * so an unready backend never accepts work. Absent → runs are admitted as
   * before. The graph argument lets the gate stay out of the way of submits
   * that never touch the GPU backend (pure LLM / text workflows).
   */
  beforeRun?: ((graph: PromptGraph) => Promise<void>) | undefined
  /**
   * Optional Audio Generator editor audition (试听) seam. When present,
   * `POST /audition` accepts the editor's draft widget values, synthesizes a
   * fixed sample sentence with them (tts-provider `synthesizeAudition`), and
   * streams the audio bytes back; when absent (no Bailian TTS key) the route
   * answers 503 so the Studio button can say the feature is unconfigured.
   * Loopback-trusted like `/prompt` (no bearer gate).
   */
  audition?: ((params: Record<string, unknown>) => Promise<{ bytes: Uint8Array; mime: string }>) | undefined
  /**
   * Arm the unified per-room {@link MovieAgent} hierarchical state machine
   * (`MOVIE_AI_VOICE` master switch, default OFF). It is the ONE conversational
   * surface: a vague creative goal is decomposed privately (THINKING), its
   * blocking uncertainties resolved publicly (TALKING), and the committed DAG run
   * host-gated (EXECUTING) with a bounded autonomous replan. Requires
   * {@link GatewayServerDeps.memory}, a {@link GatewayServerDeps.router} exposing
   * `clarifyTurn`, and the plan executor; absent/false → no voice listener is
   * registered and chat relay is unaffected.
   */
  movieAgent?: boolean | undefined
  /** Optional slice-2 per-room session memory store (`room-<id>/memory/`). */
  memory?: WorkspaceMemory | undefined
  /** Optional slice-2 director router + memory summarizer seam. */
  router?: DirectorRouter | undefined
  /**
   * `/status` body builder (owned by the plugin closure in `index.ts`, which
   * holds the live router state + backend presence + the matrix-chat service
   * handle). Absent → the `/status` listener is not registered (the voice-path
   * guards still swallow the command so no model ever sees it).
   */
  statusText?: ((locale: string) => string) | undefined
  /**
   * `/clear` executor-session reset hook (owned by the plugin closure in
   * `index.ts`, which holds the LlmTextAgent). Wipes the durable text/router
   * session history for ONE room so a room clear forgets that room's LLM context
   * too, not just its per-room memory + canvas. Sessions are per-room, so other
   * rooms' text/router context is untouched.
   * Absent (no text seam) → nothing extra is wiped.
   * @param roomId - the room whose dedicated executor session is forgotten.
   * @returns the number of on-disk session log directories removed.
   */
  resetExecutorSession?: ((roomId: string) => Promise<number>) | undefined
  /**
   * Optional bot room-join subscription (wired from `ctx.on('matrix/room-joined')`).
   * When present the slash control plane flushes replies it queued while a room
   * was pre-join, so a `/status` answered before the bot joined still lands in
   * durable room history exactly once. Absent -> queued mirrors never flush.
   */
  onRoomJoined?: RoomJoinedSubscribe | undefined
  /**
   * Optional synchronous bot-membership query (wired from `ctx.matrixChat.isJoined`).
   * The control plane posts a slash reply now when the bot is joined, else queues
   * it for the join-time flush. Absent -> replies always post immediately
   * (today's behavior), so an unwired seam never strands a Matrix-ingress reply.
   */
  isJoined?: ((roomId: string) => boolean) | undefined
  /**
   * Optional bot transport readiness reader (wired from `ctx.matrixChat.status()`).
   * Backs the Leg C `room/bot-state` out-of-band pre-join banner. Absent -> the
   * method reports a not-running/zero snapshot.
   */
  botState?: (() => MatrixBotStateSnapshot | undefined) | undefined
  /**
   * Optional config-var reader for the Supply admin gate (live env first, then
   * `server/.env`; wired from the plugin's `readEnvVar(serverRoot, name)`).
   * Absent -> `process.env` trimmed values, so verifiers see an empty
   * `MOVIE_ADMIN_USERS` and the admin endpoints fail closed.
   */
  readEnv?: ((name: string) => string) | undefined
  /**
   * Optional override of the directory holding the two server config files the
   * Supply admin section manages. Defaults to the parent of
   * {@link PROVIDER_REGISTRY_PATH} (`server/`); verifiers point it at a
   * throwaway temp dir so tests never touch the deployment files.
   */
  supplyConfigDir?: string | undefined
  /**
   * Optional bot-DM seam (wired from `ctx.matrixChat.dmText`, late-bound) for
   * the Supply page's "request new supplier" notification to every admin.
   * Absent -> requests degrade to a log line and answer `delivered: 0`.
   */
  dmText?: ((userId: MatrixUserId, body: string) => Promise<boolean>) | undefined
}

/**
 * The structural view of `ctx.movieMarket` the gateway drives for the Leg C
 * `plugins/*` namespace (Phase-7 D5). It mirrors `MarketService`'s method
 * signatures so the injected service is assignable WITHOUT the gateway taking a
 * hard runtime dependency on the market plugin (the type-only import in
 * `index.ts` supplies the Cordis service-key merge for `ctx.get`).
 */
export interface MarketBridge {
  /** All tool records (built-in + installed), with merged runtime status. */
  toolRecords(): ToolRecord[]
  /** Fan-out skill search (merge/dedup/rank/trust). */
  searchSkills(options: { q: string; target?: SkillTarget | undefined; toolId?: string | undefined }): Promise<SkillProfile[]>
  /** Resolve one skill profile by global id. */
  skillProfile(id: string): Promise<SkillProfile | null>
  /** Fetch one skill's body + trust-layered profile (D7 download). */
  downloadSkill(id: string): Promise<{ body: string; profile: SkillProfile } | null>
  /** Per-tool health rows (D5). */
  sourcesStatus(): Promise<SourceStatus[]>
  /** Raise/clear a server-global flag against a skill (D8). */
  flagSkill(id: string, level: WarningLevel, reason: string, actor: string): Promise<WarningLevel>
  /** Install a third-party/user tool (host-only, D2). */
  installTool(spec: ToolInstallSpec): Promise<ToolRecord>
  /** Uninstall a tool (built-ins refuse). */
  uninstallTool(toolId: string): Promise<boolean>
  /** Enable/disable a tool; `null` when unknown. */
  setToolEnabled(toolId: string, enabled: boolean): Promise<ToolRecord | null>
  /** One tool's health row, or `null` when unknown. */
  toolStatus(toolId: string): Promise<SourceStatus | null>
  /** Execute one skill's entrypoint (D9 run); trust + consent gated in the market. */
  runSkill(id: string, args: Readonly<Record<string, unknown>>): Promise<SkillRunOutcome>
  /** Record/revoke execution consent for an orange skill (D9); returns the state. */
  setSkillConsent(id: string, granted: boolean, actor: string): Promise<boolean>
  /** Whether execution consent is currently granted for a skill (D9). */
  skillConsent(id: string): Promise<boolean>
}

/** The D7 intent-mining seam: classify + distill one room utterance. */
export interface IntentMiner {
  /**
   * Decide whether an utterance asks to edit the canvas graph, and if so distill
   * it into one imperative intent.
   * @param utterance - the inbound human message body.
   * @param roomId - the room the utterance arrived in (its dedicated executor session scope).
   * @returns the distilled intent, or `null` when no graph edit was requested.
   */
  mineIntent(utterance: string, roomId: string): Promise<string | null>
}

/**
 * The minimal inbound room-message shape the D7 miner consumes. Structurally
 * compatible with `dsh-matrix-chat`'s `RoomMessage` so `ctx.on('matrix/room-message')`
 * can feed it directly without the gateway importing the chat plugin's types.
 */
export interface RoomMessageLike {
  /** Room the message arrived in. */
  roomId: string
  /** Sender's Matrix user id. */
  senderId: string
  /** Sender's resolved display name. */
  senderName: string
  /** The message body. */
  body: string
  /** The Matrix event id, or `null`. */
  eventId: string | null
  /**
   * The Matrix `msgtype` for a relayed media message (`m.image`/`m.video`/
   * `m.audio`/`m.file`); absent for plain text. Lets the director wrap the body
   * in an envelope utterance.
   */
  msgtype?: string | undefined
  /** The `mxc://` content uri for a relayed media message (absent for text). */
  mediaUrl?: string | undefined
  /**
   * The control-plane reconciliation key (`dsh.cmdId`) the web UI stamps on a
   * slash line it also invoked over `room/command`. When present and already
   * executed, the Matrix-ingress slash listeners skip it so a dual-ingress
   * command produces exactly one reply.
   */
  cmdId?: string | undefined
  /**
   * df20: the quoted/replied-to message when this turn carries an
   * `m.relates_to`/`m.in_reply_to` relation that resolved in the bot's local
   * timeline. `mxc` is the quoted event's media uri when it was an image/clip,
   * so a quote of a posted storyboard frame anchors back to its render index.
   */
  quote?: { eventId: string; senderName: string; body: string; mxc?: string } | undefined
}

/**
 * Subscribe to inbound human room messages; returns an unsubscribe function.
 * `(handler) => ctx.on('matrix/room-message', handler)` satisfies this.
 */
export type RoomMessageSubscribe = (handler: (message: RoomMessageLike) => void) => () => void

/**
 * Subscribe to bot room-join transitions; returns an unsubscribe function.
 * `(handler) => ctx.on('matrix/room-joined', ({ roomId }) => handler(roomId))`
 * satisfies it. The slash control plane uses it to flush replies it mirrored
 * into a queue while the room was still pre-join.
 */
export type RoomJoinedSubscribe = (handler: (roomId: string) => void) => () => void

/**
 * A structured snapshot of the bot transport readiness (the pre-join banner).
 * Structurally the subset of `dsh-matrix-chat`'s `MatrixChatStatus` the Leg C
 * `room/bot-state` method reports; read out-of-band (never over Matrix).
 */
export interface MatrixBotStateSnapshot {
  /** Whether the bot client is started and syncing. */
  running: boolean
  /** Current matrix-js-sdk sync state name, or null when not syncing. */
  syncState: string | null
  /** Number of Matrix rooms the bot client has actually joined. */
  joinedRooms: number
}

/**
 * The slice-2 conversational director router + memory-summarizer seam. `LlmTextAgent`
 * satisfies it structurally (`routeTurn` + `summarize`); kept as a minimal
 * interface so the gateway never depends on the concrete Bailian class.
 */
export interface DirectorRouter {
  /** Route one inbound message; reports the decision + whether the model was
   *  reachable. The roomId selects that room's dedicated executor session. */
  routeTurn(utterance: string, memoryContext: string, gateActive?: boolean, roomId?: string): Promise<DirectorRouteResult>
  /** Compress a recent conversation window into the running summary. */
  summarize(windowText: string, priorSummary: string, roomId: string): Promise<string>
  /**
   * Phase-9 consumer classifier: map one utterance onto the controller's turn
   * vocabulary + extracted slot values. `LlmTextAgent.classifyTurn` satisfies it.
   */
  classifyTurn(utterance: string, context: ClassifyContext, roomId: string): Promise<TurnClassification>
  /**
   * General clarification controller seam: run ONE pre-built clarify prompt
   * (belief-update classification or outline drafting) and return its raw text.
   * Optional — only the clarify controller needs it; `LlmTextAgent.clarifyTurn`
   * satisfies it. Absent → the clarify controller is not constructed.
   */
  clarifyTurn?(prompt: string, label: string, roomId: string): Promise<string>
}

/**
 * The outcome of admitting one prompt run (slice-1 Task 2). On success it
 * carries the assigned `{ promptId, number }`; on rejection it carries the HTTP
 * status + body {@link handlePromptPost} would have sent, so a non-HTTP caller
 * can narrate the failure without an HTTP surface.
 */
export type AdmitRunResult =
  | { ok: true; promptId: string; number: number }
  | { ok: false; status: number; body: Record<string, unknown> }

/** One live movie pipeline run (P3-M4): its evolving status and mux subscribers. */
interface MovieRunRecord {
  /** The room whose pipeline is running. */
  roomId: string
  /** The originating intent. */
  intent: string
  /** The authoritative pipeline status, updated as stages arrive. */
  pipeline: MoviePipelineStatus
  /** Live mux subscribers fanning out each incremental stage. */
  subscribers: Set<MovieRunListener>
  /** True once the director emitted its terminal `done` stage. */
  settled: boolean
}

/** One live `workflow/watch` subscriber (P3-M5): its viewer + frame sink. */
interface WatchSubscription {
  /** The Matrix user id of the watching client (used to compute per-viewer role). */
  userId: MatrixUserId
  /** Emit one watch frame to this subscriber's mux stream. */
  send(frame: WorkflowWatchFrame): void
}

/** A running gateway: introspection plus a reversible stop. */
export interface GatewayHandle {
  /** Whether the HTTP/WS server is currently listening. */
  isListening(): boolean
  /** The loopback coordinates the gateway is serving on. */
  info(): MovieGatewayInfo
  /** Stop listening, terminate sockets, and release the port. */
  stop(): Promise<void>
}

/** Bound the request body so a hostile client cannot exhaust memory. */
const MAX_BODY_BYTES = 65_536

/** MIME type by lowercase file extension for the `/comfy/` static route. */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

/**
 * The URL the frontend imports for our bridge extension, listed by
 * `/comfy/api/extensions`. The pinned frontend resolves each entry with
 * `fileURL(e) = api_base + e`, where `api_base` is `/comfy` for a subpath
 * deployment, so we advertise an api_base-relative path (leading slash, NO
 * `/comfy` prefix). That yields the final `/comfy/extensions/dsh-movie-bridge.js`
 * we serve below. Returning the absolute `/comfy/...` form would double the
 * prefix (`/comfy/comfy/...` -> 404 -> a vite preloadError that aborts
 * `app.setup()`, leaving node defs and the bridge unregistered).
 */
const BRIDGE_EXTENSION_URL = '/extensions/dsh-movie-bridge.js'

/** Content-Type for streamed workspace artifacts, by lowercase extension. */
const WORKSPACE_MEDIA_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

/** HTTP status each Leg C error code maps to. */
const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  'bad-request': 400,
  'missing-token': 400,
  'invalid-token': 401,
  'forbidden': 403,
  'not-found': 404,
  'conflict': 409,
  'unimplemented': 501,
  'internal': 500,
}

/** Attach permissive dev CORS headers (loopback prototype; tightened in prod). */
function applyCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
}

/** Send an arbitrary JSON payload with CORS headers applied. */
function sendRaw(res: ServerResponse, status: number, payload: unknown): void {
  applyCors(res)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** Wrap a successful Leg C result. */
function ok<R>(result: R): ApiOk<R> {
  return { ok: true, result }
}

/** Wrap a failed Leg C result. */
function err(code: ApiErrorCode, message: string): ApiError {
  return { ok: false, error: { code, message } }
}

/** Send a Leg C {@link ApiResult}, deriving the HTTP status from its tag. */
function sendApi(res: ServerResponse, result: ApiResult<unknown>): void {
  const status = result.ok ? 200 : STATUS_BY_CODE[result.error.code]
  sendRaw(res, status, result)
}

/** Read a length-bounded request body as UTF-8 text. */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    let total = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        rejectBody(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

/** Parse a request body into a JSON object (empty object when blank/invalid shape). */
async function readParams(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req)
  const parsed: unknown = JSON.parse(raw === '' ? '{}' : raw)
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
}

/** Extract a non-empty string param, or `undefined`. */
function stringParam(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Extract the bearer token from the `Authorization` header, if present. */
function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers['authorization']
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header)
  const token = match?.[1]?.trim()
  return token !== undefined && token.length > 0 ? token : undefined
}

/** Map the identity plugin's principal onto the protocol's wire shape. */
function toPrincipal(principal: MatrixPrincipal): Principal {
  return {
    userId: principal.userId,
    localpart: principal.localpart,
    serverName: principal.serverName,
    deviceId: principal.deviceId,
  }
}

/** Maximum corrective re-plans per original canvas txn (bounds the §5 loop). */
const MAX_REPLANS = 2

/**
 * Start the loopback Leg B/C gateway. The returned handle is stopped by the
 * plugin's reversible effect teardown.
 * @param deps - bind port, identity service, and logger.
 * @returns the running gateway handle.
 */
export function startGatewayServer(deps: GatewayServerDeps): GatewayHandle {
  const { port, identity, logger, staticDir, bridgeExtensionFile, canvasAgent, jobs, mediaProvider, stepText, availability, matrixChat, director, workspaceRoot, onRoomMessage, movieMarket, beforeRun, audition, movieAgent, memory, router, statusText, resetExecutorSession, onRoomJoined, isJoined, botState, readEnv, supplyConfigDir, dmText } = deps
  /* ---- Supply-page server administration (M4 admin gate) ---- */
  /** Read a server env var: injected `readEnv` (live env then server/.env), else process.env. */
  const supplyReadEnv = readEnv ?? ((name: string): string => (process.env[name] ?? '').trim())
  /** The admin roster, re-read per request so a disk edit takes effect without a restart. */
  const supplyAdmins = (): ReadonlySet<string> => parseAdminLocalparts(supplyReadEnv(ADMIN_ENV_VAR))
  /** File store over `server/.env` + `server/provider-registry.json` (verifiers redirect via supplyConfigDir). */
  const supplyFiles = createSupplyFilesStore(supplyConfigDir ?? dirname(PROVIDER_REGISTRY_PATH))
  const execClients = new Set<WebSocket>()
  // P8-M6: cancel-on-disconnect. Bind each `/ws` exec client to the backend jobs
  // it submitted (ComfyUI-style `clientId`). When the client goes away its live
  // jobs are killed -> the provider aborts the remote job and releases the
  // in-flight semaphore slot, instead of orphaning it until the 900s server
  // deadline (which, with inflightMax=1, wedged the whole executor and forced a
  // gateway restart -- the deterministic S3-9 storyboard failure).
  const execClientIds = new Map<WebSocket, string>()
  const clientJobs = new Map<string, Set<JobId>>()

  /** Extract the ComfyUI-style clientId from a `/ws` upgrade request query. */
  function execClientIdFromReq(req: IncomingMessage | undefined): string {
    if (req === undefined) return ''
    const url = req.url ?? ''
    const q = url.indexOf('?')
    if (q < 0) return ''
    const params = new URLSearchParams(url.slice(q + 1))
    return params.get('clientId') ?? params.get('client_id') ?? ''
  }

  /** Register a freshly-started job against its submitting client (if any). */
  function trackClientJob(clientId: string, jobId: JobId): void {
    if (clientId === '') return
    let set = clientJobs.get(clientId)
    if (set === undefined) { set = new Set<JobId>(); clientJobs.set(clientId, set) }
    set.add(jobId)
  }

  /** Kill every live job submitted by a now-disconnected exec client. */
  function cancelClientJobs(clientId: string, reason: string): void {
    const set = clientJobs.get(clientId)
    if (set === undefined) return
    clientJobs.delete(clientId)
    if (jobs === undefined) return
    for (const jobId of set) {
      try {
        const state = jobs.kill(jobId, undefined, reason)
        logger.info('[movie-gateway] cancel-on-disconnect: job %s -> %s (client %s)', jobId, state, clientId)
      } catch (error) {
        logger.warn('[movie-gateway] cancel-on-disconnect: kill %s failed: %s', jobId, String(error))
      }
    }
  }
  // D15/D8: the model-availability gate. Degrades safely: no availability → a
  // conservative gate (text only when a text seam is wired).
  const executorAvailability: ModelAvailability = availability
    ?? availabilityFromInventory({ text: stepText !== undefined, video: false, image: false, audio: false })
  // P3-M5: the host-authoritative, file-backed per-room workspace replaces the
  // volatile in-memory store. When no root is injected (verifiers/tests), fall
  // back to a throwaway temp dir so the gateway still boots.
  const workflowStore = createWorkspaceStore(workspaceRoot ?? join(tmpdir(), 'dsh-movie-workspaces'))
  // Multi-film addressing: the per-room film index and the per-film blackboard
  // share the SAME workspace root as the memory manager and clarify store, so a
  // film's artifacts (card / plan / artifact-index / blackboard) land beside it.
  const memoryRoot = workspaceRoot ?? join(tmpdir(), 'dsh-movie-workspaces')
  const filmStore = createFilmStore(memoryRoot)
  const blackboardStore = createBlackboardStore(memoryRoot)
  // D15/D8: the `customer_service` room notifier (posts the unavailable-model
  // notice and echoes executed artifacts). P8-M3: the workspace store doubles
  // as the artifact writer so generated media bytes land in <roomDir>/artifacts/.
  // df20: the frame-stamp sink anchors each echoed storyboard frame's Matrix
  // event_id -> 1-based render index (with the best-effort active film id), so a
  // later quote of that frame resolves back to the item to regenerate.
  // Degrades safely: no matrixChat → log-only notices.
  const notifier = createRoomNotifier(matrixChat, logger, workflowStore, (roomId, record) => {
    workflowStore.recordPostedFrame(roomId, { ...record, filmId: filmStore.activeFilm(roomId) ?? undefined })
  }, (roomId) => memory?.getState(roomId).locale ?? 'en')
  // Slice 3: the plan/todo execution engine (host-gated multi-step plans). It
  // reuses the shared ACT pipeline for `edit` steps and `admitPromptRun` for
  // `run` steps, and owns its OWN per-room queue so gate answers (which arrive
  // as messages routed through the director queue) never deadlock execution.
  // Constructed only when memory is wired (the director listener requires it).
  const planExecutor = memory === undefined
    ? undefined
    : new PlanExecutor({
        memory,
        notifier,
        store: workflowStore,
        canvasAgent,
        logger,
        roomHost: (roomId: string): Promise<MatrixUserId | null> => identity.roomHost(roomId),
        editCanvas: (roomId: string, author: MatrixUserId, intent: string, label: string): Promise<{ committed: boolean; rev: number | undefined }> => runActForRoom(roomId, author, intent, label),
        admitRun: async (prompt: PromptGraph, roomId: string, filmId: string, options?: { reuseCache?: boolean }): Promise<{ ok: true; promptId: string } | { ok: false; message: string }> => {
          const result = await admitPromptRun(prompt, roomId, '', filmId, options?.reuseCache === true)
          if (result.ok) return { ok: true, promptId: result.promptId }
          const message = typeof result.body['message'] === 'string' ? result.body['message'] : 'the run was rejected'
          return { ok: false, message }
        },
      })
  // ── Phase-9: conversation controller (consumer persona, D1/D2/D7/D10) ──
  // Constructed only when the switch is armed AND the full seam is wired (memory
  // + a classifyTurn-capable router + the plan executor). When present it OWNS
  // the room reply: the director/D7 listeners are suppressed below so
  // a message is never handled twice. It reuses `notifier` (postText), the plan
  // executor (ACT + gate delegation, its OWN queue — D10), and a thin committer
  // over `putGraph` + `broadcastWatch` (the same txn/fanout the ACT path uses).
  // A thin graph-committer over `putGraph` + `broadcastWatch` (the same txn/fanout
  // the ACT path uses). Shared by BOTH the classic controller and the clarify
  // controller so a commit fans out to watchers identically.
  const controllerCommitter = {
    commitGraph: async (
      roomId: string,
      author: MatrixUserId,
      graph: WorkflowGraph,
      message: string,
    ): Promise<{ committed: boolean; rev: number | undefined }> => {
      const head = workflowStore.getHead(roomId)
      const commit = workflowStore.putGraph(roomId, graph, author, head?.rev, message)
      if (!commit.ok) {
        logger.warn('[movie-gateway] controller commit conflict room=%s (head rev %d)', roomId, commit.current.rev)
        return { committed: false, rev: undefined }
      }
      broadcastWatch(roomId, { stage: 'committed', workflow: commit.record, by: author })
      return { committed: true, rev: commit.record.rev }
    },
  }
  // ── The unified per-room movie agent (hierarchical state machine) ──
  // Constructed only when its switch is armed AND the full seam is wired (memory
  // + a `clarifyTurn`-capable router + the plan executor). It is the ONE
  // conversational surface: it reuses the shared committer/executor/notifier and
  // adds a stills leg (the media provider + matrix media posting) for
  // contrastive previews. Family schemas are loaded + validated once at boot;
  // validation failures are logged operator-visible but never block the switch
  // (a broken family is simply skipped).
  const clarifyRegistry = loadFamilySchemas()
  for (const failure of clarifyRegistry.errors) {
    logger.warn('[clarify] family schema skipped %s: %s', failure.file, failure.errors.join('; '))
  }
  const agent = movieAgent === true && memory !== undefined && router?.clarifyTurn !== undefined && planExecutor !== undefined
    ? new MovieAgent({
        memory,
        notifier: {
          postText: (roomId: string, body: string): Promise<void> => notifier.postText(roomId, body),
          postThinking: (roomId: string, compact: string): Promise<void> => notifier.postThinking(roomId, compact),
          ...(matrixChat?.postMedia !== undefined
            ? { postMedia: (roomId: string, bytes: Uint8Array, filename: string, mime: string): Promise<string | undefined> => matrixChat.postMedia!(roomId, bytes, filename, mime) }
            : {}),
        },
        executor: planExecutor,
        committer: controllerCommitter,
        llm: { clarifyTurn: (prompt: string, label: string, roomId: string): Promise<string> => router.clarifyTurn!(prompt, label, roomId) },
        // Part I (Task 9): wire the LLM research turn to the SAME `clarifyTurn`
        // seam (label `'research'`), so a THIN `enrichable` slot is expanded live
        // on commit — closing the I.1 gap where the enrichment prompt existed but
        // never fired. Fail-closed: researchEnrich degrades to the unenriched
        // value on a throw / unparseable reply, so research is never a hard dep.
        researchTurn: (prompt: string, label: string, roomId: string): Promise<string> => router.clarifyTurn!(prompt, label, roomId),
        availability: executorAvailability,
        store: createClarifyStore(memoryRoot),
        films: filmStore,
        blackboard: blackboardStore,
        registry: clarifyRegistry,
        ...(mediaProvider !== undefined ? { stills: mediaProvider } : {}),
        roomHost: (roomId: string): Promise<MatrixUserId | null> => identity.roomHost(roomId),
        logger,
      })
    : undefined
  // The ACTIVE conversation surface: the unified movie agent when armed, else
  // undefined (no voice listener). Every routing site below references
  // `conversation` so exactly one owns a message and the sweeper/graph taps
  // drive the HSM.
  const conversation = agent
  /**
   * Rooms with a live dialogue the proactive sweeper ticks (D7). Added on a
   * controller message/graph turn, removed once the dialogue goes idle/done so
   * the sweep stays bounded (no per-room timers, R1).
   */
  const activeRooms = new Set<string>()
  /** promptId → the (room, film) a controller-driven run belongs to (graph-turn routing). */
  const controllerRuns = new Map<string, { roomId: string; filmId: string }>()
  /** promptId → the backend job id, so a host `/stop` can kill the in-flight run. */
  const runJobs = new Map<string, JobId>()
  /** Proactive sweep cadence; one gateway-level interval, cleared in `stop()`. */
  const SWEEP_MS = 30_000
  /** The single proactive sweeper handle (undefined until armed). */
  let sweepTimer: ReturnType<typeof setInterval> | undefined
  /** Pending canvas script generations keyed by txnId (POST triggers, mux delivers). */
  const canvasPlans = new Map<string, Promise<CanvasGenerateResult>>()
  /** Last canvas execution result per room, retained for the P3-M4 re-plan loop. */
  const lastCanvasResults = new Map<string, { txnId: string; committed: boolean; opResults: OpResult[] }>()
  /** Original intent per canvas txn, so a re-plan can rebuild the corrective prompt. */
  const canvasIntents = new Map<string, string>()
  /** Per-txn canvas execution result, so `canvas/replan` can pull the failed ops. */
  const canvasResultsByTxn = new Map<string, { committed: boolean; opResults: OpResult[] }>()
  /** Maps a corrective txn back to the original txn it re-plans (for the cap). */
  const replanOrigin = new Map<string, string>()
  /** Re-plan count per original txn, capped by {@link MAX_REPLANS} to avoid loops. */
  const replanCounts = new Map<string, number>()
  /**
   * Live movie pipeline runs keyed by runId (P3-M4). The POST `movie/run` starts
   * the director and records the evolving pipeline; the `movie/run` mux channel
   * subscribes to incremental stages, and `movie/status` reads the last pipeline.
   */
  const movieRuns = new Map<string, MovieRunRecord>()
  /**
   * Live `workflow/watch` subscribers per room (P3-M5). Members and the host
   * attach to converge on the committed HEAD; every host write (commit/revert)
   * and every host transfer fans out here so all clients stay in sync.
   */
  const roomWatchers = new Map<string, Set<WatchSubscription>>()

  /** Fan one committed/reverted frame out to every watcher of a room. */
  function broadcastWatch(roomId: string, frame: WorkflowWatchFrame): void {
    const watchers = roomWatchers.get(roomId)
    if (watchers === undefined) return
    for (const sub of watchers) sub.send(frame)
  }

  /**
   * Fan a host-transfer out to every watcher, computing each viewer's own role
   * from the new host (a watcher is always a room member, so it is `host` when
   * it holds the seat and `member` otherwise).
   */
  function broadcastRoleChange(roomId: string, host: MatrixUserId | null): void {
    const watchers = roomWatchers.get(roomId)
    if (watchers === undefined) return
    for (const sub of watchers) {
      const role: RoomRole = host !== null && sub.userId === host ? 'host' : 'member'
      sub.send({ stage: 'role', host, role })
    }
  }
  let queueCounter = 0
  let listening = false

  /**
   * The shared ACT path: plan an intent into a validated op-script, apply it to
   * the committed HEAD graph, commit, fan the new HEAD out to watchers, and
   * narrate once (D9). Exposed as the `editCanvas` seam so agent ops and user ops
   * share ONE txn/commit/fanout/undo pipeline.
   * @param roomId - the room whose canvas is edited.
   * @param senderId - the acting author (commit attribution).
   * @param intent - the distilled imperative instruction for the planner.
   * @param label - commit-message/log label (`'D7'` or `'director'`).
   * @param script - an optional pre-generated op-script (the director's planner
   *   `direct` output) to apply instead of re-generating from the intent.
   * @returns whether the edit committed, and the new revision when it did.
   */
  async function runActForRoom(roomId: string, senderId: MatrixUserId, intent: string, label: string, script?: CanvasScript): Promise<{ committed: boolean; rev: number | undefined }> {
    if (canvasAgent === undefined && script === undefined) return { committed: false, rev: undefined }
    // Snapshot HEAD right before the (slow) planner turn so the ops are generated
    // against the graph we will apply to and commit over; a concurrent commit then
    // surfaces as a baseRev conflict and is dropped rather than clobbered (R5).
    const head = workflowStore.getHead(roomId)
    const baseGraph: WorkflowGraph = head?.graph
      ?? { last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], version: 0.4 }
    const baseRev = head?.rev
    console.log('[movie-gateway] %s plan start room=%s headRev=%s', label, roomId, String(baseRev))
    const plan: CanvasGenerateResult = script !== undefined
      ? { ok: true, script }
      : canvasAgent === undefined
        ? { ok: false, code: 'llm-unavailable', message: 'canvas planner unavailable' }
        : await canvasAgent.generate(roomId, intent, head?.graph ?? null)
    console.log('[movie-gateway] %s plan done room=%s ok=%s %s', label, roomId, String(plan.ok), plan.ok ? '' : `code=${plan.code} msg=${plan.message}`)
    if (!plan.ok) {
      logger.warn('[movie-gateway] %s plan rejected room=%s: %s (%s)', label, roomId, plan.message, plan.code)
      return { committed: false, rev: undefined }
    }
    const outcome = applyOpsToGraph(baseGraph, plan.script.ops)
    if (!outcome.committed) {
      const failed = outcome.results.find((entry): boolean => !entry.ok)
      logger.warn('[movie-gateway] %s txn rolled back room=%s at op[%d]: %s', label, roomId, failed?.index ?? -1, failed?.error ?? 'unknown')
      return { committed: false, rev: undefined }
    }
    const commit = workflowStore.putGraph(roomId, outcome.graph, senderId, baseRev, `${label}: ${intent}`)
    if (!commit.ok) {
      logger.warn('[movie-gateway] %s commit conflict room=%s (head rev %d)', label, roomId, commit.current.rev)
      return { committed: false, rev: undefined }
    }
    broadcastWatch(roomId, { stage: 'committed', workflow: commit.record, by: senderId })
    await notifier.narrateTxn(roomId, outcome.summary)
    return { committed: true, rev: commit.record.rev }
  }

  // ── The unified movie agent's per-room turn plumbing ──
  /** Fold the log into the summary once this many new entries accumulate. */
  const MEMORY_SUMMARY_EVERY = 24
  /** Per-room serialization so concurrent messages never interleave memory writes. */
  const directorQueues = new Map<string, Promise<void>>()
  /**
   * Out-of-band transient turn status per room (Leg C `room/agent-state`): the
   * web's ephemeral "received"/"thinking" bubble. Set when a genuine user message
   * is accepted, flipped to "thinking" when the agent turn starts, and cleared
   * when the reply is posted. NEVER a Matrix event, so nothing is persisted in
   * the homeserver. An absent key reads as `'idle'`.
   */
  const agentTurnStatus = new Map<string, 'received' | 'thinking'>()

  /**
   * Phase-9 graph-event source (D7): map each exec lifecycle frame of a
   * controller-driven run into a `{ kind: 'graph' }` controller turn, so a
   * node-complete can trigger a declared checkpoint (or a node-error a recovery
   * ask) with NO inbound message. The raw frame carries only the prompt-graph
   * node id, so the workflow-node `title`/`classType` are resolved from the room
   * HEAD (prompt node ids === workflow node ids) for checkpoint matching. Terminal
   * frames release the promptId → room mapping so it never leaks.
   * @param messages - the exec lifecycle frames just broadcast.
   */
  function tapControllerGraph(messages: readonly ExecMessage[]): void {
    if (conversation === undefined || controllerRuns.size === 0) return
    // Resolve HEAD at most once per room per broadcast (bounded synchronous IO).
    const heads = new Map<string, WorkflowGraph | null>()
    const nodeMeta = (roomId: string, nodeId: string): { title?: string; classType?: string } => {
      let graph = heads.get(roomId)
      if (graph === undefined) {
        graph = workflowStore.getHead(roomId)?.graph ?? null
        heads.set(roomId, graph)
      }
      if (graph === null) return {}
      const node = graph.nodes.find((entry): boolean => String(entry.id) === nodeId)
      if (node === undefined) return {}
      const meta: { title?: string; classType?: string } = { classType: node.type }
      if (node.title !== undefined) meta.title = node.title
      return meta
    }
    for (const message of messages) {
      const promptId = (message.data as { prompt_id?: string }).prompt_id
      if (promptId === undefined) continue
      const run = controllerRuns.get(promptId)
      if (run === undefined) continue
      const { roomId, filmId } = run
      const event = graphEventFromExec(message)
      if (event === null) continue
      if (event.type === 'node-complete') {
        const meta = nodeMeta(roomId, event.nodeId)
        if (meta.title !== undefined) event.title = meta.title
        if (meta.classType !== undefined) event.classType = meta.classType
      } else if (event.type === 'node-error' && event.classType === undefined) {
        const meta = nodeMeta(roomId, event.nodeId)
        if (meta.classType !== undefined) event.classType = meta.classType
      }
      activeRooms.add(roomId)
      void conversation.submit({ kind: 'graph', roomId, filmId, event })
      if (message.type === 'execution_success' || message.type === 'execution_error' || message.type === 'execution_interrupted') {
        controllerRuns.delete(promptId)
        runJobs.delete(promptId)
      }
    }
  }

  /** Fold the log into the running summary once enough new entries accumulate. */
  async function maybeSummarize(roomId: string): Promise<void> {
    if (memory === undefined || router === undefined) return
    const total = memory.countEntries(roomId)
    const summary = memory.getSummary(roomId)
    const pending = total - summary.upto
    if (pending < MEMORY_SUMMARY_EVERY) return
    const windowText = memory.readWindow(roomId, pending)
      .map((entry): string => `${entry.kind}${entry.by !== undefined ? `(${entry.by})` : ''}: ${entry.text}`)
      .join('\n')
    const next = await router.summarize(windowText, summary.text, roomId)
    memory.putSummary(roomId, next, total)
    console.log('[movie-gateway] director summarized room=%s entries=%d', roomId, total)
  }

  /**
   * Build the router utterance for one inbound message: a relayed media message
   * becomes an envelope (`[image] caption…`) and its `mxc` ref is appended to the
   * artifact-index so a later act can cite it. Perception is not attempted here —
   * a media message with no caption degrades to the bare `[tag]` envelope.
   * @param message - the inbound room message.
   * @param body - the trimmed caption/body.
   * @returns the utterance to feed the router and log into memory.
   */
  function envelopeUtterance(message: RoomMessageLike, body: string): string {
    const msgtype = message.msgtype
    if (msgtype === undefined || msgtype === 'm.text') return body
    const tag = msgtype === 'm.image' ? 'image'
      : msgtype === 'm.video' ? 'video'
        : msgtype === 'm.audio' ? 'audio'
          : 'file'
    if (message.mediaUrl !== undefined && memory !== undefined) {
      // Artifacts are FILM-scoped: index into the room's active film (a media
      // message with no active film has nowhere to land and is simply echoed).
      const filmId = filmStore.activeFilm(message.roomId)
      if (filmId !== null) {
        memory.indexArtifact(message.roomId, filmId, {
          stage: 'inbound',
          intent: body === '' ? `${tag} upload` : body,
          rev: workflowStore.getHead(message.roomId)?.rev ?? 0,
          ref: message.mediaUrl,
        })
      }
    }
    return body === '' ? `[${tag}]` : `[${tag}] ${body}`
  }

  /** Per-room serialization so concurrent `/clear` passes never interleave. */
  const clearQueues = new Map<string, Promise<unknown>>()

  /**
   * Run a `/clear` pass behind the room's prior pass and resolve its reply.
   * Serializing here (not in each caller) means the Matrix ingress and the
   * control-plane ingress share ONE queue, so a clear can never interleave.
   */
  function serializeClear<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    const prior = clearQueues.get(roomId) ?? Promise.resolve()
    const next = prior.then(fn, fn)
    clearQueues.set(roomId, next.then((): void => undefined, (): void => undefined))
    return next
  }

  /**
   * Execute the host-only `/clear` | `/clean` room reset and RETURN the reply
   * body (the caller delivers it, AFTER the redaction, so it survives the
   * clear): commit an EMPTY graph as a new HEAD (open canvases redraw blank via
   * the usual `committed` frame), drop the bot's per-room session memory +
   * clarify belief card + durable executor session, then redact the visible
   * Matrix conversation as the room host. A non-host actor gets the refusal line.
   * @param roomId - the room to reset.
   * @param actorId - the acting principal (host-seat gate).
   * @returns the confirmation body, or the host-only refusal body.
   */
  async function runClearCommand(roomId: string, actorId: MatrixUserId): Promise<string> {
    // Read the locale BEFORE wiping state (the clear deletes state.json).
    const locale = memory?.getState(roomId).locale ?? 'en'
    const host = await identity.roomHost(roomId)
    if (host === null || host !== actorId) {
      return t(locale, 'Only the room host{0} can clear the room.', host === null ? '' : ` (${host})`)
    }
    // 1) Canvas graph: forward-commit an EMPTY graph so HEAD is blank and every
    //    open Studio canvas redraws from the broadcast (history stays immutable).
    //    A live job can race HEAD between our read and the put (conflict), which
    //    would skip the broadcast and leave open canvases on the old pipeline —
    //    so retry a few times, re-reading HEAD each attempt, until it lands.
    const empty: WorkflowGraph = { last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], version: 0.4 }
    let cleared = false
    for (let attempt = 0; attempt < 3 && !cleared; attempt += 1) {
      const head = workflowStore.getHead(roomId)
      const commit = workflowStore.putGraph(roomId, empty, host, head?.rev, 'room clear')
      if (commit.ok) {
        broadcastWatch(roomId, { stage: 'committed', workflow: commit.record, by: host })
        cleared = true
      } else if (attempt === 2) {
        logger.warn('[movie-gateway] clear commit conflict room=%s (head rev %d)', roomId, commit.current.rev)
      }
    }
    // 2) Bot session memory + clarify belief card (full forget).
    memory?.clearRoom(roomId)
    // 2.0) df20: drop this room's posted-frame anchors (event_id -> index) — the
    //     frames they reference are about to be redacted, so a stale quote must
    //     never resolve to a regeneration target.
    workflowStore.clearPostedFrames(roomId)
    // 2.0a) df19: drop the Cache-node card lists (the Frame/Clip-cache storyboard
    //     cards) AND every generated artifact file (intermediate frames, clips,
    //     and the final assembled film). Without these the canvas storyboard
    //     keeps rendering the previous run's images and worked media stays on
    //     disk, which is exactly what a room reset must not leave behind.
    workflowStore.clearCacheCards(roomId)
    workflowStore.clearArtifacts(roomId)
    // 2.0b) The host's uncommitted draft + undo/redo snapshots. putGraph clears
    //     the draft on a SUCCESSFUL empty commit, but a conflicted clear (a live
    //     job racing HEAD) must not leave the old pipeline as the draft the
    //     Studio canvas reloads (it prefers the host draft over HEAD).
    workflowStore.clearDraft(roomId)
    // 2a) Multi-film: the film index and EVERY film directory are now gone, so
    //     drop this room's in-flight run routing (their graph turns have no film
    //     to bind to) and its sweeper membership. Any live job is left to settle
    //     on its own; its frames simply find no registered run.
    activeRooms.delete(roomId)
    for (const [promptId, run] of controllerRuns) {
      if (run.roomId === roomId) {
        controllerRuns.delete(promptId)
        runJobs.delete(promptId)
      }
    }
    // 2b) This room's durable executor session history (the text/router LLM
    //     context). Sessions are per-room, so this forgets ONLY this room's LLM
    //     history; other rooms are untouched. Degrades to 0 when the text seam is
    //     absent.
    const sessionsRemoved = resetExecutorSession !== undefined ? await resetExecutorSession(roomId) : 0
    // 3) Visible Matrix conversation (host-brokered redaction; degrades to 0).
    const redacted = await identity.clearRoomMessages(roomId)
    console.log('[movie-gateway] room clear room=%s redacted=%d executor-session-logs=%d', roomId, redacted, sessionsRemoved)
    // 4) Confirmation body, returned so the caller posts it after the redaction.
    return t(locale, 'Room cleared — {0} chat message(s) redacted, session memory forgotten, and the canvas graph, cache cards, and media artifacts reset to empty.', String(redacted))
  }

  /**
   * The model-free `/help` reply body: every chat slash command with a
   * one-sentence explanation. Available to ANY room member (read-only, no host
   * gate, no destructive effect).
   * @param roomId - the room (its locale selects the rendering).
   * @returns the help text body.
   */
  function runHelpCommand(roomId: string): string {
    const locale = memory?.getState(roomId).locale ?? 'en'
    return buildHelpText(locale)
  }

  /**
   * The model-free `/status` reply body: the live connection status (AI
   * providers + Matrix/Synapse), the same content family as the boot status
   * notice. Read-only and available to ANY room member.
   * @param roomId - the room (its locale selects the rendering).
   * @returns the status body (or an unavailable notice when the hook is absent).
   */
  function runStatusCommand(roomId: string): string {
    const locale = memory?.getState(roomId).locale ?? 'en'
    return statusText !== undefined
      ? statusText(locale)
      : t(locale, 'Status reporting is unavailable in this deployment.')
  }

  /**
   * Kill any in-flight backend run job bound to a (room, film) so a host `/stop`
   * halts the run NOW instead of waiting for its terminal frame. The plan record
   * is already `suspended` by the time this runs, so the interrupted frame's
   * run-step guard preserves it for `/resume`. Degrades to 0 when `jobs` is
   * absent (offline verifiers) or no run is live for the film.
   * @param roomId - the room the film lives in.
   * @param filmId - the film whose run should be killed.
   * @returns the number of jobs killed.
   */
  function killFilmRuns(roomId: string, filmId: string): number {
    if (jobs === undefined) return 0
    let killed = 0
    for (const [promptId, run] of controllerRuns) {
      if (run.roomId !== roomId || run.filmId !== filmId) continue
      const jobId = runJobs.get(promptId)
      if (jobId === undefined) continue
      try {
        jobs.kill(jobId, undefined, 'host /stop')
        killed += 1
      } catch (error) {
        logger.warn('[movie-gateway] /stop kill failed room=%s film=%s job=%s: %s', roomId, filmId, jobId, String(error))
      }
    }
    return killed
  }

  /**
   * The host-only `/stop [selector]` reply body: suspend one live film WITHOUT
   * cancelling it. Resolves the film (selector or the room's active film), pauses
   * its card + plan via the agent, kills any in-flight run job, and drops the room
   * from the sweeper when no film remains live.
   * @param roomId - the room the command targets.
   * @param actorId - the acting principal (host-seat gate).
   * @param selector - the film selector (`''` = the active film).
   * @returns the reply body.
   */
  async function runStopCommand(roomId: string, actorId: MatrixUserId, selector: string): Promise<string> {
    const locale = memory?.getState(roomId).locale ?? 'en'
    if (conversation === undefined) return t(locale, 'The movie agent is not active in this deployment.')
    const host = await identity.roomHost(roomId)
    if (host === null || host !== actorId) {
      return t(locale, 'Only the room host{0} can stop a film.', host === null ? '' : ` (${host})`)
    }
    const filmId = selector === '' ? filmStore.activeFilm(roomId) : filmStore.resolveFilm(roomId, selector)
    if (filmId === null) return t(locale, 'There is no film to stop right now.')
    // Pause the card + plan FIRST (so the record is `suspended` before the kill),
    // then kill the in-flight job: its interrupted frame finds a suspended plan
    // and the run-step guard preserves it for /resume.
    const stopped = await conversation.stopFilm(roomId, filmId, actorId)
    if (!stopped) return t(locale, 'That film is not running — it is already stopped or finished.')
    const killed = killFilmRuns(roomId, filmId)
    if (!conversation.hasLiveFilm(roomId)) activeRooms.delete(roomId)
    console.log('[movie-gateway] /stop room=%s film=%s killed-jobs=%d', roomId, filmId, killed)
    return t(locale, 'Film stopped — its plan is paused. Use /resume to continue, or /films to see the slate.')
  }

  /**
   * The model-free `/films` reply body: every film in the room with its live
   * status, the active one marked. Read-only, available to ANY room member.
   * @param roomId - the room whose slate to list.
   * @returns the listing body.
   */
  function runFilmsCommand(roomId: string): string {
    const locale = memory?.getState(roomId).locale ?? 'en'
    const films = filmStore.listFilms(roomId)
    if (films.length === 0) return t(locale, 'No films yet — tell me what you want to make and I will start one.')
    const activeFilmId = filmStore.activeFilm(roomId)
    const lines = films.map((entry, index): string => {
      const status = conversation !== undefined ? conversation.filmStatus(roomId, entry.filmId) : null
      const marker = entry.filmId === activeFilmId ? t(locale, ' (active)') : ''
      return `${index + 1}. ${entry.title}${marker} — ${status === null ? t(locale, 'new') : t(locale, status)}`
    })
    return [t(locale, 'Films in this room:'), ...lines, t(locale, 'Use /resume <number> to switch to or resume a film.')].join('\n')
  }

  /**
   * The host-only `/resume [selector]` reply body: re-point the room's active film
   * and, when it was `/stop`-parked, restore its prior status and un-pause its
   * plan. Resolves the film (selector or the room's active film).
   * @param roomId - the room the command targets.
   * @param actorId - the acting principal (host-seat gate).
   * @param selector - the film selector (`''` = the active film).
   * @returns the reply body.
   */
  async function runResumeCommand(roomId: string, actorId: MatrixUserId, selector: string): Promise<string> {
    const locale = memory?.getState(roomId).locale ?? 'en'
    if (conversation === undefined) return t(locale, 'The movie agent is not active in this deployment.')
    const host = await identity.roomHost(roomId)
    if (host === null || host !== actorId) {
      return t(locale, 'Only the room host{0} can resume a film.', host === null ? '' : ` (${host})`)
    }
    const filmId = selector === '' ? filmStore.activeFilm(roomId) : filmStore.resolveFilm(roomId, selector)
    if (filmId === null) return t(locale, 'I could not find that film. Use /films to list them.')
    const resumed = await conversation.resumeFilm(roomId, filmId, actorId)
    if (!resumed) return t(locale, 'I could not resume that film — it has no saved state.')
    activeRooms.add(roomId)
    console.log('[movie-gateway] /resume room=%s film=%s', roomId, filmId)
    // Detect → report → ask: when the run was crash-interrupted mid-step, name
    // the failure point (down to the exact storyboard frame / video clip) and
    // ask permission to resume from there reusing cached media, instead of the
    // vague "picked up where it left off" ack. Three ordered messages: the
    // detecting notice + the report are posted here; the question is RETURNED so
    // `deliverSlash` posts it last. No resumable interruption → the plain ack.
    if (planExecutor !== undefined) {
      await notifier.postText(roomId, t(locale, 'Detecting the failure point ...'))
      const diag = planExecutor.diagnoseInterrupted(roomId, filmId)
      if (diag !== null) {
        const stepNo = diag.stepIndex + 1
        const report = diag.stage === 'frame'
          ? t(locale, 'Failure point: step {0} ({1}) — stopped at storyboard frame {2} of {3}.', stepNo, diag.goal, diag.failedIndex, diag.total)
          : diag.stage === 'clip'
            ? t(locale, 'Failure point: step {0} ({1}) — stopped at video clip {2} of {3}.', stepNo, diag.goal, diag.failedIndex, diag.total)
            : diag.stage === 'assembly'
              ? t(locale, 'Failure point: step {0} ({1}) — stopped during final assembly (all frames and clips already generated).', stepNo, diag.goal)
              : t(locale, 'Failure point: step {0} ({1}) — stopped before any media was generated.', stepNo, diag.goal)
        await notifier.postText(roomId, report)
        // Ask with the EXACT failure point (generated / total / remaining) rather
        // than a vague "resume from the failure point" — so the host sees which
        // storyboard frames or video clips are still missing before approving.
        const generated = diag.stage === 'clip' ? diag.clips : diag.stage === 'frame' ? diag.frames : 0
        const remaining = Math.max(0, diag.total - generated)
        const question = diag.stage === 'frame'
          ? t(locale, 'Already generated {0} of {1} storyboard frames. Shall I resume by generating the remaining {2} frames to finish the task? Reply "reuse" to continue, or "regenerate" to start the run fresh. (This request expires in 6 hours.)', diag.frames, diag.total, remaining)
          : diag.stage === 'clip'
            ? t(locale, 'Already generated {0} of {1} video clips. Shall I resume by generating the remaining {2} clips to finish the task? Reply "reuse" to continue, or "regenerate" to start the run fresh. (This request expires in 6 hours.)', diag.clips, diag.total, remaining)
            : diag.stage === 'assembly'
              ? t(locale, 'All storyboard frames and video clips are already generated. Shall I resume by finishing the final assembly? Reply "reuse" to continue, or "regenerate" to start the run fresh. (This request expires in 6 hours.)')
              : t(locale, 'No storyboard frames or video clips were generated before the failure. Shall I resume the run from the start? Reply "reuse" to continue, or "regenerate" to start the run fresh. (This request expires in 6 hours.)')
        const prepared = planExecutor.prepareReuseGate(roomId, filmId, question)
        if (prepared !== null) return prepared
      }
    }
    return t(locale, 'Film resumed — picking up where it left off.')
  }

  /**
   * True when a body is ANY recognized slash command (the model-free fast-paths:
   * `/clear` `/help` `/status` `/stop` `/films` `/resume`). Shared by the slash
   * listener and the agent-routable guard so the two never disagree.
   * @param body - the raw inbound message body.
   * @returns true when a slash command owns this body.
   */
  function isSlashCommand(body: string): boolean {
    return parseClearCommand(body) !== null
      || parseHelpCommand(body) !== null
      || parseStatusCommand(body) !== null
      || parseStopCommand(body) !== null
      || parseFilmsCommand(body) !== null
      || parseResumeCommand(body) !== null
  }

  /**
   * The SINGLE slash-command executor shared by BOTH ingresses (the Matrix
   * room-message listeners and the Leg C `room/command` control plane). Parses
   * the body, enforces roles, runs the command's side effects, and RETURNS the
   * reply body WITHOUT posting — delivery is the caller's job (`deliverSlash`)
   * so the control plane can render it immediately and mirror it to the room.
   * @param roomId - the room the command targets.
   * @param body - the raw composer line.
   * @param actorId - the acting principal (host-seat gate for `/clear`).
   * @returns the reply body, or `null` when the body is not a slash command.
   */
  async function runSlashCommand(roomId: string, body: string, actorId: MatrixUserId): Promise<string | null> {
    if (parseClearCommand(body) !== null) return serializeClear(roomId, (): Promise<string> => runClearCommand(roomId, actorId))
    if (parseHelpCommand(body) !== null) return runHelpCommand(roomId)
    if (parseStatusCommand(body) !== null) return runStatusCommand(roomId)
    const stop = parseStopCommand(body)
    if (stop !== null) return runStopCommand(roomId, actorId, stop.selector)
    if (parseFilmsCommand(body) !== null) return runFilmsCommand(roomId)
    const resume = parseResumeCommand(body)
    if (resume !== null) return runResumeCommand(roomId, actorId, resume.selector)
    return null
  }

  /**
   * Slash replies mirrored while a room was still pre-join, keyed by room and
   * flushed on the `matrix/room-joined` signal so the durable room copy lands
   * exactly once the bot can post it.
   */
  const mirrorQueue = new Map<string, Array<{ reply: string; cmdId?: string }>>()

  /**
   * Client-generated command ids already executed over the control plane
   * (bounded). The Matrix-ingress listeners skip a message whose `dsh.cmdId` is
   * here, so a dual-ingress command produces exactly one reply.
   */
  const executedCmdIds = new Set<string>()
  /** Bound on {@link executedCmdIds} so a long-lived gateway never grows it forever. */
  const EXECUTED_CMDIDS_CAP = 500

  /** Record an executed cmdId, evicting the oldest beyond the cap. */
  function rememberCmdId(cmdId: string): void {
    if (executedCmdIds.has(cmdId)) return
    executedCmdIds.add(cmdId)
    while (executedCmdIds.size > EXECUTED_CMDIDS_CAP) {
      const oldest = executedCmdIds.values().next().value
      if (oldest === undefined) break
      executedCmdIds.delete(oldest)
    }
  }

  /**
   * Deliver a slash reply into the room. Posts NOW when the bot has joined
   * (carrying `dsh.cmdId` so the web can reconcile its pending bubble with the
   * persisted event); otherwise queues it for the join-time flush.
   * @param roomId - the target room.
   * @param reply - the reply body.
   * @param cmdId - the reconciliation key, when the command came via the web.
   * @returns true when the reply was posted (durable), false when queued.
   */
  async function deliverSlash(roomId: string, reply: string, cmdId?: string): Promise<boolean> {
    const joined = isJoined === undefined ? true : isJoined(roomId)
    const options = cmdId === undefined ? undefined : { customContent: { 'dsh.cmdId': cmdId } }
    if (!joined) {
      const queued = mirrorQueue.get(roomId) ?? []
      queued.push(cmdId === undefined ? { reply } : { reply, cmdId })
      mirrorQueue.set(roomId, queued)
      console.log('[movie-gateway] slash reply queued for pre-join room=%s cmdId=%s', roomId, cmdId ?? '-')
      return false
    }
    if (matrixChat === undefined) return false
    try {
      return await matrixChat.postText(roomId, reply, options)
    } catch (error) {
      logger.warn('[movie-gateway] slash reply post failed room=%s: %s', roomId, String(error))
      return false
    }
  }

  /**
   * Flush a room's queued slash replies now that the bot has joined. Runs on the
   * `matrix/room-joined` signal; posts each queued reply in order (with its
   * `dsh.cmdId`) so the pre-join `/status` copy lands in durable history once.
   * @param roomId - the room the bot just joined.
   */
  function flushMirrorQueue(roomId: string): void {
    const queued = mirrorQueue.get(roomId)
    mirrorQueue.delete(roomId)
    if (queued === undefined || queued.length === 0 || matrixChat === undefined) return
    console.log('[movie-gateway] flushing %d queued slash repl(ies) into joined room=%s', queued.length, roomId)
    void (async (): Promise<void> => {
      for (const item of queued) {
        try {
          await matrixChat.postText(roomId, item.reply, item.cmdId === undefined ? undefined : { customContent: { 'dsh.cmdId': item.cmdId } })
        } catch (error) {
          logger.warn('[movie-gateway] queued slash flush failed room=%s: %s', roomId, String(error))
        }
      }
    })()
  }

  /**
   * The UNIFIED Matrix-ingress slash listener: recognizes `/clear`, `/help` and
   * `/status`, skips a command already executed over the control plane (dual-
   * ingress dedupe by `dsh.cmdId`), else runs it through the shared executor and
   * delivers the reply into the room. Registered when the room event source is
   * wired; every voice path early-returns on these parses so a command is never
   * routed to a model nor handled twice.
   * @param message - the inbound room message.
   */
  function handleSlashMessage(message: RoomMessageLike): void {
    const body = message.body
    if (!isSlashCommand(body)) return
    // Dual-ingress dedupe: the web UI already ran this command over the control
    // plane (and mirrored/queued the reply), so ignore the Matrix copy.
    if (message.cmdId !== undefined && executedCmdIds.has(message.cmdId)) return
    void (async (): Promise<void> => {
      const reply = await runSlashCommand(message.roomId, body, message.senderId)
      if (reply === null) return
      await deliverSlash(message.roomId, reply, message.cmdId)
    })().catch((error: unknown): void => {
      console.log('[movie-gateway] slash handler failed room=%s: %s', message.roomId, error instanceof Error ? (error.stack ?? error.message) : String(error))
      logger.warn('[movie-gateway] slash handler failed room=%s: %s', message.roomId, String(error))
    })
  }

  /**
   * True when an inbound human message should be routed to the movie agent: a
   * non-empty body (or any media message), not our own txn narration, and not a
   * slash command (the model-free `/clear` `/help` `/status` fast-paths own
   * those). `dsh-matrix-chat` already filters the bot's own posts, so every
   * relayed message is a human's. Shared by the controller pass and the
   * out-of-band `room/agent-state` "received" marker so the two never disagree.
   * @param message - the inbound room message.
   */
  function isAgentRoutable(message: RoomMessageLike): boolean {
    const body = message.body.trim()
    // A media message may carry an empty caption, so only drop empty TEXT bodies.
    if (body === '' && message.msgtype === undefined) return false
    if (parseTxnNarration(body) !== null) return false
    if (isSlashCommand(body)) return false
    return true
  }

  /**
   * Run one controller pass for a room (Phase-9 consumer path). Mirrors the
   * director's pre-processing — narration filter and envelope utterance — then
   * hands the message to the controller's ECA rule table instead of `routeTurn`.
   * The controller appends the inbound utterance itself.
   * @param message - the inbound room message.
   */
  async function runControllerForRoom(message: RoomMessageLike): Promise<void> {
    if (conversation === undefined || memory === undefined) return
    const roomId = message.roomId
    const body = message.body.trim()
    if (!isAgentRoutable(message)) return
    // Lazily expire a zombie plan gate on room activity (belt-and-suspenders; the
    // controller also sweeps inside its turn). Gates are FILM-scoped, so sweep
    // the room's active film.
    const sweepFilmId = filmStore.activeFilm(roomId)
    if (sweepFilmId !== null) {
      planExecutor?.sweepExpired(roomId, sweepFilmId)
      // Park a crash-interrupted plan (gateway restarted mid-run) as resumable
      // and post the welcome-back notice, so a returning user resumes instead of
      // regenerating the whole workflow.
      planExecutor?.sweepInterrupted(roomId, sweepFilmId)
    }
    const utterance = envelopeUtterance(message, body)
    // The turn is now actually running: flip the out-of-band status to "thinking"
    // and guarantee it is cleared once the reply has been posted (or on error),
    // so the web's ephemeral bubble never sticks.
    agentTurnStatus.set(roomId, 'thinking')
    try {
      const transition = await conversation.submit({ kind: 'message', roomId, senderId: message.senderId, body, utterance, quote: message.quote })
      const phase = transition.dialogue.phase
      // Multi-film: a room stays swept while ANY film is live, even if the film
      // this message bound to went idle/done (another may still be running).
      if ((phase === 'idle' || phase === 'done') && !conversation.hasLiveFilm(roomId)) activeRooms.delete(roomId)
      else activeRooms.add(roomId)
      console.log('[movie-gateway] agent state room=%s hsm=%s/%s card=%s', roomId, transition.agent.phase, transition.agent.subphase, phase)
      await maybeSummarize(roomId)
    } finally {
      agentTurnStatus.delete(roomId)
    }
  }

  /** Enqueue one controller pass behind the room's prior pass (never interleave). */
  function handleControllerMessage(message: RoomMessageLike): void {
    if (conversation === undefined || memory === undefined || onRoomMessage === undefined) return
    const roomId = message.roomId
    // Mark "received" the instant a genuine user message is accepted (it may
    // queue behind a prior pass); runControllerForRoom flips it to "thinking"
    // when the turn starts and clears it when the reply is posted. Out-of-band
    // only — never a Matrix event (Leg C `room/agent-state`).
    if (isAgentRoutable(message)) agentTurnStatus.set(roomId, 'received')
    const prior = directorQueues.get(roomId) ?? Promise.resolve()
    const next = prior.then(
      (): Promise<void> => runControllerForRoom(message),
      (): Promise<void> => runControllerForRoom(message),
    )
    directorQueues.set(roomId, next.then((): void => undefined, (): void => undefined))
    void next.catch((error: unknown): void => {
      console.log('[movie-gateway] controller handler failed room=%s: %s', roomId, error instanceof Error ? (error.stack ?? error.message) : String(error))
      logger.warn('[movie-gateway] controller handler failed room=%s: %s', roomId, String(error))
    })
  }

  /**
   * Arm the ONE gateway-level proactive sweeper (D7): every {@link SWEEP_MS} it
   * injects a `{ kind: 'timer' }` turn for each active room so the controller can
   * emit a heartbeat / expiry re-prompt / idle nudge. The tick only ENQUEUES (the
   * synchronous dialogue read runs off-tick on the controller queue), so it never
   * blocks the event loop (R1). A no-op when the controller is not wired.
   */
  function startSweeper(): void {
    if (conversation === undefined || sweepTimer !== undefined) return
    sweepTimer = setInterval((): void => {
      if (activeRooms.size === 0) return
      for (const roomId of activeRooms) {
        void conversation.submit({ kind: 'timer', roomId }).then((transition): void => {
          const phase = transition.dialogue.phase
          if (phase === 'idle' || phase === 'done' || !conversation.hasLiveFilm(roomId)) activeRooms.delete(roomId)
        }, (): void => undefined)
      }
    }, SWEEP_MS)
    // Do not hold the event loop open just for the sweeper (idle hosts, verifiers).
    ;(sweepTimer as { unref?: () => void }).unref?.()
    console.log('[movie-gateway] conversation controller armed (proactive sweeper every %dms)', SWEEP_MS)
  }

  // Register the unified movie-agent listener when it is active, then arm the
  // proactive sweeper. It is the ONE room-message AI surface (no director/D7
  // fallback rungs), so a message is never handled twice.
  const unsubscribeControllerMessages =
    conversation !== undefined && onRoomMessage !== undefined
      ? onRoomMessage(handleControllerMessage)
      : undefined
  // The slash commands (`/clear` | `/clean`, `/help`, `/status`) are independent
  // of EVERY voice switch: ONE unified listener is always armed when the room
  // event source is wired, while each voice path early-returns on these parses so
  // a command is never routed to a model nor handled twice. `/clear` stays
  // host-only and `/help`+`/status` are member-available inside the executor.
  const unsubscribeSlashMessages =
    onRoomMessage !== undefined ? onRoomMessage(handleSlashMessage) : undefined
  // Flush slash replies mirrored while a room was pre-join on the bot's join
  // signal, so a `/status` answered before the bot joined still lands in durable
  // room history exactly once. Armed only when the join source is wired.
  const unsubscribeRoomJoined =
    onRoomJoined !== undefined ? onRoomJoined((roomId: string): void => { flushMirrorQueue(roomId) }) : undefined
  if (conversation !== undefined) startSweeper()
  // Operability: state whether the unified movie agent owns the room reply.
  console.log('[movie-gateway] AI voice live=%s', conversation !== undefined ? 'movie-agent' : 'none')

  /** Send one lifecycle message to a socket when it is open. */
  function sendExec(socket: WebSocket, message: ExecMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }

  /** Broadcast a lifecycle sequence to every connected `/ws` client. */
  function broadcastExec(messages: ExecMessage[]): void {
    for (const client of execClients) {
      for (const message of messages) sendExec(client, message)
    }
    // Slice 3: resolve a plan `run` step awaiting its terminal frame.
    planExecutor?.notifyExec(messages)
    // Phase-9: fan the exec lifecycle into controller graph turns (checkpoints,
    // node-error recovery, run-success finish) with no inbound message (D7).
    tapControllerGraph(messages)
  }

  /** Send one mux frame to a socket when it is open. */
  function sendFrame(socket: WebSocket, frame: StreamFrame): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
  }

  /**
   * Stream one canvas op-script generation over the mux (Phase-3 P3-M3). The
   * POST `canvas/script` call already started the generation and registered it
   * under `txnId`; this re-authenticates the socket caller, waits for the plan,
   * and emits a `script` data frame (or a typed `error`) followed by `end`.
   * Delivering over the mux (rather than the POST response) keeps the script
   * request-scoped, so a second browser tab cannot double-apply the same ops.
   * @param socket - the mux client socket.
   * @param open - the `open` control message carrying `{ roomId, txnId, token }`.
   */
  async function handleCanvasScriptStream(socket: WebSocket, open: StreamOpen): Promise<void> {
    const stream = open.stream
    const params = open.params ?? {}
    const token = stringParam(params, 'token')
    if (token === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'missing-token', message: 'a Matrix access token is required' } })
      return
    }
    const principal = await identity.whoami(token)
    if (principal === null) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'invalid-token', message: 'the Matrix access token was rejected' } })
      return
    }
    const roomId = stringParam(params, 'roomId')
    const txnId = stringParam(params, 'txnId')
    if (roomId === undefined || txnId === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'bad-request', message: 'roomId and txnId are required' } })
      return
    }
    const role = await identity.roomRole(roomId, principal.userId)
    if (role !== 'host') {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'forbidden', message: `role "${role}" may not request canvas scripts; host seat required` } })
      return
    }
    const plan = canvasPlans.get(txnId)
    if (plan === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'not-found', message: `no pending canvas script for txnId ${txnId}` } })
      return
    }
    sendFrame(socket, { stream, type: 'data', payload: { stage: 'generating', txnId } })
    const result = await plan
    canvasPlans.delete(txnId)
    if (!result.ok) {
      sendFrame(socket, { stream, type: 'error', payload: { code: result.code, message: result.message } })
      return
    }
    sendFrame(socket, { stream, type: 'data', payload: { stage: 'script', script: result.script } })
    sendFrame(socket, { stream, type: 'end' })
  }

  /**
   * Stream one movie pipeline run over the mux (Phase-3 P3-M4). The POST
   * `movie/run` call already started the director and registered the run under
   * `runId`; this re-authenticates the socket caller, replays the progress so
   * far, then fans out each incremental stage until the terminal `done`, and
   * closes the stream. Delivering over the mux keeps the run request-scoped.
   * @param socket - the mux client socket.
   * @param open - the `open` control message carrying `{ roomId, runId, token }`.
   */
  async function handleMovieRunStream(socket: WebSocket, open: StreamOpen): Promise<void> {
    const stream = open.stream
    const params = open.params ?? {}
    const token = stringParam(params, 'token')
    if (token === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'missing-token', message: 'a Matrix access token is required' } })
      return
    }
    const principal = await identity.whoami(token)
    if (principal === null) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'invalid-token', message: 'the Matrix access token was rejected' } })
      return
    }
    const roomId = stringParam(params, 'roomId')
    const runId = stringParam(params, 'runId')
    if (roomId === undefined || runId === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'bad-request', message: 'roomId and runId are required' } })
      return
    }
    const role = await identity.roomRole(roomId, principal.userId)
    if (role === 'none') {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'forbidden', message: 'role "none" may not stream the movie pipeline; room membership required' } })
      return
    }
    const record = movieRuns.get(runId)
    if (record === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'not-found', message: `no movie run for runId ${runId}` } })
      return
    }
    // Replay the progress so far so a subscriber that attaches mid-run sees it.
    for (const step of record.pipeline.steps) {
      sendFrame(socket, { stream, type: 'data', payload: { stage: 'step', step } })
    }
    if (record.settled) {
      sendFrame(socket, { stream, type: 'data', payload: { stage: 'done', pipeline: record.pipeline } })
      sendFrame(socket, { stream, type: 'end' })
      return
    }
    const listener: MovieRunListener = (stage): void => {
      sendFrame(socket, { stream, type: 'data', payload: stage })
      if (stage.stage === 'done') {
        record.subscribers.delete(listener)
        sendFrame(socket, { stream, type: 'end' })
      }
    }
    record.subscribers.add(listener)
    socket.on('close', () => record.subscribers.delete(listener))
    socket.on('error', () => record.subscribers.delete(listener))
  }

  /**
   * Subscribe a client to a room's live `workflow/watch` channel (Phase-3 P3-M5).
   * Re-authenticates the socket caller, refuses non-members, emits an initial
   * `snapshot` (committed HEAD + the caller's resolved role/host), then keeps the
   * stream open, fanning out every subsequent commit/revert/role frame so all
   * clients converge. Unlike `movie/run`, this stream does not self-terminate; it
   * closes when the socket does.
   * @param socket - the mux client socket.
   * @param open - the `open` control message carrying `{ roomId, token }`.
   */
  async function handleWorkflowWatchStream(socket: WebSocket, open: StreamOpen): Promise<void> {
    const stream = open.stream
    const params = open.params ?? {}
    const token = stringParam(params, 'token')
    if (token === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'missing-token', message: 'a Matrix access token is required' } })
      return
    }
    const principal = await identity.whoami(token)
    if (principal === null) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'invalid-token', message: 'the Matrix access token was rejected' } })
      return
    }
    const roomId = stringParam(params, 'roomId')
    if (roomId === undefined) {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'bad-request', message: 'roomId is required' } })
      return
    }
    const role = await identity.roomRole(roomId, principal.userId)
    if (role === 'none') {
      sendFrame(socket, { stream, type: 'error', payload: { code: 'forbidden', message: 'role "none" may not watch the workflow; room membership required' } })
      return
    }
    const host = await identity.roomHost(roomId)
    const snapshot: WorkflowWatchFrame = { stage: 'snapshot', workflow: workflowStore.getHead(roomId), role, host }
    sendFrame(socket, { stream, type: 'data', payload: snapshot })
    const sub: WatchSubscription = {
      userId: principal.userId,
      send(frame: WorkflowWatchFrame): void {
        sendFrame(socket, { stream, type: 'data', payload: frame })
      },
    }
    let watchers = roomWatchers.get(roomId)
    if (watchers === undefined) {
      watchers = new Set<WatchSubscription>()
      roomWatchers.set(roomId, watchers)
    }
    watchers.add(sub)
    const detach = (): void => {
      const set = roomWatchers.get(roomId)
      if (set === undefined) return
      set.delete(sub)
      if (set.size === 0) roomWatchers.delete(roomId)
    }
    socket.on('close', detach)
    socket.on('error', detach)
  }

  /**
   * Begin a corrective re-plan for a canvas transaction that did not fully
   * commit (Phase-3 P3-M4 observe->re-plan loop, design doc §5). Starts a
   * `canvasAgent.replan` turn seeded with the failed ops, registers it under a
   * fresh txnId in `canvasPlans` (so the client pulls it on the existing
   * `canvas/script` mux channel), and enforces a per-origin cap to avoid loops.
   * @param roomId - the room whose canvas is repaired.
   * @param sourceTxnId - the txn whose result triggered the re-plan.
   * @returns the fresh corrective txnId, or `null` when capped or unavailable.
   */
  function beginReplan(roomId: string, sourceTxnId: string): string | null {
    if (canvasAgent === undefined) return null
    const origin = replanOrigin.get(sourceTxnId) ?? sourceTxnId
    const count = replanCounts.get(origin) ?? 0
    if (count >= MAX_REPLANS) {
      logger.info('[movie-gateway] re-plan cap reached for origin txn=%s (%d/%d)', origin, count, MAX_REPLANS)
      return null
    }
    const intent = canvasIntents.get(sourceTxnId) ?? canvasIntents.get(origin) ?? ''
    const result = canvasResultsByTxn.get(sourceTxnId)
    const failedOps = (result?.opResults ?? []).filter((entry): boolean => !entry.ok)
    const graph = workflowStore.getHead(roomId)?.graph ?? null
    const replanTxnId = randomUUID()
    const plan = canvasAgent.replan(roomId, intent, failedOps, graph)
    // Swallow the floating rejection; the mux stream re-awaits the same plan.
    void plan.catch((): void => {})
    canvasPlans.set(replanTxnId, plan)
    canvasIntents.set(replanTxnId, intent)
    replanOrigin.set(replanTxnId, origin)
    replanCounts.set(origin, count + 1)
    // TTL sweep so an abandoned corrective txn frees its state.
    setTimeout(() => {
      canvasPlans.delete(replanTxnId)
      canvasIntents.delete(replanTxnId)
      replanOrigin.delete(replanTxnId)
    }, 120_000)
    logger.info('[movie-gateway] re-plan started txn=%s origin=%s room=%s attempt=%d', replanTxnId, origin, roomId, count + 1)
    return replanTxnId
  }

  /* ---------------------------- Leg C dispatch --------------------------- */

  /**
   * Serve the Leg C `plugins/*` namespace (Phase-7 D5/D7).
   *
   * M4 governance: READS (`tools.list`/`tools.status`, `skills.search`/
   * `skills.profile`, `sources.status`) are open to any authenticated principal.
   * `skills.download` writes the room workspace + records an import commit, so it
   * is HOST-gated like every other room mutation. The server-GLOBAL writes
   * (`tools.install`/`uninstall`/`enable`, `skills.flag`) are authenticated-only
   * for M4 because the protocol exposes no global-admin primitive (`whoami`
   * carries no admin flag); the M5 Plugins page enforces guest read-only on top
   * of this transport-level policy.
   * @param method - the dispatched `plugins/*` method.
   * @param params - the parsed request body.
   * @param principal - the authenticated caller.
   * @param res - the response to settle.
   * @param market - the (defined) marketplace bridge.
   */
  async function handlePlugins(
    method: LegCMethod,
    params: Record<string, unknown>,
    principal: MatrixPrincipal,
    res: ServerResponse,
    market: MarketBridge,
  ): Promise<void> {
    switch (method) {
      case 'plugins/tools.list': {
        const payload: LegCResponse<'plugins/tools.list'> = { tools: market.toolRecords() }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/tools.install': {
        const rawSpec = params['spec']
        if (typeof rawSpec !== 'object' || rawSpec === null) {
          sendApi(res, err('bad-request', 'spec is required'))
          return
        }
        const spec = rawSpec as ToolInstallSpec
        if (typeof spec.name !== 'string' || spec.name === ''
          || typeof spec.command !== 'string' || spec.command === ''
          || typeof spec.manifest !== 'object' || spec.manifest === null) {
          sendApi(res, err('bad-request', 'spec.name, spec.command, and spec.manifest are required'))
          return
        }
        const tool = await market.installTool(spec)
        const payload: LegCResponse<'plugins/tools.install'> = { tool }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/tools.uninstall': {
        const toolId = stringParam(params, 'toolId')
        if (toolId === undefined) {
          sendApi(res, err('bad-request', 'toolId is required'))
          return
        }
        const removed = await market.uninstallTool(toolId)
        const payload: LegCResponse<'plugins/tools.uninstall'> = { removed }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/tools.enable': {
        const toolId = stringParam(params, 'toolId')
        const enabled = params['enabled']
        if (toolId === undefined || typeof enabled !== 'boolean') {
          sendApi(res, err('bad-request', 'toolId and a boolean enabled are required'))
          return
        }
        const tool = await market.setToolEnabled(toolId, enabled)
        if (tool === null) {
          sendApi(res, err('not-found', `unknown tool "${toolId}"`))
          return
        }
        const payload: LegCResponse<'plugins/tools.enable'> = { tool }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/tools.status': {
        const toolId = stringParam(params, 'toolId')
        if (toolId === undefined) {
          sendApi(res, err('bad-request', 'toolId is required'))
          return
        }
        const status = await market.toolStatus(toolId)
        const payload: LegCResponse<'plugins/tools.status'> = { status }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/skills.search': {
        // Empty q is a legitimate *browse* query (the curated source lists its
        // whole suite for q=''); only a missing/non-string q is a bad request.
        const qRaw = params['q']
        const q = typeof qRaw === 'string' ? qRaw : undefined
        if (q === undefined) {
          sendApi(res, err('bad-request', 'q is required'))
          return
        }
        const target = stringParam(params, 'target') as SkillTarget | undefined
        const toolId = stringParam(params, 'toolId')
        const skills = await market.searchSkills({
          q,
          ...(target === undefined ? {} : { target }),
          ...(toolId === undefined ? {} : { toolId }),
        })
        const payload: LegCResponse<'plugins/skills.search'> = { skills }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/skills.profile': {
        const id = stringParam(params, 'id')
        if (id === undefined) {
          sendApi(res, err('bad-request', 'id is required'))
          return
        }
        const skill = await market.skillProfile(id)
        const payload: LegCResponse<'plugins/skills.profile'> = { skill }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/skills.download': {
        // D7 mode 1: host-gated (it writes the room workspace + records a commit).
        const id = stringParam(params, 'id')
        const roomId = stringParam(params, 'roomId')
        if (id === undefined || roomId === undefined) {
          sendApi(res, err('bad-request', 'id and roomId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not import a skill; host seat required`))
          return
        }
        const result = await downloadSkillToRoom({ roomId, market, workspace: workflowStore }, id, principal.userId)
        if (!result.ok) {
          if (result.reason === 'blocked') {
            sendApi(res, err('forbidden', `skill "${id}" is blocked (red) and cannot be imported`))
            return
          }
          if (result.reason === 'path-escape') {
            sendApi(res, err('bad-request', `skill "${id}" resolved to an unsafe workspace path`))
            return
          }
          sendApi(res, err('not-found', `skill "${id}" was not found or its source is unavailable`))
          return
        }
        const payload: LegCResponse<'plugins/skills.download'> = {
          download: { path: result.path, body: result.body, profile: result.profile },
        }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/skills.flag': {
        const id = stringParam(params, 'id')
        const level = stringParam(params, 'level')
        const reason = stringParam(params, 'reason')
        if (id === undefined || level === undefined || reason === undefined) {
          sendApi(res, err('bad-request', 'id, level, and reason are required'))
          return
        }
        if (level !== 'clean' && level !== 'yellow' && level !== 'orange' && level !== 'red') {
          sendApi(res, err('bad-request', `unknown warning level "${level}"`))
          return
        }
        const warningLevel = await market.flagSkill(id, level, reason, principal.userId)
        const payload: LegCResponse<'plugins/skills.flag'> = { warningLevel }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/sources.status': {
        const sources = await market.sourcesStatus()
        const payload: LegCResponse<'plugins/sources.status'> = { sources }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/skills.run': {
        // D9a: host-gated (it writes run artifacts into the room workspace).
        const id = stringParam(params, 'id')
        const roomId = stringParam(params, 'roomId')
        if (id === undefined || roomId === undefined) {
          sendApi(res, err('bad-request', 'id and roomId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not run a skill; host seat required`))
          return
        }
        const rawArgs = params['args']
        const args = typeof rawArgs === 'object' && rawArgs !== null ? (rawArgs as Record<string, unknown>) : {}
        const result = await executeSkillToRoom({ roomId, runner: market, workspace: workflowStore }, id, args)
        if (!result.ok) {
          if (result.reason === 'path-escape') {
            sendApi(res, err('bad-request', `skill "${id}" produced an unsafe artifact path`))
            return
          }
          // consent-required / blocked / not-found / not-executable are typed
          // outcomes, not transport errors: the client switches on `status`.
          const refused: LegCResponse<'plugins/skills.run'> = { run: null, status: result.reason }
          sendApi(res, ok(refused))
          return
        }
        const payload: LegCResponse<'plugins/skills.run'> = {
          run: { content: result.content, artifacts: result.artifacts, warningLevel: result.warningLevel },
          status: 'ok',
        }
        sendApi(res, ok(payload))
        return
      }
      case 'plugins/skills.consent': {
        // D9: a server-GLOBAL write (like skills.flag) — authenticated-only.
        const id = stringParam(params, 'id')
        const granted = params['granted']
        if (id === undefined || typeof granted !== 'boolean') {
          sendApi(res, err('bad-request', 'id and a boolean granted are required'))
          return
        }
        const consented = await market.setSkillConsent(id, granted, principal.userId)
        const payload: LegCResponse<'plugins/skills.consent'> = { consented }
        sendApi(res, ok(payload))
        return
      }
      default:
        sendApi(res, err('unimplemented', `${method} is not implemented`))
        return
    }
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (req.method !== 'POST') {
      sendApi(res, err('bad-request', 'Leg C methods are POST /api/<ns>/<method>'))
      return
    }
    const method: LegCMethod | null = methodFromApiPath(pathname)
    if (method === null) {
      sendApi(res, err('not-found', `malformed api path: ${pathname}`))
      return
    }
    if (!IMPLEMENTED_METHODS.includes(method)) {
      sendApi(res, err('unimplemented', `${method} is not implemented in M1`))
      return
    }

    let params: Record<string, unknown>
    try {
      params = await readParams(req)
    } catch (error) {
      logger.warn('[movie-gateway] %s bad body: %s', method, String(error))
      sendApi(res, err('bad-request', 'invalid JSON body'))
      return
    }

    const token = bearerToken(req) ?? stringParam(params, 'token')
    if (token === undefined) {
      sendApi(res, err('missing-token', 'a Matrix access token is required'))
      return
    }
    const principal = await identity.whoami(token)
    if (principal === null) {
      sendApi(res, err('invalid-token', 'the Matrix access token was rejected'))
      return
    }

    // The `plugins/*` namespace (Phase-7 D5) is served by a dedicated handler so
    // the marketplace bridge is narrowed to defined ONCE here rather than in
    // every case. When it is absent the whole namespace answers `unimplemented`.
    if (method.startsWith('plugins/')) {
      if (movieMarket === undefined) {
        sendApi(res, err('unimplemented', 'the plugins marketplace is not available on this host'))
        return
      }
      await handlePlugins(method, params, principal, res, movieMarket)
      return
    }

    switch (method) {
      case 'auth/principal': {
        const payload: LegCResponse<'auth/principal'> = {
          principal: toPrincipal(principal),
          principalId: identity.principalId(principal.userId),
        }
        sendApi(res, ok(payload))
        return
      }
      case 'auth/role': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        const payload: LegCResponse<'auth/role'> = { role }
        sendApi(res, ok(payload))
        return
      }
      case 'registry/list': {
        const kind = stringParam(params, 'kind')
        const entries = kind === undefined
          ? [...CANNED_REGISTRY]
          : CANNED_REGISTRY.filter((entry): boolean => entry.kind === kind)
        const payload: LegCResponse<'registry/list'> = { entries }
        sendApi(res, ok(payload))
        return
      }
      case 'registry/get': {
        const id = stringParam(params, 'id')
        if (id === undefined) {
          sendApi(res, err('bad-request', 'id is required'))
          return
        }
        const entry = CANNED_REGISTRY.find((candidate): boolean => candidate.id === id) ?? null
        const payload: LegCResponse<'registry/get'> = { entry }
        sendApi(res, ok(payload))
        return
      }
      case 'assets/list': {
        // M1 stub policy: the asset repository is host-gated. A caller must hold
        // the `host` seat in the given room; members and non-members are refused
        // (fail-closed), proving the roomRole policy over the wire.
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not list assets; host seat required`))
          return
        }
        const payload: LegCResponse<'assets/list'> = { assets: [...CANNED_ASSETS] }
        sendApi(res, ok(payload))
        return
      }
      case 'assets/get': {
        const id = stringParam(params, 'id')
        if (id === undefined) {
          sendApi(res, err('bad-request', 'id is required'))
          return
        }
        const asset = CANNED_ASSETS.find((candidate): boolean => candidate.id === id) ?? null
        const payload: LegCResponse<'assets/get'> = { asset }
        sendApi(res, ok(payload))
        return
      }
      case 'workflow/get': {
        // M6 workflow store: any room seat (host|member) may read the graph; a
        // non-member is refused fail-closed, mirroring the assets/list policy.
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read the workflow; room membership required'))
          return
        }
        const payload: LegCResponse<'workflow/get'> = { workflow: workflowStore.getHead(roomId) }
        sendApi(res, ok(payload))
        return
      }
      case 'workflow/put': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const rawGraph = params['graph']
        if (typeof rawGraph !== 'object' || rawGraph === null) {
          sendApi(res, err('bad-request', 'graph is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not write the workflow; host seat required`))
          return
        }
        const rawBaseRev = params['baseRev']
        const baseRev = typeof rawBaseRev === 'number' && Number.isFinite(rawBaseRev) ? rawBaseRev : undefined
        const result = workflowStore.putGraph(roomId, rawGraph as WorkflowGraph, principal.userId, baseRev)
        if (!result.ok) {
          sendApi(res, err('conflict', `stale baseRev; the current revision is ${result.current.rev}`))
          return
        }
        broadcastWatch(roomId, { stage: 'committed', workflow: result.record, by: principal.userId })
        const payload: LegCResponse<'workflow/put'> = { workflow: result.record }
        sendApi(res, ok(payload))
        return
      }
      case 'cache/get': {
        // Cache cards: any room seat (host|member) may read; a non-member is
        // refused fail-closed, mirroring the workflow/get policy.
        const roomId = stringParam(params, 'roomId')
        const nodeId = stringParam(params, 'nodeId')
        if (roomId === undefined || nodeId === undefined) {
          sendApi(res, err('bad-request', 'roomId and nodeId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read the cache; room membership required'))
          return
        }
        const payload: LegCResponse<'cache/get'> = { cards: workflowStore.getCacheCards(roomId, nodeId) }
        sendApi(res, ok(payload))
        return
      }
      case 'cache/reorder': {
        // Mutations are host-only, mirroring workflow/put.
        const roomId = stringParam(params, 'roomId')
        const nodeId = stringParam(params, 'nodeId')
        if (roomId === undefined || nodeId === undefined) {
          sendApi(res, err('bad-request', 'roomId and nodeId are required'))
          return
        }
        const rawOrder = params['order']
        if (!Array.isArray(rawOrder) || rawOrder.some((entry): boolean => typeof entry !== 'number' || !Number.isFinite(entry))) {
          sendApi(res, err('bad-request', 'order must be an array of seq numbers'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not reorder the cache; host seat required`))
          return
        }
        const order = rawOrder as number[]
        const payload: LegCResponse<'cache/reorder'> = { cards: workflowStore.reorderCacheCards(roomId, nodeId, order) }
        sendApi(res, ok(payload))
        return
      }
      case 'cache/delete': {
        const roomId = stringParam(params, 'roomId')
        const nodeId = stringParam(params, 'nodeId')
        if (roomId === undefined || nodeId === undefined) {
          sendApi(res, err('bad-request', 'roomId and nodeId are required'))
          return
        }
        const rawSeq = params['seq']
        if (typeof rawSeq !== 'number' || !Number.isFinite(rawSeq)) {
          sendApi(res, err('bad-request', 'seq is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not delete from the cache; host seat required`))
          return
        }
        const payload: LegCResponse<'cache/delete'> = { cards: workflowStore.deleteCacheCard(roomId, nodeId, rawSeq) }
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/draft.get': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read the draft; room membership required'))
          return
        }
        const payload: LegCResponse<'workspace/draft.get'> = workflowStore.readDraft(roomId)
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/draft.put': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const rawGraph = params['graph']
        if (typeof rawGraph !== 'object' || rawGraph === null) {
          sendApi(res, err('bad-request', 'graph is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not write the draft; host seat required`))
          return
        }
        const payload: LegCResponse<'workspace/draft.put'> = workflowStore.putDraft(roomId, rawGraph as WorkflowGraph)
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/undo': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not undo the draft; host seat required`))
          return
        }
        const payload: LegCResponse<'workspace/undo'> = workflowStore.undo(roomId)
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/redo': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not redo the draft; host seat required`))
          return
        }
        const payload: LegCResponse<'workspace/redo'> = workflowStore.redo(roomId)
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/commit': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not commit; host seat required`))
          return
        }
        const message = stringParam(params, 'message') ?? ''
        const record = workflowStore.commitDraft(roomId, principal.userId, message)
        if (record === null) {
          sendApi(res, err('not-found', 'nothing to commit; the workspace has no draft or head'))
          return
        }
        broadcastWatch(roomId, { stage: 'committed', workflow: record, by: principal.userId })
        const payload: LegCResponse<'workspace/commit'> = { workflow: record }
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/history.list': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read history; room membership required'))
          return
        }
        const payload: LegCResponse<'workspace/history.list'> = { commits: workflowStore.listCommits(roomId) }
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/history.get': {
        const roomId = stringParam(params, 'roomId')
        const rawRev = params['rev']
        if (roomId === undefined || typeof rawRev !== 'number' || !Number.isFinite(rawRev)) {
          sendApi(res, err('bad-request', 'roomId and rev are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read history; room membership required'))
          return
        }
        const entry = workflowStore.getCommit(roomId, rawRev)
        if (entry === null) {
          sendApi(res, err('not-found', `no committed revision ${String(rawRev)}`))
          return
        }
        const payload: LegCResponse<'workspace/history.get'> = entry
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/revert': {
        const roomId = stringParam(params, 'roomId')
        const rawRev = params['rev']
        if (roomId === undefined || typeof rawRev !== 'number' || !Number.isFinite(rawRev)) {
          sendApi(res, err('bad-request', 'roomId and rev are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not revert; host seat required`))
          return
        }
        const message = stringParam(params, 'message') ?? ''
        const record = workflowStore.revert(roomId, rawRev, principal.userId, message)
        if (record === null) {
          sendApi(res, err('not-found', `no committed revision ${String(rawRev)} to revert to`))
          return
        }
        broadcastWatch(roomId, { stage: 'reverted', workflow: record, by: principal.userId, fromRev: rawRev })
        const payload: LegCResponse<'workspace/revert'> = { workflow: record }
        sendApi(res, ok(payload))
        return
      }
      case 'workspace/list': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not list the workspace; room membership required'))
          return
        }
        const entries = workflowStore.listCommits(roomId).map((commit): string => commit.file)
        const payload: LegCResponse<'workspace/list'> = { entries }
        sendApi(res, ok(payload))
        return
      }
      case 'room/transferHost': {
        const roomId = stringParam(params, 'roomId')
        const targetUserId = stringParam(params, 'targetUserId')
        if (roomId === undefined || targetUserId === undefined) {
          sendApi(res, err('bad-request', 'roomId and targetUserId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not transfer the host seat; host seat required`))
          return
        }
        const host = await identity.transferHost(roomId, token, targetUserId)
        if (host === null) {
          sendApi(res, err('internal', 'the host transfer was rejected by the homeserver'))
          return
        }
        broadcastRoleChange(roomId, host)
        const payload: LegCResponse<'room/transferHost'> = { host }
        sendApi(res, ok(payload))
        return
      }
      case 'room/locale.put': {
        // Phase-10 step 1: the client's top-bar language picker publishes the
        // room's bot conversation language; persisted in session memory so it
        // survives restarts and drives the prompt directive on every post.
        const roomId = stringParam(params, 'roomId')
        const locale = stringParam(params, 'locale')
        if (roomId === undefined || locale === undefined || locale === '' || locale.length > 16) {
          sendApi(res, err('bad-request', 'roomId and a short locale id are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not set the room locale; room membership required'))
          return
        }
        if (memory === undefined) {
          sendApi(res, err('internal', 'session memory is not wired; the bot locale cannot be stored'))
          return
        }
        memory.putState(roomId, { locale })
        console.log('[gateway] room locale published room=%s locale=%s', roomId, locale)
        const payload: LegCResponse<'room/locale.put'> = { locale }
        sendApi(res, ok(payload))
        return
      }
      case 'room/locale.get': {
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read the room locale; room membership required'))
          return
        }
        const payload: LegCResponse<'room/locale.get'> = { locale: memory?.getState(roomId).locale ?? 'en' }
        sendApi(res, ok(payload))
        return
      }
      case 'room/command': {
        // Direct control-plane slash invocation (browser -> gateway). The browser
        // NEVER runs slash logic; the gateway is the single executor and returns
        // the reply so the web renders it immediately (even pre-join), then
        // mirrors/queues it into the room. `cmdId` is the client idempotency key,
        // recorded here so the same command arriving later over the Matrix
        // ingress is skipped (a dual-ingress command yields exactly one reply).
        const roomId = stringParam(params, 'roomId')
        const body = stringParam(params, 'body')
        const cmdId = stringParam(params, 'cmdId')
        if (roomId === undefined || body === undefined || cmdId === undefined || cmdId === '') {
          sendApi(res, err('bad-request', 'roomId, body and a non-empty cmdId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not run room commands; room membership required'))
          return
        }
        const reply = await runSlashCommand(roomId, body, principal.userId)
        if (reply === null) {
          // Not a recognized slash command: tell the client to fall back to a
          // plain Matrix send (it never executes the logic itself).
          const notCommand: LegCResponse<'room/command'> = { cmdId, reply: null, mirrored: false, notACommand: true }
          sendApi(res, ok(notCommand))
          return
        }
        // Record BEFORE delivering so a racing Matrix copy of the same command is
        // deduped even if it lands while we post.
        rememberCmdId(cmdId)
        const mirrored = await deliverSlash(roomId, reply, cmdId)
        const payload: LegCResponse<'room/command'> = { cmdId, reply, mirrored, notACommand: false }
        sendApi(res, ok(payload))
        return
      }
      case 'room/bot-state': {
        // Out-of-band bot-transport readiness for the pre-join banner. Read over
        // the control plane (never Matrix) so the web can show "bot not joined
        // yet" during the boot/cold-start window instead of silent nothing.
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read the bot state; room membership required'))
          return
        }
        const snapshot = botState?.()
        const payload: LegCResponse<'room/bot-state'> = {
          running: snapshot?.running ?? false,
          syncState: snapshot?.syncState ?? null,
          joinedRooms: snapshot?.joinedRooms ?? 0,
          joined: isJoined === undefined ? false : isJoined(roomId),
        }
        sendApi(res, ok(payload))
        return
      }
      case 'room/agent-state': {
        // Out-of-band transient turn status for the web's ephemeral
        // "received"/"thinking" bubble. Read over the control plane (never
        // Matrix) so the status is shown, then dropped when the real reply
        // lands, without persisting anything in the homeserver.
        const roomId = stringParam(params, 'roomId')
        if (roomId === undefined) {
          sendApi(res, err('bad-request', 'roomId is required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read the agent state; room membership required'))
          return
        }
        const payload: LegCResponse<'room/agent-state'> = { status: agentTurnStatus.get(roomId) ?? 'idle' }
        sendApi(res, ok(payload))
        return
      }
      case 'canvas/script': {
        // P3-M3: a POST triggers generation and returns a txnId; the script
        // itself is delivered over the `canvas/script` mux channel correlated by
        // that txnId (so a second browser tab cannot double-apply the same ops).
        const roomId = stringParam(params, 'roomId')
        const intent = stringParam(params, 'intent')
        if (roomId === undefined || intent === undefined) {
          sendApi(res, err('bad-request', 'roomId and intent are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role !== 'host') {
          sendApi(res, err('forbidden', `role "${role}" may not request canvas scripts; host seat required`))
          return
        }
        if (canvasAgent === undefined) {
          sendApi(res, err('unimplemented', 'canvas/script requires the agent runtime (not configured)'))
          return
        }
        const txnId = randomUUID()
        const currentGraph = workflowStore.getHead(roomId)?.graph ?? null
        const plan = canvasAgent.generate(roomId, intent, currentGraph)
        // Swallow the floating rejection; the mux stream re-awaits the same plan.
        void plan.catch((): void => {})
        canvasPlans.set(txnId, plan)
        canvasIntents.set(txnId, intent)
        // TTL sweep so an abandoned txn (client never opened the stream) frees.
        setTimeout(() => {
          canvasPlans.delete(txnId)
          canvasIntents.delete(txnId)
        }, 120_000)
        logger.info('[movie-gateway] canvas/script accepted txn=%s room=%s', txnId, roomId)
        const payload: LegCResponse<'canvas/script'> = { txnId, accepted: true }
        sendApi(res, ok(payload))
        return
      }
      case 'canvas/result': {
        // P3-M3: the client executor reports per-op outcomes; the host records
        // the last result per room (the observe/re-plan loop is P3-M4).
        const roomId = stringParam(params, 'roomId')
        const txnId = stringParam(params, 'txnId')
        if (roomId === undefined || txnId === undefined) {
          sendApi(res, err('bad-request', 'roomId and txnId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not report canvas results; room membership required'))
          return
        }
        const committed = params['committed'] === true
        const rawResults = params['opResults']
        const opResults = Array.isArray(rawResults) ? (rawResults as OpResult[]) : []
        lastCanvasResults.set(roomId, { txnId, committed, opResults })
        canvasResultsByTxn.set(txnId, { committed, opResults })
        logger.info('[movie-gateway] canvas/result room=%s txn=%s committed=%s ops=%d', roomId, txnId, String(committed), opResults.length)
        // Observe -> re-plan (design doc §5): a rolled-back txn or any failed op
        // triggers a corrective script the client pulls on the canvas/script mux
        // channel, bounded by MAX_REPLANS per original txn to avoid loops.
        const needsReplan = !committed || opResults.some((entry): boolean => !entry.ok)
        const replanTxnId = needsReplan ? beginReplan(roomId, txnId) : null
        const payload: LegCResponse<'canvas/result'> = replanTxnId === null
          ? { accepted: true }
          : { accepted: true, replanTxnId }
        sendApi(res, ok(payload))
        return
      }
      case 'canvas/replan': {
        // P3-M4: the client explicitly requests a corrective pass for a txn; the
        // fresh corrective txnId is pulled on the existing canvas/script mux.
        const roomId = stringParam(params, 'roomId')
        const txnId = stringParam(params, 'txnId')
        if (roomId === undefined || txnId === undefined) {
          sendApi(res, err('bad-request', 'roomId and txnId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not request a canvas re-plan; room membership required'))
          return
        }
        if (canvasAgent === undefined) {
          sendApi(res, err('unimplemented', 'canvas/replan requires the agent runtime (not configured)'))
          return
        }
        const replanTxnId = beginReplan(roomId, txnId)
        if (replanTxnId === null) {
          sendApi(res, err('conflict', `re-plan cap (${String(MAX_REPLANS)}) reached for txn ${txnId}`))
          return
        }
        const payload: LegCResponse<'canvas/replan'> = { txnId: replanTxnId, accepted: true }
        sendApi(res, ok(payload))
        return
      }
      case 'movie/run': {
        // P3-M4: a POST starts the six-step director pipeline and returns a
        // runId; incremental step progress is delivered over the `movie/run` mux
        // channel correlated by that runId (mirrors the canvas/script pattern).
        const roomId = stringParam(params, 'roomId')
        const intent = stringParam(params, 'intent')
        if (roomId === undefined || intent === undefined) {
          sendApi(res, err('bad-request', 'roomId and intent are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not run the movie pipeline; room membership required'))
          return
        }
        if (director === undefined) {
          sendApi(res, err('unimplemented', 'movie/run requires the agent runtime (not configured)'))
          return
        }
        const runId = randomUUID()
        const record: MovieRunRecord = {
          roomId,
          intent,
          pipeline: initialPipelineStatus(runId, roomId),
          subscribers: new Set<MovieRunListener>(),
          settled: false,
        }
        movieRuns.set(runId, record)
        const onStage: MovieRunListener = (stage): void => {
          if (stage.stage === 'step') {
            const index = record.pipeline.steps.findIndex((candidate): boolean => candidate.step === stage.step.step)
            if (index >= 0) record.pipeline.steps[index] = stage.step
          } else {
            record.pipeline = stage.pipeline
            record.settled = true
          }
          for (const subscriber of record.subscribers) subscriber(stage)
        }
        const run = director.run(roomId, runId, intent, onStage)
        // Swallow the floating rejection; the mux stream and movie/status read
        // the recorded pipeline. Mark settled so a late subscriber terminates.
        void run.catch((error: unknown): void => {
          logger.warn('[movie-gateway] movie/run %s failed: %s', runId, String(error))
          record.settled = true
        })
        // TTL sweep so an abandoned run (client never opened the stream) frees.
        setTimeout(() => movieRuns.delete(runId), 300_000)
        logger.info('[movie-gateway] movie/run accepted run=%s room=%s', runId, roomId)
        const payload: LegCResponse<'movie/run'> = { runId, accepted: true }
        sendApi(res, ok(payload))
        return
      }
      case 'movie/status': {
        const roomId = stringParam(params, 'roomId')
        const runId = stringParam(params, 'runId')
        if (roomId === undefined || runId === undefined) {
          sendApi(res, err('bad-request', 'roomId and runId are required'))
          return
        }
        const role = await identity.roomRole(roomId, principal.userId)
        if (role === 'none') {
          sendApi(res, err('forbidden', 'role "none" may not read the movie pipeline; room membership required'))
          return
        }
        const record = movieRuns.get(runId)
        const payload: LegCResponse<'movie/status'> = { pipeline: record?.pipeline ?? null }
        sendApi(res, ok(payload))
        return
      }
      default:
        sendApi(res, err('unimplemented', `${method} is not implemented in M1`))
        return
    }
  }

  /* ----------------------------- Leg B routes ---------------------------- */

  async function handleLegB(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = req.method ?? 'GET'
    if (method === 'GET' && pathname === '/health') {
      sendRaw(res, 200, { ok: true })
      return
    }
    if (method === 'GET' && pathname === '/object_info') {
      // Merged catalog: the six movie step nodes plus the canned bridge demo
      // nodes (P3-M4 executor registry). Keeping the demo nodes merged preserves
      // the `verify-comfy-bridge` contract.
      sendRaw(res, 200, objectInfoFromMovieNodes())
      return
    }
    if (method === 'GET' && pathname === '/system_stats') {
      sendRaw(res, 200, CANNED_SYSTEM_STATS)
      return
    }
    if (pathname === '/queue') {
      sendRaw(res, 200, { queue_running: [], queue_pending: [] })
      return
    }
    if (pathname === '/history') {
      sendRaw(res, 200, {})
      return
    }
    if (method === 'POST' && pathname === '/prompt') {
      await handlePromptPost(req, res)
      return
    }
    if (method === 'POST' && pathname === '/audition') {
      // Audio Generator editor 试听: draft widget values in, sample audio out.
      // Loopback-trusted like /prompt; 503 when no TTS backend is configured.
      if (audition === undefined) {
        sendRaw(res, 503, { error: 'audition-unavailable' })
        return
      }
      try {
        const params = await readParams(req)
        const { bytes, mime } = await audition(params)
        applyCors(res)
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': String(bytes.byteLength) })
        res.end(Buffer.from(bytes))
      } catch (error) {
        logger.warn('[movie-gateway] /audition failed: %s', String(error))
        sendRaw(res, 502, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    sendRaw(res, 404, { error: 'not-found' })
  }

  /* --------------------- ComfyUI frontend (/comfy/*) --------------------- */

  /** Accept a prompt graph and drive the shared execution-lifecycle socket. */
  async function submitPrompt(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await handlePromptPost(req, res)
  }

  /**
   * Store the client-published Supply model inventory (Supply-driven routing).
   * The browser posts its connected providers' model card ids so the executor
   * can resolve a generator's configured model pin to the backend that serves
   * it. Fire-and-forget on the client; a bad payload is a plain 400.
   */
  async function submitSupplyInventory(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const raw = await readBody(req)
      const parsed = JSON.parse(raw === '' ? '{}' : raw) as { providers?: unknown }
      const entries: SupplyInventoryEntry[] = []
      if (Array.isArray(parsed.providers)) {
        for (const entry of parsed.providers) {
          if (typeof entry !== 'object' || entry === null) continue
          const record = entry as { providerType?: unknown; modelIds?: unknown }
          if (typeof record.providerType !== 'string') continue
          entries.push({
            providerType: record.providerType,
            modelIds: Array.isArray(record.modelIds)
              ? record.modelIds.filter((id): id is string => typeof id === 'string')
              : [],
          })
        }
      }
      setSupplyInventory(entries)
      sendRaw(res, 200, { ok: true, providers: entries.length })
    } catch {
      sendRaw(res, 400, { error: 'bad-request' })
    }
  }

  /**
   * Supply-page server administration (M4 admin gate). The admin roster lives
   * in `MOVIE_ADMIN_USERS` (server/.env, login names) and is DISK-MANAGED: the
   * page's save endpoint rejects any payload that alters that line, so page
   * access can never widen itself. Empty/missing roster = fail closed (no one
   * is admin until an operator with a server login seeds the file).
   * Routes (all under `/comfy/api/*`, Bearer-authenticated):
   * - GET  /supply-access       -> { isAdmin, adminConfigured } (any valid user)
   * - GET  /supply-files        -> raw .env + provider-registry.json (admin)
   * - POST /supply-files        -> atomic save; registry writes invalidate the
   *                                in-memory registry cache (admin)
   * - POST /supply-files/reset  -> restore from the factory examples (admin)
   * - POST /supply-request      -> bot-DM every admin about a new supplier
   *                                (any valid user)
   */
  async function handleSupplyAdminApi(req: IncomingMessage, res: ServerResponse, endpoint: string, method: string): Promise<void> {
    const token = bearerToken(req)
    if (token === undefined) {
      sendRaw(res, 401, { error: 'missing-token', message: 'a Matrix access token is required' })
      return
    }
    const principal = await identity.whoami(token)
    if (principal === null) {
      sendRaw(res, 401, { error: 'invalid-token', message: 'the Matrix access token was rejected' })
      return
    }
    const admins = supplyAdmins()
    const isAdmin = isAdminMxid(principal.userId, admins)
    if (endpoint === '/supply-access') {
      if (method !== 'GET') { sendRaw(res, 405, { error: 'method-not-allowed' }); return }
      sendRaw(res, 200, { isAdmin, adminConfigured: admins.size > 0 })
      return
    }
    if (!isAdmin) {
      sendRaw(res, 403, { error: 'forbidden', message: 'admin access required' })
      return
    }
    if (endpoint === '/supply-files') {
      if (method === 'GET') {
        const snapshot = supplyFiles.read()
        sendRaw(res, 200, { env: snapshot.env, registry: snapshot.registry, envPath: snapshot.envPath, registryPath: snapshot.registryPath })
        return
      }
      if (method === 'POST') {
        let parsed: { env?: unknown; registry?: unknown }
        try {
          parsed = JSON.parse(await readBody(req) || '{}') as { env?: unknown; registry?: unknown }
        } catch {
          sendRaw(res, 400, { error: 'bad-request', message: 'body must be JSON' })
          return
        }
        const update: { env?: string; registry?: string } = {}
        if (typeof parsed.env === 'string') update.env = parsed.env
        if (typeof parsed.registry === 'string') update.registry = parsed.registry
        if (update.env === undefined && update.registry === undefined) {
          sendRaw(res, 400, { error: 'bad-request', message: 'provide env and/or registry as strings' })
          return
        }
        const result = supplyFiles.save(update)
        if (!result.ok) {
          // Audit: a rejected admin-list edit is exactly the tamper we guard against.
          logger.warn('[movie-gateway] supply-files save rejected for %s: %s', principal.userId, result.code)
          sendRaw(res, 400, { error: result.code, message: result.error })
          return
        }
        logger.info('[movie-gateway] supply-files saved by %s (%s)', principal.userId, Object.keys(update).join('+'))
        sendRaw(res, 200, { ok: true })
        return
      }
      sendRaw(res, 405, { error: 'method-not-allowed' })
      return
    }
    if (endpoint === '/supply-files/reset') {
      if (method !== 'POST') { sendRaw(res, 405, { error: 'method-not-allowed' }); return }
      let parsed: { target?: unknown } = {}
      try {
        parsed = JSON.parse(await readBody(req) || '{}') as { target?: unknown }
      } catch {
        sendRaw(res, 400, { error: 'bad-request', message: 'body must be JSON' })
        return
      }
      const target = (typeof parsed.target === 'string' ? parsed.target : 'both') as SupplyFileTarget
      const result = supplyFiles.reset(target)
      if (!result.ok) {
        sendRaw(res, 400, { error: result.code, message: result.error })
        return
      }
      logger.info('[movie-gateway] supply-files reset by %s (restored: %s)', principal.userId, (result.restored ?? []).join('+') || target)
      sendRaw(res, 200, { ok: true, restored: result.restored ?? [target] })
      return
    }
    if (endpoint === '/supply-request') {
      if (method !== 'POST') { sendRaw(res, 405, { error: 'method-not-allowed' }); return }
      let parsed: { name?: unknown; docsUrl?: unknown; modality?: unknown; notes?: unknown }
      try {
        parsed = JSON.parse(await readBody(req) || '{}') as { name?: unknown; docsUrl?: unknown; modality?: unknown; notes?: unknown }
      } catch {
        sendRaw(res, 400, { error: 'bad-request', message: 'body must be JSON' })
        return
      }
      const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
      if (name === '') {
        sendRaw(res, 400, { error: 'bad-request', message: 'name is required' })
        return
      }
      const str = (value: unknown, cap: number): string =>
        typeof value === 'string' ? value.trim().slice(0, cap) : ''
      const docsUrl = str(parsed.docsUrl, 500)
      const modality = str(parsed.modality, 40)
      const notes = str(parsed.notes, 2000)
      const lines = [
        `[Supply request] ${name.slice(0, 200)}`,
        `Requested by: ${principal.userId}`,
        modality === '' ? undefined : `Modality: ${modality}`,
        docsUrl === '' ? undefined : `Docs: ${docsUrl}`,
        notes === '' ? undefined : `Notes: ${notes}`,
      ]
      const body = lines.filter((line): line is string => line !== undefined).join('\n')
      // Best-effort fan-out: each admin gets a bot DM; a missing `dmText` bridge
      // or a failed send degrades to `delivered: 0`, never a 500 for the user.
      let delivered = 0
      if (dmText !== undefined) {
        for (const localpart of admins) {
          const ok = await dmText(identity.userIdFor(localpart), body)
          if (ok) delivered += 1
        }
      }
      logger.info('[movie-gateway] supply-request %q from %s delivered to %d/%d admins', name, principal.userId, delivered, admins.size)
      sendRaw(res, 200, { ok: delivered > 0, delivered, admins: admins.size })
      return
    }
    sendRaw(res, 404, { error: 'not-found', endpoint })
  }

  /**
   * Admit one prompt run: validate (400 with `node_errors`) → resolve the exec
   * runtime → topo-sort (400 on a cycle) → pre-run gate (503 on refusal) → build
   * the executor deps → schedule the `movie-exec` job. When `deps.jobs` is absent
   * — or job admission throws — it falls back to the canned lifecycle so
   * `verify-comfy-bridge` stays green. Extracted verbatim from
   * {@link handlePromptPost} (slice-1 Task 2) so a non-HTTP caller can trigger
   * a run without an HTTP surface; the HTTP handler now just maps this result to
   * a response, so its 400/503/200 behavior is unchanged.
   * @param prompt - the flattened execution graph to run.
   * @param roomId - the room to thread notices/echoes into (`''` = none).
   * @param clientId - the submitting exec client id (cancel-on-disconnect).
   * @param filmId - the film the run belongs to (graph-turn routing); when omitted
   *   the room's ACTIVE film is resolved, and a room with no film registers no
   *   graph routing (its frames drive no belief card).
   */
  async function admitPromptRun(prompt: PromptGraph, roomId: string, clientId: string, filmId?: string, reuseCache?: boolean): Promise<AdmitRunResult> {
    const validation = validatePromptGraph(prompt)
    if (!validation.ok) {
      return { ok: false, status: 400, body: { error: 'invalid_prompt', message: 'prompt graph failed validation', node_errors: validation.nodeErrors } }
    }
    // df12 cutover: the token dataflow runtime (Phase 3 §7) is the DEFAULT;
    // DSH_EXEC_RUNTIME=batch opts a host back onto the legacy walk. The runtime
    // is resolved ONCE here (it also picks the cycle-admission sort below) and
    // reused at job admission.
    const { runtime, concurrency } = execRuntimeFromEnv()
    // df14c: the dataflow runtime admits Loop-GUARDED cycles — a recurrence
    // bounded by per-run budgets (maxTokens / watchdog) and an imported exit
    // guard — by excluding the Loop `feedback` back-edges before the sort. The
    // batch walk has no firing budgets, so it keeps rejecting EVERY cycle. An
    // UNGUARDED cycle fails the guarded sort too and is rejected on both.
    const sorted = runtime === 'dataflow' ? topoSortGuarded(prompt) : topoSort(prompt)
    if (!sorted.ok) {
      return {
        ok: false,
        status: 400,
        body: {
          error: 'invalid_prompt',
          message: runtime === 'dataflow'
            ? 'prompt graph has an unguarded cycle (a recurrence must thread a Loop guard)'
            : 'prompt graph has a cycle',
          node_errors: { '': { class_type: '', errors: [`cycle detected among nodes: ${sorted.cycle.join(', ')}`] } },
        },
      }
    }

    const promptId = randomUUID()
    const number = ++queueCounter

    // P8-M5: pre-run health gate (fail-closed). A throwing probe rejects the
    // submit with 503 rather than queueing work onto an unready GPU backend.
    // The gate sees the validated graph so a graph-aware gate can admit
    // GPU-free submits (pure LLM / text) while the engine is offline.
    if (beforeRun !== undefined) {
      try {
        await beforeRun(prompt)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn('[movie-gateway] /prompt refused by pre-run gate: %s', message)
        return { ok: false, status: 503, body: { error: 'backend-unready', message } }
      }
    }

    // Phase-9: arm the controller graph-turn routing for a room-bound run so its
    // exec lifecycle frames (node-complete/error, run-success) drive checkpoints.
    // Multi-film: bind the run to the exact film that committed it (the plan
    // executor passes one; a REST submit resolves the room's active film).
    if (conversation !== undefined && roomId !== '') {
      const resolvedFilm = filmId ?? filmStore.activeFilm(roomId)
      if (resolvedFilm !== null) controllerRuns.set(promptId, { roomId, filmId: resolvedFilm })
    }

    // Phase-7 D7 mode-2: arm the run-time skill remedy only when a marketplace
    // bridge is wired AND the run carries a room (the skill files live in the
    // room's workspace dir). The closure re-fetches any missing imported skill
    // before its node executes; a stopped tool simply runs skill-less (R3).
    const resolveSkills = movieMarket !== undefined && roomId !== ''
      ? (node: PromptGraphNode): Promise<{ section: string; notes: string[] }> =>
          resolveNodeSkills({ roomId, market: movieMarket, workspace: workflowStore }, node)
      : undefined

    // Phase-7 D9b: arm the director-agent execution trigger under the same guard
    // (a market bridge + a room to write artifacts into). Each node's executable
    // imported skills are run (gated by warning level inside the market) before
    // the node executes; a skipped skill yields a note, never a failure (R3).
    const executeSkills = movieMarket !== undefined && roomId !== ''
      ? (node: PromptGraphNode): Promise<{ section: string; notes: string[] }> =>
          executeNodeSkills({ roomId, runner: movieMarket, workspace: workflowStore }, node)
      : undefined

    // df14: arm the control-node boolean condition seam under the same guard (a
    // market bridge + a room). A Switch/Loop runs its imported condition skill
    // out-of-process (§7.7 — never in-graph eval) and reduces the output to a
    // boolean; the market gates trust + consent, and an unrunnable skill degrades
    // to a fail-safe default with a note rather than failing the run (R3).
    const controlVerdict = movieMarket !== undefined && roomId !== ''
      ? (node: PromptGraphNode, args: Readonly<Record<string, unknown>>): Promise<{ value: boolean; note: string }> =>
          runControlVerdict({ roomId, runner: movieMarket, workspace: workflowStore }, node, args)
      : undefined

    if (jobs !== undefined) {
      try {
        const execDeps = {
          jobs,
          broadcast: broadcastExec,
          mediaProvider: mediaProvider ?? cannedMediaProvider,
          ...(stepText === undefined ? {} : { stepText }),
          ...(resolveSkills === undefined ? {} : { resolveSkills }),
          ...(executeSkills === undefined ? {} : { executeSkills }),
          ...(controlVerdict === undefined ? {} : { controlVerdict }),
          // df16: the env-scrubbed local-tool seam (bash/ffmpeg) the Tool node's
          // dataflow core invokes. The gateway process IS the trusted host, so
          // the seam is always wired here; a run without it (e.g. an offline
          // verifier) makes a Tool node fail loudly instead of spawning.
          tool: new SpawnToolStep(),
          availability: executorAvailability,
          ...(roomId === '' ? {} : { roomId }),
          // Interrupted-run resume: a reused run carries the flag so the dataflow
          // core's per-item clip memo reuses cached clips (no billable re-gen).
          ...(reuseCache === true ? { reuseCache: true } : {}),
          cache: workflowStore,
          notifier,
          logger,
          promptId,
          number,
          label: `movie-exec prompt ${number}`,
        }
        // df12 cutover: the runtime resolved above picks the executor. The
        // graph is already validated and (per the runtime's sort) orderable,
        // so both paths accept it — the flag only selects the walk.
        const jobId = runtime === 'dataflow'
          ? startDataflowPromptJob({ ...execDeps, ...(concurrency === undefined ? {} : { concurrency }) }, prompt, sorted.order)
          : startPromptJob(execDeps, prompt, sorted.order)
        // P8-M6: bind the job to its submitting client so a disconnect cancels it.
        trackClientJob(clientId, jobId)
        // Multi-film /stop: remember the job so a host `/stop` can kill it now.
        runJobs.set(promptId, jobId)
        return { ok: true, promptId, number }
      } catch (error) {
        // Job admission can refuse (e.g. no attached controller); degrade to the
        // canned lifecycle rather than failing the submit.
        logger.warn('[movie-gateway] /prompt job admission failed, using canned lifecycle: %s', String(error))
      }
    }

    broadcastExec(cannedLifecycle(promptId, number, nodeIdsOf(prompt)))
    return { ok: true, promptId, number }
  }

  /**
   * Shared `POST /prompt` handler for both the Leg B surface (`/prompt`) and the
   * ComfyUI frontend (`/comfy/api/prompt`): parse -> validate (400 with
   * `node_errors`) -> topo-sort (400 on a cycle) -> schedule. When the executor
   * deps are present (`deps.jobs`) the graph runs as a `movie-exec` background
   * job that broadcasts the lifecycle in dependency order; otherwise — or if job
   * admission throws — it falls back to the canned lifecycle so
   * `verify-comfy-bridge` stays green. Always answers `{ prompt_id, number }`.
   * @param req - the POST request carrying `{ prompt }`.
   * @param res - the response to settle.
   */
  async function handlePromptPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let prompt: PromptGraph
    // The Leg B `/prompt` surface is room-agnostic; the client may optionally
    // thread the active room so D15 notices / D8 echoes land somewhere.
    let roomId = ''
    // P8-M6: the submitting exec client's id (matches its `/ws?clientId=`),
    // used to cancel this job if that client disconnects before it settles.
    let clientId = ''
    try {
      const params = await readParams(req)
      const raw = params['prompt']
      if (typeof raw !== 'object' || raw === null) {
        sendRaw(res, 400, { error: 'bad-request', message: 'prompt graph is required' })
        return
      }
      prompt = raw as PromptGraph
      roomId = stringParam(params, 'room_id') ?? stringParam(params, 'roomId') ?? ''
      clientId = stringParam(params, 'client_id') ?? stringParam(params, 'clientId') ?? ''
    } catch (error) {
      logger.warn('[movie-gateway] /prompt bad body: %s', String(error))
      sendRaw(res, 400, { error: 'bad-request', message: 'invalid JSON body' })
      return
    }

    const result = await admitPromptRun(prompt, roomId, clientId)
    if (!result.ok) {
      sendRaw(res, result.status, result.body)
      return
    }
    sendRaw(res, 200, { prompt_id: result.promptId, number: result.number })
  }

  /** Stream a file from disk with a MIME type, or 404 when absent. */
  function sendFile(res: ServerResponse, filePath: string): void {
    let isFile = false
    try {
      isFile = statSync(filePath).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) {
      sendRaw(res, 404, { error: 'not-found' })
      return
    }
    const type = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    applyCors(res)
    res.writeHead(200, { 'Content-Type': type })
    createReadStream(filePath).pipe(res)
  }

  /**
   * Stream a persisted room artifact (`<roomDir>/artifacts/<file>`) with HTTP
   * Range support so `<video>`/`<audio>` elements start instantly and seek
   * freely (206 partial content from local disk). Auth: Bearer header OR a
   * `token` query param (this route only — a media element cannot send
   * headers), gated on room membership. The `file` param must match the flat
   * `artifacts/<safe name>` shape; anything else (zip-slip, dotfiles) is a
   * 404/400 before any filesystem touch. 404 doubles as the client-side
   * "artifact unavailable" probe signal.
   */
  async function handleWorkspaceMedia(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      sendRaw(res, 405, { error: 'method-not-allowed' })
      return
    }
    const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '')
    const roomId = query.get('roomId') ?? ''
    const file = query.get('file') ?? ''
    if (roomId === '' || file === '') {
      sendRaw(res, 400, { error: 'bad-request', message: 'roomId and file are required' })
      return
    }
    const token = bearerToken(req) ?? query.get('token') ?? ''
    if (token === '') {
      sendRaw(res, 401, { error: 'invalid-token', message: 'a Matrix access token is required' })
      return
    }
    const principal = await identity.whoami(token)
    if (principal === null) {
      sendRaw(res, 401, { error: 'invalid-token', message: 'the Matrix access token was rejected' })
      return
    }
    const role = await identity.roomRole(roomId, principal.userId)
    if (role === 'none') {
      sendRaw(res, 403, { error: 'forbidden', message: 'room membership required to stream this artifact' })
      return
    }
    const target = workflowStore.artifactPath(roomId, file)
    if (target === null) {
      sendRaw(res, 404, { error: 'not-found', message: 'no such artifact in this room workspace' })
      return
    }
    const total = statSync(target).size
    const mime = WORKSPACE_MEDIA_MIME[extname(target).toLowerCase()] ?? 'application/octet-stream'
    let start = 0
    let end = total - 1
    let status = 200
    const rangeHeader = req.headers['range']
    if (typeof rangeHeader === 'string' && rangeHeader !== '') {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (match === null || (match[1] === '' && match[2] === '')) {
        applyCors(res)
        res.writeHead(416, { 'content-range': `bytes */${total}` })
        res.end()
        return
      }
      if (match[1] !== '') {
        start = Number(match[1])
        end = match[2] !== '' ? Math.min(Number(match[2]), total - 1) : total - 1
      } else {
        // Suffix form (`bytes=-N`): the last N bytes.
        start = Math.max(0, total - Number(match[2]))
      }
      if (start > end || start >= total) {
        applyCors(res)
        res.writeHead(416, { 'content-range': `bytes */${total}` })
        res.end()
        return
      }
      status = 206
    }
    applyCors(res)
    res.writeHead(status, {
      'content-type': mime,
      'content-length': String(end - start + 1),
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-cache',
      // Media elements abort an open-ended `bytes=0-` stream as soon as they
      // have enough (and again on every seek). A keep-alive socket that just
      // carried an aborted body can be handed out again by an intermediate
      // proxy's connection pool with leftover bytes in flight — the browser
      // then waits on a half-stale response and shows the buffering spinner
      // even though the file is local and faststart. Closing the connection
      // per media response removes that whole stall class for one cheap
      // localhost handshake per range.
      connection: 'close',
      ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${total}` } : {}),
    })
    if (method === 'HEAD' || total === 0) {
      res.end()
      return
    }
    createReadStream(target, { start, end }).pipe(res)
  }

  /**
   * The minimal ComfyUI backend-protocol subset the pinned frontend demands on
   * boot, served under `/comfy/api/*` (the frontend prefixes every REST call with
   * `{api_base}/api`, where `api_base` is `/comfy`). Optional cloud/agent/hub
   * features answer with empty defaults; unknown calls are logged and 404 so the
   * E2E pass reveals any remaining boot gap.
   */
  async function handleComfyApi(req: IncomingMessage, res: ServerResponse, endpoint: string): Promise<void> {
    const method = req.method ?? 'GET'
    if (endpoint === '/workspace/media') {
      await handleWorkspaceMedia(req, res)
      return
    }
    if (endpoint === '/prompt') {
      if (method === 'POST') await submitPrompt(req, res)
      else sendRaw(res, 405, { error: 'method-not-allowed' })
      return
    }
    if (endpoint === '/supply-inventory') {
      if (method === 'POST') await submitSupplyInventory(req, res)
      else sendRaw(res, 405, { error: 'method-not-allowed' })
      return
    }
    // Supply-page server administration (M4 admin gate). Routed BEFORE the
    // GET/POST-only guard below; the handler owns its own method checks.
    if (endpoint === '/supply-access'
      || endpoint === '/supply-files'
      || endpoint === '/supply-files/reset'
      || endpoint === '/supply-request') {
      await handleSupplyAdminApi(req, res, endpoint, method)
      return
    }
    if (method !== 'GET' && method !== 'POST') {
      sendRaw(res, 405, { error: 'method-not-allowed' })
      return
    }
    switch (endpoint) {
      // Merged catalog (P5-M1): legacy step nodes + functional nodes + canned
      // demo nodes, same registry the Leg B validator/runner dispatch against.
      case '/object_info': sendRaw(res, 200, objectInfoFromMovieNodes()); return
      case '/system_stats': sendRaw(res, 200, CANNED_SYSTEM_STATS); return
      case '/extensions': sendRaw(res, 200, [BRIDGE_EXTENSION_URL]); return
      case '/queue': sendRaw(res, 200, { queue_running: [], queue_pending: [] }); return
      case '/history': sendRaw(res, 200, {}); return
      case '/settings': sendRaw(res, 200, {}); return
      case '/userdata': sendRaw(res, 200, []); return
      case '/user': sendRaw(res, 200, {}); return
      case '/users': sendRaw(res, 200, {}); return
      case '/i18n': sendRaw(res, 200, {}); return
      case '/features': sendRaw(res, 200, {}); return
      case '/node_replacements': sendRaw(res, 200, []); return
      case '/global_subgraphs': sendRaw(res, 200, []); return
      case '/folder_paths': sendRaw(res, 200, {}); return
      case '/workflow_templates': sendRaw(res, 200, []); return
      // The pinned frontend derives the queue FROM the Jobs API (`fetchQueue`
      // calls `fetchJobsRaw`), zod-parsing `{ jobs, pagination: { total, offset,
      // limit, has_more } }`. An empty-but-well-shaped answer silences both the
      // Jobs and "Failed to fetch queue" console errors.
      case '/jobs': sendRaw(res, 200, { jobs: [], pagination: { total: 0, offset: 0, limit: 200, has_more: false } }); return
      default: break
    }
    // A single job detail (`/jobs/{id}`) has no history in this prototype.
    if (endpoint.startsWith('/jobs/')) {
      sendRaw(res, 200, {})
      return
    }
    // Prefix families that must answer with benign empties to let boot proceed.
    if (endpoint.startsWith('/settings/')
      || endpoint.startsWith('/models')
      || endpoint.startsWith('/templates')
      || endpoint.startsWith('/embeddings')
      || endpoint.startsWith('/workflow_templates/')) {
      sendRaw(res, 200, [])
      return
    }
    if (endpoint.startsWith('/userdata/')) {
      if (method === 'POST') { sendRaw(res, 200, { ok: true }); return }
      sendRaw(res, 404, { error: 'not-found' })
      return
    }
    logger.warn('[movie-gateway] unhandled comfy api: %s %s', method, endpoint)
    sendRaw(res, 404, { error: 'not-found', endpoint })
  }

  /** Serve the pinned frontend build (and our bridge extension) under `/comfy/`. */
  function handleComfyStatic(res: ServerResponse, subPath: string): void {
    if (subPath === 'extensions/dsh-movie-bridge.js') {
      if (bridgeExtensionFile === undefined) { sendRaw(res, 404, { error: 'bridge-not-configured' }); return }
      sendFile(res, bridgeExtensionFile)
      return
    }
    if (staticDir === undefined) {
      sendRaw(res, 503, { error: 'comfy-frontend-not-fetched', hint: 'run server/scripts/fetch-comfy-frontend.ts' })
      return
    }
    const rel = subPath === '' ? 'index.html' : subPath
    const root = resolvePath(staticDir)
    const full = resolvePath(root, normalize(rel))
    if (full !== root && !full.startsWith(root + '/')) {
      sendRaw(res, 403, { error: 'forbidden' })
      return
    }
    if (existsSync(full) && statSync(full).isDirectory()) {
      sendFile(res, join(full, 'index.html'))
      return
    }
    sendFile(res, full)
  }

  /** Route a `/comfy/*` request to the API subset or the static build. */
  async function handleComfy(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const sub = pathname.slice('/comfy'.length)
    if (sub === '/api' || sub.startsWith('/api/')) {
      await handleComfyApi(req, res, sub.slice('/api'.length) || '/')
      return
    }
    handleComfyStatic(res, sub.replace(/^\//, ''))
  }

  /* ------------------------------ HTTP router ---------------------------- */

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    if (req.method === 'OPTIONS') {
      applyCors(res)
      res.writeHead(204)
      res.end()
      return
    }
    if (pathname === '/comfy' || pathname.startsWith('/comfy/')) {
      await handleComfy(req, res, pathname)
      return
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname)
      return
    }
    await handleLegB(req, res, pathname)
  }

  const httpServer: Server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      logger.warn('[movie-gateway] handler failed: %s', String(error))
      if (!res.headersSent) sendApi(res, err('internal', 'gateway handler failed'))
      else res.end()
    })
  })

  /* --------------------------- WebSocket endpoints ----------------------- */

  const execWs = new WebSocketServer({ noServer: true })
  const muxWs = new WebSocketServer({ noServer: true })

  execWs.on('connection', (socket: WebSocket, req?: IncomingMessage) => {
    execClients.add(socket)
    // P8-M6: bind this socket to its clientId so its jobs die with it.
    const clientId = execClientIdFromReq(req)
    if (clientId !== '') execClientIds.set(socket, clientId)
    const detach = (): void => {
      execClients.delete(socket)
      const cid = execClientIds.get(socket)
      execClientIds.delete(socket)
      if (cid !== undefined) cancelClientJobs(cid, 'exec client disconnected')
    }
    socket.on('close', detach)
    socket.on('error', detach)
    sendExec(socket, { type: 'status', data: { status: { exec_info: { queue_remaining: 0 } } } })
  })

  muxWs.on('connection', (socket: WebSocket) => {
    socket.on('message', (raw: RawData) => {
      let control: StreamControl
      try {
        control = JSON.parse(raw.toString()) as StreamControl
      } catch {
        sendFrame(socket, { stream: '', type: 'error', payload: { code: 'bad-request', message: 'invalid JSON frame' } })
        return
      }
      if (control.op === 'open') {
        const open = control as StreamOpen
        const stream = open.stream
        if (open.channel === 'canvas/script') {
          void handleCanvasScriptStream(socket, open).catch((error: unknown) => {
            logger.warn('[movie-gateway] canvas/script stream failed: %s', String(error))
            sendFrame(socket, { stream, type: 'error', payload: { code: 'internal', message: 'canvas script stream failed' } })
          })
          return
        }
        if (open.channel === 'movie/run') {
          void handleMovieRunStream(socket, open).catch((error: unknown) => {
            logger.warn('[movie-gateway] movie/run stream failed: %s', String(error))
            sendFrame(socket, { stream, type: 'error', payload: { code: 'internal', message: 'movie run stream failed' } })
          })
          return
        }
        if (open.channel === 'workflow/watch') {
          void handleWorkflowWatchStream(socket, open).catch((error: unknown) => {
            logger.warn('[movie-gateway] workflow/watch stream failed: %s', String(error))
            sendFrame(socket, { stream, type: 'error', payload: { code: 'internal', message: 'workflow watch stream failed' } })
          })
          return
        }
        if (open.channel === 'leg-b/exec') {
          const promptId = randomUUID()
          const params = open.params
          const requested = params?.['nodeIds']
          const nodeIds = Array.isArray(requested)
            ? requested.filter((id): id is string => typeof id === 'string')
            : ['1']
          for (const message of cannedLifecycle(promptId, 1, nodeIds)) {
            sendFrame(socket, { stream, type: 'data', payload: message })
          }
          sendFrame(socket, { stream, type: 'end' })
        } else {
          sendFrame(socket, { stream, type: 'error', payload: { code: 'unimplemented', message: `channel "${open.channel}" is not implemented in M1` } })
        }
        return
      }
      if (control.op === 'close') {
        sendFrame(socket, { stream: control.stream, type: 'end' })
      }
    })
  })

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    if (pathname === '/ws' || pathname === '/comfy/ws') {
      execWs.handleUpgrade(req, socket, head, (ws: WebSocket) => execWs.emit('connection', ws, req))
      return
    }
    if (pathname === '/api/ws') {
      muxWs.handleUpgrade(req, socket, head, (ws: WebSocket) => muxWs.emit('connection', ws, req))
      return
    }
    socket.destroy()
  })

  httpServer.on('close', () => {
    listening = false
  })
  httpServer.listen(port, '127.0.0.1', () => {
    listening = true
    logger.info('[movie-gateway] Leg B/C gateway on http://127.0.0.1:%d (exec /ws, mux /api/ws)', port)
  })

  const info: MovieGatewayInfo = {
    port,
    url: `http://127.0.0.1:${port}`,
    execWsUrl: `ws://127.0.0.1:${port}/ws`,
    muxWsUrl: `ws://127.0.0.1:${port}/api/ws`,
  }

  return {
    isListening(): boolean {
      return listening
    },
    info(): MovieGatewayInfo {
      return info
    },
    async stop(): Promise<void> {
      unsubscribeControllerMessages?.()
      unsubscribeSlashMessages?.()
      unsubscribeRoomJoined?.()
      // Drop any pre-join mirrored slash replies + the dedupe set so a host
      // reload never leaks them into the next process life.
      mirrorQueue.clear()
      executedCmdIds.clear()
      // Phase-9: clear the ONE proactive sweeper and drop the controller state so
      // a host reload never leaks a timer or a stale room mapping (R1).
      if (sweepTimer !== undefined) {
        clearInterval(sweepTimer)
        sweepTimer = undefined
      }
      activeRooms.clear()
      controllerRuns.clear()
      agent?.dispose()
      planExecutor?.dispose()
      for (const client of execWs.clients) client.terminate()
      for (const client of muxWs.clients) client.terminate()
      execClients.clear()
      await new Promise<void>(resolveClose => execWs.close(() => resolveClose()))
      await new Promise<void>(resolveClose => muxWs.close(() => resolveClose()))
      await new Promise<void>(resolveClose => {
        httpServer.close(() => resolveClose())
        httpServer.closeAllConnections()
      })
      listening = false
    },
  }
}
