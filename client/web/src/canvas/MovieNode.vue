<script setup lang="ts">
/**
 * Generic Vue Flow node for every movie step — Phase-6 D11: a presence token.
 *
 * Three rows only, top to bottom:
 *   1. modality icon + localized node type, in the family accent hue;
 *   2. the node name (displayed here, edited only in the editor card);
 *   3. a read-only content stub: last-run image frames with a ◀ ▶ switcher
 *      (fan-out) else the stored thumbnail, a playable video (play/pause +
 *      stop), a native audio player + file name, or two clamped text lines
 *      (user description, else the first paragraph of the text payload).
 *
 * Running status is carried by the border color plus one corner dot (D13) —
 * no status word. Everything else the old card rendered (editable widgets, the
 * full port name/type lists, schema blurb, modality chip, family pill, step
 * badge) is gone: decoration without meaning, and editing moved to the editor
 * card. The ONE port residue that came back is each slot's NAME as a tiny
 * label beside its dot — wiring a Text Input into `skill` (slot 2) instead of
 * `prompt` (slot 0) was a blind guess with anonymous dots.
 *
 * This component never writes: it reads {@link MovieNodeData} produced by the
 * {@link graphMapper} and renders it. Handles stay because edges need them.
 */
import { computed, inject, ref, watch } from "vue";
import { Handle, Position, useVueFlow, type NodeProps } from "@vue-flow/core";
import {
  IconCircleDashed,
  IconCircleDot,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlayerStop,
} from "@tabler/icons-vue";
import { translate } from "@dsh-movie/i18n/vue";
import { mergesInputs, mergesOutputs, schemaFor, type MovieNodeData } from "@/canvas/graphMapper";
import { nodeSkin } from "@/canvas/nodeSkin";
import { CANVAS_TOOL_KEY } from "@/canvas/toolContext";
import { CANVAS_RUNTIME_KEY, type CanvasBundle } from "@/canvas/runtimeContext";

const props = defineProps<NodeProps<MovieNodeData>>();
const { edges } = useVueFlow();

// Canvas tool context (absent only if the node is mounted outside VueFlowCanvas):
// every pointer tool mode (cursor/connect/delete) highlights the node border on
// hover, and `connect` keeps the first-picked source node highlighted until the
// second click lands on a target.
const tool = inject(CANVAS_TOOL_KEY, null);
const isConnectSource = computed(() => tool !== null && tool.connectSourceId.value === props.id);

const data = computed<MovieNodeData>(() => props.data ?? ({} as MovieNodeData));
const schema = computed(() => schemaFor(data.value.classType));
const widgets = computed(() => data.value.widgets ?? []);
const status = computed(() => data.value.status ?? "idle");
const modality = computed(() => schema.value?.modality);

/** Row 1: the localized node type (English protocol names are i18n keys). */
const typeLabel = computed(() => translate(schema.value?.displayName ?? data.value.classType));
/** Row 2: the node name; a fresh node defaults to its localized type name. */
const nodeName = computed(() => data.value.title ?? typeLabel.value);

/** Identity skin (icon + family accent hue), shared with the docked editor's
 *  header row so the two surfaces never drift apart (`canvas/nodeSkin`). */
const skin = computed(() => nodeSkin(data.value.classType));
const typeIcon = computed(() => skin.value.icon);
const accent = computed(() => skin.value.accent);

/** Handle ids that currently have an edge attached (dot vs dashed glyph). */
const connectedHandles = computed(() => {
  const set = new Set<string>();
  for (const edge of edges.value) {
    if (edge.target === props.id && edge.targetHandle) set.add(edge.targetHandle);
    if (edge.source === props.id && edge.sourceHandle) set.add(edge.sourceHandle);
  }
  return set;
});

/**
 * Merged-input rendering (schema `mergeInputs`): the node's several input slots
 * collapse to ONE visible drop handle. Slot 0 is the visible dot; slots 1..n are
 * invisible same-position anchors so a type-routed edge (e.g. an image into slot
 * 1) still has a handle to attach to. Storage/execution keep the real slots.
 */
const mergedInputs = computed(() => mergesInputs(data.value.classType));
/**
 * The input slots actually rendered as handles. The live schema stays
 * authoritative even at render time (belt-and-braces over the load path): a slot
 * removed from the protocol never renders, not even from a stale in-memory node
 * whose `data.inputs` was built by an older build. Unknown class types keep
 * every stored slot (they have no schema to converge to).
 */
