/**
 * The style lexicon (Phase-9 editor design): a pre-built dictionary of cinematic
 * direction options across five orthogonal axes — 风格 (style), 配色 (palette),
 * 构图 (composition), 节奏 (rhythm), 相机 (camera).
 *
 * Three strings per option, deliberately separate:
 *  - `id`       stable machine key stored on the node (`stylePick` widget);
 *  - `labelKey` / `descKey` Chinese i18n keys the Studio editor translates for
 *    humans (21 locales); NEVER sent to the model;
 *  - `fragment` a locale-free, terse English direction line that IS sent to the
 *    model, appended AFTER the user's own prose so user text keeps primacy.
 *
 * Each option also carries `tags` (what it means) and `antonyms` (what it
 * excludes) for the Layer-1 warn-only conflict check against custom Text Input
 * prose. Layer-0 (deterministic) supersedence needs no tags: a custom text
 * bound to axis X (the Text Input's `axis` widget) always supersedes the
 * selected preset on axis X for that run.
 *
 * This module is the SINGLE source of truth: the Studio editor imports it for
 * the picker, the executor imports it for prompt expansion, so picker and
 * injection can never drift. Content is expected to evolve — keep entries
 * append-only where possible (ids persist in saved graphs).
 */

/** The five direction axes, in deterministic assembly order. */
export const STYLE_AXES = ['style', 'palette', 'composition', 'rhythm', 'camera'] as const

/** One direction axis id. */
export type StyleAxis = (typeof STYLE_AXES)[number]

/** Chinese axis label keys (the i18n convention: source text is the key). */
export const STYLE_AXIS_LABEL_KEYS: Readonly<Record<StyleAxis, string>> = {
  style: '风格',
  palette: '配色',
  composition: '构图',
  rhythm: '节奏',
  camera: '相机',
}

/** One pre-built direction option. */
export interface StyleOption {
  /** Stable machine id persisted in the node's `stylePick` widget. */
  id: string
  /** Chinese i18n key of the human-facing name. */
  labelKey: string
  /** Chinese i18n key of the human-facing description. */
  descKey: string
  /** Locale-free terse direction line injected into the model prompt. */
  fragment: string
  /** What the option means (Layer-1 lexical matching). */
  tags: readonly string[]
  /** What the option excludes (Layer-1 warn-only conflict matching). */
  antonyms: readonly string[]
}

