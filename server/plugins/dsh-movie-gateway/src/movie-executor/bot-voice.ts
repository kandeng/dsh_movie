/**
 * The bot voice (Phase-10 step 1): prompt-driven conversation language.
 *
 * The UI chrome is localized by the client i18n catalogs; the DSH-bot's
 * CONVERSATION is localized here, without static per-language templates: every
 * canonical (English) line the controller wants to post is rewritten by ONE
 * short LLM turn carrying an explicit target-language directive. The room's
 * locale arrives over Leg C `room/locale.put` (the client's top-bar language
 * picker) and is persisted in the room session memory, so the bot answers in
 * the picker's language no matter which language the user types in.
 *
 * Two guarantees keep the chat alive when the model is unhappy:
 *  - fail-safe: any render failure/empty result posts the canonical line
 *    unchanged (never a silent stall, never a half-rendered string);
 *  - bounded cache: a rendered line is memoized per (locale, canonical) in a
 *    small insertion-ordered cache, so repeated heartbeats/menus/re-prompts
 *    cost nothing and the wording stays stable within one process.
 *
 * @module dsh-movie-gateway/movie-executor/bot-voice
 */

/**
 * Client `Locale` id (see `client/i18n` `supportedLocales`) → the English
 * language name used in the OUTPUT LANGUAGE directive. `zh-CN`/`zh-TW` are
 * deliberately distinct so the picker's Simplified/Traditional choice is
 * honoured exactly. Unknown ids simply yield no directive (English).
 */
export const BOT_LANGUAGE_NAME: Record<string, string> = {
  'zh-CN': 'Simplified Chinese',
  'zh-TW': 'Traditional Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  ru: 'Russian',
  vi: 'Vietnamese',
  th: 'Thai',
  hi: 'Hindi',
  id: 'Indonesian',
  ms: 'Malay',
  fil: 'Filipino',
  bn: 'Bengali',
  ur: 'Urdu',
  ta: 'Tamil',
  te: 'Telugu',
  mr: 'Marathi',
  pa: 'Punjabi',
  ar: 'Arabic',
  fa: 'Persian',
  tr: 'Turkish',
  es: 'Spanish',
  pt: 'Brazilian Portuguese',
  fr: 'French',
  de: 'German',
  it: 'Italian',
}

/**
 * The English language name for one client locale id.
 * @param locale - the locale id published by the client picker.
 * @returns the directive name, or `undefined` when the id is unknown.
 */
export function botLanguageName(locale: string): string | undefined {
  return BOT_LANGUAGE_NAME[locale]
}

/**
 * The one-turn renderer the voice drives (real impl: `LlmTextAgent.renderVoice`).
 * It receives the ALREADY-resolved English language name so this module owns
 * the locale vocabulary and the LLM seam owns only the turn.
 */
export type BotVoiceRenderer = (languageName: string, canonical: string) => Promise<string>

/** The room-facing render seam the conversation controller consumes. */
export interface BotVoice {
  /**
   * Render one canonical bot line into the room's locale. Returns the
   * canonical line unchanged when the locale is English/unknown or the
   * renderer fails, so posting never stalls on the model.
   */
  render(locale: string, canonical: string): Promise<string>
}

/** Cache ceiling: rendered lines are short, this bounds the map comfortably. */
const CACHE_MAX = 256

/**
 * Build the bot voice over one injected renderer turn.
 * @param renderer - the one-turn LLM seam (throws on model failure).
 * @returns the caching, fail-safe voice.
 */
export function createBotVoice(renderer: BotVoiceRenderer): BotVoice {
  const cache = new Map<string, string>()
  return {
    async render(locale: string, canonical: string): Promise<string> {
      if (canonical === '') return canonical
      const languageName = botLanguageName(locale)
      // English (or an unknown id) needs no render: the canonical line IS English.
      if (languageName === undefined || languageName === 'English') return canonical
      const key = `${locale}\u0000${canonical}`
      const hit = cache.get(key)
      if (hit !== undefined) {
        // Refresh insertion order so frequently-posted lines survive eviction.
        cache.delete(key)
        cache.set(key, hit)
        return hit
      }
      let rendered: string
      try {
        rendered = (await renderer(languageName, canonical)).trim()
      } catch {
        return canonical
      }
      if (rendered === '') return canonical
      if (cache.size >= CACHE_MAX) {
        const oldest = cache.keys().next()
        if (oldest.done !== true) cache.delete(oldest.value)
      }
      cache.set(key, rendered)
      return rendered
    },
  }
}
