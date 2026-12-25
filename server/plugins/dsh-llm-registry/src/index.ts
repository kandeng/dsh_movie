/**
 * `dsh-llm-registry`: the conversational-LLM route + default agent model, derived
 * at boot from `server/provider-registry.json` (settings) and `server/.env`
 * (credentials) — the ONLY source of AI provider/model defaults for this host.
 *
 * Why this exists: the pi-ai provider route (`baseURL` / `api` / model catalog) and
 * the default agent model were previously HARDCODED in the deep, hidden
 * `server/.dsh/cordis.patch.yml` (the `llm-pi-ai` `providers:` block and the
 * `agent-default-model` `config:`). That duplicated the registry, could drift from
 * it, and put a secret-adjacent deployment host inside cordis YAML. This plugin
 * removes both hardcoded blocks: it reads the registry's `text` binding through the
 * shared {@link resolveTextRoute} resolver, mounts the generic pi-ai adapter for
 * that single route, and provides `agentDefaultModel` from the registry's preferred
 * model head. `cordis.patch.yml` now carries ZERO LLM data — it only disables the
 * two dormant bundle entries and inserts this plugin.
 *
 * Loaded for EVERY profile (movie + headless) via the home `cordis.patch.yml`, so
 * the LLM default is registry-driven identically whether the gateway or a headless
 * run creates the agent. The provider is NOT hardcoded here: `resolveTextRoute`
 * self-selects the active LLM provider brand-neutrally (`LLM_PROVIDER` ->
 * `defaults.text.provider` -> compiled), so pointing the host at Anthropic/OpenAI/
 * etc. is a pure registry + .env edit. The API key is never read here either: pi-ai
 * resolves the chosen `apiKeyEnv` reference (the neutral `LLM_API_KEY`, else the
 * `BAILIAN_API_KEY` fallback) through the cordis credentials seam / launch environment.
 *
 * The registry reader lives in the movie gateway's `movie-executor/provider-registry.ts`,
 * reused here by relative path: that module's only movie-specific import is
 * `import type` (erased at runtime), so at runtime it is a pure `node:fs`/`path`/`url`
 * reader with no coupling to movie code. Keeping ONE reader means ONE compiled
 * fallback and no drift between the media and text legs of the same file.
 *
 * @module dsh-llm-registry
 */

import type { Context } from '@deepseek-ai/cordis'
import { apply as applyPiAi, Config as PiAiConfig } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { AgentDefaultModelConfig } from '@deepseek-ai/dsh-agent-default-model'
import { resolveTextRoute } from '../../dsh-movie-gateway/src/movie-executor/provider-registry.ts'

/** Stable Loader identity. */
export const name = 'llm-registry'

/**
 * The pi-ai adapter registers into the `llm` service, so this plugin must resolve
 * `llm` before it runs (mirrors the bundle's own `llm-pi-ai` inject).
 */
export const inject = ['llm']

/**
 * Mount the registry-derived pi-ai route and provide the registry-derived default
 * agent model.
 * @param ctx - host context with the `llm` service (and, optionally, `credentials`).
 */
export function apply(ctx: Context): void {
  // Provider self-selected from the registry (brand-neutral): LLM_PROVIDER ->
  // `defaults.text.provider` -> compiled fallback. No provider name is hardcoded here.
  const route = resolveTextRoute(undefined, process.env)
  const defaultModel = route.defaultModel
  if (route.catalog.length === 0 || defaultModel === undefined) {
    ctx.logger.warn(
      'llm-registry: server/provider-registry.json supplies no text route/catalog, so the conversational LLM stays dormant. Fix the registry (the single source of AI defaults) — never hardcode an LLM setting back into cordis YAML.',
    )
    return
  }

  // The pi-ai serviceable model catalog, carrying the token metadata the registry
  // publishes so request budgeting matches the former hardcoded config exactly
  // (pi-ai's own defaults of 1e6 / 128e3 would otherwise silently change it).
  const models = route.catalog.map((model) => ({
    id: model.id,
    ...(model.name === undefined ? {} : { name: model.name }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
  }))

  const providers = {
    [route.route]: {
      // Omit an empty credential ref so pi-ai falls back to its own env discovery
      // rather than resolving the empty string and throwing MISSING_CREDENTIAL.
      ...(route.apiKeyEnv === '' ? {} : { apiKeyEnv: route.apiKeyEnv }),
      displayName: route.displayName,
      api: route.api,
      baseURL: route.baseURL,
      models,
    },
  }

  // Mount the generic pi-ai adapter for the single registry-derived route. Config()
  // wraps `providers` in the Volatiles apply() reads (config.providers.get()). The
  // bundle's own dormant `llm-pi-ai` entry MUST stay disabled in cordis.patch.yml —
  // a second registration of the configurable-provider directory would collide.
  applyPiAi(ctx, PiAiConfig({ providers }))

  // Own the default agent model from the registry's preferred head. The real
  // agent-default-model service is disabled in cordis.patch.yml (its provider/model
  // were the other hardcoded block). saveSelection is a deliberate no-op — identical
  // to the real service in a server profile, where no configEditor exists to persist
  // to — so the default stays config-driven from provider-registry.json alone.
  const service = {
    currentSelection: (): ModelSelection => ({ provider: route.route, model: defaultModel }),
    saveSelection: async (_next: ModelSelection): Promise<void> => {},
  }
  ctx.provide('agentDefaultModel', service as unknown as AgentDefaultModelConfig)

  ctx.logger.info(
    `llm-registry: mounted pi-ai route "${route.route}" → ${route.baseURL} (${route.catalog.length} models); default agent model ${route.route}/${defaultModel}`,
  )
}
