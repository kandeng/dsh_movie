# Phase 9 Plan: Conversation Controller + Graph Builder Facade — template-driven "when to say what"

- Status: IMPLEMENTED, gated OFF by default (2026-08-09). P9-M0..P9-M6 are wired and every offline verifier plus `tsc` typecheck is green; the whole path is opt-in behind the `MOVIE_AI_VOICE` master switch (default off; it arms the clarify > controller > director voice ladder), so shipped behaviour is byte-identical until the switch is enabled. Live end-to-end acceptance (Synapse + ComfyUI) is still pending. This phase adds (a) a typed server-side Graph Builder facade for programmatic graph construction/mutation, and (b) a ConversationController that decides SILENT/ANSWER/ASK/ACT (+ report/heartbeat/re-prompt) from an explicit ECA rule table over three event sources (message, timer, graph), driving the already-shipped Director Plan-Execute Layer. The target persona is a NON-PROFESSIONAL user chatting from a phone (WeChat/Telegram-style) who rarely or never views the canvas graph.
- Depends on: `phase3-comfyui-canvas-agent-scripting.md` (canvas planner + op-script), `phase5-functional-node-palette.md` (D1 data-driven registry + family adapters; D2 typed slot system + SUBTYPE_OF; `apply-ops.ts`, `registry.ts`, `validate.ts`), `phase8-comfyui-gpu-media-backend.md` (run lifecycle + media output), and the shipped Director Plan-Execute Layer (`movie-executor/plan-executor.ts`, `workspace-memory.ts` PlanRecord, `llm-text.ts` router, `room-notifier.ts` postMention, `chat-policy.ts`).
- Scope: server (`dsh-movie-gateway`) + docs. Adds a Graph Builder facade, a ConversationController + ECA table, a minimal template stub (2-3 seeds), per-room dialogue-state persistence, and proactive (timer + graph-event) trigger machinery. Explicitly NOT in scope: the full template/pipeline catalog schema, the L3 macro-synthesis fallback + promote-to-template loop, any OO refactor of the graph REPRESENTATION (recorded as a deferred alternative, D3), `protocol/` wire-format changes, client UI changes, and deep web/knowledge retrieval.

## 0. Implementation status (P9-M7, 2026-08-09)

Per-milestone notes; all offline verifiers and the `server/` typecheck are green. The controller path is opt-in via the `MOVIE_AI_VOICE` master switch (default off), so the shipped director path is unchanged when the switch is off.

- **P9-M0 — DONE.** This design doc.
- **P9-M1 — DONE.** `movie-executor/graph-builder.ts`: `WorkflowGraphBuilder` facade (`addNode`/`connect`/`setWidget`/`group`/`validate`/`commit`) over the unchanged `apply-ops` + `registry` + `validate`. `scripts/verify-builder.ts` asserts `commit()` is byte-identical to the hand-assembled `applyOpsToGraph` result, rejects an incompatible link, and yields a named sub-graph from `group()`.
- **P9-M2 — DONE.** `movie-executor/template.ts`: `SlotSpec`/`Template`, three seeds (`photo-slideshow`, `birthday-greeting`, `short-drama` reusing `materializeMoviePipeline`), `selectTemplate` (null when no fit), `resolveSlots` (user + enrichment + defaults, reports `missingRequired`), `instantiate` -> builder-built graph + blueprint.
- **P9-M3 — DONE.** `movie-executor/workspace-memory.ts`: `DialoguePhase`/`DialogueState` + `readDialogue`/`writeDialogue`/`clearDialogue` (write-temp-then-rename to `memory/dialogue.json`) and the `assemble()` DIALOGUE section; restart-resume preserves phase/template/slots.
- **P9-M4 — DONE.** `movie-executor/conversation-controller.ts`: `ConversationController`, the 11-rule ECA table over `message | timer | graph`, per-room controller queue, and effect seams (notifier/executor/committer/logger). `scripts/verify-controller.ts` asserts each rule with a fake notifier/store.
- **P9-M5 — DONE.** `movie-executor/llm-text.ts`: `classifyTurn` + `buildConsumerClassifierPrompt`/`parseConsumerClassifierReply` (six kinds, degrade-to-`chatter`); `routeTurn`/`DirectorDecision` untouched. `scripts/verify-director.ts` extended with classifier checks and stays green.
- **P9-M6 — DONE.** `gateway-server.ts` + `index.ts`: controller construction gated on `MOVIE_CONVERSATION_CONTROLLER` + memory + router + plan-executor; one gateway-level `setInterval(SWEEP_MS=30s)` sweeper over `activeRooms` (timer turns); graph-event turns via `broadcastExec` -> `tapControllerGraph` (prompt-node id == workflow-node id, title/classType resolved from room HEAD); the controller message listener suppresses the D7/chat-drama/director listeners when active; `stop()` clears the interval, empties `activeRooms`/`controllerRuns`, and disposes the controller.
- **P9-M7 — IN PROGRESS.** Offline verifiers + typecheck green; this status flip + the `doc/architecture.md` Phase-9 section. Live acceptance (Synapse + ComfyUI walkthrough) pending. STOP before any commit/push, awaiting explicit approval.

