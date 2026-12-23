/**
 * Deterministic failure diagnosis (root cause + suggested fix).
 *
 * A raw node/run error string ("video generation failed: Output data is
 * suspected of being involved in IP infringement") is opaque to the host. This
 * module pattern-matches the message against a small ordered taxonomy of known
 * failure signatures and returns canonical-English root-cause and suggested-fix
 * KEYS, which the render layer passes through `bot-i18n.t()` so every locale
 * gets a localized explanation. Pure and total: an unrecognized message yields
 * a generic cause/fix pair rather than throwing or returning nothing, so a
 * failure report ALWAYS carries a root cause and a next step.
 *
 * Matching order matters: the most specific signatures (content-guard / IP) are
 * tested before the generic ones (invalid input, internal error).
 *
 * @module dsh-movie-gateway/movie-executor/clarify/diagnose
 */

/** One diagnosis: canonical-English keys for `t()`, plus whether a signature matched. */
export interface FailureDiagnosis {
  /** Canonical-English root-cause key. */
  cause: string
  /** Canonical-English suggested-fix key. */
  fix: string
  /** True when a known signature matched; false = generic fallback pair. */
  matched: boolean
}

/** One taxonomy rule: a regex tested against the lowercased message. */
interface Rule {
  re: RegExp
  cause: string
  fix: string
}

/**
 * The ordered signature table. First match wins.
 * Keys are canonical English (localized by the caller via `t()`).
 */
const RULES: readonly Rule[] = [
  {
    // Content guard / IP / safety rejection (the Notre-Dame + named-artist case).
    re: /ip infringement|intellectual property|copyright|trademark|content policy|safety|nsfw|moderation|sensitive|blocked by/,
    cause: 'Root cause: the media model\'s content guard rejected the output as possible IP/safety infringement — a named artist style, brand, or real landmark in the prompt often trips it.',
    fix: 'Suggested fix: rephrase the brief to describe the look without naming artists/brands/real people (e.g. "classical oil painting" instead of a named painter), or switch to a different video/image model, then retry the step.',
  },
  {
    re: /rate limit|too many requests|quota|throttl|\b429\b/,
    cause: 'Root cause: the provider rate-limited the request or the account quota is exhausted.',
    fix: 'Suggested fix: wait a moment and retry; if it repeats, lower concurrency or switch to another provider key.',
  },
  {
    re: /auth|permission|denied|forbidden|\b401\b|\b403\b|api key|access token|credential/,
    cause: 'Root cause: the provider rejected the request for authentication/permission reasons (missing or invalid key).',
    fix: 'Suggested fix: fix the API key / credentials in the gateway configuration, then retry the step.',
  },
  {
    re: /out of memory|\boom\b|memory|disk full|no space|resource exhausted/,
    cause: 'Root cause: the node ran out of memory, disk, or another machine resource.',
    fix: 'Suggested fix: free memory/disk or lower the resolution / batch size, then retry the step.',
  },
  {
    re: /timeout|timed out|deadline exceeded|took too long/,
    cause: 'Root cause: the node exceeded its time budget (the model was slow or overloaded).',
    fix: 'Suggested fix: retry the step; if it repeats, shorten the clip or reduce the shot count, or run at a quieter time.',
  },
  {
    re: /not available|unavailable|no model|model not found|capability|offline|not enabled|missing model|not (?:currently )?supported/,
    cause: 'Root cause: the model or capability this node needs is not available in this deployment right now.',
    fix: 'Suggested fix: enable/install the model or workflow for that node (or pick a different capability), then retry the step.',
  },
  {
    re: /network|connect|econnrefused|econnreset|enotfound|dns|socket|fetch failed|unreachable|connection/,
    cause: 'Root cause: a network/connection error between the gateway and the model or provider.',
    fix: 'Suggested fix: check that the provider/service is up and reachable from this host, then retry the step.',
  },
  {
    re: /invalid|malformed|parse error|validation|bad request|\b400\b|unsupported input/,
    cause: 'Root cause: the node received input it could not process (malformed or unsupported).',
    fix: 'Suggested fix: adjust the upstream prompt/output format so it matches what the node expects, then retry the step.',
  },
]

/** The generic fallback pair when no signature matches. */
const GENERIC: FailureDiagnosis = {
  cause: 'Root cause: the node reported an internal error; the raw detail is quoted above.',
  fix: 'Suggested fix: retry the step; if it repeats, adjust the brief or switch the model used by that node.',
  matched: false,
}

/**
 * Diagnose one raw failure message into a localized-ready (cause, fix) pair.
 * @param message - the raw error string from the runner / node.
 * @returns the diagnosis (never throws; unrecognized input yields the generic pair).
 */
export function diagnoseFailure(message: string): FailureDiagnosis {
  const lower = message.toLowerCase()
  for (const rule of RULES) {
    if (rule.re.test(lower)) return { cause: rule.cause, fix: rule.fix, matched: true }
  }
  return GENERIC
}
