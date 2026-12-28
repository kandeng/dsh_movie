/**
 * `dsh-movie-gateway`: the Phase-2 Leg B/C browser gateway, exposed as the
 * Cordis service `ctx.movieGateway`.
 *
 * It generalizes the Phase-1 `/auth` listener into one loopback HTTP + WS server
 * (see `gateway-server.ts`): Leg C is a `POST /api/<ns>/<method>` JSON-RPC
 * dispatcher (auth/registry/assets in M1), and Leg B is a ComfyUI-subset surface
 * (`/object_info`, `/system_stats`, `/prompt`, `/queue`, `/history`) plus the
 * `/ws` execution-lifecycle socket. The gateway owns no identity logic — it maps
 * a caller's Matrix access token to a principal through the injected
 * `ctx.matrixIdentity`, so a single trust anchor covers both legs, and gates the
 * host-only `assets/list` op on `matrixIdentity.roomRole`.
 *
 * The server runs as a reversible effect: a host reload tears the socket down
 * and releases the port. The identity plugin's own `8787` `/auth` listener stays
 * intact, so the Phase-1 verification scripts remain green.
 *
 * @module dsh-movie-gateway
 */

import type { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import z from '@deepseek-ai/schemastery'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startGatewayServer, type GatewayHandle, type MatrixBotStateSnapshot } from './gateway-server.ts'
import type { RoomPoster } from './movie-executor/room-notifier.ts'
import { CanvasScriptAgent } from './canvas-agent.ts'
import { MovieDirector } from './movie-team/director.ts'
import { cannedMediaProvider, createRoutingMediaProvider } from './movie-executor/media-provider.ts'
import { LlmTextAgent } from './movie-executor/llm-text.ts'
import { createWorkspaceMemory } from './movie-executor/workspace-memory.ts'
import { t } from './movie-executor/bot-i18n.ts'
import { createVideoProvider, videoConfigFromEnv } from './movie-executor/video-provider.ts'
import { comfyConfigFromEnv, createComfyProvider } from './movie-executor/comfy-provider.ts'
import { createAudioRoutingProvider, createTtsProvider, synthesizeAudition, ttsConfigFromEnv } from './movie-executor/tts-provider.ts'
import { createBailianImageProvider, imageConfigFromEnv } from './movie-executor/bailian-image-provider.ts'
import { probeImageLiveness, probeTtsLiveness, probeVideoLiveness, type MediaLivenessVerdict } from './movie-executor/media-liveness.ts'
import { loadComfyTemplates } from './movie-executor/comfy-templates.ts'
import { backendForModel, inventoryServesModel, type BackendFamily, type ResolveOptions, type RoutableModality } from './movie-executor/model-routing.ts'
import { preferredModelFor, preferredProviderFor } from './movie-executor/model-defaults.ts'
import type { ModelAvailability } from './movie-executor/model-catalog.ts'
import type { MovieGateway, MovieGatewayInfo } from './types.ts'
import type { MatrixUserId, PromptGraph } from '@dsh-movie/protocol'
// Pulls the optional `ctx.matrixChat` service-key merge used for the D15 room
// notice + D8 artifact echo (type-only; the poster is fetched with `ctx.get`).
import type {} from 'dsh-matrix-chat/types'
// Pulls the optional `ctx.movieMarket` service-key merge used for the Phase-7
// `plugins/*` namespace + D7 skill import (type-only; fetched with `ctx.get`).
import type {} from 'dsh-movie-market/types'

export type { MovieGateway, MovieGatewayInfo } from './types.ts'

/**
 * ACT: the generator classes the routing media provider can send to the ComfyUI
 * backend, mapped to their modality. Whether a generator node actually rides
 * ComfyUI now depends on its configured model pin (Supply-driven routing), not
 * on its class alone — a `wan3.0-video`-pinned VideoGenerator resolves to
 * Bailian and must NOT trip the ComfyUI health gate / 503.
 */
const MODALITY_OF_GENERATOR: Readonly<Record<string, RoutableModality>> = {
  ImageGenerator: 'image',
  VideoGenerator: 'video',
  AudioGenerator: 'audio',
}

/** A generator node's configured `model` pin (a literal widget value), if any. */
function modelPinOf(inputs: Record<string, unknown>): string | undefined {
  const pin = inputs['model']
  return typeof pin === 'string' && pin.trim() !== '' ? pin : undefined
}

/**
 * True when any generator node of the submitted graph resolves to the ComfyUI
 * backend for its configured model pin. A graph whose generators all route to
 * Bailian — or a pure text/control workflow — is backed solely by the Bailian
 * seam and must NOT 503 just because the GPU engine is offline.
 * @param graph - the submitted prompt graph.
 * @param resolve - the Supply-driven model-pin → backend-family resolver.
 */
function graphNeedsComfyBackend(
  graph: PromptGraph,
  resolve: (pin: string | undefined, modality: RoutableModality) => BackendFamily | undefined,
): boolean {
  return Object.values(graph).some((node) => {
    const modality = MODALITY_OF_GENERATOR[node.class_type]
    if (modality === undefined) return false
    return resolve(modelPinOf(node.inputs), modality) === 'comfy'
  })
}

