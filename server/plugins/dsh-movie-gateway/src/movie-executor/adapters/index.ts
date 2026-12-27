/**
 * Built-in node handlers for the functional catalog (Phase-5 D4, P5-M1).
 *
 * One adapter per family (source / generator / combiner), registered
 * for every functional `class_type` through the D1 handler-registry contract at
 * module activation. Each adapter is a thin composition of the existing seams:
 *
 *  - `source`    → pass-through: the widget payload (or a resolved upstream
 *                  link) becomes the node's single output artifact. Declared
 *                  input slots (exp: TextInput's optional `ref`) resolve and
 *                  append as labeled blocks instead of a bare concatenation;
 *                  a variadic slot with several links appends one numbered
 *                  block per link, in link-creation order.
 *  - `generator/text` → the LLM seam (`ctx.text`, the generalized
 *                  `StepTextGenerator`); canned text fallback when absent.
 *  - `generator/image|video|audio` → first the D15 availability gate
 *                  (`ctx.availability`): an unbacked modality throws
 *                  {@link ModelUnavailableError} so the runner posts the
 *                  `customer_service` notice instead of a silent placeholder. An
 *                  available modality calls the media seam (`ctx.media`) — video
 *                  rides Bailian "Happyhorse" (`video-provider.ts`); the canned
 *                  fallback remains only as an offline/dev affordance.
 *  - `combiner`  → pure functions, no model call: `TextMerge` concatenates in
 *                  slot order, `MediaConcat` forwards slot-ordered references,
 *                  `SaveOutput` passes the media through as the run output, and
 *                  `Cache` records every arrival as a persistent card (via the
 *                  runner-bound `ctx.cache` store) and replays all cards, in
 *                  card order, through its variadic `media` output slot.
 *
 * Real Bailian-backed text/video implementations are wired in P5-M2 behind these
 * same seams; nothing here changes the per-node lifecycle broadcast.
 *
 * @module dsh-movie-gateway/movie-executor/adapters
 */

import { FUNCTIONAL_NODES, MEDIA_SLOT_TYPES, PROMPT_TAG, REF_SLOT_TYPE, expandStylePick, isStyleAxis, parseStylePick, slotCompatible, type AxisText, type CacheCard, type CachePiece, type MovieNodeSchema, type StyleAxis } from '@dsh-movie/protocol'
import type { CacheArrival } from '../../workspace-store.ts'
import { ModelUnavailableError } from '../errors.ts'
import { assembleMontage } from '../media-concat.ts'
import {
  registerNodeHandlers,
  type NodeFanoutItem,
  type NodeHandler,
  type NodeHandlerContext,
  type NodeHandlerOutput,
} from '../registry.ts'

/** Narrow an input value to a ComfyUI link tuple `[sourceId, slotIndex]`. */
function asLink(value: unknown): [string, number] | undefined {
  return Array.isArray(value) && value.length === 2 && typeof value[1] === 'number'
    ? [String(value[0]), value[1] as number]
    : undefined
}

/**
 * Resolve one input value: link tuples go through the upstream resolver,
 * literals (widget payloads) pass through unchanged.
 * @param ctx - the handler context carrying the resolver.
 * @param value - the raw prompt input value.
 * @returns the upstream artifact or the literal value.
 */
function resolveValue(ctx: NodeHandlerContext, value: unknown): unknown {
  const link = asLink(value)
  return link === undefined ? value : ctx.resolve(link[0], link[1])
}

/** Honest single-line placeholder for runs without model keys. */
function cannedText(classType: string, note: string): string {
  return `[canned ${classType}] ${note} — no model seam configured (P5-M2 wires the real adapter)`
}

/** Stringify one artifact for display/log payloads. */
function display(artifact: unknown): string {
  return typeof artifact === 'string' ? artifact : String(artifact ?? '')
}

/** Narrow an input value to an ORDERED list of link tuples (a variadic slot). */
function asLinkList(value: unknown): Array<[string, number]> | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  if (!value.every((entry): boolean => asLink(entry) !== undefined)) return undefined
  return (value as Array<[string, number]>).map((entry) => asLink(entry)!)
}

/**
 * Resolve one input slot to its ordered artifact list: a variadic link list
 * resolves element-wise IN LINK ORDER, a single link tuple resolves alone, and
 * a widget literal passes through as the single element. A resolved value that
 * is itself an ARRAY (a variadic OUTPUT slot — the Cache node's card replay)
 * SPLICES into the list, so one edge can deliver many artifacts in card order.
 */
function resolveSlotValues(ctx: NodeHandlerContext, value: unknown): unknown[] {
  const list = asLinkList(value)
  let resolved: unknown[]
  if (list !== undefined) resolved = list.map((link): unknown => ctx.resolve(link[0], link[1]))
  else {
    const link = asLink(value)
    resolved = link === undefined ? [value] : [ctx.resolve(link[0], link[1])]
  }
  return resolved.flatMap((entry): unknown[] => (Array.isArray(entry) ? entry : [entry]))
}

/** Resolve one input slot to a single text: ordered artifacts joined with `\n\n`. */
function resolveSlotText(ctx: NodeHandlerContext, value: unknown): string {
  return resolveSlotValues(ctx, value)
    .map((entry): string => display(entry))
    .filter((text): boolean => text !== '')
    .join('\n\n')
}

/** Assemble display strings for every resolved TEXTUAL input, in declared slot
 *  order. Media slots (IMAGE/VIDEO/AUDIO — e.g. TextGenerator's Phase-2 vision
 *  slot) are excluded: their refs travel to the seam as an ordered array under
 *  their own key and must never be stringified into the prompt body. The
 *  unified REF slot is excluded too: its internal adapter (below) already
 *  splits it into `prompt` / `image`, and stringifying it whole would leak
 *  reference URLs into the composed sections. */
function resolvedInputsBySlot(schema: MovieNodeSchema, ctx: NodeHandlerContext): string[] {
  return schema.inputs
    .filter((slot): boolean => !MEDIA_SLOT_TYPES.includes(slot.type) && slot.type !== REF_SLOT_TYPE)
    .map((slot): string => resolveSlotText(ctx, ctx.inputs[slot.name]))
    .filter((text): boolean => text !== '')
}