const renderedInputs = computed(() => {
  const slots = data.value.inputs ?? [];
  const schema = schemaFor(data.value.classType);
  return schema === undefined ? slots : slots.slice(0, schema.inputs.length);
});
/** Any input slot connected — drives the single merged dot's filled state. */
const anyInputConnected = computed(() =>
  renderedInputs.value.some((_, i) => connectedHandles.value.has(`in-${i}`)));
/**
 * Accessibility label for the merged handle (every role the one drop zone
 * accepts). Deliberately NOT a hover `title`: the raw `name · TYPE` dump read
 * as schema jargon next to the visible port labels, so hover tags were dropped
 * from handles — the info survives here for screen readers only.
 */
const mergedAriaLabel = computed(() =>
  renderedInputs.value.map((slot) => `${slot.name || "in"} · ${slot.type}`).join("  |  "));

/**
 * df14a N-way Switch: merged-OUTPUT rendering (schema `mergeOutputs`). The
 * node's several fan-out edges collapse to ONE visible source handle, but each
 * edge keeps a distinct internal slot index (its sequence number) so the
 * executor's per-slot routing stays the primitive. The handle count is DYNAMIC
 * — derived from the wired edges, not the nominal schema template — so a fresh
 * Switch shows one dot and every new edge adds an invisible same-position anchor.
 */
const mergedOutputs = computed(() => mergesOutputs(data.value.classType));

/** Output slot indices that currently carry a fan-out edge, ascending. */
const wiredOutputBranches = computed(() => {
  const slots: number[] = [];
  for (const edge of edges.value) {
    if (edge.source !== props.id || !edge.sourceHandle) continue;
    const slot = Number(edge.sourceHandle.split("-")[1] ?? -1);
    if (Number.isInteger(slot) && slot >= 0) slots.push(slot);
  }
  return [...new Set(slots)].sort((a, b) => a - b);
});

/**
 * The output slots rendered as handles. A fixed-width node renders its schema
 * outputs verbatim; a merged-output node renders one collapsed anchor per wired
 * fan-out edge (at least the nominal width, so a brand-new Switch still has a
 * dot to drag from).
 */
const renderedOutputs = computed(() => {
  const nominal = data.value.outputs ?? [];
  if (!mergedOutputs.value) return nominal;
  const highest = wiredOutputBranches.value.length > 0
    ? wiredOutputBranches.value[wiredOutputBranches.value.length - 1]!
    : -1;
  const width = Math.max(nominal.length, highest + 1);
  const seed = nominal[0];
  return Array.from({ length: width }, (_, i) => nominal[i] ?? seed ?? { name: `out ${i}`, type: "*", link: null });
});

/** Any fan-out edge connected — drives the single merged dot's filled state. */
const anyOutputConnected = computed(() => wiredOutputBranches.value.length > 0);

/** Accessibility label for the merged source handle (its edge sequence numbers). */
const mergedOutputAriaLabel = computed(() =>
  wiredOutputBranches.value.length > 0
    ? `fan-out branches ${wiredOutputBranches.value.join(", ")}`
    : "output");

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

/** The node's primary text payload: the multiline widget, else prompt/criteria. */
const primaryText = computed(() => {
  const multiline = widgets.value.find((widget) => widget.type === "STRING" && widget.multiline === true);
  if (multiline !== undefined) return multiline.value;
  const named = widgets.value.find((widget) => widget.name === "text" || widget.name === "prompt" || widget.name === "criteria");
  return named?.value;
});

/**
 * Row 3 text stub (D11): the user-written description when present, otherwise
 * the first paragraph of the text payload; the template clamps it to two lines.
 */
const stubText = computed(() => {
  if (modality.value !== "text") return "";
  const description = (data.value.description ?? "").trim();
  const source = description !== "" ? description : asText(primaryText.value).trim();
  return source.split(/\n{2,}/)[0]?.trim() ?? "";
});

/** A URL-like content reference held by the modality widget (D11 media stub). */
const mediaRef = computed(() => {
  const kind = modality.value;
  if (kind !== "image" && kind !== "video" && kind !== "audio") return "";
  const widget = widgets.value.find((item) => item.name === kind)
    ?? widgets.value.find((item) => item.type === "STRING");
  const value = asText(widget?.value).trim();
  return /^(https?:|\/|blob:|data:)/.test(value) ? value : "";
});

