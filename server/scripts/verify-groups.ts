/**
 * Offline verifier for the semantic node-group model (Phase 3 §7.5, df17a).
 *
 * The canvas group box is aesthetic-only geometry; `workflowToPrompt` resolves
 * membership at flatten time and stamps `properties.groupId`/`groupTitle`. This
 * suite drives the executor-side rebuild (`groupsOf`, `groupOf`) and the
 * entry/exit derivation (`groupEntryNodes`, `groupExitNodes`) over hand-stamped
 * prompt graphs, asserting the sub-routine boundary the Loop/Switch control
 * nodes (df14) and subroutine compilation (df17b) rely on. Fully offline.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-groups.ts
 */

import type { PromptGraph } from '@dsh-movie/protocol'
import {
  groupEntryNodes,
  groupExitNodes,
  groupOf,
  groupsOf,
} from '../plugins/dsh-movie-gateway/src/movie-executor/groups.ts'

/* -------------------------------------------------------------------------- */
/* Harness                                                                      */
/* -------------------------------------------------------------------------- */

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/* -------------------------------------------------------------------------- */
/* Fixture: A → [B → C] → D  (group 0 = {B,C}),  [E → F] closed (group 1)       */
/* -------------------------------------------------------------------------- */

const GRAPH: PromptGraph = {
  A: { class_type: 'TextInput', inputs: { text: 'seed' } },
  B: {
    class_type: 'ImageGenerator',
    inputs: { prompt: ['A', 0] },
    properties: { groupId: 0, groupTitle: 'Storyboard' },
  },
  C: {
    class_type: 'Cache',
    inputs: { in: ['B', 0] },
    properties: { groupId: 0, groupTitle: 'Storyboard' },
  },
  D: { class_type: 'VideoGenerator', inputs: { images: ['C', 0] } },
  E: {
    class_type: 'TextInput',
    inputs: { text: 'inner' },
    properties: { groupId: 1, groupTitle: 'Closed' },
  },
  F: {
    class_type: 'Cache',
    inputs: { in: ['E', 0] },
    properties: { groupId: 1, groupTitle: 'Closed' },
  },
}

/* -------------------------------------------------------------------------- */
/* T1 — groupOf                                                                 */
/* -------------------------------------------------------------------------- */
check('T1 groupOf: ungrouped node → undefined', groupOf(GRAPH, 'A') === undefined)
check('T1 groupOf: member → its numeric groupId', groupOf(GRAPH, 'B') === 0 && groupOf(GRAPH, 'F') === 1)

/* -------------------------------------------------------------------------- */
/* T2 — groupsOf manifest rebuild                                              */
/* -------------------------------------------------------------------------- */
const manifests = groupsOf(GRAPH)
check('T2 groupsOf: two manifests, ordered by groupId', eq(manifests.map((m) => m.groupId), [0, 1]))
check('T2 groupsOf: group 0 members + title', eq(manifests[0]?.memberIds, ['B', 'C']) && manifests[0]?.title === 'Storyboard')
check('T2 groupsOf: group 1 members + title', eq(manifests[1]?.memberIds, ['E', 'F']) && manifests[1]?.title === 'Closed')
check('T2 groupsOf: ungrouped nodes excluded', !manifests.some((m) => m.memberIds.includes('A') || m.memberIds.includes('D')))

/* -------------------------------------------------------------------------- */
/* T3 — entry derivation (external-fed member)                                */
/* -------------------------------------------------------------------------- */
check('T3 entry: externally-fed member B is the only entry of group 0', eq(groupEntryNodes(GRAPH, 0), ['B']))

/* -------------------------------------------------------------------------- */
/* T4 — exit derivation (member feeding outside)                              */
/* -------------------------------------------------------------------------- */
check('T4 exit: member C feeding outside D is the only exit of group 0', eq(groupExitNodes(GRAPH, 0), ['C']))

/* -------------------------------------------------------------------------- */
/* T5 — closed group falls back to internal source/sink                       */
/* -------------------------------------------------------------------------- */
check('T5 closed group entry → internal source E', eq(groupEntryNodes(GRAPH, 1), ['E']))
check('T5 closed group exit → internal sink F', eq(groupExitNodes(GRAPH, 1), ['F']))

/* -------------------------------------------------------------------------- */
/* T6 — unknown group is empty; variadic inbound counted once                 */
/* -------------------------------------------------------------------------- */
check('T6 unknown group → empty entry/exit', eq(groupEntryNodes(GRAPH, 99), []) && eq(groupExitNodes(GRAPH, 99), []))

const VARIADIC: PromptGraph = {
  P0: { class_type: 'TextInput', inputs: { text: 'a' } },
  P1: { class_type: 'TextInput', inputs: { text: 'b' } },
  G: {
    class_type: 'ImageGenerator',
    inputs: { prompt: [['P0', 0], ['P1', 0]] },
    properties: { groupId: 0, groupTitle: 'V' },
  },
}
check('T6 variadic: two external feeders still yield one entry G', eq(groupEntryNodes(VARIADIC, 0), ['G']))

/* -------------------------------------------------------------------------- */
/* T7 — empty graph yields no manifests                                       */
/* -------------------------------------------------------------------------- */
check('T7 empty graph → no manifests', eq(groupsOf({}), []))

process.stdout.write(`\n${failures === 0 ? 'ALL GROUP CHECKS PASSED' : `${failures} GROUP CHECK(S) FAILED`}\n`)
process.exit(failures === 0 ? 0 : 1)