## 1. Goal

Drive a hidden-graph, template-first conversation that guides a non-professional from intent to a finished work, deciding *when to say what* deterministically.

The four founding questions this phase answers:

1. **How does the agent build/mutate a graph cleanly?** Through a typed `WorkflowGraphBuilder` facade over the existing pure `apply-ops` + `registry` + `validate` (D3) — OO-style ergonomics, data-oriented core unchanged.
2. **What does the agent make?** It SELECTS a pre-defined template and PARAMETERIZES it (slots); free synthesis is a deferred fallback (D4). Templates are the runtime backbone because the graph is hidden, so it must be correct-by-construction.
3. **When does it speak, and what does it say?** A priority-ordered ECA rule table over three event sources — inbound message, timer, graph (node lifecycle) — evaluated against persisted dialogue state + the plan record (D1, D2).
4. **How do we stay predictable and safe on a phone?** One consumer persona, default `auto` policy, template-declared checkpoints as the only interactive gates, one-question-at-a-time discipline, host authority preserved underneath, and proactive heartbeats/re-prompts so the user is never left staring at silence (D5, D6, D7).

## 2. Current state (what exists today)

- **Graph representation = declarative data.** `protocol/src/nodes.ts`: `MovieNodeSchema` (classType, family `source|generator|combiner|control`, modality, inputs/outputs `NodeSlotSchema`, widgets). `WorkflowGraph`/`WorkflowNode`/`WorkflowSlot`/`WorkflowLinkTuple` (`protocol/src/leg-b.ts`) are plain JSON shared with the client and persisted by `workspace-store.ts`.
- **Graph mutation = pure functional applier.** `movie-executor/apply-ops.ts`: `applyOpsToGraph(graph, ops)` deep-clones (JSON), builds nodes from schema, applies `CanvasOp` scripts with per-op postconditions and whole-transaction rollback, derives the D9 narration summary. `registry.ts` exposes static lookups (`isKnownClassType`, `classTypeOutputs`, `classTypeRequiredInputs`, `familyOf`, `modalityOf`, `inputSlotSchema`, `outputSlotSchema`). `validate.ts` checks class_type + slot range/type (`slotCompatible`/SUBTYPE_OF) over a flattened `PromptGraph`. There is NO high-level builder API — callers hand-assemble ops + raw JSON.
- **Phase-5 D1 already rejected OO classes-per-node:** "node classes are registry data, execution semantics are adapter modules per family/modality; the split criterion is lifecycle/dependency/ownership, never class count," and the engine is class-type-agnostic.
- **Director routing is message-only.** `gateway-server.ts`: `handleDirectorMessage` -> per-room `directorQueues` -> `runDirectorForRoom` (envelope utterance, `/drama` + `/policy` fast-paths, gate check, `router.routeTurn(utterance, ctx, gateActive)`, switch over the 6-way `DirectorDecision` silent/answer/ask/act/approve/veto). `runActIntent` calls `canvasAgent.planTurn` (direct|clarify|plan) then `PlanExecutor.startPlan`.
- **No proactive triggers.** There is NO `setInterval`/scheduler; gate expiry is lazy (`planExecutor.sweepExpired(roomId)` runs only on an inbound message). The graph-event source DOES exist: `broadcastExec` -> `planExecutor.notifyExec` (execution_success/error).
- **Plan + gate machinery shipped.** `plan-executor.ts`: AUTO/STEP modes, host-only gates (`onGateDecision` host check + `postMention` @host), `answerQuestion` (any member), 6h `GATE_TTL_MS`, supersede, edit retry, run-step terminal tap. `workspace-memory.ts`: `PlanRecord`, `ActPolicy`, `readPlan/writePlan/clearPlan`, `getState/putState`, `assemble()` (actPolicy + PENDING PLAN section), files under `<root>/room-<id>/memory/`.

