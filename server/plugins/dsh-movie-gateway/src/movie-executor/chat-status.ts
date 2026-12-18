/**
 * Chat-driven `/status` command parsing.
 *
 * A single deterministic command — `/status` (any casing) — posts the live
 * connection status of the AI providers (text/router + every generation
 * backend) and of Matrix/Synapse, i.e. the same content family as the boot
 * status notice. It is model-free, read-only and available to ANY room member
 * (no host gate, no destructive effect), so it answers instantly and never
 * touches the AI voice ladder.
 *
 * This module owns ONLY the pure parse; the status body is built where the
 * live state lives (the plugin closure in `index.ts`, handed to
 * `gateway-server.ts` as the `statusText` hook) and the posting glue lives in
 * `gateway-server.ts` beside `/help`.
 *
 * An explicit prefix has no misclassification surface: ordinary chat never
 * starts with `/status`, so this can never fire on content discussion.
 *
 * @module dsh-movie-gateway/movie-executor/chat-status
 */

/** The command prefix that triggers the status report. */
export const STATUS_COMMAND = '/status'

/** The parsed result of a `/status` command (a marker; no args). */
export interface StatusCommand {
  /** The normalized spelling that matched (`/status`). */
  spelling: typeof STATUS_COMMAND
}

/**
 * Parse an inbound room-message body as a `/status` command.
 *
 * Recognizes a leading `/status` (case-insensitive, leading whitespace
 * allowed). The prefix must be followed by whitespace or end-of-string, so
 * look-alikes such as `/statuses` are NOT commands. Any trailing arguments are
 * ignored (the command takes none).
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parseStatusCommand(body: string): StatusCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  if (!lower.startsWith(STATUS_COMMAND)) return null
  const rest = trimmed.slice(STATUS_COMMAND.length)
  // Word boundary: `/status` alone (rest === '') or `/status ...` (rest starts
  // with whitespace) qualify; `/statuses` does not.
  if (rest !== '' && !/^\s/.test(rest)) return null
  return { spelling: STATUS_COMMAND }
}
