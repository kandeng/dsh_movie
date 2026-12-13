/**
 * Chat-driven act-policy command parsing.
 *
 * A single deterministic host command — `/policy <auto|step|ask|status>` —
 * controls how the director's act gate behaves for the room. This module owns
 * ONLY the pure parse: it turns an inbound room-message body into a
 * {@link PolicyCommand} (or `null`). The host-authority check and the
 * workspace-memory write live in `gateway-server.ts` because they need the
 * closure-scoped identity and memory seams.
 *
 * An explicit prefix has no misclassification surface: ordinary chat never
 * starts with `/policy`, so this can never fire on content discussion.
 *
 * @module dsh-movie-gateway/movie-executor/chat-policy
 */

import type { ActPolicy } from './workspace-memory.ts'

/** The command prefix that sets a room's act policy. */
export const POLICY_COMMAND = '/policy'

/** The verbs accepted after `/policy`. */
export type PolicyVerb = ActPolicy | 'status'

/** The parsed result of a `/policy` command. */
export interface PolicyCommand {
  /**
   * The requested verb. `auto`/`step`/`ask` set the room's act policy;
   * `status` reports the current policy without changing it. When the user
   * typed the bare prefix, this is `null` and the caller should prompt.
   */
  verb: PolicyVerb | null
}

/**
 * Parse an inbound room-message body as a `/policy` command.
 *
 * Recognizes a leading `/policy` (case-insensitive, leading whitespace allowed).
 * The prefix must be followed by whitespace or end-of-string, so look-alikes
 * such as `/policyfoo` are NOT commands. The verb is matched case-insensitively
 * against `auto|step|ask|status`; anything else yields `verb: null` so the
 * caller can report the valid choices.
 *
 * @param body - the raw inbound message body.
 * @returns the parsed command, or `null` for any non-command message.
 */
export function parsePolicyCommand(body: string): PolicyCommand | null {
  const trimmed = body.trim()
  if (trimmed === '') return null
  if (!trimmed.toLowerCase().startsWith(POLICY_COMMAND)) return null
  const rest = trimmed.slice(POLICY_COMMAND.length)
  // Word boundary: `/policy` alone (rest === '') or `/policy ...` (rest starts
  // with whitespace) qualify; `/policyfoo` does not.
  if (rest !== '' && !/^\s/.test(rest)) return null
  const arg = rest.trim().toLowerCase()
  if (arg === '') return { verb: null }
  if (arg === 'auto' || arg === 'step' || arg === 'ask' || arg === 'status') {
    return { verb: arg }
  }
  return { verb: null }
}