/** Bare file name of a media reference, shown on the audio stub line. */
const mediaName = computed(() => {
  if (mediaRef.value === "") return "";
  const path = mediaRef.value.split(/[?#]/)[0] ?? mediaRef.value;
  return path.split("/").pop() ?? "";
});

// ── Canvas runtime bundles: the Studio page provides each node's resolved
//    last-run frames; an image-modality card browses them with ◀ ▶ so a
//    Character Sheet / Storyboard shows its sheet ON the canvas, no editor.
const runtime = inject(CANVAS_RUNTIME_KEY, null);
const runtimeBundles = computed<readonly CanvasBundle[]>(() => {
  if (modality.value !== "image" || runtime === null) return [];
  return runtime.value.get(Number(props.id)) ?? [];
});
const runtimeIndex = ref(0);
watch(
  () => `${props.id}:${runtimeBundles.value.length}`,
  () => {
    runtimeIndex.value = 0;
  },
);
/** The clamped index on the card (safe against a shrinking re-run). */
const runtimeShownIndex = computed(() => Math.min(runtimeIndex.value, Math.max(0, runtimeBundles.value.length - 1)));
/** The frame currently on the card. */
const runtimeBundle = computed<CanvasBundle | undefined>(() => runtimeBundles.value[runtimeShownIndex.value]);
function stepRuntime(delta: number): void {
  const count = runtimeBundles.value.length;
  if (count === 0) return;
  runtimeIndex.value = (runtimeIndex.value + delta + count) % count;
}

// ── Playable video stub: play/pause + stop over the card's <video> element.
//    The poster (`preload="metadata"`) stays until the user hits play.
const videoEl = ref<HTMLVideoElement | null>(null);
const videoPlaying = ref(false);
function toggleVideo(): void {
  const el = videoEl.value;
  if (el === null) return;
  if (el.paused) void el.play().catch(() => {
    videoPlaying.value = false;
  });
  else el.pause();
}
function stopVideo(): void {
  const el = videoEl.value;
  if (el === null) return;
  el.pause();
  el.currentTime = 0;
}
</script>

<template>
  <div class="movieNode" :class="[`status-${status}`, { selected, toolHoverable: tool !== null, connectSource: isConnectSource }]" :style="{ '--node-accent': accent }">
    <!-- Row 1: vidsay nodeSkeleton titleBar — type icon + grab label. -->
    <div class="titleBar">
      <component :is="typeIcon" class="titleIcon" :size="16" aria-hidden="true" />
      <span class="labelText" :title="typeLabel">{{ typeLabel }}</span>
    </div>

    <div class="cardContainer">
      <div class="contentCard" :class="{ selected }">
        <!-- D13: status is the border color plus this one corner dot. -->
        <span class="statusDot" :class="`dot-${status}`" :title="status" />

        <!-- Row 2: node name (read here, edited in the editor card). -->
        <div class="nameRow" :title="nodeName">{{ nodeName }}</div>

        <!-- Row 3: read-only content stub (D11). Image cards prefer the
             last-run bundles (fan-out frames) and browse them with ◀ ▶. -->
        <template v-if="modality === 'image' && runtimeBundle !== undefined && runtimeBundle.isUrl">
          <img
            class="stubMedia nodrag nowheel"
            :src="runtimeBundle.artifact"
            :alt="nodeName" />
          <div v-if="runtimeBundles.length > 1" class="stubSwitcher nodrag">
            <button
              class="stubStep nodrag"
              type="button"
              aria-label="previous frame"
              @click.stop="stepRuntime(-1)">◀</button>
            <span class="stubCounter">{{ runtimeShownIndex + 1 }} / {{ runtimeBundles.length }}</span>
            <button
              class="stubStep nodrag"
              type="button"
              aria-label="next frame"
              @click.stop="stepRuntime(1)">▶</button>
          </div>
        </template>
        <img
          v-else-if="modality === 'image' && mediaRef"
          class="stubMedia nodrag nowheel"
          :src="mediaRef"
          :alt="nodeName" />
        <template v-else-if="modality === 'video' && mediaRef">
          <video
            ref="videoEl"
            class="stubVideo nodrag nowheel"
            :src="mediaRef"
            preload="metadata"
            playsinline
            @play="videoPlaying = true"
            @pause="videoPlaying = false"
            @ended="videoPlaying = false" />
          <div class="stubControls nodrag">
            <button
              class="stubStep nodrag"
              type="button"
              :aria-label="videoPlaying ? 'pause' : 'play'"
              @click.stop="toggleVideo">
              <component :is="videoPlaying ? IconPlayerPause : IconPlayerPlay" :size="14" aria-hidden="true" />
            </button>
            <button class="stubStep nodrag" type="button" aria-label="stop" @click.stop="stopVideo">
              <IconPlayerStop :size="14" aria-hidden="true" />
            </button>
          </div>
        </template>
        <template v-else-if="modality === 'audio' && mediaRef">
          <audio class="stubAudioPlayer nodrag nowheel" :src="mediaRef" controls preload="metadata" />
          <div class="stubAudioName nodrag" :title="mediaName">{{ mediaName }}</div>
        </template>
        <p v-else-if="modality === 'text' && stubText" class="stubText nodrag">{{ stubText }}</p>
        <div v-else class="stubEmpty" aria-hidden="true">
          <component :is="typeIcon" :size="14" />
        </div>
      </div>

      <!-- vidsay nodeSkeleton handles: 18px circular glyphs at ±12px, distributed by index.
           Each dot carries its slot NAME on the canvas side so a port's role
           (prompt / image / skill …) is readable without hovering a tooltip. -->
      <Handle
        v-for="(slot, i) in renderedInputs" :key="`hin-${i}`"
        :id="`in-${i}`" type="target" :position="Position.Left"
        class="nodeHandle"
        :class="mergedInputs
          ? { mergedAnchor: i > 0, connected: i === 0 && anyInputConnected }
          : { connected: connectedHandles.has(`in-${i}`) }"
        :style="{ top: mergedInputs ? '50%' : `${((i + 1) / (renderedInputs.length + 1)) * 100}%` }"
        :aria-label="mergedInputs ? (i === 0 ? mergedAriaLabel : undefined) : `${slot.name || `in ${i}`} · ${slot.type}`">
        <span v-if="!mergedInputs" class="portLabel portIn">{{ slot.name || `in ${i}` }}</span>
        <component
          v-if="!mergedInputs || i === 0"
          :is="(mergedInputs ? anyInputConnected : connectedHandles.has(`in-${i}`)) ? IconCircleDot : IconCircleDashed"
          class="handleIcon" :size="18" aria-hidden="true" />
      </Handle>
      <Handle
        v-for="(slot, i) in renderedOutputs" :key="`hout-${i}`"
        :id="`out-${i}`" type="source" :position="Position.Right"
        class="nodeHandle"
        :class="mergedOutputs
          ? { mergedAnchor: i > 0, connected: i === 0 && anyOutputConnected }
          : { connected: connectedHandles.has(`out-${i}`) }"
        :style="{ top: mergedOutputs ? '50%' : `${((i + 1) / (renderedOutputs.length + 1)) * 100}%` }"
        :aria-label="mergedOutputs ? (i === 0 ? mergedOutputAriaLabel : undefined) : `${slot.name || `out ${i}`} · ${slot.type}`">
        <span v-if="!mergedOutputs" class="portLabel portOut">{{ slot.name || `out ${i}` }}</span>
        <component
          v-if="!mergedOutputs || i === 0"
          :is="(mergedOutputs ? anyOutputConnected : connectedHandles.has(`out-${i}`)) ? IconCircleDot : IconCircleDashed"
          class="handleIcon" :size="18" aria-hidden="true" />
      </Handle>
      <!-- df14a N-way Switch: on node hover, reveal each wired fan-out edge's
           sequence number beside the single merged source handle (a clean
           number, never the dropped schema-jargon title). -->
      <div v-if="mergedOutputs && wiredOutputBranches.length > 0" class="outSeqBadges" aria-hidden="true">
        <span v-for="branch in wiredOutputBranches" :key="`seq-${branch}`" class="outSeqBadge">{{ branch }}</span>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.movieNode {
  position: relative;
  width: 220px;
  color: var(--el-text-color-primary);
  text-align: left;

  &:hover .nodeHandle .handleIcon { opacity: 1; }
  &:hover .outSeqBadges { opacity: 1; }

  // Tool-mode hover highlight: any of cursor/connect/delete lights the card border.
  &.toolHoverable:hover .contentCard {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--el-color-primary) 45%, transparent);
  }

  // Connect mode: the first-picked source stays highlighted until the second click.
  &.connectSource .contentCard {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 1px var(--el-color-primary);
  }
}

