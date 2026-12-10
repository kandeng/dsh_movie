/**
 * Style lexicon verifier (Phase-9 editor design).
 *
 * Headless guard for the pre-built direction dictionary and its pure expansion
 * helpers — the single source of truth shared by the Studio picker (client)
 * and the VideoGenerator adapter (executor). Dictionary CONTENT is expected to
 * evolve, so the checks assert invariants (uniqueness, ordering, budget,
 * arbitration semantics) rather than specific entries. Pure protocol checks —
 * no host required.
 *
 * Asserts:
 *  - dictionary shape: five axes in the fixed assembly order; every option has
 *    a globally unique id, a non-empty locale-free English fragment, and
 *    label/desc i18n keys; single-select within an axis;
 *  - parseStylePick: tolerant of malformed JSON, unknown axes and unknown
 *    option ids (all drop silently; valid entries survive);
 *  - expandStylePick assembly: fragments join in fixed axis order AFTER the
 *    user's prose (the adapter appends the block last);
 *  - Layer-0: custom prose bound to axis X supersedes the preset on axis X
 *    (reported, non-destructive) while other axes keep injecting; the prose
 *    itself rides the block (superseding replaces, not deletes);
 *  - global Layer-0: an overall `prompt`-tagged text supersedes EVERY picked
 *    preset and rides the block ahead of per-axis prose;
 *  - Layer-1: an antonym appearing in ANY custom prose yields a warn-only
 *    `axis:optionId` entry WITHOUT suppressing the fragment;
 *  - budget: an over-long assembly drops trailing axes (camera first) until it
 *    fits FRAGMENT_BUDGET; a single over-long fragment still ships intact.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-style-lexicon.ts
 */

import {
  FRAGMENT_BUDGET,
  PROMPT_TAG,
  STYLE_AXES,
  STYLE_OPTIONS,
  expandStylePick,
  isDirectionTag,
  isStyleAxis,
  parseStylePick,
  styleOption,
  type StylePick,
} from '../../protocol/src/index.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

// ── 1. dictionary shape ──

check('STYLE_AXES is the five-axis fixed assembly order', STYLE_AXES.join(',') === 'style,palette,composition,rhythm,camera', STYLE_AXES.join(','))

const allOptions = STYLE_AXES.flatMap((axis): { axis: string; id: string }[] => STYLE_OPTIONS[axis].map((option): { axis: string; id: string } => ({ axis, id: option.id })))
check('every axis declares at least two options', STYLE_AXES.every((axis): boolean => STYLE_OPTIONS[axis].length >= 2))
check(
  'option ids are globally unique across axes',
  new Set(allOptions.map((entry): string => entry.id)).size === allOptions.length,
  `got ${allOptions.length} options`,
)
check(
  'every option carries a non-empty English fragment + i18n label/desc keys',
  STYLE_AXES.every((axis): boolean =>
    STYLE_OPTIONS[axis].every((option): boolean =>
      option.fragment.trim() !== '' && option.labelKey !== '' && option.descKey !== ''),
  ),
)
check(
  'fragments are locale-free ASCII (never translated for the model)',
  STYLE_AXES.every((axis): boolean =>
    STYLE_OPTIONS[axis].every((option): boolean => /^[\x20-\x7E]+$/.test(option.fragment)),
  ),
)
check('isStyleAxis accepts the five axes and rejects anything else', STYLE_AXES.every((axis): boolean => isStyleAxis(axis)) && !isStyleAxis('lighting') && !isStyleAxis(''))

// ── 2. tolerant parse of the stylePick widget ──

check('parseStylePick: empty / non-string yields {}', Object.keys(parseStylePick('')).length === 0 && Object.keys(parseStylePick(undefined)).length === 0)
check('parseStylePick: malformed JSON yields {} (never throws)', Object.keys(parseStylePick('{oops')).length === 0)
const stale = parseStylePick('{"style":"vintage-film","lighting":"nope","camera":"telephoto","rhythm":42}')
check(
  'parseStylePick drops unknown axes, unknown ids and non-string values',
  Object.keys(stale).join(',') === 'style' && stale['style'] === 'vintage-film',
  JSON.stringify(stale),
)

// ── 3. assembly order ──

const fullPick: StylePick = { camera: 'handheld', style: 'documentary', rhythm: 'fast-cut' }
const expanded = expandStylePick(fullPick, [])
const expectedOrder = ['documentary', 'fast-cut', 'handheld']
  .map((token): string => {
    const hit = allOptions
      .map((entry) => styleOption(entry.axis as (typeof STYLE_AXES)[number], entry.id))
      .find((option) => option !== undefined && option.fragment.includes(token))
    return hit?.fragment ?? ''
  })
  .join('; ')
check('fragments assemble in fixed axis order regardless of pick insertion order', expanded.fragment === expectedOrder, expanded.fragment)
check('an empty pick expands to an empty block with no reports', expandStylePick({}, []).fragment === '' && expandStylePick({}, []).superseded.length === 0)

