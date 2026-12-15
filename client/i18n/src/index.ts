import { IntlMessageFormat } from "intl-messageformat";
import { escapeMessageText } from "./messageText.ts";
export { escapeMessageText } from "./messageText.ts";
import zhTw from "./locales/zhTw.json";
import zhCn from "./locales/zhCn.json";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import ru from "./locales/ru.json";
import vi from "./locales/vi.json";
import th from "./locales/th.json";
import ko from "./locales/ko.json";
import hi from "./locales/hi.json";
import id from "./locales/id.json";
import ms from "./locales/ms.json";
import fil from "./locales/fil.json";
import bn from "./locales/bn.json";
import ur from "./locales/ur.json";
import ta from "./locales/ta.json";
import te from "./locales/te.json";
import mr from "./locales/mr.json";
import pa from "./locales/pa.json";
import ar from "./locales/ar.json";
import fa from "./locales/fa.json";
import tr from "./locales/tr.json";
import es from "./locales/es.json";
import pt from "./locales/pt.json";
import fr from "./locales/fr.json";
import de from "./locales/de.json";
import it from "./locales/it.json";
import he from "./locales/he.json";

export type Locale = "zh-CN" | "zh-TW" | "en" | "ja" | "ru" | "vi" | "th" | "ko" | "hi"
  | "id" | "ms" | "fil" | "bn" | "ur" | "ta" | "te" | "mr" | "pa" | "ar" | "fa" | "tr"
  | "es" | "pt" | "fr" | "de" | "it" | "he";
export interface MessageDescriptor { id: string; values?: Record<string, unknown> }
export const supportedLocales: { code: Locale; name: string }[] = [
  { code: "en", name: "English" }, { code: "zh-CN", name: "简体中文" }, { code: "zh-TW", name: "繁體中文" },
  // Tier 1 slots 4-19 sorted by capital solar time, east to west. Solar time
  // is the capital longitude, so longitude is the single primary key and
  // political time zones never override geography (Jerusalem 35.2°E precedes
  // Ankara 32.9°E even though Turkey sits in the UTC+3 band).
  // Tokyo 139.7, Seoul 127.0, Jakarta 106.8, Hanoi 105.9, Kuala Lumpur 101.7,
  // Bangkok 100.5, New Delhi 77.2, Riyadh 46.7, Moscow 37.6, Jerusalem 35.2,
  // Ankara 32.9, Berlin 13.4, Rome 12.5, Paris 2.4, Madrid -3.7, Brasília -47.9.
  { code: "ja", name: "日本語" }, { code: "ko", name: "한국어" }, { code: "id", name: "Bahasa Indonesia" }, { code: "vi", name: "Tiếng Việt" },
  { code: "ms", name: "Bahasa Melayu" }, { code: "th", name: "ไทย" }, { code: "hi", name: "हिन्दी" },
  { code: "ar", name: "العربية" }, { code: "ru", name: "Русский" }, { code: "he", name: "עברית" }, { code: "tr", name: "Türkçe" },
  { code: "de", name: "Deutsch" }, { code: "it", name: "Italiano" }, { code: "fr", name: "Français" }, { code: "es", name: "Español" },
  { code: "pt", name: "Português" },
  // Tier 2, then Tier 3 (frozen). Supported but hidden from the picker.
  { code: "fil", name: "Filipino" }, { code: "fa", name: "فارسی" }, { code: "ur", name: "اردو" },
  { code: "bn", name: "বাংলা" }, { code: "ta", name: "தமிழ்" }, { code: "te", name: "తెలుగు" }, { code: "mr", name: "मराठी" }, { code: "pa", name: "ਪੰਜਾਬੀ" },
];
/**
 * The Tier-1 languages shown in the top-bar picker (19, in display order).
 * Tier 2/3 locales stay fully supported (catalogs, detection, saved settings)
 * but are not offered to new selections; see the i18n readme tier policy.
 */
export const tier1Locales: readonly Locale[] = [
  "en", "zh-CN", "zh-TW", "ja", "ko", "id", "vi", "ms", "th", "hi", "ar", "ru", "he", "tr", "de", "it", "fr", "es", "pt",
];
const catalogs: Record<string, Record<string, string>> = { "zh-CN": zhCn, "zh-TW": zhTw, en, ja, ru, vi, th, ko, hi, id, ms, fil, bn, ur, ta, te, mr, pa, ar, fa, tr, es, pt, fr, de, it, he };
/** The en catalog widened to an index signature: the JSON import infers a closed
 *  object-literal type, which cannot be probed with a runtime string key. */