.titleBar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 4px 8px;
  font-size: 14px;
  line-height: 20px;

  .titleIcon { flex-shrink: 0; color: var(--node-accent); }

  .labelText {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: grab;
    user-select: none;

    &:active { cursor: grabbing; }
  }
}

.cardContainer {
  position: relative;

  .contentCard {
    position: relative;
    border: 1px solid var(--el-border-color-light);
    border-radius: var(--ui-radius-large, var(--el-border-radius-base));
    background: var(--el-bg-color-overlay);
    box-shadow: var(--el-box-shadow-lighter);

    &.selected {
      border-color: color-mix(in srgb, var(--el-color-primary) 50%, var(--el-border-color-light));
    }
  }

  .nodeHandle {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border: 0;
    background: transparent;
    color: var(--el-text-color-secondary);

    &.vue-flow__handle-left { left: -12px; }
    &.vue-flow__handle-right { right: -12px; }

    .handleIcon {
      pointer-events: none;
      opacity: 0;
      transition: opacity 120ms ease-out;
    }

    &.connected .handleIcon { opacity: 1; }
    &:hover, &.connected { color: var(--el-color-primary); }
  }

  // A merged node shows ONE drop handle (slot 0); the other input slots render
  // as invisible same-position anchors so type-routed edges still attach. They
  // must never intercept the drop (pointer-events: none) nor show a glyph.
  .mergedAnchor {
    opacity: 0;
    pointer-events: none;
  }

  // Port role labels: tiny slot names on the CANVAS side of each dot (never
  // over the card content), so `prompt` vs `skill` vs `image` is readable at a
  // glance and the connect tool's port chooser has a visible counterpart.
  .portLabel {
    position: absolute;
    font-size: 10px;
    line-height: 14px;
    color: var(--el-text-color-secondary);
    white-space: nowrap;
    pointer-events: none;
  }

  .portIn { right: calc(100% + 4px); }
  .portOut { left: calc(100% + 4px); }

  // df14a N-way Switch: the sequence-number legend for a merged source handle.
  // Hidden until the node is hovered, then a vertical stack of tiny badges sits
  // just right of the single dot, one per wired fan-out edge, in sequence order.
  .outSeqBadges {
    position: absolute;
    top: 50%;
    right: -34px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    transform: translateY(-50%);
    opacity: 0;
    pointer-events: none;
    transition: opacity 120ms ease-out;
  }

  .outSeqBadge {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 3px;
    border-radius: 8px;
    background: var(--el-color-primary);
    color: #fff;
    font-size: 10px;
    line-height: 16px;
    font-weight: 600;
  }
}

