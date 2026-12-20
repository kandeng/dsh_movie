/**
 * Chat-driven `/films` and `/resume` command parsing.
 *
 * Two deterministic commands over a room's film slate:
 *  - `/films` (any casing) lists every film in the room with its live status and
 *    marks the ACTIVE one. Read-only, available to ANY room member.
 *  - `/resume [selector]` (any casing, host-only) re-points the room's active
 *    film at the selected one and, when that film was `/stop`-parked, restores
 *    its prior status and un-pauses its plan. An omitted `selector` resumes the
 *    room's ACTIVE film.
 *
 * A `selector` is resolved by the film store: a 1-based `/films` number, an
 * exact filmId, or a case-insensitive title fragment (newest match wins).
 *
 * This module owns ONLY the pure parses; the glue (host gate, film resolution,
 * agent `resumeFilm`, listing render) lives in `gateway-server.ts` because it
 * needs the closure-scoped identity, film store and movie agent.
 *
 * Explicit prefixes have no misclassification surface: ordinary chat never
 * starts with `/films` or `/resume`, so these can never fire on content.
 *
 * @module dsh-movie-gateway/movie-executor/chat-film
 */

/** The command prefix that lists the room's films. */
export const FILMS_COMMAND = '/films'

/** The command prefix that resumes a stopped film. */
export const RESUME_COMMAND = '/resume'

/** The parsed result of a `/films` command (a marker; no args). */
export interface FilmsCommand {
  /** The normalized spelling that matched (`/films`). */
  spelling: typeof FILMS_COMMAND
}

/** The parsed result of a `/resume` command. */
export interface ResumeCommand {
  /** The normalized spelling that matched (`/resume`). */
  spelling: typeof RESUME_COMMAND
  /**
   * The film selector argument (trimmed), or `''` when none was given — in
   * which case the gateway resumes the room's ACTIVE film.
   */
  selector: string
}

/**
 * Parse an inbound room-message body as a `/films` command.
 *
 * Recognizes a leading `/films` (case-insensitive, leading whitespace allowed).
 * The prefix must be followed by whitespace or end-of-string. Any trailing
 * arguments are ignored (the command takes none).
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parseFilmsCommand(body: string): FilmsCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  if (!lower.startsWith(FILMS_COMMAND)) return null
  const rest = trimmed.slice(FILMS_COMMAND.length)
  if (rest !== '' && !/^\s/.test(rest)) return null
  return { spelling: FILMS_COMMAND }
}

/**
 * Parse an inbound room-message body as a `/resume` command.
 *
 * Recognizes a leading `/resume` (case-insensitive, leading whitespace allowed).
 * The prefix must be followed by whitespace or end-of-string, so look-alikes
 * such as `/resumed` are NOT commands. Everything after the prefix is the film
 * selector (may be empty).
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parseResumeCommand(body: string): ResumeCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  if (!lower.startsWith(RESUME_COMMAND)) return null
  const rest = trimmed.slice(RESUME_COMMAND.length)
  if (rest !== '' && !/^\s/.test(rest)) return null
  return { spelling: RESUME_COMMAND, selector: rest.trim() }
}