/**
 * Resolve the Bailian API key so the real-LLM gate matches the rest of the
 * runtime. The credentials seam (and `llm-pi-ai`'s `apiKeyEnv: BAILIAN_API_KEY`)
 * sources the key from `server/.env`, but DSH does NOT inject that file into
 * `process.env`, so a host launched without the variable exported would read an
 * empty key and silently disable the text seam and the D15 text availability.
 * Prefer the live environment, then fall back to parsing `server/.env`.
 *
 * @param serverRoot - absolute path of the `server/` directory.
 * @returns the trimmed key, or `''` when none is configured (key-free degrade).
 */
function resolveBailianKey(serverRoot: string): string {
  return readEnvVar(serverRoot, 'BAILIAN_API_KEY')
}

/**
 * Resolve the deployment-wide Bailian base URL with the same live-env-then-
 * `server/.env` precedence as the key. Token-plan endpoints issue keys that are
 * INVALID on the public dashscope host, so a `.env`-only BAILIAN_BASE_URL must
 * reach the video/TTS legs or they dial the wrong host and get 401s.
 *
 * @param serverRoot - absolute path of the `server/` directory.
 * @returns the trimmed base URL, or `''` when none is configured.
 */
function resolveBailianBaseUrl(serverRoot: string): string {
  return readEnvVar(serverRoot, 'BAILIAN_BASE_URL')
}

/**
 * Master switch for the conversational AI voice, OFF by default.
 *
 * ONE switch arms the single per-room `MovieAgent` hierarchical state machine
 * (IDLE -> THINKING -> TALKING -> EXECUTING over one durable belief card). It
 * replaced the former three-rung precedence ladder (clarify > conversation
 * controller > director), the D7 intent-miner, and the slice-1 /drama command,
 * so there is now exactly ONE conversational voice and this switch simply
 * decides whether the room has an AI voice at all. When ON (and the text seam is
 * present) the agent OWNS the room reply (the matrix-chat generic auto-reply
 * must be off to avoid a double voice) and drives the graph from free-form
 * chatter. When OFF there is no conversational voice; the Studio Run button
 * remains available.
 *
 * The name deliberately avoids the `DSH_` prefix: dsh-app-boot treats `DSH_*`
 * as bootstrap-only and THROWS when a discovered `.env` declares one (that is
 * why every `DSH_COMFY_*` launch var lives in `server/comfy.env` instead). A
 * `DSH_`-prefixed switch documented as a `server/.env` entry would therefore
 * stop the gateway from booting at all.
 *
 * @param serverRoot - absolute path to the `server/` directory.
 * @returns true only when the switch is explicitly enabled.
 */