/** The dictionary: options per axis, single-select within an axis. */
export const STYLE_OPTIONS: Readonly<Record<StyleAxis, readonly StyleOption[]>> = {
  style: [
    {
      id: 'vintage-film',
      labelKey: '复古胶片',
      descKey: '褪色暖调、可见颗粒与柔光晕，仿旧胶片质感。',
      fragment: 'vintage film look: faded warm grade, visible grain, soft halation',
      tags: ['vintage', 'film', 'grain', 'faded', 'retro'],
      antonyms: ['vivid', 'saturated', 'modern', 'clean', 'sharp'],
    },
    {
      id: 'cyberpunk-neon',
      labelKey: '赛博霓虹',
      descKey: '雨夜街面与品红-青蓝霓虹光，赛博朋克黑色电影氛围。',
      fragment: 'cyberpunk neon noir: rain-slick streets, magenta-cyan neon glow',
      tags: ['cyberpunk', 'neon', 'noir', 'rain'],
      antonyms: ['natural', 'daylight', 'pastoral', 'rustic'],
    },
    {
      id: 'documentary',
      labelKey: '纪实写实',
      descKey: '自然光、非摆拍构图与真实色彩，纪录片质感。',
      fragment: 'documentary realism: natural light, unposed framing, true-to-life color',
      tags: ['documentary', 'natural', 'realistic'],
      antonyms: ['stylized', 'painterly', 'neon'],
    },
    {
      id: 'ink-wash',
      labelKey: '水墨国风',
      descKey: '水墨晕染、留白与笔触纹理，国风画意影像。',
      fragment: 'Chinese ink-wash painting style: monochrome gradients, negative space, brush texture',
      tags: ['ink', 'wash', 'monochrome', 'chinese'],
      antonyms: ['saturated', 'neon', 'vivid'],
    },
  ],
  palette: [
    {
      id: 'warm-faded',
      labelKey: '暖调褪色',
      descKey: '低对比、琥珀色高光的温暖褪色色彩。',
      fragment: 'warm faded palette: low contrast, amber highlights',
      tags: ['warm', 'faded', 'amber'],
      antonyms: ['cold', 'blue', 'vivid', 'saturated'],
    },
    {
      id: 'vivid-saturated',
      labelKey: '高饱和',
      descKey: '鲜明饱和的原色与高对比画面。',
      fragment: 'vivid saturated palette: punchy primary colors, high contrast',
      tags: ['vivid', 'saturated', 'punchy'],
      antonyms: ['faded', 'muted', 'pastel', 'monochrome'],
    },
    {
      id: 'mono-noir',
      labelKey: '黑白黑色电影',
      descKey: '深阴影与银色高光的黑白影调。',
      fragment: 'black-and-white noir palette: deep shadows, silver highlights',
      tags: ['black', 'white', 'monochrome', 'noir'],
      antonyms: ['colorful', 'vivid', 'saturated', 'warm'],
    },
  ],
  composition: [
    {
      id: 'wide-establishing',
      labelKey: '大全景',
      descKey: '主体渺小、大景深的建置式全景构图。',
      fragment: 'wide establishing compositions: subject small in frame, deep depth of field',
      tags: ['wide', 'establishing', 'landscape'],
      antonyms: ['close-up', 'intimate', 'macro'],
    },
    {
      id: 'close-intimate',
      labelKey: '特写亲近',
      descKey: '浅景深、贴近 face 的特写构图。',
      fragment: 'intimate close-ups: shallow depth of field, face-level framing',
      tags: ['close-up', 'intimate', 'shallow'],
      antonyms: ['wide', 'establishing', 'aerial'],
    },
    {
      id: 'symmetric',
      labelKey: '对称构图',
      descKey: '中心对称、几何平衡的画面构成。',
      fragment: 'symmetric center-frame composition: balanced geometry',
      tags: ['symmetric', 'centered', 'balanced'],
      antonyms: ['asymmetric', 'tilted', 'dutch'],
    },
  ],
  rhythm: [
    {
      id: 'slow-lingering',
      labelKey: '舒缓长镜头',
      descKey: '长镜头停留与轻柔转场的舒缓节奏。',
      fragment: 'slow lingering rhythm: long takes, gentle transitions',
      tags: ['slow', 'long take', 'lingering'],
      antonyms: ['fast', 'quick', 'rapid', 'cut'],
    },
    {
      id: 'fast-cut',
      labelKey: '快切剪辑',
      descKey: '快速剪切与突兀转场的紧凑节奏。',
      fragment: 'fast-cut rhythm: quick edits, abrupt transitions',
      tags: ['fast', 'quick', 'cut', 'rapid'],
      antonyms: ['slow', 'lingering', 'long take'],
    },
  ],
  camera: [
    {
      id: 'handheld',
      labelKey: '手持跟拍',
      descKey: '细微晃动、有机运动的手持摄影。',
      fragment: 'handheld camera: subtle shake, organic movement',
      tags: ['handheld', 'shake', 'organic'],
      antonyms: ['stable', 'smooth', 'gimbal', 'aerial'],
    },
    {
      id: 'dolly-smooth',
      labelKey: '平稳推轨',
      descKey: '稳定横向推移的推轨运镜。',
      fragment: 'smooth dolly moves: stable lateral tracking',
      tags: ['dolly', 'smooth', 'tracking', 'stable'],
      antonyms: ['handheld', 'shake', 'shaky'],
    },
    {
      id: 'drone-aerial',
      labelKey: '航拍俯瞰',
      descKey: '高空俯瞰视界与缓慢揭示的航拍运镜。',
      fragment: 'aerial drone shots: high overhead vistas, slow reveals',
      tags: ['aerial', 'drone', 'overhead'],
      antonyms: ['ground', 'close-up', 'intimate'],
    },
  ],
}

/** Total character budget for the injected direction block (model prompt economy). */
export const FRAGMENT_BUDGET = 400

/** Parsed `stylePick` widget value: axis -> option id. */
export type StylePick = Partial<Record<StyleAxis, string>>

/** Custom prose bound to an axis (a Text Input whose `axis` widget is set). */
export interface AxisText {
  axis: StyleAxis
  text: string
}

/** Result of expanding one node's pick against the run's custom axis texts. */
export interface StyleExpansion {
  /** The direction block appended after the user's prose ('' when nothing applies). */
  fragment: string
  /** Option ids superseded by custom axis prose this run (Layer-0). */
  superseded: string[]
  /** `axis:optionId` pairs whose antonyms collide with custom prose (Layer-1, warn-only). */
  warnings: string[]
}

