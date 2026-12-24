/**
 * Static bot localization (Phase-10 step 3): deterministic per-locale catalogs.
 *
 * Every STATIC line the bot posts (AI status, template menu/slot questions,
 * checkpoint reviews, plan/gate notices, /drama + /policy usage) is keyed by its
 * canonical ENGLISH source text and looked up in a per-locale JSON catalog under
 * `bot-locales/`. English is the identity catalog: `t()` formats the key itself,
 * so an `en` (or unknown) room keeps the exact historical strings. A missing key
 * in a non-English catalog also falls back to the English key, so a partially
 * translated catalog degrades gracefully instead of posting `undefined`.
 *
 * This REPLACES the Phase-10 step 1 LLM rewrite path (`bot-voice.ts`): static
 * templates must be deterministic, cheap and available before the model warms up
 * (the AI-status line is exactly the message posted WHEN the model is down).
 * Free-form LLM replies stay localized by the step-1 classifier OUTPUT LANGUAGE
 * directive (`llm-text.ts`), which keeps using {@link BOT_LANGUAGE_NAME} here.
 *
 * Substitution: positional `{0}`, `{1}`, ... placeholders are filled from the
 * variadic arguments; named `{label}`-style placeholders survive `t()` so
 * template narrations can be localized BEFORE `template.ts fill()` runs.
 *
 * @module dsh-movie-gateway/movie-executor/bot-i18n
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Client `Locale` id (see `client/i18n` `supportedLocales`) → the English
 * language name used in the classifier OUTPUT LANGUAGE directive. `zh-CN`/
 * `zh-TW` are deliberately distinct so the picker's Simplified/Traditional
 * choice is honoured exactly. Unknown ids yield no directive (English).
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
  he: 'Hebrew',
}

/**
 * The English language name for one client locale id.
 * @param locale - the locale id published by the client picker.
 * @returns the directive name, or `undefined` when the id is unknown.
 */
export function botLanguageName(locale: string): string | undefined {
  return BOT_LANGUAGE_NAME[locale]
}

/** One locale catalog: canonical English source text → localized text. */
export type BotCatalog = Record<string, string>

/** The locales with a bundled catalog file (`en` is the implicit identity). */
const CATALOG_LOCALES = [
  'zh-CN', 'zh-TW', 'ja', 'ko', 'id', 'ms', 'vi', 'th', 'hi',
  'ar', 'ru', 'tr', 'de', 'it', 'fr', 'es', 'pt', 'he',
  'fil', 'fa', 'ur', 'bn', 'ta', 'te', 'mr', 'pa',
] as const

const catalogs = new Map<string, BotCatalog>()

/** Load (and cache) one locale's catalog; a missing/broken file means English. */
function catalogFor(locale: string): BotCatalog | undefined {
  if (!(CATALOG_LOCALES as readonly string[]).includes(locale)) return undefined
  const hit = catalogs.get(locale)
  if (hit !== undefined) return hit
  let parsed: BotCatalog
  try {
    const raw = readFileSync(fileURLToPath(new URL(`./bot-locales/${locale}.json`, import.meta.url)), 'utf8')
    parsed = JSON.parse(raw) as BotCatalog
  } catch {
    return undefined
  }
  catalogs.set(locale, parsed)
  return parsed
}

/** Fill the positional `{0}`-style placeholders of one pattern. */
function format(pattern: string, args: readonly unknown[]): string {
  if (args.length === 0) return pattern
  return pattern.replace(/\{(\d+)\}/g, (match, index: string): string => {
    const value = args[Number(index)]
    return value === undefined ? match : String(value)
  })
}

/**
 * Translate one canonical English bot line into a room's locale.
 *
 * `en`/unknown locales format the key itself (identity). A known locale looks
 * its catalog up by the English source text; a missing entry falls back to the
 * English key. Named `{word}` placeholders are left untouched for a later
 * `fill()` pass (template narrations).
 * @param locale - the room's bot locale (client `Locale` id); absent = English.
 * @param key - the canonical English source text.
 * @param args - values for the key's positional `{0}`, `{1}`, ... placeholders.
 * @returns the localized (or fallback English) line.
 */
export function t(locale: string | undefined, key: string, ...args: unknown[]): string {
  if (locale === undefined || locale === '' || locale === 'en') return format(key, args)
  const pattern = catalogFor(locale)?.[key]
  return format(pattern === undefined || pattern === '' ? key : pattern, args)
}