export function aiVoiceEnabled(serverRoot: string): boolean {
  const raw = readEnvVar(serverRoot, 'MOVIE_AI_VOICE').toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** Read one config var: live environment wins, then `server/.env`. */
function readEnvVar(serverRoot: string, name: string): string {
  const fromEnv = (process.env[name] ?? '').trim()
  if (fromEnv !== '') return fromEnv
  const pattern = new RegExp(`^${name}=(.*)$`)
  try {
    for (const line of readFileSync(resolve(serverRoot, '.env'), 'utf8').split('\n')) {
      const match = pattern.exec(line.trim())
      if (match !== null) return (match[1] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2')
    }
  } catch {
    // No readable server/.env: stay unconfigured (canned seams, default host).
  }
  return ''
}

/** Stable Loader identity. */
export const name = 'movie-gateway'

/**
 * The gateway resolves callers through the identity provider, drives canvas
 * op-script generation through the DSH agent runtime (Phase-3 P3-M3), and (in
 * P3-M4) orchestrates the director/step pipeline through the in-process
 * subagent runtime and the background-job registry.
 *
 * NOTE (P3-M4 Task 0 finding): `ctx.subagents` and `ctx.jobs` ship in the
 * `@deepseek-ai/dsh-base` bundle, so they resolve here. The shared task-DAG
 * board (`ctx.agentTeams`) does NOT: in `0.2.2-rc.1` it lives in the experimental
 * `@deepseek-ai/dsh-experimental-agent-team-profile` bundle, which also disables
 * the standard subagent tools and injects experimental team tools/UI globally.
 * We deliberately keep the host composition stable and run the director on
 * `subagents` + `jobs`, holding the step DAG in gateway-owned state instead.
 */
export const inject = ['matrixIdentity', 'agents', 'agentDefaultModel', 'sessions', 'subagents', 'jobs']

/** Plugin configuration: the loopback port to bind. */
export interface Config {
  /** Loopback port for the Leg B/C gateway; `0` disables it. */
  port: number
  /**
   * Directory holding the pinned ComfyUI frontend build served at `/comfy/`.
   * Empty (default) resolves to `<server>/static/comfy` when that directory
   * exists (populated by `scripts/fetch-comfy-frontend.ts`).
   */
  comfyStaticDir: string
  /**
   * Directory holding the file-backed per-room workspaces (P3-M5): committed
   * graph history + the host's uncommitted draft. Empty (default) resolves to
   * `<server>/.dsh/workspaces`.
   */
  workspaceRoot: string
}

/** Schemastery validation + defaults for {@link Config}. */
export const Config: z<Config> = z.object({
  port: z.number().min(0).default(8788),
  comfyStaticDir: z.string().default(''),
  workspaceRoot: z.string().default(''),
})

/** Build the gateway's loopback coordinates for a port. */
function coordinatesFor(port: number): MovieGatewayInfo {
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    execWsUrl: `ws://127.0.0.1:${port}/ws`,
    muxWsUrl: `ws://127.0.0.1:${port}/api/ws`,
  }
}

/**
 * Activate the gateway: provide `ctx.movieGateway` and, when a port is set, run
 * the HTTP/WS server as a reversible effect.
 * @param ctx - host context with the `matrixIdentity` service.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  let handle: GatewayHandle | null = null
  const fallback = coordinatesFor(config.port)

  const service: MovieGateway = {
    isListening(): boolean {
      return handle?.isListening() ?? false
    },
    info(): MovieGatewayInfo {
      return handle?.info() ?? fallback
    },
  }

  ctx.provide('movieGateway', service)

  if (config.port > 0) {
    // Resolve the ComfyUI frontend build dir and our bridge extension relative to
    // this plugin file (CWD-independent): `<server>/static/comfy` and the
    // `comfy-bridge/bridge-extension.js` we ship alongside the plugin source.
    const pluginDir = dirname(fileURLToPath(import.meta.url))
    const serverRoot = resolve(pluginDir, '..', '..', '..')
    const defaultStatic = resolve(serverRoot, 'static', 'comfy')
    const configuredStatic = config.comfyStaticDir !== ''
      ? resolve(config.comfyStaticDir)
      : defaultStatic
    const staticDir = existsSync(configuredStatic) ? configuredStatic : undefined
    const bridgeExtensionFile = resolve(pluginDir, 'comfy-bridge', 'bridge-extension.js')
    // The file-backed per-room workspace root (P3-M5). Mirrors the ComfyUI
    // static-dir resolution: an explicit config wins, else `<server>/.dsh/workspaces`.
    const defaultWorkspaceRoot = resolve(serverRoot, '.dsh', 'workspaces')
    const workspaceRoot = config.workspaceRoot !== '' ? resolve(config.workspaceRoot) : defaultWorkspaceRoot
    if (staticDir === undefined) {
      ctx.logger.warn('[movie-gateway] ComfyUI frontend build not found at %s; /comfy/ will 503 (run scripts/fetch-comfy-frontend.ts)', configuredStatic)
    }
    // The real-LLM canvas op-script generator (P3-M3). It mirrors the matrix-chat
    // agent wiring: per-room sessions, optional subagent settlement, and the
    // host CWD as the agent working directory.
    const canvasAgent = new CanvasScriptAgent({
      agents: ctx.agents,
      agentDefaultModel: ctx.agentDefaultModel,
      sessions: ctx.sessions,
      ...ctx.get('subagents') === undefined ? {} : { subagents: ctx.get('subagents') },
      cwd: process.cwd(),
      logger: ctx.logger,
    })
    // The six-step movie pipeline director (P3-M4). It runs the two text steps
    // as real spawned subagents (Bailian) and the media steps through the canned
    // provider seam, holding the step DAG in gateway-owned pipeline state.
    const director = new MovieDirector({
      agents: ctx.agents,
      agentDefaultModel: ctx.agentDefaultModel,
      sessions: ctx.sessions,
      ...ctx.get('subagents') === undefined ? {} : { subagents: ctx.get('subagents') },
      cwd: process.cwd(),
      logger: ctx.logger,
      mediaProvider: cannedMediaProvider,
    })
    // P5-M2: the real modality adapters + the D15 availability gate.
    //  - text  -> a shared Bailian LLM turn (LlmTextAgent), gated on subagents.
    //  - video -> the Bailian "Happyhorse" DashScope seam, gated on env config.
    //  - image/audio -> the ComfyUI GPU backend (Phase 8); without it the gate
    //    fails the node and `customer_service` posts the "no such model" notice.
    const subagents = ctx.get('subagents')
    const bailianKey = resolveBailianKey(serverRoot)
    const bailianBase = resolveBailianBaseUrl(serverRoot)
    // One credentials envelope for every Bailian leg (video/TTS/LLM): the live
    // environment plus the `.env`-only key AND base url (token-plan keys are
    // host-specific, so the base url is as credential-critical as the key).
    const bailianEnv: NodeJS.ProcessEnv = {
      ...process.env,
      BAILIAN_API_KEY: bailianKey,
      ...(bailianBase === '' ? {} : { BAILIAN_BASE_URL: bailianBase }),
    }
    // Conversational AI voice master switch: arms the unified per-room MovieAgent
    // hierarchical state machine (the ONE conversational surface). OFF by default.
    // The memory store is cheap to build, so it is constructed unconditionally and
    // only injected when the voice is fully armed below.
    const aiVoiceSwitch = aiVoiceEnabled(serverRoot)
    const memory = createWorkspaceMemory(workspaceRoot)
    // The real text seam activates only with BOTH the subagent runtime and
    // a Bailian key; without either the adapters fall back to their honest canned
    // text (mirroring the director's key-free degrade), so the key-free verifier
    // stays deterministic and D15 text availability reflects reality.
    const llmText = subagents === undefined || bailianKey === ''
      ? undefined
      : new LlmTextAgent({
        agents: ctx.agents,
        agentDefaultModel: ctx.agentDefaultModel,
        sessions: ctx.sessions,
        subagents,
        // Phase-2 vision: the store linked image bytes are admitted into. Reuse
        // a host-mounted one when present; otherwise mount a local
        // content-addressed store on THIS context — the provider adapters
        // resolve image refs through the same context at request time.
        attachments: ctx.get('attachments') ?? new LocalAttachmentStore(ctx, {}),
        cwd: process.cwd(),
        logger: ctx.logger,
      })
    // The director owns the room reply, so it needs BOTH the switch on and the
    // real text seam (subagents + Bailian key) present to route turns; state the
    // arm decision once at boot on stdout for operability.
    console.log(
      '[movie-gateway] AI voice %s (switch=%s, router=%s)',
      !aiVoiceSwitch || llmText === undefined ? 'OFF' : 'armed',
      aiVoiceSwitch ? 'on' : 'off',
      llmText === undefined ? 'missing' : 'present',
    )
    if (aiVoiceSwitch && llmText !== undefined) {
      ctx.logger.warn('[movie-gateway] the AI voice OWNS the room reply; ensure matrix-chat agentEnabled=false to avoid a double voice')
    }
    const videoConfigRaw = videoConfigFromEnv(bailianEnv)
    // Refine the pin-less default: the leg resolver already falls back to the
    // registry head (`preferredModelFor`) when VIDEO_MODEL is unset, so the
    // .env pin is an OPTIONAL override. Here we only upgrade a plain registry
    // head to the first catalog id the connected Supply inventory serves, so a
    // pin-less VideoGenerator never hard-fails with "no video model" and never
    // requests an id the account lacks.
    const refineDefault = (modality: 'video' | 'image' | 'audio', model: string): string =>
      model === preferredModelFor(modality) ? preferredModelFor(modality, inventoryServesModel) : model
    const videoConfig = videoConfigRaw === undefined
      ? videoConfigRaw
      : { ...videoConfigRaw, model: refineDefault('video', videoConfigRaw.model) }
    // Server-side `mxc://` media resolver (the reference-image / first-frame
    // seam). The Studio client submits a canvas upload / chat pick — and the
    // dataflow hands a storyboard frame downstream — as a Matrix `mxc://`
    // content URI (a browser `blob:` URL is unreachable from any generation
    // leg), so the Bailian image AND video legs download it here through the
    // matrix-chat bot's authenticated media endpoint and inline it as a base64
    // data URI the DashScope cloud can actually read. Late-bound per call
    // (matrix-chat may activate after us); absent -> mxc refs are rejected and
    // the leg degrades honestly.
    const mxcDownloader = (mxcUri: string): Promise<{ bytes: Uint8Array; mime: string } | undefined> =>
      ctx.get('matrixChat')?.downloadMedia(mxcUri) ?? Promise.resolve(undefined)
    // The Bailian video leg resolves a room-local first frame server-side
    // (mxc:// -> base64 data URI), so image-to-video rides the registry default
    // `wan3.0-video` instead of being diverted to ComfyUI; it needs the same mxc
    // seam the image leg uses (hence created AFTER mxcDownloader).
    const videoProvider = videoConfig === undefined ? undefined : createVideoProvider(videoConfig, ctx.logger, mxcDownloader)
    // Phase 8 (D2/D13): the local-first ComfyUI backend, config-gated on
    // DSH_COMFY_BASE_URL (loopback by default). Without it, image stays unbacked
    // and video keeps the Happyhorse-only behavior — a settings/env change, not
    // a code change. Templates are server-held (D10); the DSH process stays
    // model-code-free.
    const comfyConfig = comfyConfigFromEnv()
    const comfyTemplates = loadComfyTemplates()
    const comfyProvider = comfyConfig === undefined
      ? undefined
      : createComfyProvider(comfyConfig, ctx.logger, comfyTemplates, mxcDownloader)
    // Bailian TTS backend for the Audio Generator: the Studio editor's pinned
    // model (e.g. `qwen-audio-3.0-tts-plus`) is authoritative — a `tts` pin
    // routes here, anything else keeps the ComfyUI Stable Audio SFX backend.
    const ttsConfig = ttsConfigFromEnv(bailianEnv)
    const ttsProvider = ttsConfig === undefined ? undefined : createTtsProvider(ttsConfig, ctx.logger)
    const audioProvider = createAudioRoutingProvider({ tts: ttsProvider, comfy: comfyProvider })
    // Bailian image backend (DashScope multimodal generation): the mirror of
    // the Happyhorse video leg — the Studio editor's pinned model (e.g.
    // `qwen-image-3.0-pro`) is authoritative, so a `bailian-image` pin rides
    // THIS leg while checkpoint-filename pins keep the ComfyUI image leg.
    const bailianImageConfigRaw = imageConfigFromEnv(bailianEnv)
    // Refine the pin-less default (mirror of the video leg): the resolver
    // already falls back to the registry head; here we only upgrade it to the
    // first id the connected Supply inventory serves.
    const bailianImageConfig = bailianImageConfigRaw === undefined
      ? bailianImageConfigRaw
      : { ...bailianImageConfigRaw, model: refineDefault('image', bailianImageConfigRaw.model) }
    const bailianImageProvider = bailianImageConfig === undefined ? undefined : createBailianImageProvider(bailianImageConfig, ctx.logger, mxcDownloader)
    // Supply-driven model-pin → backend-family resolver. The primary source of
    // truth is the client-published Supply inventory (the connected providers'
    // model cards); the fallback keeps a DashScope-style pin on Bailian and a
    // bundled ComfyUI weight on ComfyUI. Nothing here hardcodes a model id, so
    // the node editor's configured model alone decides the backend.
    const resolveOpts: ResolveOptions = {
      templates: comfyTemplates,
      bailianVideo: videoProvider !== undefined,
      bailianTts: ttsProvider !== undefined,
      bailianImage: bailianImageProvider !== undefined,
      comfyConfigured: comfyProvider !== undefined,
    }
    // Deployment-wide default model per modality (the *_MODEL env overrides in
    // .env when set, else the provider-registry.json `models` heads, refined by
    // the connected Supply inventory above).
    // backendForModel treats an EMPTY pin as "ComfyUI first", which would send
    // pin-less generator nodes to the GPU engine even when a Bailian default is
    // configured; substituting the default pin here makes the configured default
    // actually select its Bailian leg (and keeps the pre-run ComfyUI health gate
    // from blocking graphs whose generators all ride Bailian).
    const DEFAULT_PIN_OF_MODALITY: Readonly<Record<RoutableModality, string | undefined>> = {
      image: bailianImageConfig?.model.trim() || undefined,
      video: videoConfig?.model.trim() || undefined,
      audio: ttsConfig?.defaultModel.trim() || undefined,
    }
    const resolveModel = (pin: string | undefined, modality: RoutableModality): BackendFamily | undefined =>
      backendForModel(pin?.trim() || DEFAULT_PIN_OF_MODALITY[modality], modality, { ...resolveOpts, preferredProvider: preferredProviderFor(modality) })
    // Route functional generators (D15 + P8 D2) by class AND by the node's
    // configured model pin: `image`/`video`/`audio` are the ComfyUI legs,
    // `bailianVideo`/`bailianTts` the Bailian legs a pin can select. `resolve`
    // decides per-node, so a `wan3.0-video` VideoGenerator rides Bailian even
    // while ComfyUI is configured. Without a resolver (verifiers) the historical
    // class-type precedence applies; everything else stays on the canned offline
    // fallback so the legacy six-step pipeline + verify bridges are unchanged.
    const routingMediaProvider = createRoutingMediaProvider({
      ...(comfyProvider === undefined ? {} : { image: comfyProvider }),
      ...(comfyProvider === undefined ? {} : { video: comfyProvider }),
      ...(audioProvider === undefined ? {} : { audio: audioProvider }),
      ...(videoProvider === undefined ? {} : { bailianVideo: videoProvider }),
      ...(ttsProvider === undefined ? {} : { bailianTts: ttsProvider }),
      ...(bailianImageProvider === undefined ? {} : { bailianImage: bailianImageProvider }),
      fallback: cannedMediaProvider,
      resolve: resolveModel,
    })
    // The D15 availability gate, now dynamic for the GPU modalities (P8-M5):
    // text needs a live LLM; image needs a configured ComfyUI whose last health
    // probe passed (fail-closed before the first probe) OR a configured Bailian
    // image leg (the pin then selects it); video needs a ready ComfyUI OR a
    // configured Happyhorse endpoint; audio needs a ready ComfyUI whose
    // inventory covers the Stable Audio template OR a configured Bailian TTS
    // key (the editor-pinned model then selects the speech backend).
    const availability: ModelAvailability = {
      for(modality) {
        if (modality === undefined) return 'available'
        if (modality === 'text') return llmText !== undefined ? 'available' : 'unavailable'
        if (modality === 'image') {
          const comfyReady = comfyProvider !== undefined && comfyProvider.readiness().image
          return comfyReady || bailianImageProvider !== undefined ? 'available' : 'unavailable'
        }
        if (modality === 'video') {
          const comfyReady = comfyProvider !== undefined && comfyProvider.readiness().video
          return comfyReady || videoProvider !== undefined ? 'available' : 'unavailable'
        }
        if (modality === 'audio') {
          const comfyReady = comfyProvider !== undefined && comfyProvider.readiness().audio
          return comfyReady || ttsProvider !== undefined ? 'available' : 'unavailable'
        }
        return 'unavailable'
      },
    }
    // Fix A (self-healing probe): a generator modality whose ONLY backend is
    // ComfyUI can wedge on a stale fail-closed readiness snapshot — the
    // activation probe fails once, `graphNeedsComfyBackend` stays false for
    // Bailian-tagged pins, and the cached NOT_READY never refreshes even
    // though the backend is actually live. Which modalities have a Bailian
    // leg decides where the cached ComfyUI snapshot is still load-bearing.
    const BAILIAN_LEG_OF_MODALITY: Readonly<Record<RoutableModality, boolean>> = {
      image: bailianImageProvider !== undefined,
      video: videoProvider !== undefined,
      audio: ttsProvider !== undefined,
    }
    function graphTouchesUnreadyComfyOnlyModality(graph: PromptGraph): boolean {
      return Object.values(graph).some((node) => {
        const modality = MODALITY_OF_GENERATOR[node.class_type]
        if (modality === undefined || BAILIAN_LEG_OF_MODALITY[modality]) return false
        const readiness = comfyProvider?.readiness()
        return readiness !== undefined && readiness[modality] === false
      })
    }
    // Optional `customer_service` room poster (D15 notice + D8 echo + the
    // workspace video gadget). Cordis can activate movie-gateway BEFORE
    // matrix-chat provides ctx.matrixChat (the chat key is not in our inject
    // list), so a capture-at-apply `ctx.get` observed `undefined` once and
    // every room post silently degraded for the whole process life — the bot
    // posted exactly one message ever. Resolve the service PER CALL instead:
    // late-binding keeps the optional seam (no matrix-chat plugin -> every
    // method resolves false/undefined and the notifier degrades) while
    // surviving any activation order.
    const matrixChat: RoomPoster = {
      postText: (roomId, body, options) => ctx.get('matrixChat')?.postText(roomId, body, options === undefined ? undefined : { ...options, ...(options.mentions === undefined ? {} : { mentions: options.mentions as MatrixUserId[] }) }) ?? Promise.resolve(false),
      postMedia: (roomId, bytes, filename, mime) => ctx.get('matrixChat')?.postMedia(roomId, bytes, filename, mime) ?? Promise.resolve(undefined),
      postVideoRef: (roomId, ref) => ctx.get('matrixChat')?.postVideoRef(roomId, ref) ?? Promise.resolve(false),
    }
    // Optional plugins marketplace (Phase-7 D5/D7). Absent without the
    // dsh-movie-market plugin -> the `plugins/*` namespace answers
    // `unimplemented` and runs proceed skill-less.
    const movieMarket = ctx.get('movieMarket')
    /**
     * Slice-2 director AI-connection status — REACTIVE, no polling. The shared
     * text/router connection's state is tracked and reported INTO a room only
     * when a human message arrives there (or when a routing turn reveals the
     * provider is down). `routerState` starts 'warming' until the boot warm-up
     * resolves, then becomes 'ready' (warm) or 'down' (a real routing turn could
     * not reach Bailian). Each room hears the status once per state CHANGE
     * (`lastStatus`), so a burst of messages during one warm-up/outage yields a
     * single line, not spam. Backend legs (image/video/speech) are reported by
     * their REAL boot liveness probe (config presence alone no longer claims
     * "available"), and ComfyUI by its cached readiness probe.
     */
    type RouterState = 'warming' | 'ready' | 'down'
    const statusRooms = new Set<string>()
    const lastStatus = new Map<string, string>()
    let routerState: RouterState = 'warming'
    /** Per-media-leg liveness from the real boot probe, mirroring `routerState`. */
    type MediaLiveness = 'checking' | MediaLivenessVerdict
    const mediaLiveness: { image: MediaLiveness; video: MediaLiveness; speech: MediaLiveness } = { image: 'checking', video: 'checking', speech: 'checking' }
    /**
     * The catalog key for one media leg's status line: `off` when the leg is not
     * configured, else its live liveness (checking → warming up, down →
     * unreachable, ready → available). Replaces the old config-presence-only
     * reporting so an upstream quota/auth outage shows the leg as unreachable.
     */
    function mediaStatusKey(kind: 'image' | 'video' | 'speech', configured: boolean): string {
      if (!configured) return `${kind}: off`
      const state = mediaLiveness[kind]
      if (state === 'checking') return `${kind}: warming up`
      if (state === 'down') return `${kind}: unreachable`
      return `${kind}: available`
    }
    /**
     * One terse line reporting the router state + every generation backend,
     * localized into the room's bot locale (Phase-10 step 3 static catalogs).
     */
    function aiStatusLine(state: RouterState, locale: string): string {
      const router = t(locale, state === 'ready' ? 'text/router: ready'
        : state === 'warming' ? 'text/router: warming up'
          : 'text/router: unreachable')
      const parts: string[] = [router]
      parts.push(t(locale, mediaStatusKey('image', bailianImageProvider !== undefined)))
      parts.push(t(locale, mediaStatusKey('video', videoProvider !== undefined)))
      parts.push(t(locale, mediaStatusKey('speech', ttsProvider !== undefined)))
      if (comfyProvider === undefined) {
        parts.push(t(locale, 'ComfyUI: off'))
      } else {
        const readiness = comfyProvider.readiness()
        parts.push(t(locale, readiness.image || readiness.video || readiness.audio ? 'ComfyUI: online' : 'ComfyUI: starting'))
      }
      // Multi-line layout: the localized header sits alone on line 1 and every
      // backend gets its own line; the template's trailing period closes the
      // last line. The newlines ride INSIDE {0} so the existing localized
      // template (header + final period) is reused verbatim and NO new catalog
      // key is needed.
      return t(locale, 'AI status — {0}.', `\n${parts.join(',\n')}`)
    }
    /**
     * Post the status line to a room, deduped so one (state, locale) = one line
     * per room; a language-picker switch re-posts the line in the new language.
     */
    function postAiStatus(roomId: string, state: RouterState): void {
      const locale = memory.getState(roomId).locale ?? 'en'
      const stamp = `${state}\u0000${locale}`
      if (lastStatus.get(roomId) === stamp) return
      lastStatus.set(roomId, stamp)
      const chat = ctx.get('matrixChat')
      if (chat === undefined) return
      const tail = t(locale, state === 'ready'
        ? ' Tell me a story idea to begin.'
        : state === 'warming'
          ? ' I am still warming up the model connection, so I could not answer this message yet. I will respond as soon as it is ready.'
          : ' I cannot reach the AI provider right now, so I could not process this message. Please try again in a moment.')
      void chat.postText(roomId, `${aiStatusLine(state, locale)}\n${tail.trimStart()}`)
    }
    /**
     * `/status` command body: the SAME AI-status line the boot notice posts,
     * plus a live Matrix/Synapse transport line read from the matrix-chat
     * service handle. Built here because `routerState` and the backend
     * presence live in this closure; the posting glue is the `statusText`
     * hook handed to the gateway server.
     */
    function statusText(locale: string): string {
      const st = ctx.get('matrixChat')?.status()
      const matrix = st === undefined || !st.running
        ? t(locale, 'Matrix/Synapse: not connected.')
        : t(locale, 'Matrix/Synapse: connected (sync {0}, {1} rooms).', st.syncState ?? 'starting', String(st.joinedRooms))
      return `${aiStatusLine(routerState, locale)}\n${matrix}`
    }
    /**
     * React to an inbound room message. A room always hears its AI status the
     * first time it is alive; afterwards it stays quiet while healthy, but is
     * re-told whenever the router is degraded (warming/unreachable) so the user
     * knows why there is no normal reply. Deduped per state inside postAiStatus.
     */
    function onRoomMessageStatus(roomId: string): void {
      const firstAlive = !statusRooms.has(roomId)
      if (firstAlive) statusRooms.add(roomId)
      if (routerState === 'ready' && !firstAlive) return
      postAiStatus(roomId, routerState)
    }
    /**
     * Absorb the shared text/router cold start at boot, then set `routerState`:
     * 'ready' on success (and give already-alive rooms the ready line) or 'down'
     * if Bailian was unreachable at boot (the next message there reports it).
     * Best-effort and non-blocking.
     */
    async function warmUpRouter(llm: NonNullable<typeof llmText>): Promise<void> {
      const ok = await llm.warmUp()
      routerState = ok ? 'ready' : 'down'
      console.log('[movie-gateway] director router warm-up %s', ok ? 'complete' : 'FAILED (provider unreachable)')
      if (!ok) return
      for (const roomId of statusRooms) postAiStatus(roomId, 'ready')
    }
    /**
     * Give every CONFIGURED Bailian media leg a real authenticated liveness probe
     * at boot (image / video / speech), mirroring the text/router warm-up, so
     * `/status` and the boot notice report a leg as unreachable during an upstream
     * outage (e.g. exhausted token-plan quota) instead of claiming "available"
     * from config presence alone. The probes are zero-generation-cost (valid
     * model + invalid parameter). Best-effort and non-blocking.
     */
    async function warmUpMediaLiveness(): Promise<void> {
      const jobs: Array<Promise<void>> = []
      if (bailianImageProvider !== undefined && bailianImageConfig !== undefined && bailianImageConfig.model !== '') {
        jobs.push(probeImageLiveness(bailianImageConfig).then((v): void => { mediaLiveness.image = v }))
      }
      if (videoProvider !== undefined && videoConfig !== undefined && videoConfig.model !== '') {
        jobs.push(probeVideoLiveness(videoConfig).then((v): void => { mediaLiveness.video = v }))
      }
      if (ttsProvider !== undefined && ttsConfig !== undefined && ttsConfig.defaultModel !== '') {
        jobs.push(probeTtsLiveness({ baseUrl: ttsConfig.baseUrl, apiKey: ttsConfig.apiKey, model: ttsConfig.defaultModel }).then((v): void => { mediaLiveness.speech = v }))
      }
      if (jobs.length === 0) return
      await Promise.allSettled(jobs)
      console.log('[movie-gateway] media liveness at boot: image=%s video=%s speech=%s', mediaLiveness.image, mediaLiveness.video, mediaLiveness.speech)
    }
    ctx.effect(() => {
      // P8-M5: probe the ComfyUI backend once at activation so the availability
      // gate reflects reality from the first run (fail-closed until it passes).
      if (comfyProvider !== undefined) {
        void comfyProvider.probe(true).then((readiness): void => {
          ctx.logger.info('[movie-gateway] P8 comfy readiness at activation: image=%s video=%s audio=%s', readiness.image, readiness.video, readiness.audio)
        })
      }
      // The Leg B executor schedules prompts as `movie-exec` background jobs.
      // `ctx.jobs.start` refuses work unless an attached controller serves the
      // (here, unowned) job, so attach one for the gateway's lifetime and detach
      // it on teardown (P3-M4 Task 0 finding).
      const detachController = ctx.jobs === undefined ? undefined : ctx.jobs.attachController('movie-gateway')
      // Dispose handle for the per-room director status listener (armed only).
      let offStatus: (() => void) | undefined
      handle = startGatewayServer({
        port: config.port,
        identity: ctx.matrixIdentity,
        logger: ctx.logger,
        staticDir,
        bridgeExtensionFile: existsSync(bridgeExtensionFile) ? bridgeExtensionFile : undefined,
        canvasAgent,
        director,
        workspaceRoot,
        mediaProvider: routingMediaProvider,
        availability,
        ...(llmText === undefined ? {} : { stepText: (classType: string, inputs: Record<string, unknown>, roomId: string): Promise<string> => llmText.text(classType, inputs, roomId, roomId === '' ? undefined : memory.getState(roomId).locale) }),
        matrixChat,
        ...(movieMarket === undefined ? {} : { movieMarket }),
        // P8-M5/P8-M7: pre-run health gate. Uses the cheap cached probe (a
        // /system_stats liveness ping + long-lived /object_info coverage) rather
        // than forcing a full 2.4 MB re-probe on every submit; the provider
        // fails OPEN on a transient overlay hiccup within its grace window, so a
        // healthy-but-momentarily-unreachable backend no longer 503s each prompt.
        // The activation probe above (force=true) still seeds the coverage cache.
        // ACT: graph-aware — the gate only applies when the submitted graph
        // actually contains a ComfyUI-backed generator; a Bailian-only workflow
        // (TextInput/TextGenerator/…) runs with the GPU engine offline.
        // Fix A (self-healing probe): also re-probe when the graph touches a
        // modality whose cached readiness is false AND whose only backend is
        // ComfyUI (no Bailian leg), so a stale activation-time NOT_READY
        // snapshot heals at submit time instead of wedging every run.
        ...(comfyProvider === undefined ? {} : {
          beforeRun: async (graph: PromptGraph): Promise<void> => {
            const needsComfy = graphNeedsComfyBackend(graph, resolveModel)
            if (!needsComfy && !graphTouchesUnreadyComfyOnlyModality(graph)) return
            const readiness = await comfyProvider.probe(false)
            if (needsComfy && !readiness.image && !readiness.video) {
              throw new Error('ComfyUI backend is not ready (health probe failed closed)')
            }
          },
        }),
        onRoomMessage: (handler): (() => void) =>
          ctx.on('matrix/room-message', (message): void => { handler(message) }),
        // Slash control-plane seams: flush pre-join mirrored replies on the bot's
        // room join, decide post-now vs queue on membership, and read out-of-band
        // transport readiness for the `room/bot-state` pre-join banner. Resolved
        // PER CALL so a late matrix-chat activation is survived (same reason as
        // the `matrixChat` poster above).
        onRoomJoined: (handler): (() => void) =>
          ctx.on('matrix/room-joined', (payload): void => { handler(payload.roomId) }),
        isJoined: (roomId: string): boolean => ctx.get('matrixChat')?.isJoined(roomId) ?? false,
        botState: (): MatrixBotStateSnapshot | undefined => {
          const st = ctx.get('matrixChat')?.status()
          return st === undefined ? undefined : { running: st.running, syncState: st.syncState, joinedRooms: st.joinedRooms }
        },
        // Supply-page server administration (M4 admin gate): read config vars
        // through the same live-env-then-server/.env resolver the Bailian keys
        // use, and deliver "request new supplier" notices as bot DMs. The DM
        // bridge is resolved PER CALL (late-binding, same reason as the
        // `matrixChat` poster above) and degrades to `false` without matrix-chat.
        readEnv: (name: string): string => readEnvVar(serverRoot, name),
        supplyConfigDir: serverRoot,
        dmText: (userId: MatrixUserId, body: string): Promise<boolean> =>
          ctx.get('matrixChat')?.dmText?.(userId, body) ?? Promise.resolve(false),
        // Conversational AI voice gate: arm the unified per-room MovieAgent HSM
        // ONLY when the master switch is on AND the real router exists. With any
        // piece absent nothing is injected, so the gateway never registers a voice
        // listener (a voice never silently mutes the room).
        ...(aiVoiceSwitch && llmText !== undefined
          ? { movieAgent: true, memory, router: llmText }
          : {}),
        // `/status` body builder: always armed (read-only, model-free), even
        // when the AI voice ladder is off — the status line then simply reports
        // the router as warming/unreachable and the backend presence.
        statusText,
        // `/clear` also wipes THIS room's durable executor session history (the
        // text/router LLM context), so a room clear forgets the whole session —
        // conversation, canvas, per-room memory AND the room's LLM log. Sessions
        // are per-room, so other rooms are untouched. Armed only when the real
        // text seam exists; degrades to a no-op otherwise.
        ...(llmText === undefined ? {} : { resetExecutorSession: (roomId: string): Promise<number> => llmText.clearSessions(roomId) }),
        ...(ctx.jobs === undefined ? {} : { jobs: ctx.jobs }),
        // Audio Generator editor 试听: wire the audition seam only when a
        // Bailian TTS key is configured (ttsConfig present); otherwise the
        // route stays absent and answers 503 so the Studio button reports the
        // feature is unconfigured rather than silently failing.
        ...(ttsConfig === undefined ? {} : {
          audition: (params: Record<string, unknown>): Promise<{ bytes: Uint8Array; mime: string }> =>
            synthesizeAudition(ttsConfig, params, ctx.logger).then(({ bytes, mime }): { bytes: Uint8Array; mime: string } => ({ bytes, mime })),
        }),
      })
      ctx.logger.info('[movie-gateway] Leg B/C gateway active on port %d', config.port)
      // Slice-2 director: warm the shared text/router agent at boot, and report a
      // SHORT AI-connection status line into a room REACTIVELY — on its first alive
      // message, and whenever a message arrives while the router is still warming
      // or is unreachable (the gateway feeds reachability back through
      // reportRouterReachability). Event-driven, no polling and no boot broadcast,
      // so idle rooms stay quiet. Only when armed.
      if (aiVoiceSwitch && llmText !== undefined) {
        offStatus = ctx.on('matrix/room-message', (message): void => { onRoomMessageStatus(message.roomId) })
        void warmUpRouter(llmText).catch((error: unknown): void => {
          console.warn('[movie-gateway] director router warm-up failed: %s', String(error))
        })
      }
      // Media-leg liveness probes run regardless of the voice switch so `/status`
      // always reflects real backend reachability, not config presence.
      void warmUpMediaLiveness().catch((error: unknown): void => {
        console.warn('[movie-gateway] media liveness probe failed: %s', String(error))
      })
      return async () => {
        const current = handle
        handle = null
        if (current !== null) await current.stop()
        offStatus?.()
        detachController?.()
        llmText?.dispose()
        director.dispose()
        canvasAgent.dispose()
      }
    })
  } else {
    ctx.logger.warn('[movie-gateway] port is 0; gateway disabled')
  }
}
