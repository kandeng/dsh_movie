/**
 * Chat-driven `/help` command parsing + the slash-command catalog.
 *
 * A single deterministic command — `/help` (any casing) — lists every chat
 * slash command with a one-sentence explanation. It is model-free, read-only
 * and available to ANY room member (no host gate, no destructive effect), so it
 * can answer instantly and never touches the AI voice ladder.
 *
 * This module owns the pure parse AND the command catalog (the source of truth
 * for what `/help` prints); the posting glue lives in `gateway-server.ts`
 * because it needs the closure-scoped notifier and per-room locale.
 *
 * An explicit prefix has no misclassification surface: ordinary chat never
 * starts with `/help`, so this can never fire on content discussion.
 *
 * @module dsh-movie-gateway/movie-executor/chat-help
 */

import { t } from './bot-i18n.ts'

/** The command prefix that triggers the help listing. */
export const HELP_COMMAND = '/help'

/** The parsed result of a `/help` command (a marker; no args). */
export interface HelpCommand {
  /** The normalized spelling that matched (`/help`). */
  spelling: typeof HELP_COMMAND
}

/**
 * Parse an inbound room-message body as a `/help` command.
 *
 * Recognizes a leading `/help` (case-insensitive, leading whitespace allowed).
 * The prefix must be followed by whitespace or end-of-string, so look-alikes
 * such as `/helpful` are NOT commands. Any trailing arguments are ignored (the
 * command takes none).
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parseHelpCommand(body: string): HelpCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  if (!lower.startsWith(HELP_COMMAND)) return null
  const rest = trimmed.slice(HELP_COMMAND.length)
  // Word boundary: `/help` alone (rest === '') or `/help ...` (rest starts with
  // whitespace) qualify; `/helpful` does not.
  if (rest !== '' && !/^\s/.test(rest)) return null
  return { spelling: HELP_COMMAND }
}

/** One slash-command entry: its canonical spelling + English one-liner. */
export interface HelpEntry {
  /** The command as the user types it (aliases noted in the summary). */
  command: string
  /** The canonical English one-sentence explanation (also the i18n key). */
  summary: string
}

/**
 * The catalog of EVERY chat slash command, in display order. This is the single
 * source of truth for `/help`; add a command here and it is listed
 * automatically. Each `summary` is a canonical English line localized by
 * {@link t} (falling back to English for untranslated locales).
 */
export const HELP_ENTRIES: readonly HelpEntry[] = [
  {
    command: HELP_COMMAND,
    summary: 'List every available slash command with a short explanation.',
  },
  {
    command: '/clear',
    summary: 'Reset this room — redact the chat history, forget the bot memory, and empty the canvas graph (host only; /clean is an alias).',
  },
  {
    command: '/status',
    summary: 'Show the live connection status of the AI providers and Matrix/Synapse.',
  },
  {
    command: '/films',
    summary: 'List every film in this room with its status and mark the active one.',
  },
  {
    command: '/stop',
    summary: 'Pause the active film (or /stop <number>) without cancelling it — resume later (host only).',
  },
  {
    command: '/resume',
    summary: 'Resume a paused film, or /resume <number> to switch to and resume a specific film (host only).',
  },
]

/**
 * Build the localized `/help` body: a header line followed by one
 * `command — explanation` line per catalog entry.
 *
 * @param locale - the room's bot locale (client `Locale` id); absent = English.
 * @returns the multi-line help text ready to post into the room.
 */
export function buildHelpText(locale: string | undefined): string {
  const header = t(locale, 'Available commands:')
  const lines = HELP_ENTRIES.map((entry): string => `${entry.command} — ${t(locale, entry.summary)}`)
  return [header, ...lines].join('\n')
}
