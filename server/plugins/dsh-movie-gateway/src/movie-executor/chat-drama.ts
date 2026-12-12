/**
 * Chat-driven drama command parsing (slice 1).
 *
 * A single deterministic chat command — `/drama <story and style>` — is the
 * trigger for the short-drama run. This module owns ONLY the pure parse: it
 * turns an inbound room-message body into a {@link DramaCommand} (or `null`).
 * The materialize → commit → run → narrate glue lives in `gateway-server.ts`
 * because it needs the closure-scoped workspace store, notifier, run admission,
 * and broadcast seams.
 *
 * An explicit prefix (rather than D7's free-form intent mining) has no
 * misclassification surface: ordinary chat never starts with `/drama`, so this
 * can never fire on content discussion. An NL trigger is a later slice.
 *
 * @module dsh-movie-gateway/movie-executor/chat-drama
 */

/** The command prefix that triggers a chat-driven drama run. */
export const DRAMA_COMMAND = '/drama'

/** The parsed result of a `/drama` command. */
export interface DramaCommand {
  /**
   * The story + style prose following the prefix (trimmed). May be `''` when
   * the user typed the bare prefix; the caller decides how to prompt for more.
   */
  story: string
}

/**
 * Parse an inbound room-message body as a `/drama` command.
 *
 * Recognizes a leading `/drama` (case-insensitive, leading whitespace allowed).
 * The prefix must be followed by whitespace or end-of-string, so look-alikes
 * such as `/dramatic` are NOT commands. Everything after the prefix is the
 * story + style prose.
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parseDramaCommand(body: string): DramaCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  if (!trimmed.toLowerCase().startsWith(DRAMA_COMMAND)) return null
  const rest = trimmed.slice(DRAMA_COMMAND.length)
  // Word boundary: `/drama` alone (rest === '') or `/drama ...` (rest starts
  // with whitespace) qualify; `/dramafoo` does not.
  if (rest !== '' && !/^\s/.test(rest)) return null
  return { story: rest.trim() }
}