## 3. Decisions D1–D12

### D1 — Controller supervises TWO coupled states; graph events are 1 of 3 sources
Configuration per room = `dialogueState` (phase, templateId, slotValuation, openQuestion, pendingCheckpoint, lastProgressAt, lastNudgeAt) + the existing `PlanRecord` + graph HEAD. Events = `message | timer | graphEvent`. Transition `delta(state, event) -> (decision, effects, state')`. The graph lifecycle is the SPINE for ACT/checkpoints; dialogue + timer sources cover SILENT/ANSWER, pre-graph slot gaps, heartbeats, expiry, failure, and authority — the triggers a graph-only view would miss.

### D2 — ECA rule table is the decision core; the LLM is demoted to classifier + slot-extractor
A priority-ordered, auditable rule table makes the decision; the model only classifies the message and extracts slot values ("LLM proposes, template state disposes"). This is the guard against the misclassification disaster (free synthesis from chatter). Rule order: (1) pending checkpoint/answer + message -> treat as answer; (2) chatter -> SILENT, factual question -> ANSWER; (3) new intent -> select template; (4) required-and-uninferable slot empty -> ASK exactly one question; (5) all required slots filled -> ACT (startPlan, default auto); (6) graph node-complete at a declared checkpoint -> ASK review; (7) graph node-error -> recovery ASK; (8) graph progress -> update lastProgressAt; (9) timer heartbeat; (10) timer expiry re-prompt; (11) timer idle nudge.

### D3 — Thin Graph Builder FACADE over the data-oriented core; NOT an OO representation refactor
Add `movie-executor/graph-builder.ts`: a typed `WorkflowGraphBuilder` wrapping `apply-ops` + `registry` + `validate` — `addNode(classType, props) -> NodeHandle`, `connect(from, to, slots)` (encapsulates SUBTYPE_OF compatibility + id allocation), `setWidget(handle, name, value)`, `group(name, handles)` (named sub-graph for hierarchical templates), `validate()`, `commit()`. The builder is the SINGLE construction path so it cannot diverge from the client mapper (it reuses `apply-ops`). **Rejected/deferred alternative:** a full OO class hierarchy for nodes/edges/groups — it would touch the client-shared wire format, `protocol/`, and the verified df01–df13 runtime, and contradicts Phase-5 D1. Revisit only if a concrete need emerges.

### D4 — Template-first (select-and-parameterize); synthesis fallback deferred
Runtime selects a pre-defined, pre-validated template from a finite catalog and fills its slots (DOF L0–L2). This phase ships a MINIMAL stub: 2-3 seed templates (`photo-slideshow`, `birthday-greeting`, `short-drama` reusing `materializeMoviePipeline`) declared in code, each with `requiredSlots`, `optionalSlots`(+defaults), `steps`, `checkpoints`, `narration`, `questions`. The full catalog schema and the L3 macro-synthesis fallback (+ promote-to-template loop) are separate later phases. `selectTemplate` returning null is the future fallback hook (today: degrade to the existing `runActForRoom`).

### D5 — One consumer persona; default `auto`; checkpoints are the only interactive gates
No operator/consumer toggle. The director is retuned to consumer vocabulary; default `actPolicy` becomes `auto`; per-node permission is replaced by template-DECLARED checkpoints (avoid the 8-step fatigue). One question per turn, numbered/tappable options, short for mobile. The operator surface (`/policy`, canvas web client, host-only authority) stays as a hidden dev/QA path.

### D6 — Host authority preserved underneath, collapsed for solo users
Solo non-professional == room host, so permission gates collapse to plain confirmations. Collaborative rooms keep host-only authority (reuse `plan-executor.onGateDecision` host check + `postMention` @host) with consumer-worded notices. `/policy` stays host-only and is not surfaced in consumer narration.

### D7 — Proactive machinery: one gateway-level interval + activeRooms set; graph-event synthetic turns
No per-room timers (leak risk). Maintain `activeRooms: Set<string>` (added on dialogue/plan write, removed on done/clear). One `setInterval(SWEEP_MS)` injects `{kind:'timer'}` turns for active rooms (heartbeat / expiry re-prompt / idle nudge); cleared in `stop()`. Extend `broadcastExec` to also map exec lifecycle -> `{kind:'graph'}` controller turns (node-complete/error/progress/run-success/run-error). Keep lazy `sweepExpired` as belt-and-suspenders. The tick must do no synchronous IO and must not block the event loop (recall the cold-boot freeze lesson).