/** Build the handler for one source class (payload widget → typed output).
 *
 *  EXP(textinput-toonflow): when the schema declares input slots (TextInput's
 *  optional `ref`), each resolved non-empty input is appended to the widget body
 *  as a labeled block — `【slot】\nvalue`, the semantic-slot cousin of Toonflow's
 *  `参考 N：` and infinite-canvas' `【文本N】` — so a downstream model can tell body
 *  from reference. Sources without input slots keep the exact old passthrough. */
function sourceHandler(schema: MovieNodeSchema): NodeHandler {
  const widget = schema.widgets[0]?.name ?? 'text'
  return {
    async run(ctx: NodeHandlerContext): Promise<NodeHandlerOutput> {
      const raw = ctx.inputs[widget]
      const artifact = asLink(raw) === undefined ? raw : resolveValue(ctx, raw)
      const blocks = schema.inputs
        .flatMap((slot): string[] => {
          const texts = resolveSlotValues(ctx, ctx.inputs[slot.name])
            .map((entry): string => display(entry))
            .filter((text): boolean => text !== '')
          if (texts.length === 0) return []
          // A variadic slot with several linked references numbers its blocks
          // (【ref 1】, 【ref 2】, …) so the downstream model can tell them
          // apart; a single reference keeps the plain 【ref】 label.
          if (slot.variadic === true && texts.length > 1) {
            return texts.map((text, index): string => `【${slot.name} ${index + 1}】\n${text}`)
          }
          return [`【${slot.name}】\n${texts.join('\n\n')}`]
        })
      if (blocks.length === 0) return { outputs: [artifact ?? ''], artifact: display(artifact) }
      const composed = [display(artifact ?? ''), ...blocks].filter((text): boolean => text !== '').join('\n\n')
      return { outputs: [composed], artifact: composed }
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Model-B fan-out generators (Storyboard / Character Sheet)                   */
/* -------------------------------------------------------------------------- */

/** The batch image classes: one firing → N media calls → N emissions. */
const FANOUT_IMAGE_CLASSES: ReadonlySet<string> = new Set(['Storyboard', 'CharacterSheet'])

/** A shot-plan line marker: `1.` / `1)` / `Shot 3:` / `Scene 2)` … */
const SHOT_MARKER = /^\s*(?:\d+[.)\u3001]|shot\s*\d+\s*[:.)\-\u2014]?|scene\s*\d+\s*[:.)\-\u2014]?)\s*/i

/** The craft-standard character-sheet views, in review order (K = maxItems). */
const CHARACTER_VIEWS: readonly string[] = [
  'front view',
  'three-quarter view',
  'side profile view',
  'back view',
  'close-up expression portrait',
  'full-body action pose',
]

/**
 * The shared df18 split primitive (Text Split node AND the Storyboard
 * shot-plan parse): cut `text` into pieces under a named rule.
 *  - `lines`      — one piece per non-empty trimmed line, markers kept;
 *  - `paragraphs` — one piece per blank-line-separated block;
 *  - `markers`    — when at least two lines carry a shot marker the marked
 *                   lines win (markers stripped — the piece is the prose, not
 *                   its numbering); otherwise every non-empty line is a piece.
 * `maxItems` > 0 keeps the FIRST cap pieces; 0 = no cap.
 */
export function splitText(text: string, rule: string, maxItems: number): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line): string => line.trim())
    .filter((line): boolean => line !== '')
  let pieces: string[]
  if (rule === 'paragraphs') {
    pieces = text
      .split(/\r?\n[ \t]*\r?\n/)
      .map((block): string => block.trim())
      .filter((block): boolean => block !== '')
  } else if (rule === 'markers') {
    const numbered = lines.filter((line): boolean => SHOT_MARKER.test(line))
    const chosen = numbered.length >= 2 ? numbered : lines
    pieces = chosen.map((line): string => line.replace(SHOT_MARKER, '').trim() || line)
  } else {
    pieces = lines
  }
  return maxItems > 0 ? pieces.slice(0, maxItems) : pieces
}

/** The `maxItems` widget value, clamped to the schema's INT bounds. */
function fanoutCap(schema: MovieNodeSchema, inputs: Record<string, unknown>): number {
  const widget = schema.widgets.find((entry): boolean => entry.name === 'maxItems')
  const fallback = typeof widget?.default === 'number' ? widget.default : 8
  const raw = Number(inputs['maxItems'] ?? fallback)
  const min = typeof widget?.min === 'number' ? widget.min : 1
  const max = typeof widget?.max === 'number' ? widget.max : 32
  return Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.trunc(raw))) : fallback
}

/** The plain material text of a fan-out node: the `prompt` key when the
 *  tag-aware routing filled it, else the joined resolved TEXT sections. */
function fanoutMaterial(inputs: Record<string, unknown>): string {
  const prompt = display(inputs['prompt'])
  if (prompt !== '') return prompt
  const sections = inputs['resolved']
  return Array.isArray(sections) ? sections.map((entry): string => display(entry)).filter((text): boolean => text !== '').join('\n\n') : ''
}

/** Derive the per-item prompt list (fail loudly when there is no material). */
function fanoutItems(schema: MovieNodeSchema, inputs: Record<string, unknown>): string[] {
  const cap = fanoutCap(schema, inputs)
  const material = fanoutMaterial(inputs)
  if (schema.classType === 'CharacterSheet') {
    if (material === '') {
      throw new Error('CharacterSheet: no character description linked — connect a Text Input or Text Generator to the prompt slot')
    }
    return CHARACTER_VIEWS.slice(0, cap).map(
      (view): string => `${material}\n[${view} — same character; identical face, costume and palette across the sheet]`,
    )
  }
  const items = splitText(material, 'markers', cap)
  if (items.length === 0) {
    throw new Error('Storyboard: no shot items found in the linked text — provide a shot plan with one shot per line')
  }
  return items
}

