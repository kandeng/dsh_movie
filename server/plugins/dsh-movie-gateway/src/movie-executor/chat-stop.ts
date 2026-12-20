/**
 * Chat-driven `/stop` command parsing.
 *
 * A single deterministic host command — `/stop [selector]` (any casing) —
 * suspends ONE live film WITHOUT cancelling it: the film's belief card is
 * marked `'stopped'` and its plan executor is paused (steps + stepIndex kept),
 * so a later `/resume` continues exactly where it left off. An optional
 * `selector` names the film (a 1-based `/films` number, an exact filmId, or a
 * title fragment); when omitted the room's ACTIVE film is stopped.
 *
 * This module owns ONLY the pure parse; the destructive glue (host gate, job
 * kill, card/plan pause, blackboard lifecycle marker) lives in
 * `gateway-server.ts` because it needs the closure-scoped identity, film store,
 * plan executor and movie agent.
 *
 * An explicit prefix has no misclassification surface: ordinary chat never
 * starts with `/stop`, so this can never fire on content discussion.
 *
 * @module dsh-movie-gateway/movie-executor/chat-stop
 */

/** The command prefix that triggers a film stop. */
export const STOP_COMMAND = '/stop'

/** The parsed result of a `/stop` command. */
export interface StopCommand {
  /** The normalized spelling that matched (`/stop`). */
  spelling: typeof STOP_COMMAND
  /**
   * The film selector argument (trimmed), or `''` when none was given — in
   * which case the gateway stops the room's ACTIVE film.
   */
  selector: string
}

/**
 * Parse an inbound room-message body as a `/stop` command.
 *
 * Recognizes a leading `/stop` (case-insensitive, leading whitespace allowed).
 * The prefix must be followed by whitespace or end-of-string, so look-alikes
 * such as `/stopped` are NOT commands. Everything after the prefix is the film
 * selector (may be empty).
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parseStopCommand(body: string): StopCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  if (!lower.startsWith(STOP_COMMAND)) return null
  const rest = trimmed.slice(STOP_COMMAND.length)
  // Word boundary: `/stop` alone (rest === '') or `/stop <selector>` (rest starts
  // with whitespace) qualify; `/stopped` does not.
  if (rest !== '' && !/^\s/.test(rest)) return null
  return { spelling: STOP_COMMAND, selector: rest.trim() }
}
