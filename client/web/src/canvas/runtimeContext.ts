/**
 * Canvas runtime context shared between the Studio page (provider) and
 * MovieNode (consumer). The editor dialog already browses a node's last-run
 * bundles (fan-out frames + captions); the canvas cards want the SAME data so
 * a Character Sheet / Storyboard node can show its frames with a ◀ ▶ switcher
 * without opening the editor.
 *
 * Provided via inject/provide (not props) because MovieNode is instantiated by
 * Vue Flow's node-type registry and receives no extra props from the canvas —
 * exactly why {@link CANVAS_TOOL_KEY} exists.
 */
import type { InjectionKey, Ref } from "vue";

/** One browsable last-run bundle: resolved artifact URL + optional caption. */
export interface CanvasBundle {
  /** Blob / stream / http URL ready for `<img>`; ""-free but may be unresolved. */
  artifact: string;
  /** The frame's own shot/view text ("" = image-only bundle). */
  text: string;
  /** False until an `mxc://` artifact resolves to a blob URL. */
  isUrl: boolean;
}

/** Per-node last-run bundles, keyed by numeric canvas node id. */
export type CanvasRuntimeBundles = ReadonlyMap<number, readonly CanvasBundle[]>;

export const CANVAS_RUNTIME_KEY: InjectionKey<Ref<CanvasRuntimeBundles>> = Symbol("dsh-movie-canvas-runtime");
