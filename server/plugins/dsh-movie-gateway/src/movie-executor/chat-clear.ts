/**
 * Chat-driven room-clear command parsing.
 *
 * A single deterministic host command — `/clear` or `/clean` (identical, any
 * casing) — resets one room: the visible Matrix conversation is redacted, the
 * bot's per-room session memory + clarify belief card are dropped, and the
 * canvas graph HEAD is committed empty so open Studio canvases redraw blank.
 * This module owns ONLY the pure parse; the destructive glue lives in
 * `gateway-server.ts` because it needs the closure-scoped workspace store,
 * memory, notifier, identity (host gate + redaction), and broadcast seams.
 *
 * An explicit prefix has no misclassification surface: ordinary chat never
 * starts with `/clear`/`/clean`, so this can never fire on content discussion.
 *
 * @module dsh-movie-gateway/movie-executor/chat-clear
 */

/** The command prefixes that trigger a room clear (all equivalent). */
export const CLEAR_COMMANDS = ['/clear', '/clean'] as const

/** The parsed result of a `/clear` or `/clean` command (a marker; no args). */
export interface ClearCommand {
  /** Which spelling matched, normalized to lower case (`/clear` or `/clean`). */
  spelling: (typeof CLEAR_COMMANDS)[number]
}

/**
 * Parse an inbound room-message body as a room-clear command.
 *
 * Recognizes a leading `/clear` or `/clean` (case-insensitive, leading
 * whitespace allowed). The prefix must be followed by whitespace or
 * end-of-string, so look-alikes such as `/clearly` are NOT commands. Any
 * trailing arguments are ignored (the command takes none).
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parseClearCommand(body: string): ClearCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  for (const prefix of CLEAR_COMMANDS) {
    if (!lower.startsWith(prefix)) continue
    const rest = trimmed.slice(prefix.length)
    // Word boundary: `/clear` alone (rest === '') or `/clear ...` (rest starts
    // with whitespace) qualify; `/clearfoo` does not.
    if (rest !== '' && !/^\s/.test(rest)) continue
    return { spelling: prefix }
  }
  return null
}