// D13: the whole status vocabulary on the card is this dot + the border color.
.statusDot {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--el-text-color-placeholder);

  &.dot-queued { background: var(--el-color-info); }
  &.dot-running { background: var(--el-color-warning); }
  &.dot-progress { background: var(--el-color-warning); }
  &.dot-success { background: var(--el-color-success); }
  &.dot-error { background: var(--el-color-danger); }
}

.nameRow {
  padding: 8px 22px 6px 8px;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stubMedia {
  display: block;
  width: calc(100% - 16px);
  height: 48px;
  margin: 0 8px;
  border-radius: var(--el-border-radius-small, 4px);
  object-fit: cover;
  background: var(--el-fill-color-light);
}

.stubVideo {
  display: block;
  width: calc(100% - 16px);
  height: 96px;
  margin: 0 8px;
  border-radius: var(--el-border-radius-small, 4px);
  object-fit: contain;
  background: #000;
}

// Playable-video controls and the image frame switcher share one row layout.
.stubControls,
.stubSwitcher {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 4px 8px 0;
}

.stubStep {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--el-text-color-regular);
  font-size: 10px;
  line-height: 1;
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color);
    color: var(--el-color-primary);
  }
}

.stubCounter {
  font-size: 10px;
  line-height: 14px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.stubAudioPlayer {
  display: block;
  width: calc(100% - 16px);
  height: 32px;
  margin: 4px 8px 0;
}

.stubAudioName {
  margin: 2px 8px 0;
  overflow: hidden;
  color: var(--el-text-color-regular);
  font-size: 11px;
  line-height: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stubText {
  margin: 0 8px;
  padding: 4px 0;
  color: var(--el-text-color-regular);
  font-size: 11px;
  line-height: 16px;
  // D11: two clamped lines; the remainder of the paragraph is chopped.
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.stubEmpty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 48px;
  margin: 0 8px;
  border: 1px dashed var(--el-border-color-lighter);
  border-radius: var(--el-border-radius-small, 4px);
  color: var(--el-text-color-placeholder);
}

.contentCard {
  padding-bottom: 8px;
}

.status-running .contentCard,
.status-progress .contentCard { border-color: var(--el-color-warning); }
.status-success .contentCard { border-color: var(--el-color-success); }
.status-error .contentCard { border-color: var(--el-color-danger); }
</style>