### D8 — Dialogue state persisted, restart-safe, server-local types
`workspace-memory.ts` gains `DialogueState` + `readDialogue/writeDialogue/clearDialogue` mirroring `readPlan/writePlan/clearPlan` (write-temp-then-rename, same `memoryDir`), persisted to `memory/dialogue.json`. `assemble()` renders a compact DIALOGUE section (phase, templateId, missing required slots, pending checkpoint) within budget. All new types stay server-local — NO `protocol/` edits (avoids the Vite `/@fs` stale-module pitfall).

### D9 — Grounding via knowledge-enrichment, not a Search node
A required slot marked `enrichable` (e.g. a cultural subject like a famous painting) is filled by ONE `llm-text` call that expands the subject token into structured descriptors (era/palette/composition/vignettes). No web retrieval, no Search utility node. On enrichment/perception failure, degrade to caption-only and ASK one bounded question rather than block (mirrors the locked perception-degrade rule).

### D10 — Reuse the existing queue separation to avoid deadlock
All controller turns serialize on the per-room controller queue (reuse/extend `directorQueues`); gate/step effects DELEGATE to `PlanExecutor`'s own queue (the shipped separation that prevents deadlock when gate answers arrive as messages).

### D11 — Offline-first verification; live verifiers need the stack
New `scripts/verify-controller.ts` (+ `scripts/verify-builder.ts`) drive synthetic events with fake notifier/store. `pnpm typecheck` must stay green and existing `verify-director.ts` must stay passing (do not break the shipped 6-way `routeTurn` contract). Live end-to-end still requires Synapse + ComfyUI.

### D12 — Docs
Author `doc/design/phase9-conversation-controller.md` (this document) at P9-M0. Add a `doc/architecture.md` section only AFTER wiring is real. README untouched until shipped. Use plain-text status markers (no emoji).

## 4. Server changes (file-by-file)

- `movie-executor/graph-builder.ts` (NEW): `WorkflowGraphBuilder`, `NodeHandle`, `addNode/connect/setWidget/group/validate/commit` over `apply-ops` + `registry` + `validate`.
- `movie-executor/template.ts` (NEW): `SlotSpec`, `Template`, seed catalog (3), `selectTemplate`, `resolveSlots` (user + enrichment + perception + defaults), `instantiate(template, slots)` -> builder-built graph + PlanBlueprint.
- `movie-executor/workspace-memory.ts`: `DialoguePhase`, `DialogueState`, `readDialogue/writeDialogue/clearDialogue`, `assemble()` DIALOGUE section.
- `movie-executor/conversation-controller.ts` (NEW): `ControllerEvent`, `handleEvent`, the ECA rule table, per-room controller queue, effects dispatch (ASK via notifier, ACT via startPlan, delegate to executor).
- `movie-executor/llm-text.ts`: add `classifyTurn(utterance, dialogueContext) -> { kind, intent?, slotValues?, reply? }` with a consumer prompt; keep `routeTurn`/`DirectorDecision` intact.
- `gateway-server.ts`: `activeRooms` set; `setInterval` sweeper -> timer turns; `broadcastExec` -> graph turns; route inbound messages through the controller (preserve `/drama`, `/policy`, envelope utterance, narration filter); construct the controller after `planExecutor`; clear interval + dispose in `stop()`.
- `scripts/verify-controller.ts` (+ `scripts/verify-builder.ts`) (NEW): offline ECA + builder + template + dialogue-persistence tests.
- `doc/design/phase9-conversation-controller.md` (this doc, at P9-M0); `doc/architecture.md` section after wiring.

## 5. Milestones

