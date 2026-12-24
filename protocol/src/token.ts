/**
 * Token dataflow runtime contract (Phase 3 §7): the unit of node-to-node
 * messaging for the next-gen per-node actor executor that supersedes the
 * batch topo-walk.
 *
 * Design recap (§7.2–§7.3): every graph node is a {@link DataflowNode}-style
 * actor with an inbound priority queue, an outbound pub-sub cache, and an
 * agent core. Producers append tokens to their outbound cache and NOTIFY all
 * fan-out links with a pointer; each linked consumer PULLs the payload and
 * enqueues it in its inbound priority queue (delivery dedup key =
 * `(tokenId, dstNode, dstSlot)` — see {@link tokenDeliveryKey}). Selective
 * routing is expressed by visible graph nodes (Switch/Loop, §7.5), never by
 * hidden topic subscriptions: the link set IS the subscription list.
 *
 * Bundle-as-token invariant (§7.3): one storyboard bundle travels as ONE
 * token whose `pieces` carry the whole bundle (two images + two texts);
 * pairing is intrinsic to the message — no positional stride, no zip-by-tag,
 * no cross-card alignment.
 *
 * Contract-as-code: pure types and tiny pure helpers only.
 *
 * @module @dsh-movie/protocol/token
 */

/**
 * Canonical piece roles for storyboard bundles. A producer stamps every
 * piece with its role so consumers can validate shape loudly (e.g. the i2v
 * core requires exactly one `FIRST` + one `LAST` image + ≥1 text per bundle)
 * instead of relying on arrival order.
 */
export const PIECE_ROLE = {
  /** First-frame image of a storyboard bundle. */
  FIRST: 'FIRST',
  /** Last-frame image of a storyboard bundle. */
  LAST: 'LAST',
  /** Text prompt/annotation of a storyboard bundle. */
  PROMPT: 'PROMPT',
  /** Shared skill prose riding along a storyboard bundle. */
  SKILL: 'SKILL',
} as const

/** Union of the canonical {@link PIECE_ROLE} values. */
export type PieceRole = (typeof PIECE_ROLE)[keyof typeof PIECE_ROLE]

/**
 * One artifact carried by an {@link ExecToken}. Mirrors `CachePiece` (Leg C)
 * field-for-field except that the slot type travels as `type` (runtime
 * vocabulary) rather than `sourceType` (persistence vocabulary); a Cache
 * node's outbound cache maps between the two without loss.
 */
export interface TokenPiece {
  /** The artifact as produced by the source: literal text, http(s)/data URL, or `mxc://` URI. */
  artifact: string
  /** The producer's declared output slot type (`TEXT`, `IMAGE`, `VIDEO`, `*`, …). */
  type?: string | undefined
  /** Role within the bundle; canonical values in {@link PIECE_ROLE}. */
  role?: string | undefined
  /**
   * Bundle index within the run (0-based). Present on every piece of a
   * bundled token; `undefined` for untagged scalar deliveries.
   */
  bundle?: number | undefined
}

/**
 * One node-to-node message in the dataflow runtime (§7.3). Exactly matches
 * the design-doc schema `{ tokenId, runId, srcNode, dstNode, priority,
 * pieces, skillProse?, seed?, attempt, idempotencyKey }` plus `dstSlot`
 * (the input slot of the destination this delivery targets — required so a
 * variadic/merge-inputs consumer fed by several links from the same producer
 * can merge per slot without double-enqueueing).
 */
export interface ExecToken {
  /** Run-unique token id (uuid or `${runId}:${counter}`). */
  tokenId: string
  /** The execution run this token belongs to; equals the Leg B `prompt_id`. */
  runId: string
  /** Producer node id (string, matching `PromptGraph` keys). */
  srcNode: string
  /**
   * The producer's 0-based OUTPUT SLOT index this token was emitted from
   * (`TokenEmission.slot`). Lets a consumer's upstream resolver answer
   * `resolve(srcNode, srcSlot)` exactly when a producer fans several output
   * slots into the same downstream node. Absent on internal seed tokens.
   */
  srcSlot?: number | undefined
  /** Consumer node id this delivery targets. */
  dstNode: string
  /** Consumer input slot name this delivery lands on. */
  dstSlot: string
  /**
   * Scheduling priority: HIGHER pops FIRST; ties break FIFO by arrival.
   * Storyboard ordering uses `-bundle` so bundle 0 leads.
   */
  priority: number
  /** The payload pieces, in delivery order. One bundle = one token's pieces. */
  pieces: TokenPiece[]
  /** Resolved skill prose inlined by the producer's core (step 2 input). */
  skillProse?: string | undefined
  /** Determinism seed riding with the token (§7.8). */
  seed?: number | undefined
  /** Delivery attempt counter, 0 for the first (§7.10 retry policy). */
  attempt: number
  /** Optional key making redelivery idempotent across retries. */
  idempotencyKey?: string | undefined
}

/**
 * The delivery dedup key discussed in §7 fan-out semantics: one token
 * delivered to one `(dstNode, dstSlot)` pair is ONE queue entry, even when
 * the same producer fans the same emission out over several links.
 * @param token - the emitted token.
 * @returns a stable string key for delivery bookkeeping.
 */