const enCatalog: Record<string, string> = en;
let activeLocale: Locale = "zh-CN";
const listeners = new Set<(locale: Locale) => void>();
const formatters = new Map<string, IntlMessageFormat>();

export function normalizeLocale(value: unknown): Locale | undefined {
  if (typeof value !== "string") return;
  let language: Intl.Locale;
  let script: string | undefined;
  // ACT: maximize() 对结构合法但 CLDR 未知的语言标签（如哨兵值 "system"）抛
  // RangeError，必须与构造函数同处一个 try，否则存储的 "system" 会炸掉调用方 computed。
  try {
    language = new Intl.Locale(value.trim().replaceAll("_", "-"));
    script = language.maximize().script;
  }
  catch { return; }
  if (language.language === "zh") {
    if (script === "Hans") return "zh-CN";
    if (script === "Hant") return "zh-TW";
    return;
  }
  const base = language.language === "tl" ? "fil" : language.language === "in" ? "id" : language.language;
  const locale = supportedLocales.find(item => item.code === base)?.code;
  // ACT: 每种新增语言只提供一种文字体系；pa-Arab/pa-PK 等不能误用 Gurmukhi 译文。
  return locale && script === new Intl.Locale(locale).maximize().script ? locale : undefined;
}

export function detectLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    const locale = normalizeLocale(language);
    if (locale) return locale;
  }
  return "en";
}

export function isRtlLocale(locale: Locale): boolean { return ["ar", "fa", "ur", "he"].includes(locale); }

export function getLocale(): Locale { return activeLocale; }
export function setLocale(locale: Locale) {
  if (locale === activeLocale) return;
  activeLocale = locale;
  for (const listener of listeners) listener(locale);
}
export function subscribeLocale(listener: (locale: Locale) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function msg(strings: TemplateStringsArray, ...values: unknown[]): MessageDescriptor {
  if (!values.length) return { id: strings[0] };
  return {
    id: strings.map((part, index) => escapeMessageText(part) + (index < values.length ? `{${index}}` : "")).join(""),
    values: Object.fromEntries(values.map((value, index) => [index, value])),
  };
}

export function translate(message: string | MessageDescriptor, values?: Record<string, unknown>, language: Locale = activeLocale): string {
  const id = typeof message === "string" ? message : message.id;
  const parameters = values ?? (typeof message === "string" ? undefined : message.values);
  const catalog = Object.hasOwn(catalogs, language) ? catalogs[language] : undefined;
  const inCatalog = catalog && Object.hasOwn(catalog, id) && typeof catalog[id] === "string" ? catalog[id] : undefined;
  // English is the FALLBACK language: a key missing from the active locale
  // resolves to its en value, never to the raw (Chinese) key, so untranslated
  // strings read as English instead of leaking source keys (e.g. the model
  // chip's 默认模型 under a locale that has not translated it yet).
  const translated = inCatalog ?? (typeof enCatalog[id] === "string" ? enCatalog[id] : id);
  if (!parameters || !Object.keys(parameters).length) return translated;
  const format = (text: string) => {
    const cacheKey = `${language}\0${text}`;
    let formatter = formatters.get(cacheKey);
    if (!formatter) {
      formatter = new IntlMessageFormat(text, language, undefined, { ignoreTag: true });
      // ACT: 字典与语言切换共享缓存，限制 2000 项；无需随用户输入增长。
      if (formatters.size >= 2000) formatters.delete(formatters.keys().next().value!);
      formatters.set(cacheKey, formatter);
    }
    const result = formatter.format(Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key,
      typeof value === "number" || value instanceof Date ? value : String(value),
    ])));
    return Array.isArray(result) ? result.join("") : String(result);
  };
  try { return format(translated); }
  catch {
    // ACT: 损坏或缺参数的外部语言包回退原文；参数只替换一次，不再解析用户输入。
    try { return format(id); }
    catch { return id.replace(/\{(\d+)\}/g, (token, key) => Object.hasOwn(parameters, key) ? String(parameters[key]) : token); }
  }
}

export function t(strings: TemplateStringsArray, ...values: unknown[]): string {
  return translate(msg(strings, ...values));
}