- **P9-M0 — Design + decision sign-off.** Author `doc/design/phase9-conversation-controller.md` (this doc). Acceptance: seams verified against source; D3 (facade, not OO refactor), D4 (template-first), D7 (proactive machinery) explicitly approved before any build.
- **P9-M1 — Graph Builder facade.** `graph-builder.ts`. Acceptance: `pnpm typecheck` green; `verify-builder.ts` builds a 2-3 node graph, connects with a slot-compatibility check (and rejects an incompatible link), validates, and commits a graph byte-identical to the hand-assembled `applyOpsToGraph` result; `group()` yields a named sub-graph.
- **P9-M2 — Template stub + selection + slot resolution.** `template.ts` (3 seeds). Acceptance: `selectTemplate` picks by hints (null when no fit); `resolveSlots` merges user/enrichment/perception/defaults and reports `missingRequired`; `instantiate` produces a valid runnable graph via the builder; `short-drama` reuses `materializeMoviePipeline`.
- **P9-M3 — Dialogue state + persistence.** `workspace-memory.ts`. Acceptance: write -> re-read -> restart-resume preserves phase/template/slots; `assemble()` shows the DIALOGUE section within budget.
- **P9-M4 — ConversationController core + ECA table.** `conversation-controller.ts`. Acceptance: `verify-controller.ts` asserts each rule — chatter->SILENT, factual->ANSWER, intent->select(phase=capturing), missing required slot->ASK exactly one question with options, all slots->ACT `startPlan(...,'auto')`, node-complete@checkpoint->ASK review (artifact posted), node-error->recovery ASK, pending-answer+message->`answerQuestion` (not new intent).
- **P9-M5 — Router as consumer classifier.** `llm-text.ts` `classifyTurn`. Acceptance: returns kind + intent + slotValues for representative utterances; existing `verify-director.ts` stays green (routeTurn untouched).
- **P9-M6 — Proactive scheduler + graph-event wiring.** `gateway-server.ts`. Acceptance: heartbeat fires after `HEARTBEAT_MS` during a run; expiry re-prompt fires near `GATE_TTL_MS`; node-complete triggers a checkpoint with NO inbound message; interval cleared and no timer leak after `stop()`; event loop not blocked during the tick.
- **P9-M7 — Verification, docs status flip, commit gate.** Run all `verify-*` + `pnpm typecheck`; flip this doc's status to in-progress/done with per-milestone notes; add the `doc/architecture.md` section. STOP before any commit/push and await explicit approval (standing preference).

## 6. Verification strategy

- Static: `pnpm typecheck` from `server/` after every milestone.
- Offline determinism: `verify-builder.ts` (builder == hand-assembled ops parity; incompatible-link rejection), `verify-controller.ts` (every ECA rule via synthetic message/timer/graph events with fake notifier/store), template selection + slot resolution (incl. one `enrichable` slot via a stubbed enrichment call), dialogue persistence + restart-resume.
- Regression: existing `verify-director.ts` and the shipped plan-executor gate/host-authority tests stay green.
- Live (manual, needs Synapse + ComfyUI): the consumer walkthrough — greet/menu -> select -> slot fill (incl. screenshot-with-annotation) -> auto run with heartbeats -> checkpoint review -> final delivery; plus expiry re-prompt and host-authority in a 2-member room.

## 7. Out of scope

- Full template/pipeline catalog schema (Pillar 1) beyond the 3 seeds.
- L3 macro-synthesis fallback + promote-to-template loop.
- OO refactor of the graph REPRESENTATION (deferred alternative, D3); `protocol/` wire-format changes; client UI changes.
- Deep web/knowledge retrieval or a Search node (D9 uses one enrichment call only).
- Multi-GPU pooling, billing, multi-tenant concerns.

## 8. Risks

- **R1 — Timer leak / event-loop block** (recall the ~320s cold-boot freeze). Mitigate: one gateway-level interval, bounded `activeRooms`, no synchronous IO in the tick, clear interval in `stop()`.
- **R2 — Queue deadlock** when proactive turns drive gates. Mitigate: controller queue delegates gate/step effects to the executor's own queue (D10).
- **R3 — Builder diverges from the client mapper.** Mitigate: builder is a thin wrapper over `apply-ops` (single source of truth) + a parity test (P9-M1).
- **R4 — Protocol/`@fs` stale-module pitfall.** Mitigate: all new types server-local; no `protocol/` edits (D8).
- **R5 — Over-prompting / step fatigue.** Mitigate: default `auto`, checkpoints template-declared, one-question discipline (D5).
- **R6 — LLM misclassification.** Mitigate: template-first bounded catalog; classifier not generator; ACT only on confirmed template + filled slots (D2/D4).
- **R7 — gateway.log hides `ctx.logger.*`.** Mitigate: `console.log` for operator-visible controller/decision lines.
- **R8 — Scope creep into full OO/catalog.** Mitigate: explicitly out of scope (Section 7); recorded as deferred alternative D3.