export function tokenDeliveryKey(token: ExecToken): string {
  return `${token.tokenId}\u0000${token.dstNode}\u0000${token.dstSlot}`
}

/* -------------------------------------------------------------------------- */
/* Bundle-as-token metadata (Phase 3 §7.3, df13)                               */
/* -------------------------------------------------------------------------- */

/**
 * Stamp the bundle-as-token metadata onto one emission's pieces (§7.3):
 * every piece gets the bundle index; untagged IMAGE pieces are role-tagged
 * positionally (`FIRST` frame, then `LAST` frame — extras stay untagged so
 * validation fails loudly instead of silently picking a frame), and untagged
 * TEXT pieces become `PROMPT`. Explicit producer tags always win.
 *
 * Only call this for genuine multi-piece bundles; a single-piece emission is
 * a scalar delivery and must stay untagged (`bundle: undefined`).
 * @param pieces - the emission's pieces, in delivery order.
 * @param bundle - the 0-based bundle index within the run.
 * @returns a new piece array with `bundle`/`role` filled in.
 */
export function stampBundleRoles(pieces: readonly TokenPiece[], bundle: number): TokenPiece[] {
  let images = 0
  return pieces.map((piece): TokenPiece => {
    const stamped: TokenPiece = { ...piece, bundle }
    if (piece.role !== undefined) return stamped
    const type = (piece.type ?? '').toUpperCase()
    if (type === 'IMAGE') {
      const role = images === 0 ? PIECE_ROLE.FIRST : images === 1 ? PIECE_ROLE.LAST : undefined
      images++
      return role === undefined ? stamped : { ...stamped, role }
    }
    return type === 'TEXT' ? { ...stamped, role: PIECE_ROLE.PROMPT } : stamped
  })
}

/** The validated frame pair of a storyboard bundle (i2v core input). */
export interface I2vBundle {
  /** The `FIRST`-role image artifact (the i2v first frame). */
  first: string
  /**
   * The `LAST`-role image artifact (the i2v last frame), when the bundle
   * carries one. A single-frame storyboard emission (one shot line + one
   * frame) legitimately has no LAST frame — the i2v template animates from
   * the FIRST frame alone.
   */
  last?: string | undefined
  /** The `PROMPT`-role text artifacts, in piece order (may be empty). */
  prompts: string[]
}

/**
 * Shape validation for the i2v bundle-as-token invariant (§7.3): a bundle
 * fed to an image-to-video core must carry exactly one `FIRST` image, AT
 * MOST one `LAST` image (a first-frame-only bundle is valid — the fan-out
 * storyboard emission pairs one shot line with one frame), and at least one
 * prompt text. Consumers call this BEFORE invoking the model so a malformed
 * bundle fails loudly with a diagnostic instead of silently rendering the
 * wrong frames.
 * @param pieces - one token's pieces.
 * @returns the ordered frame pair + prompts, or the list of violations
 * (every problem is reported, not just the first).
 */
export function validateI2vBundle(
  pieces: readonly TokenPiece[],
): { ok: true; bundle: I2vBundle } | { ok: false; problems: string[] } {
  const first = pieces.filter((piece): boolean => piece.role === PIECE_ROLE.FIRST)
  const last = pieces.filter((piece): boolean => piece.role === PIECE_ROLE.LAST)
  const prompts = pieces.filter((piece): boolean => piece.role === PIECE_ROLE.PROMPT).map((piece): string => piece.artifact)
  const extraImages = pieces.filter(
    (piece): boolean =>
      (piece.type ?? '').toUpperCase() === 'IMAGE' &&
      piece.role !== PIECE_ROLE.FIRST &&
      piece.role !== PIECE_ROLE.LAST,
  )
  const problems: string[] = []
  if (first.length !== 1) problems.push(`expected exactly 1 FIRST image, got ${first.length}`)
  if (last.length > 1) problems.push(`expected at most 1 LAST image, got ${last.length}`)
  if (extraImages.length > 0) problems.push(`${extraImages.length} untagged image(s) — a storyboard bundle carries exactly the FIRST/LAST frame pair`)
  if (prompts.length === 0) problems.push('expected at least 1 PROMPT text')
  if (problems.length > 0) return { ok: false, problems }
  return {
    ok: true,
    bundle: {
      first: (first[0] as TokenPiece).artifact,
      ...(last.length === 1 ? { last: (last[0] as TokenPiece).artifact } : {}),
      prompts,
    },
  }
}

/**
 * Whether a token is a storyboard-style bundle the i2v shape validation
 * applies to: one token carrying several pieces with at least one IMAGE —
 * a text-only multi-piece delivery is legitimate t2v prompt material and
 * must keep flowing unvalidated.
 * @param token - the delivered token.
 * @returns true when {@link validateI2vBundle} should gate this token.
 */
export function isStoryboardBundleToken(token: Pick<ExecToken, 'pieces'>): boolean {
  return (
    token.pieces.length > 1 &&
    token.pieces.some((piece): boolean => (piece.type ?? '').toUpperCase() === 'IMAGE')
  )
}
