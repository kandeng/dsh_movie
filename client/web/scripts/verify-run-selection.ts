/**
 * Offline verifier for the "Run selection" sub-graph extraction (Phase 3 §7.9).
 *
 * `extractRunSelection(graph, selectedIds)` expands a canvas selection to its
 * transitive UPSTREAM closure so every root of the sub-run is a real source,
 * and drops any edge that leaves the closure (downstream-only / sideways). This
 * suite drives the pure mapper directly (no DOM, no Vue, no network) over
 * hand-built {@link WorkflowGraph}s, asserting the closure, the surviving links,
 * and the round-trip through `workflowToPrompt` that the studio "Run selection"
 * button POSTs to `/comfy/api/prompt` unchanged.
 *
 * Run from the `client/web/` directory:
 *   node scripts/verify-run-selection.ts
 */

import type { WorkflowGraph, WorkflowLinkTuple, WorkflowNode } from "@dsh-movie/protocol";
import { extractRunSelection, workflowToPrompt } from "../src/canvas/graphMapper.ts";

/* -------------------------------------------------------------------------- */
/* Harness                                                                      */
/* -------------------------------------------------------------------------- */

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  process.stdout.write(`[${ok ? "PASS" : "FAIL"}] ${label}${detail === "" ? "" : ` — ${detail}`}\n`);
  if (!ok) failures += 1;
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A minimal WorkflowNode (geometry/flags are required by the type but inert here). */
function node(id: number, type: string, widgets: unknown[] = []): WorkflowNode {
  return { id, type, pos: [0, 0], size: [0, 0], flags: 0, order: id, mode: 0, widgets_values: widgets };
}

let linkSeq = 0;
/** A ComfyUI link tuple `[linkId, fromNode, fromSlot, toNode, toSlot]`. */
function link(fromNode: number, toNode: number, fromSlot = 0, toSlot = 0): WorkflowLinkTuple {
  linkSeq += 1;
  return [linkSeq, fromNode, fromSlot, toNode, toSlot];
}

const ids = (graph: WorkflowGraph): number[] =>
  graph.nodes.map((n): number => n.id).sort((a, b): number => a - b);

/**
 * Fixture: a linear chain 1 → 2 → 3 → 4 → 6 with a side upstream 5 → 3.
 * Selecting {3} must pull the transitive upstream {1,2,5} but NOT the
 * downstream {4,6}; the 3→4 and 4→6 edges leave the closure and are dropped.
 */
function buildGraph(): WorkflowGraph {
  return {
    last_node_id: 6,
    last_link_id: 5,
    nodes: [
      node(1, "TextInput", ["seed"]),
      node(2, "ImageGenerator"),
      node(3, "Cache"),
      node(4, "VideoGenerator"),
      node(5, "TextInput", ["side"]),
      node(6, "SaveOutput"),
    ],
    links: [link(1, 2), link(2, 3), link(5, 3), link(3, 4), link(4, 6)],
    groups: [],
  };
}

/* -------------------------------------------------------------------------- */
/* Checks                                                                       */
/* -------------------------------------------------------------------------- */

function main(): void {
  // T1 — a mid-chain selection pulls its full transitive upstream and stops at
  //      the selection; downstream-only nodes and edges are excluded.
  {
    const sub = extractRunSelection(buildGraph(), [3]);
    check("T1 the closure is {1,2,3,5} (selected + transitive upstream)", eq(ids(sub), [1, 2, 3, 5]), JSON.stringify(ids(sub)));
    check("T1 downstream nodes 4 and 6 are excluded", !ids(sub).includes(4) && !ids(sub).includes(6), JSON.stringify(ids(sub)));
    const surviving = (sub.links ?? []).map((t): string => `${String(t[1])}→${String(t[3])}`).sort();
    check("T1 only intra-closure links survive (downstream edges dropped)", eq(surviving, ["1→2", "2→3", "5→3"]), JSON.stringify(surviving));
    check("T1 group boxes are dropped for the sub-run", (sub.groups ?? []).length === 0, JSON.stringify(sub.groups));
  }

  // T2 — selecting a leaf pulls the entire upstream chain; selecting a source
  //      pulls only itself (no upstream, no links).
  {
    const sub = extractRunSelection(buildGraph(), [4]);
    check("T2 selecting node 4 pulls {1,2,3,4,5} (everything upstream)", eq(ids(sub), [1, 2, 3, 4, 5]), JSON.stringify(ids(sub)));
    const only = extractRunSelection(buildGraph(), [1]);
    check("T2 selecting source node 1 yields just {1}", eq(ids(only), [1]), JSON.stringify(ids(only)));
    check("T2 a lone source has no surviving links", (only.links ?? []).length === 0, JSON.stringify(only.links));
  }

  // T3 — an empty selection yields an empty but well-formed graph.
  {
    const sub = extractRunSelection(buildGraph(), []);
    check("T3 an empty selection yields no nodes", sub.nodes.length === 0, JSON.stringify(ids(sub)));
    check("T3 an empty selection yields no links", (sub.links ?? []).length === 0, JSON.stringify(sub.links));
  }

  // T4 — unknown ids are ignored; a multi-node selection unions the closures.
  {
    const sub = extractRunSelection(buildGraph(), [3, 999]);
    check("T4 an unknown id is ignored (closure still {1,2,3,5})", eq(ids(sub), [1, 2, 3, 5]), JSON.stringify(ids(sub)));
    const union = extractRunSelection(buildGraph(), [2, 6]);
    check("T4 selecting {2,6} unions to the full graph {1..6}", eq(ids(union), [1, 2, 3, 4, 5, 6]), JSON.stringify(ids(union)));
    const allLinks = (union.links ?? []).length;
    check("T4 the full union keeps every link", allLinks === 5, `links=${String(allLinks)}`);
  }

  // T5 — the extracted sub-graph round-trips through workflowToPrompt: every
  //      closure node becomes a prompt entry and a surviving link becomes an
  //      input tuple, so the studio button POSTs it unchanged.
  {
    const sub = extractRunSelection(buildGraph(), [3]);
    const prompt = workflowToPrompt(sub);
    check("T5 the prompt has exactly the closure nodes", eq(Object.keys(prompt).sort(), ["1", "2", "3", "5"]), JSON.stringify(Object.keys(prompt).sort()));
    // The 1→2 link survived, so node 2's first input ('prompt') references node 1.
    check("T5 a surviving link becomes a prompt input tuple", eq(prompt["2"]?.inputs["prompt"], ["1", 0]), JSON.stringify(prompt["2"]?.inputs["prompt"]));
    // Node 1 is a real source in the sub-run: no inbound link input on it.
    const node1HasLink = Object.values(prompt["1"]?.inputs ?? {}).some((v): boolean => Array.isArray(v));
    check("T5 the sub-run root (node 1) carries no inbound link input", !node1HasLink, JSON.stringify(prompt["1"]?.inputs));
  }

  process.stdout.write(failures === 0 ? "\nALL RUN-SELECTION CHECKS PASSED\n" : `\n${String(failures)} CHECK(S) FAILED\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