/** True when the value is a declared axis id. */
export function isStyleAxis(value: string): value is StyleAxis {
  return (STYLE_AXES as readonly string[]).includes(value)
}

/**
 * The OVERALL-direction tag (the Text Input `axis` widget's `prompt` option):
 * prose that speaks for EVERY axis at once, i.e. the global Layer-0 —
 * downstream it supersedes the whole style pick of the run's Image/Video
 * Generator and owns the Audio Generator's synthesis instruction.
 */
export const PROMPT_TAG = 'prompt'

/** True when a Text Input `axis` value tags the prose as DIRECTION (the
 *  overall `prompt` tag or one of the five axes) rather than material. */
export function isDirectionTag(value: string): boolean {
  return value === PROMPT_TAG || isStyleAxis(value)
}

/** Look up one option by axis + id, or `undefined`. */
export function styleOption(axis: StyleAxis, id: string): StyleOption | undefined {
  return STYLE_OPTIONS[axis].find((option): boolean => option.id === id)
}

/**
 * Parse the `stylePick` widget's JSON string tolerantly: malformed or stale
 * payloads (unknown axis / unknown option id) drop silently so a hand-edited or
 * down-migrated graph can never fail a run.
 */
export function parseStylePick(raw: unknown): StylePick {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const pick: StylePick = {}
  for (const [axis, id] of Object.entries(parsed as Record<string, unknown>)) {
    if (isStyleAxis(axis) && typeof id === 'string' && styleOption(axis, id) !== undefined) {
      pick[axis] = id
    }
  }
  return pick
}

/**
 * Expand one node's pick into the injected direction block.
 *
 * Layer-0: custom prose bound to axis X supersedes the preset on axis X
 * (non-destructive — the pick stays on the node, the run reports it
 * `superseded`); the overall `promptText` (a Text Input tagged `prompt`) is
 * the GLOBAL Layer-0 — it supersedes EVERY picked preset of the run. The
 * direction prose itself RIDES the block (overall first, then per-axis custom
 * prose in axis order), so superseding a preset replaces its fragment with
 * the user's own words instead of merely deleting it. Layer-1: an included
 * preset whose antonyms appear in ANY custom prose of the run yields a
 * warn-only `axis:optionId` entry. Fragments assemble in fixed axis order;
 * when the block exceeds {@link FRAGMENT_BUDGET} the trailing entries drop
 * (option fragments first, the overall direction last) so the user's own
 * prose always wins the budget.
 */
export function expandStylePick(pick: StylePick, axisTexts: readonly AxisText[], promptText = ''): StyleExpansion {
  const customByAxis = new Map<StyleAxis, string>()
  for (const entry of axisTexts) {
    const prior = customByAxis.get(entry.axis)
    customByAxis.set(entry.axis, prior === undefined ? entry.text : `${prior}\n${entry.text}`)
  }
  const direction = promptText.trim()
  const superseded: string[] = []
  const warnings: string[] = []
  const fragments: string[] = []
  // The user's own direction prose rides FIRST: overall, then per-axis.
  if (direction !== '') fragments.push(direction)
  for (const axis of STYLE_AXES) {
    const custom = customByAxis.get(axis)
    if (custom !== undefined && custom.trim() !== '') fragments.push(custom.trim())
  }
  const allCustom = [direction, ...customByAxis.values()].join('\n').toLowerCase()
  for (const axis of STYLE_AXES) {
    const id = pick[axis]
    if (id === undefined) continue
    const option = styleOption(axis, id)
    if (option === undefined) continue
    if (direction !== '' || customByAxis.has(axis)) {
      superseded.push(id)
      continue
    }
    if (allCustom !== '' && option.antonyms.some((antonym): boolean => allCustom.includes(antonym))) {
      warnings.push(`${axis}:${id}`)
    }
    fragments.push(option.fragment)
  }
  // Budget: drop trailing axes (fixed order ⇒ deterministic) until it fits; a
  // single over-long fragment still ships (truncating mid-line would mislead).
  let block = fragments.join('; ')
  while (block.length > FRAGMENT_BUDGET && fragments.length > 1) {
    fragments.pop()
    block = fragments.join('; ')
  }
  return { fragment: block, superseded, warnings }
}