/**
 * Run one fan-out generator firing: derive the item list, call the media seam
 * ONCE PER ITEM as `ImageGenerator` (so the whole existing routing — Bailian /
 * ComfyUI legs, model pin, reference-derived t2i/i2i mode — applies unchanged),
 * and return the ordered items on `fanout`. A failing item rejects the run
 * (fail-loudly, v1). Without a media seam every item degrades to an honest
 * canned placeholder, keeping offline verification deterministic.
 */
async function runImageFanout(
  schema: MovieNodeSchema,
  ctx: NodeHandlerContext,
  inputs: Record<string, unknown>,
  styleSuperseded: readonly string[] | undefined,
  styleWarnings: readonly string[] | undefined,
): Promise<NodeHandlerOutput> {
  const items = fanoutItems(schema, inputs)
  // Interrupted-run resume: persist the derived shot lines so a later resume
  // can top-up only the missing frames (the Frames cache stores successes only).
  if (schema.classType === 'Storyboard') ctx.noteShotPlan?.(items)
  const fanout: NodeFanoutItem[] = []
  let mediaTag = 'canned'
  for (let index = 0; index < items.length; index++) {
    const shotLine = items[index]!
    // Interrupted-run resume (REUSED run): a shot line whose storyboard frame is
    // already cached replays that frame verbatim — no model call, no re-post —
    // so a partial Frames cache tops up instead of regenerating every frame.
    const reusedFrame = ctx.reuseFrame?.(shotLine)
    if (reusedFrame !== undefined) {
      fanout.push({ artifact: reusedFrame, text: shotLine })
      continue
    }
    if (ctx.media === undefined) {
      fanout.push({ artifact: cannedText(schema.classType, `frame ${index + 1}/${items.length}: ${items[index]!.slice(0, 80)}`), text: items[index] })
      continue
    }
    const generation = await ctx.media.generate('ImageGenerator', { ...inputs, prompt: items[index] }, {
      ...(ctx.progress === undefined
        ? {}
        : {
            onProgress: (percent: number): void => {
              const clamped = Math.min(100, Math.max(0, percent))
              ctx.progress?.(Math.round(((index + clamped / 100) / items.length) * 100))
            },
          }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    })
    mediaTag = generation.media ?? mediaTag
    // Progressive one-by-one display: post THIS frame the moment it is produced
    // so the chatroom watches frames land as they are generated, instead of
    // waiting for the whole batch. The core skips re-echoing `echoed` items.
    if (generation.bytes !== undefined && ctx.echoFanoutItem !== undefined) {
      const posted = await ctx.echoFanoutItem(
        { bytes: generation.bytes, filename: generation.filename ?? `frame-${index + 1}.bin`, mime: generation.mime ?? 'application/octet-stream', text: items[index] },
        index,
      )
      if (posted === undefined || posted.path === undefined) {
        throw new Error(`${schema.classType}: frame ${index + 1} was not persisted into the room workspace (artifacts/ write failed); refusing to expose an unpersisted artifact`)
      }
      fanout.push({ artifact: posted.uri ?? posted.path, echoed: true, text: items[index] })
      continue
    }
    fanout.push({
      artifact: generation.artifact ?? '',
      ...(generation.bytes === undefined ? {} : { bytes: generation.bytes }),
      ...(generation.filename === undefined ? {} : { filename: generation.filename }),
      ...(generation.mime === undefined ? {} : { mime: generation.mime }),
      text: items[index],
    })
  }
  const artifacts = fanout.map((item): string => item.artifact)
  return {
    // The legacy batch walk splices this array downstream (degraded parity);
    // the dataflow core ignores it and emits one token per `fanout` item.
    outputs: [artifacts],
    artifact: `[${schema.classType}] ${artifacts.length} frame(s)`,
    media: mediaTag,
    fanout,
    ...(styleSuperseded === undefined ? {} : { styleSuperseded }),
    ...(styleWarnings === undefined ? {} : { styleWarnings }),
  }
}

/** Build the handler for one generator class (text → LLM seam, media → media seam). */
function generatorHandler(schema: MovieNodeSchema): NodeHandler {
  return {
    async run(ctx: NodeHandlerContext): Promise<NodeHandlerOutput> {
      const sections = resolvedInputsBySlot(schema, ctx)
      const promptWidget = schema.widgets.find((entry): boolean => entry.name === 'prompt' || entry.name === 'text')
      const prompt = promptWidget === undefined ? '' : display(resolveValue(ctx, ctx.inputs[promptWidget.name]))
      // Resolve ComfyUI link tuples (`[sourceId, slot]`) to their upstream
      // artifact values before handing the inputs to a seam, so a media
      // provider receives the REAL reference (e.g. the t2i image URL feeding an
      // i2v `image` input) rather than the raw link. Widget literals pass
      // through unchanged (resolveValue is identity for non-links).
      const linked: Record<string, unknown> = {}
      // Phase-9 style lexicon: custom prose arrives through the unified REF
      // slot WITH its axis provenance (the source Text Input's `axis` widget),
      // collected per axis here so the Video Generator's Layer-0 supersedence
      // and Layer-1 warning rules see exactly which direction each linked text
      // speaks for. The overall `prompt` tag collects apart (global Layer-0).
      // Untagged sources keep landing in `texts` (today's path).
      const axisTexts = new Map<StyleAxis, string[]>()
      const promptTexts: string[] = []
      for (const [key, value] of Object.entries(ctx.inputs)) {
        const slotType = schema.inputs.find((slot): boolean => slot.name === key)?.type
        // The unified REF slot (the Video Generator's single mixed-modality
        // port) carries an INTERNAL ADAPTER: each link is routed by its
        // SOURCE's declared output type — TEXT-family elements join into the
        // `prompt` key, IMAGE-family elements collect into the ordered
        // `image` array. Those are exactly the two keys promptOf() and
        // imageRefs() consume, so the providers (and the t2v/i2v mode
        // derivation) stay unaware the slots were ever unified. A literal
        // (non-link) value degrades to prompt text.
        if (slotType === REF_SLOT_TYPE) {
          const single = asLink(value)
          const list = asLinkList(value) ?? (single === undefined ? [] : [single])
          const texts: string[] = []
          const refs: unknown[] = []
          for (const link of list) {
            const sourceType = ctx.linkSourceType?.(link[0], link[1])
            const rawAxis = ctx.linkSourceWidget?.(link[0], 'axis')
            const sourceAxis = rawAxis !== undefined && isStyleAxis(rawAxis) ? rawAxis : undefined
            // df13 bundle-as-token: when this firing's token carries TYPED
            // pieces with mixed modality (the storyboard fan-out's [shot text,
            // frame image] bundle), the link-level source output type cannot
            // tell the two apart — route each piece by its OWN declared type
            // (IMAGE → references, TEXT → prompt material) so the shot-plan
            // line reaches `prompt` and the frame reaches `image`.
            const pieces = ctx.resolvePieces?.(link[0], link[1])
            if (pieces !== undefined && pieces.some((piece): boolean => piece.type !== undefined) && new Set(pieces.map((piece): string => (piece.type ?? '').toUpperCase())).size > 1) {
              for (const piece of pieces) {
                const type = (piece.type ?? '').toUpperCase()
                if (type === 'IMAGE') refs.push(piece.artifact)
                else if (type === 'TEXT') {
                  const shown = display(piece.artifact)
                  if (shown !== '') texts.push(shown)
                }
              }
              continue
            }
            const resolved = ctx.resolve(link[0], link[1])
            // A variadic-output source (Cache) delivers an ordered ARRAY through
            // one link; route each element exactly like the whole value would be.
            const elements = Array.isArray(resolved) ? resolved : [resolved]
            for (const element of elements) {
              if (sourceType !== undefined && slotCompatible(sourceType, 'IMAGE')) refs.push(element)
              else if (rawAxis === PROMPT_TAG) promptTexts.push(display(element))
              else if (sourceAxis !== undefined) {
                const bucket = axisTexts.get(sourceAxis)
                if (bucket === undefined) axisTexts.set(sourceAxis, [display(element)])
                else bucket.push(display(element))
              } else texts.push(display(element))
            }
          }
          if (list.length === 0 && value !== undefined && value !== null) {
            const literal = display(value)
            if (literal !== '') texts.push(literal)
          }
          if (texts.length > 0) linked['prompt'] = texts.join('\n\n')
          if (refs.length > 0) linked['image'] = refs
          continue
        }
        // Audio Generator (mechanism pass): its variadic TEXT slot carries TWO
        // roles — an UNTAGGED source is the SCRIPT to speak, while a Text Input
        // carrying an `axis` tag is direction prose (a "prompt"-type text) that
        // owns the synthesis instruction (decision-1 arbitration, the audio
        // cousin of the Video Generator's Layer-0 supersedence). Collect the
        // two roles separately so the TTS provider never has to guess from
        // paragraph order.
        if (schema.classType === 'AudioGenerator' && (slotType === 'TEXT' || slotType === undefined)) {
          const single = asLink(value)
          const links = asLinkList(value) ?? (single === undefined ? [] : [single])
          const scripts: string[] = []
          const directions: string[] = []
          for (const link of links) {
            const resolved = ctx.resolve(link[0], link[1])
            const rawAxis = ctx.linkSourceWidget?.(link[0], 'axis')
            const tagged = rawAxis !== undefined && rawAxis.trim() !== ''
            // A variadic-output source (Cache) delivers an ordered ARRAY through
            // one link; route each element by the same provenance rule.
            const elements = Array.isArray(resolved) ? resolved : [resolved]
            for (const element of elements) {
              const shown = display(element)
              if (shown === '') continue
              if (tagged) directions.push(shown)
              else scripts.push(shown)
            }
          }
          if (links.length === 0 && value !== undefined && value !== null) {
            const literal = display(resolveValue(ctx, value))
            if (literal !== '') scripts.push(literal)
          }
          if (scripts.length > 0) linked[key] = scripts.join('\n\n')
          if (directions.length > 0) linked['styleProse'] = directions.join('\n\n')
          continue
        }
        const list = asLinkList(value)
        const single = list === undefined ? asLink(value) : undefined
        const links = list ?? (single === undefined ? [] : [single])
        // A VARIADIC slot (several links) resolves element-wise in link-creation
        // order. How it composes depends on the slot TYPE:
        //  - TEXT (or a TEXT subtype / wildcard) joins into ONE `\n\n`-separated
        //    string, so promptOf / ctx.text keep seeing plain text;
        //  - a MEDIA slot (IMAGE/VIDEO/AUDIO) stays an ORDERED ARRAY of refs, so
        //    the provider consumes each reference by role and never stringifies a
        //    URL into the prompt (e.g. an Image Generator's several input images).
        const textual = slotType === 'TEXT' || slotType === 'SCRIPT' || slotType === '*' || slotType === undefined
        // Tag-aware routing (media generators only): a linked Text Input that
        // carries a TYPE tag is DIRECTION prose, not material — it must not
        // dilute the slot's plain text (which a non-empty `prompt` widget would
        // clobber outright). Other consumers (TextGenerator context, Cache,
        // SaveOutput) keep today's tag-blind join: for them every linked text
        // is material. Provenance through a Cache is intentionally lost (the
        // Cache card store has no axis of its own).
        if (textual && links.length > 0 && (schema.classType === 'ImageGenerator' || schema.classType === 'VideoGenerator' || FANOUT_IMAGE_CLASSES.has(schema.classType))) {
          const plain: string[] = []
          for (const link of links) {
            const rawAxis = ctx.linkSourceWidget?.(link[0], 'axis')
            const resolved = ctx.resolve(link[0], link[1])
            // A variadic-output source (Cache) delivers an ordered ARRAY through
            // one link; route each element by the same provenance rule.
            const elements = Array.isArray(resolved) ? resolved : [resolved]
            for (const element of elements) {
              const shown = display(element)
              if (shown === '') continue
              if (rawAxis === PROMPT_TAG) promptTexts.push(shown)
              else if (rawAxis !== undefined && isStyleAxis(rawAxis)) {
                const bucket = axisTexts.get(rawAxis)
                if (bucket === undefined) axisTexts.set(rawAxis, [shown])
                else bucket.push(shown)
              } else plain.push(shown)
            }
          }
          if (plain.length > 0) linked[key] = plain.join('\n\n')
          continue
        }
        if (list === undefined) {
          // A single link tuple or a widget literal resolves exactly as before.
          linked[key] = resolveValue(ctx, value)
          continue
        }
        linked[key] = textual ? resolveSlotText(ctx, value) : resolveSlotValues(ctx, value)
      }
      // An EMPTY prompt widget must not clobber a linked prompt slot. The media
      // generators have no `prompt` widget at all (theirs are `mode`/`variant`),
      // so `prompt` resolved to '' and overwrote the upstream text the link had
      // just carried - the seam then saw only `resolved`, and a skill wired into
      // the Image Generator never reached the image prompt. Omit the key instead
      // of blanking it.
      const inputs: Record<string, unknown> = { ...linked, resolved: sections, ...(prompt === '' ? {} : { prompt }) }
      // Phase-9 style lexicon (media generators): expand the node's `stylePick`
      // presets against this run's direction prose. Layer-0: prose on axis X
      // supersedes the preset on axis X, and an overall `prompt`-tagged text
      // supersedes the WHOLE pick (global Layer-0); the prose itself rides the
      // block, so a superseded preset is replaced by the user's words, not
      // merely deleted (reported via `superseded`, non-destructive). Layer-1:
      // antonym collisions yield warn-only `axis:optionId` entries. The
      // direction block rides `styleLexicon`, appended AFTER the user's
      // material by the media provider's prompt assembly.
      let styleSuperseded: readonly string[] | undefined
      let styleWarnings: readonly string[] | undefined
      if (schema.classType === 'VideoGenerator' || schema.classType === 'ImageGenerator' || FANOUT_IMAGE_CLASSES.has(schema.classType)) {
        const custom: AxisText[] = [...axisTexts.entries()]
          .filter(([, list]): boolean => list.some((entry): boolean => entry !== ''))
          .map(([axis, list]): AxisText => ({ axis, text: list.join('\n\n') }))
        const expansion = expandStylePick(parseStylePick(ctx.inputs['stylePick']), custom, promptTexts.join('\n\n'))
        if (expansion.fragment !== '') inputs['styleLexicon'] = expansion.fragment
        if (expansion.superseded.length > 0) styleSuperseded = expansion.superseded
        if (expansion.warnings.length > 0) styleWarnings = expansion.warnings
      }
      if (schema.modality === 'text') {
        const artifact = ctx.text === undefined
          ? cannedText(schema.classType, `generated text from ${sections.length} linked section(s)`)
          : await ctx.text(schema.classType, inputs)
        return { outputs: [artifact], artifact, media: ctx.text === undefined ? 'canned' : 'llm' }
      }
      // D15 availability gate: a non-text generator whose modality has no
      // configured model never emits a silent placeholder — throw so the runner
      // posts the customer_service notice and fails the node `model-unavailable`.
      if (ctx.availability.for(schema.modality) === 'unavailable') {
        throw new ModelUnavailableError(schema.modality ?? 'media', schema.classType)
      }
      // Model-B fan-out: one media call per shot/view, N emissions downstream.
      if (FANOUT_IMAGE_CLASSES.has(schema.classType)) {
        return await runImageFanout(schema, ctx, inputs, styleSuperseded, styleWarnings)
      }
      if (ctx.media === undefined) {
        const artifact = cannedText(schema.classType, `placeholder ${schema.modality ?? 'media'} artifact`)
        return { outputs: [artifact], artifact, media: 'canned' }
      }
      const generation = await ctx.media.generate(schema.classType, inputs, {
        ...(ctx.progress === undefined ? {} : { onProgress: ctx.progress }),
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      })
      const artifact = generation.artifact ?? ''
      return {
        outputs: [artifact],
        artifact,
        media: generation.media ?? 'canned',
        ...(generation.bytes === undefined ? {} : { bytes: generation.bytes }),
        ...(generation.filename === undefined ? {} : { filename: generation.filename }),
        ...(generation.mime === undefined ? {} : { mime: generation.mime }),
        ...(styleSuperseded === undefined ? {} : { styleSuperseded }),
        ...(styleWarnings === undefined ? {} : { styleWarnings }),
      }
    },
  }
}

/**
 * Map a link source's DECLARED output-slot type to the modality the Studio
 * editor renders. Legacy movie-pipeline slot types fold onto their media kind;
 * `*` (Cache replay / Switch fan-out) and unknown types return `undefined` so
 * the caller falls back to extension sniffing.
 */
function modalityOfSourceType(sourceType: string | undefined): string | undefined {
  switch (sourceType) {
    case 'IMAGE':
    case 'STORYBOARD':
      return 'image'
    case 'VIDEO':
    case 'CLIP':
    case 'MOVIE':
      return 'video'
    case 'AUDIO':
      return 'audio'
    case 'TEXT':
    case 'SCRIPT':
    case 'SHOT_PLAN':
    case 'ASSET':
      return 'text'
    default:
      return undefined
  }
}

/**
 * Fallback modality sniff from an artifact's file extension. The ComfyUI
 * `/view?filename=…png&type=output` form keeps the extension INSIDE the query
 * string, so the lookahead also accepts a `?`/`&`/`#` boundary.
 */
function modalityOfArtifact(artifact: string): string | undefined {
  if (/\.(?:png|jpe?g|webp|gif|bmp|avif|svg)(?=$|[?&#])/i.test(artifact)) return 'image'
  if (/\.(?:mp4|webm|mov|mkv|m4v|avi)(?=$|[?&#])/i.test(artifact)) return 'video'
  if (/\.(?:mp3|wav|ogg|opus|flac|m4a|aac)(?=$|[?&#])/i.test(artifact)) return 'audio'
  return undefined
}

/** Build the handler for one combiner class (pure function, no model call). */
function combinerHandler(schema: MovieNodeSchema): NodeHandler {
  return {
    async run(ctx: NodeHandlerContext): Promise<NodeHandlerOutput> {
      if (schema.classType === 'Cache') return runCache(ctx)
      if (schema.classType === 'TextSplit') return runTextSplit(schema, ctx)
      // One flat parts list: single-link slots resolve alone, and an array
      // artifact from a variadic-output source (Cache) splices into the list.
      const parts = schema.inputs.flatMap((slot): unknown[] => resolveSlotValues(ctx, ctx.inputs[slot.name]))
      if (schema.classType === 'TextMerge') {
        const merged = parts.map((part): string => display(part)).filter((text): boolean => text !== '').join('\n\n')
        return { outputs: [merged], artifact: merged }
      }
      if (schema.classType === 'MediaConcat') {
        const present = parts.filter((part): boolean => part !== undefined && part !== null && part !== '')
        const refs = present.map((part): string => display(part))
        // Real montage: ffmpeg-concat the resolved clip files into ONE mp4. The
        // bytes ride the P8-M3 echo path (the runner persists `6-montage.mp4`
        // and posts the playable gadget), so the chatroom gets a single film
        // instead of a canned `[concat N part(s)]` placeholder.
        const assembled = await assembleMontage(refs, ctx.resolveLocalFile, 'montage.mp4', ctx.signal)
        if (assembled !== undefined) {
          return {
            outputs: [assembled.filename],
            artifact: `Assembled ${String(refs.length)} clip(s) into the final film`,
            media: 'concat',
            modality: 'video',
            bytes: assembled.bytes,
            filename: assembled.filename,
            mime: assembled.mime,
          }
        }
        // Nothing resolvable locally (offline / no room / ffmpeg absent): keep
        // the placeholder so the run still terminates with a human note.
        const artifact = `[concat ${String(present.length)} media part(s)] ${refs.join(' + ')}`
        return { outputs: [artifact], artifact, media: 'canned' }
      }
      // SaveOutput: terminal passthrough — the linked artifact is the run output.
      // The executed frame INHERITS the upstream artifact's modality: stamping
      // this node's own schema modality ('video') made the Studio editor render
      // an image artifact inside a <video> player and buried text in the JSON
      // dump. Prefer the inbound link's declared source-slot type; fall back to
      // extension sniffing (a Cache/Switch replay carries the `*` slot type).
      const saved = parts[0]
      const artifact = display(saved)
      const firstLink = asLinkList(ctx.inputs['media'])?.[0] ?? asLink(ctx.inputs['media'])
      const sourceType = firstLink === undefined ? undefined : ctx.linkSourceType?.(firstLink[0], firstLink[1])
      const modality = modalityOfSourceType(sourceType) ?? modalityOfArtifact(artifact)
      return {
        outputs: [],
        artifact,
        media: 'canned',
        ...(modality === undefined ? {} : { modality }),
        // Human echo: SaveOutput is a terminal PASSTHROUGH — its artifact is the
        // upstream output already posted by its producer (the assembled film
        // rides a playable video gadget), so re-echoing it as `[SaveOutput] <ref>`
        // is redundant machine noise. Post nothing.
        echo: false,
      }
    },
  }
}

/**
 * df18 Text Split: deterministic fan-out of the linked text into TEXT tokens.
 * No model call, no availability gate, no room echo — each piece rides its own
 * single-piece token downstream (Model-B, priority `-index`) so every
 * single-slot node fires once per piece. An unlinked or un-splittable text
 * fails the run loudly HERE rather than emitting zero tokens silently.
 */
function runTextSplit(schema: MovieNodeSchema, ctx: NodeHandlerContext): NodeHandlerOutput {
  const parts = resolveSlotValues(ctx, ctx.inputs['in'])
  const material = parts
    .map((part): string => display(part))
    .filter((text): boolean => text !== '')
    .join('\n\n')
  if (material === '') {
    throw new Error(
      'Text Split: no text linked — connect a TEXT output (Text Input, Text Generator, Cache…) to the `in` slot',
    )
  }
  const ruleWidget = schema.widgets.find((widget): boolean => widget.name === 'rule')
  const rawRule = String(ctx.inputs['rule'] ?? ruleWidget?.default ?? 'lines')
  const rule = rawRule === 'paragraphs' || rawRule === 'markers' ? rawRule : 'lines'
  const pieces = splitText(material, rule, fanoutCap(schema, ctx.inputs))
  if (pieces.length === 0) {
    throw new Error(`Text Split: the '${rule}' rule found no pieces in the linked text — check the rule against the text shape`)
  }
  return {
    // Legacy batch-walk parity: the piece list as the slot-0 array (the
    // dataflow core ignores this and emits one token per `fanout` item).
    outputs: [pieces],
    artifact: `[Text Split] ${String(pieces.length)} piece(s)`,
    fanout: pieces.map(
      (piece): NodeFanoutItem => ({ artifact: piece, text: piece, pieceType: 'TEXT', silent: true }),
    ),
  }
}

/**
 * The Cache node: record every arriving upstream artifact as a persistent
 * card, then replay ALL stored cards downstream through the variadic `media`
 * output slot, in card order (the order the editor's shuffle-drag maintains).
 *
 * One arrival from one upstream node = ONE card; the card holds every piece
 * that arrival delivered (a Cache-to-Cache edge arrives with the upstream's
 * whole replay list as a multi-piece card). Cards accumulate across runs in
 * the runner-bound `ctx.cache` store; without a store (offline verification)
 * this run's arrivals degrade into ephemeral cards numbered from 1.
 *
 * df19 typed recording: when the runtime exposes the piece seam
 * (`ctx.resolvePieces`, the dataflow engine), each card piece keeps its OWN
 * artifact type plus the bundle/role tags it arrived with — a storyboard
 * bundle [TEXT shotline, IMAGE frame] is stored assembled, so its replay
 * re-emits as the same bundle and the downstream i2v call still sees its
 * per-clip prompt. The batch runner has no piece seam and keeps the
 * link-level source-type recording (T11/T12 parity).
 *
 * df19 replace mode: `onRerun: 'replace'` drops the prior-run cards of each
 * arriving source before recording (once per source per run — the binding
 * guards repeats, so a streaming fan-out still accumulates this run's items).
 */
function runCache(ctx: NodeHandlerContext): NodeHandlerOutput {
  const single = asLink(ctx.inputs['in'])
  const links = asLinkList(ctx.inputs['in']) ?? (single === undefined ? [] : [single])
  const arrivals: CacheArrival[] = []
  for (const link of links) {
    const sourceName = ctx.nodeTitle?.(link[0]) ?? link[0]
    const pieces = ctx.resolvePieces?.(link[0], link[1])
    if (pieces !== undefined) {
      const typed = pieces
        .filter((piece): boolean => piece.artifact !== '')
        .map((piece): CachePiece => ({
          artifact: piece.artifact,
          ...(piece.type === undefined ? {} : { sourceType: piece.type }),
          ...(piece.bundle === undefined ? {} : { bundle: piece.bundle }),
          ...(piece.role === undefined ? {} : { role: piece.role }),
        }))
      if (typed.length > 0) arrivals.push({ sourceName, pieces: typed })
      continue
    }
    const resolved = ctx.resolve(link[0], link[1])
    const elements = (Array.isArray(resolved) ? resolved : [resolved])
      .map((entry): string => display(entry))
      .filter((text): boolean => text !== '')
    if (elements.length === 0) continue
    const sourceType = ctx.linkSourceType?.(link[0], link[1])
    arrivals.push({
      sourceName,
      pieces: elements.map((artifact): CachePiece => (sourceType === undefined ? { artifact } : { artifact, sourceType })),
    })
  }
  const cache = ctx.cache
  const replace = String(ctx.inputs['onRerun'] ?? 'append') === 'replace' ? cache?.replaceBySource : undefined
  let cards: CacheCard[]
  if (cache === undefined) {
    cards = arrivals.map((arrival, index): CacheCard => ({ seq: index + 1, sourceName: arrival.sourceName, arrivedAt: Date.now(), pieces: arrival.pieces }))
  } else if (replace === undefined) {
    cards = cache.append(arrivals)
  } else {
    // Replace per SOURCE (a multi-link zip firing can carry several); both
    // store calls return the full list, so the last one is authoritative.
    // With no arrivals this degrades to a read (append of nothing), keeping
    // the historical replay-everything behavior.
    cards = cache.append([])
    const bySource = new Map<string, CacheArrival[]>()
    for (const arrival of arrivals) {
      const group = bySource.get(arrival.sourceName)
      if (group === undefined) bySource.set(arrival.sourceName, [arrival])
      else group.push(arrival)
    }
    for (const [sourceName, group] of bySource) cards = cache.replaceBySource!(sourceName, group)
  }
  // The variadic output slot's artifact IS the ordered replay list; downstream
  // resolveSlotValues splices it into the consumer's ordered value list.
  const replay = cards.flatMap((card): string[] => card.pieces.map((piece): string => piece.artifact))
  const artifact = `[cache ${String(cards.length)} card(s), ${String(replay.length)} item(s)]`
  // Human echo: a Cache is an INTERNAL checkpoint — the frames/clips it stores
  // were already posted by their producing nodes, so its per-firing machine tag
  // (`[Cache] [cache N card(s), M item(s)]`) is redundant noise. Post nothing.
  return { outputs: [replay], artifact, media: 'canned', echo: false }
}

/**
 * Build the handler for one control class (df14). A control node produces no
 * artifact of its own: it forwards the incoming token down the branch an
 * out-of-process boolean condition skill selects (§7.7 — never in-graph eval).
 */
function controlHandler(schema: MovieNodeSchema): NodeHandler {
  return {
    async run(ctx: NodeHandlerContext): Promise<NodeHandlerOutput> {
      if (schema.classType === 'Switch') return runSwitch(ctx)
      if (schema.classType === 'Loop') return runLoop(ctx)
      if (schema.classType === 'Import') return runImport(ctx)
      throw new Error(`control node ${schema.classType} has no handler`)
    },
  }
}

/**
 * The Switch node (df14a, N-way exclusive): resolve the incoming token, pick
 * EXACTLY ONE fan-out edge, and forward the token down only that edge's output
 * slot. The canvas shows a single merged source handle; each wired edge keeps a
 * distinct internal slot index (its "sequence number"), supplied by the runtime
 * as `ctx.outputBranches`. Every non-selected slot carries an empty artifact,
 * which the runtimes' emission builder filters out, so exactly one branch fires
 * — the emission `slot` is already the routing primitive, no engine change is
 * needed.
 *
 * Selection, in priority order:
 *  1. a `branch` widget >= 0 pins the route to that sequence number ( bypassing
 *     the skill — deterministic debugging / failure localization);
 *  2. otherwise the run's `controlVerdict` seam (an imported out-of-process
 *     boolean skill, §7.7 — never in-graph eval) is polled once per branch in
 *     sequence order and the FIRST true wins; the skill sees
 *     `{ input, branch, branches }` so an N-way condition can pick one edge;
 *  3. with no seam wired (offline) the token passes through branch 0, so an
 *     unconfigured Switch behaves as a wire.
 *
 * If the skill rejects EVERY branch the run fails loudly — exclusive routing
 * means exactly one edge must fire, so a silent drop would hide the mis-route.
 */
async function runSwitch(ctx: NodeHandlerContext): Promise<NodeHandlerOutput> {
  const values = resolveSlotValues(ctx, ctx.inputs['in'])
  const passthrough: unknown = values.length === 1 ? values[0] : values
  const text = values
    .map((entry): string => display(entry))
    .filter((entry): boolean => entry !== '')
    .join('\n\n')

  // The wired fan-out edges' sequence numbers, ascending. A runtime that knows
  // the graph (the dataflow core) supplies them; the deprecated batch walk does
  // not, so fall back to the nominal 2-way `true`/`false` slots — a 2-edge Switch
  // then behaves exactly as the legacy binary router.
  const branches: readonly number[] =
    ctx.outputBranches !== undefined && ctx.outputBranches.length > 0 ? ctx.outputBranches : [0, 1]
  const width = branches.reduce((widest, slot): number => Math.max(widest, slot), 0) + 1

  // A `branch` widget >= 0 pins the route, bypassing the condition skill.
  const forcedRaw = Number(ctx.inputs['branch'] ?? -1)
  const forced = Number.isInteger(forcedRaw) ? forcedRaw : -1

  let selected: number
  if (forced >= 0) {
    if (!branches.includes(forced)) {
      throw new Error(`Switch: forced branch ${forced} is not wired (wired sequence numbers: ${branches.join(', ')})`)
    }
    selected = forced
  } else if (ctx.controlVerdict === undefined) {
    // No seam (offline / no market+room): inert wire to the first branch.
    selected = branches[0] as number
  } else {
    // One boolean decision per branch, in sequence order; the FIRST true wins.
    selected = -1
    for (const branch of branches) {
      const chosen = await ctx.controlVerdict({ input: text, branch, branches: branches.length })
      if (chosen) {
        selected = branch
        break
      }
    }
    if (selected < 0) {
      throw new Error(
        `Switch: no branch selected — the condition skill returned false for all ${branches.length} branch(es) (sequence numbers: ${branches.join(', ')}); exclusive routing requires exactly one`,
      )
    }
  }

  const outputs: unknown[] = new Array<unknown>(width).fill('')
  outputs[selected] = passthrough
  const artifact = `[switch → ${selected} of ${branches.length}${forced >= 0 ? ' forced' : ''}] ${text}`
  return { outputs, artifact, media: 'canned' }
}

/**
 * The Loop node on the BATCH runtime (df14b). The batch walk holds no per-node
 * firing state and rejects every cycle (df14c keeps guarded-cycle admission
 * dataflow-only), so a Loop here degenerates to a passthrough: the request
 * sequence forwards to `out` (slot 0) with no recurrence and an empty `result`
 * (slot 1, filtered out by the emission builder). The real stateful
 * orchestrator — one request per pass, feedback threading, the boolean exit
 * guard — lives in the dataflow core (`dataflow/cores.ts`), the only runtime
 * that admits the guarded `feedback` back-edge.
 */
function runLoop(ctx: NodeHandlerContext): NodeHandlerOutput {
  const values = resolveSlotValues(ctx, ctx.inputs['in'])
  const passthrough: unknown = values.length === 1 ? values[0] : values
  const text = values
    .map((entry): string => display(entry))
    .filter((entry): boolean => entry !== '')
    .join('\n\n')
  return { outputs: [passthrough, ''], artifact: `[loop passthrough] ${text}`, media: 'canned' }
}

/**
 * The Import node on the BATCH runtime (df17b). Calling a compiled subroutine
 * needs the nested token engine + entry/exit binding, which only the dataflow
 * runtime provides (`dataflow/subroutine-runner.ts`), so the deprecated batch
 * walk degenerates to a passthrough of the argument tokens on `out`. The real
 * subroutine call — arity-checked, adapter-resolved, never inline code (§7.7) —
 * lives in the dataflow Import core.
 */
function runImport(ctx: NodeHandlerContext): NodeHandlerOutput {
  const values = resolveSlotValues(ctx, ctx.inputs['in'])
  const passthrough: unknown = values.length === 1 ? values[0] : values
  const text = values
    .map((entry): string => display(entry))
    .filter((entry): boolean => entry !== '')
    .join('\n\n')
  return { outputs: [passthrough], artifact: `[import passthrough] ${text}`, media: 'canned' }
}

/**
 * The Tool node on the BATCH runtime (df16). Spawning an env-scrubbed child
 * needs the dataflow `ToolStep` seam, which only the token runtime wires
 * (`dataflow/cores.ts` makeToolCore), so the deprecated batch walk degenerates
 * to a passthrough of the trigger tokens on `stdout`. The real local-command
 * execution — static-widget command, bash/ffmpeg, env-scrubbed child — lives in
 * the dataflow Tool core.
 */
function runTool(ctx: NodeHandlerContext): NodeHandlerOutput {
  const values = resolveSlotValues(ctx, ctx.inputs['in'])
  const passthrough: unknown = values.length === 1 ? values[0] : values
  const executable = display(ctx.inputs['executable'] ?? 'bash')
  return {
    outputs: [passthrough],
    artifact: `[tool ${executable} passthrough — the batch runtime has no local-tool seam]`,
    media: 'canned',
  }
}

/** Build the (batch passthrough) handler for the Tool class (df16). */
function toolHandler(_schema: MovieNodeSchema): NodeHandler {
  return {
    async run(ctx: NodeHandlerContext): Promise<NodeHandlerOutput> {
      return runTool(ctx)
    },
  }
}

/** Build the handler for one functional class by family dispatch (D4). */
function handlerForSchema(schema: MovieNodeSchema): NodeHandler {
  // df16: the CLI Tool node sits in the combiner family (Utilities palette)
  // but runs a LOCAL command, not a model — give it a dedicated (batch
  // passthrough) handler.
  if (schema.classType === 'ToolRunner') return toolHandler(schema)
  switch (schema.family) {
    case 'source': return sourceHandler(schema)
    case 'generator': return generatorHandler(schema)
    case 'combiner': return combinerHandler(schema)
    case 'control': return controlHandler(schema)
    default: throw new Error(`functional node ${schema.classType} has no family`)
  }
}

/** The built-in handlers for all fifteen functional class types. */
export const BUILTIN_NODE_HANDLERS: Readonly<Record<string, NodeHandler>> = Object.fromEntries(
  FUNCTIONAL_NODES.map((schema): [string, NodeHandler] => [schema.classType, handlerForSchema(schema)]),
)

// Activation: contribute the built-in handlers to the executor handler registry
// (D1). Importing this module is the gateway's activation step; future plugins
// call registerNodeHandlers() the same way.
registerNodeHandlers(BUILTIN_NODE_HANDLERS)