// ── 4. Layer-0: deterministic axis supersedence ──

const layer0 = expandStylePick({ style: 'documentary', camera: 'handheld' }, [{ axis: 'style', text: 'shoot it like a Wong Kar-wai fever dream' }])
check('Layer-0: custom prose on axis X supersedes the preset on X (reported, non-destructive)', layer0.superseded.join(',') === 'documentary' && !layer0.fragment.includes('documentary'), JSON.stringify(layer0))
check('Layer-0: other axes keep injecting normally', layer0.fragment.includes('handheld'), layer0.fragment)
const merged = expandStylePick({ camera: 'handheld' }, [
  { axis: 'style', text: 'first custom line' },
  { axis: 'palette', text: 'second axis text' },
])
check(
  'Layer-0: prose on OTHER axes does not supersede a preset on camera (both texts still feed Layer-1)',
  merged.superseded.length === 0 && merged.fragment.includes('handheld'),
  JSON.stringify(merged),
)
check(
  'Layer-0: the custom prose itself rides the block (superseding replaces the fragment, not deletes it)',
  merged.fragment.startsWith('first custom line; second axis text;'),
  merged.fragment,
)

// ── 4b. global Layer-0: the overall `prompt` tag ──

check(
  'isDirectionTag accepts the prompt tag and the five axes, rejects material and unknown tags',
  isDirectionTag(PROMPT_TAG) && STYLE_AXES.every((axis): boolean => isDirectionTag(axis)) && !isDirectionTag('') && !isDirectionTag('lighting') && !isStyleAxis(PROMPT_TAG),
)
const global0 = expandStylePick({ style: 'documentary', camera: 'handheld' }, [], 'moody neon night overall')
check(
  'global Layer-0: prompt-tagged prose supersedes EVERY picked preset (fixed axis order)',
  global0.superseded.join(',') === 'documentary,handheld',
  JSON.stringify(global0.superseded),
)
check(
  'global Layer-0: the overall direction rides the block alone (no preset fragment survives)',
  global0.fragment === 'moody neon night overall',
  global0.fragment,
)
const mixedGlobal = expandStylePick({ camera: 'handheld' }, [{ axis: 'style', text: 'per-axis line' }], 'overall line')
check(
  'global Layer-0: overall direction rides BEFORE per-axis prose; the remaining preset still supersedes',
  mixedGlobal.fragment === 'overall line; per-axis line' && mixedGlobal.superseded.join(',') === 'handheld',
  JSON.stringify(mixedGlobal),
)
check('global Layer-0: an empty prompt text changes nothing (two-arg call parity)', expandStylePick({ style: 'documentary' }, [], '').fragment === expandStylePick({ style: 'documentary' }, []).fragment)

// ── 5. Layer-1: warn-only lexical collision ──

const layer1 = expandStylePick({ rhythm: 'slow-lingering' }, [{ axis: 'style', text: 'a FAST, quick-cut music video' }])
check('Layer-1: an antonym in ANY custom prose yields a warn-only axis:optionId entry', layer1.warnings.join(',') === 'rhythm:slow-lingering', JSON.stringify(layer1.warnings))
check('Layer-1: the warned fragment still ships (warn-only, never suppresses)', layer1.fragment.includes('long takes'), layer1.fragment)
const quiet = expandStylePick({ rhythm: 'slow-lingering' }, [{ axis: 'style', text: 'a calm contemplative tone' }])
check('Layer-1: no antonym overlap means no warnings', quiet.warnings.length === 0)

// ── 6. budget: trailing axes drop first ──

const everything: StylePick = {}
for (const axis of STYLE_AXES) everything[axis] = STYLE_OPTIONS[axis][0]!.id
const fat = expandStylePick(everything, [])
check('budget: the assembled block never exceeds FRAGMENT_BUDGET', fat.fragment.length <= FRAGMENT_BUDGET, `len ${fat.fragment.length}`)
const kept = STYLE_AXES.filter((axis): boolean => fat.fragment.includes(STYLE_OPTIONS[axis][0]!.fragment))
check(
  'budget: drops happen from the trailing end of the fixed axis order (prefix kept)',
  kept.join(',') === STYLE_AXES.slice(0, kept.length).join(','),
  `kept ${kept.join(',')}`,
)
const solo: StylePick = { style: STYLE_OPTIONS['style'][0]!.id }
const soloFragment = STYLE_OPTIONS['style'][0]!.fragment
check(
  'budget: a single over-long fragment still ships intact (truncating mid-line would mislead)',
  expandStylePick(solo, []).fragment === soloFragment,
)

process.stdout.write(failures === 0 ? '\nAll style-lexicon checks passed.\n' : `\n${failures} check(s) FAILED.\n`)
process.exit(failures === 0 ? 0 : 1)
