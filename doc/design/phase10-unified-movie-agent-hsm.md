# Phase 10 Plan: Unified Movie Agent HSM — one per-room hierarchical state machine

- Status: IMPLEMENTED (2026-08-09). Tasks 0–8 are complete: the unified `MovieAgent` HSM is built, the gateway is cut over to it, the three superseded controllers are deleted, `npm run typecheck` is clean, every offline verifier is green (`verify-movie-agent`, `verify-director`, `verify-clarify-belief`, `verify-builder`), and a cold boot (`./stop.sh && ./start.sh`) confirms exactly one conversation surface arms (`[movie-gateway] AI voice live=movie-agent`). The path stays opt-in behind the single `MOVIE_AI_VOICE` master switch. Live interactive end-to-end acceptance (driving a real Matrix room through the Notre-Dame walkthrough with Synapse + ComfyUI) is the remaining manual step.
- Depends on: `phase9-conversation-controller.md` (the ConversationController ECA table + Graph Builder facade this phase folds in), the shipped Director Plan-Execute Layer (`movie-executor/plan-executor.ts`, `workspace-memory.ts`, `llm-text.ts`, `room-notifier.ts`), and the clarify belief-card stack (`movie-executor/clarify/belief.ts`, `policy.ts`, `family-schema.ts`, `classify.ts`, `store.ts`).
- Scope: server (`dsh-movie-gateway`) + docs. Adds `movie-executor/movie-agent.ts` (a PURE `evaluateAgent` transition + an async `MovieAgent` orchestrator), cuts the gateway over to it as the one conversation surface, and deletes the now-redundant `ConversationController` + `ClarifyController` classes and the director/D7 room-message fallbacks. Explicitly NOT in scope: `protocol/` wire-format changes (all new types stay server-local), client UI changes, and the proposal's "full rollback with a pre-execution belief snapshot" (de-scoped — supersede + STEP soft-stop + graph HEAD revisions already provide revert).

## 0. Implementation status (2026-08-09)

All offline verifiers and the `server/` typecheck are green. The unified agent is opt-in via the `MOVIE_AI_VOICE` master switch; when it is off, the deterministic `/drama` command and the Studio Run button remain available and there is no conversational voice.

- **Task 0 — DONE.** Parity baseline recorded from the existing offline verifiers.
- **Task 1 — DONE.** `movie-executor/movie-agent.ts`: PURE `evaluateAgent(state, event) -> (decision, state')` + the async `MovieAgent` orchestrator with the same injected seams as the controllers it replaces; per-room queue + `submit()`. Durable state reuses the `BeliefCard` persisted via `ClarifyStore` (`clarify.json`, restart-safe, per-room); one additive optional field `replanCount?`.
- **Task 2 — DONE.** THINKING substates T1–T5 folded into the unified port (raw-plan → build-DAG → critic-validate → feasibility-gate → extract-uncertainties), reusing `planTurn`, `graph-builder`/`template`, validators, `missingModalities`, `BeliefCard`.
- **Task 3 — DONE.** TALKING substates folded in (the clarify `nextAction` ladder + `render` + contrastive stills + the Phase-9 slot-ASK/menu rules) into one handler.
- **Task 4 — DONE.** EXECUTING substates folded in (`PlanExecutor` AUTO/STEP + host gate + the exec-frame tap), with observation-driven autonomous replan bounded by `MAX_AGENT_REPLANS`.
- **Task 5 — DONE.** Gateway cutover: `gateway-server.ts` constructs one `MovieAgent` and sets `conversation = agent`; the `clarify ?? controller` precedence and the director + D7 room-message fallback rungs were deleted so exactly one listener/sweeper/graph-tap drives the HSM. Shared infra preserved (`runActForRoom`/`editCanvas`, `directorQueues`, `graphEventFromExec`, `tapControllerGraph`).
- **Task 6 — DONE.** Parity verification: `scripts/verify-movie-agent.ts` asserts every ECA rule, policy-ladder rung, host gate, and the replan cap against `MovieAgent`; typecheck clean.
- **Task 7 — DONE.** Deleted the `ConversationController` class + dead ECA machinery from `conversation-controller.ts` (keeping only the shared seams), deleted `clarify/controller.ts` (`ClarifyController`) and the orphaned `verify-controller.ts` / `verify-clarify-flow.ts`, collapsed the three dep flags into one `movieAgent`, and updated the env documentation in `server/.env` + `server/.env.example` (the switch stays `MOVIE_AI_VOICE`, never `DSH_`-prefixed).
- **Task 8 — DONE (cold boot).** Clean cold boot with the single unified agent armed; the interactive room walkthrough remains a user-driven manual acceptance step.

## Part A. Evaluation of the Doubao proposal

### Verdict
The proposal is a strong north star and its core thesis is correct: a filmmaking agent and a coding agent are isomorphic (goal -> THINKING -> TALKING -> EXECUTING -> replan). But it is written as if DSH-Movie were greenfield. In reality **~80% of it already exists**, spread across **three parallel, env-switched controllers** that supersede each other. The real problem is **fragmentation, not absence**.

### What already exists (proposal section -> code)
- Belief state (S3) -> [WorkspaceMemory](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/workspace-memory.ts) (`DialogueState`, `PlanRecord`, log/state/summary/conclusions/artifact-index/open-questions) + [BeliefCard](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/clarify/belief.ts) (axes, probs, entropy/confusion score).
- Thinking controller / DAG (S3, S4 THINKING) -> [canvas-agent.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/canvas-agent.ts) `planTurn`, [graph-builder.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/graph-builder.ts), [template.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/template.ts), `materializeMoviePipeline` (dual PromptGraph + WorkflowGraph), validators [op-script-validator.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/op-script-validator.ts) / [validate.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/validate.ts) / [topo.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/topo.ts).
- Conversation controller (S3, S4 TALKING) -> [conversation-controller.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/conversation-controller.ts) (ECA table SILENT/ANSWER/ASK/ACT) + `clarify/controller.ts` (deleted in Task 7) + [room-notifier.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/room-notifier.ts).
- Executor + observation/replan (S3, S4 EXECUTING) -> [plan-executor.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/plan-executor.ts) (AUTO/STEP, 6h gate expiry, supersede), [dataflow/engine.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/dataflow/engine.ts), `graphEventFromExec` exec-frame tap.
- Uncertainty triage (S5) -> [clarify/policy.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/clarify/policy.ts) `nextAction` ladder. **This already exceeds the proposal**: entropy-weighted argmax, ask/preview budgets, diminishing-returns commit, safe defaults, and contrastive stills for visual choices (exactly the proposal's "use sample images instead of questionnaires").
- SKILL.md vs meta-prompts (S6) -> [clarify/family-schema.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/clarify/family-schema.ts) + `clarify/families/movie.md`, `_universal.md` (tool/questionnaire catalog) vs [llm-text.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/movie-executor/llm-text.ts) prompt builders (`classifyTurn`/`routeTurn`/`planTurn`/`clarifyTurn`).
- State machine (S4) -> `DialoguePhase = idle|selecting|capturing|running|review|done` + `PlanGateState` + clarify `CardPhase`.

### The actual architectural debt
[gateway-server.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/gateway-server.ts) built three controllers and picked one by ad-hoc precedence `conversation = clarify ?? controller`, with the `MOVIE_DIRECTOR` plan-execute path and the D7 intent-miner as further fallbacks. [index.ts](file:///home/robot/dsh_movie/server/plugins/dsh-movie-gateway/src/index.ts) armed all three flags at once. Three state models (`DialogueState`, `BeliefCard`, `PlanRecord`) coexisted for the same room. This is what the proposal should fix — and what this phase fixed.

### Keep from the proposal
The isomorphism framing; THINKING-private vs TALKING-public split; SKILL.md-as-tool-catalog vs meta-prompt separation; the three-tier uncertainty policy; batched questions with an escape option; visual samples for visual decisions; the fixed shot-prompt schema (S6).

### Correct / extend for DSH-Movie reality (proposal omissions)
- **Per-room and multi-room**: the HSM is per-room, many rooms run concurrently; state must be durable and restart-safe (already true for `DialogueState`/`PlanRecord`/`BeliefCard`). The proposal's single global machine is wrong here.
- **Host-only permission gate**: EXECUTING is gated by host approval (`/policy` auto|step|ask, @-mention host). The proposal has no permission model.
- **Dual-graph materialization**: THINKING must emit BOTH a `PromptGraph` (execution) and a `WorkflowGraph` (canvas commit) from one seed.
- **Feasibility gate before spend**: the D15 model-availability probe (`missingModalities`) must run inside THINKING and decline infeasible families BEFORE any clarification or generation spend.
- **Autonomous replan**: today graph events mostly escalate to the user (recovery ASK). The proposal wants belief-update + replan of affected nodes. Reuse the existing bounded canvas replan loop (`replanCounts` / `MAX_REPLANS` / `canvas/replan`) rather than inventing one.
- **Model routing + style lexicon** are part of the shot-prompt schema, not free-form.

### Drop / de-scope (over-engineering)
- "Full rollback with a pre-execution belief snapshot" (S7). Supersede + STEP soft-stop + graph HEAD revisions already provide revert. Do not build snapshot rollback.

## Part B. Refined design — one unified per-room `MovieAgent` HSM

A single class `MovieAgent` (new `movie-executor/movie-agent.ts`) owns one durable per-room state and dispatches the four top states with nested substates. It **reuses the existing pure functions** (ECA `evaluateController`, clarify `nextAction`, `BeliefCard`, `PlanExecutor`, `graph-builder`, `llm-text` turns) and the **same injected seams** (`memory`, `notifier`, `executor`, `committer`, `router`, `availability`, `stills`). The three controller classes are deleted once parity is proven.

### Unified durable state
`AgentState` (per room, in workspace-memory; restart-safe) = merge of:
- `phase` (top state) + `subphase`
- the `BeliefCard` (uncertainty axes / entropy)
- the selected family/template id + slot valuation
- a reference to the live `PlanRecord` (the DAG + todo state machine) and graph HEAD rev
- replan counter + open-question/heartbeat clocks

### Top states and substates
- **IDLE**: await message/timer/graph. New goal or decision -> THINKING.
- **THINKING** (private; never speaks to the user):
  - T1 raw-plan: `llm-text.planTurn` -> loose plan.
  - T2 build-DAG: `graph-builder` / `template.instantiate` / `materializeMoviePipeline` -> dual PromptGraph + WorkflowGraph with ids, deps, priority, required skills, annotated assumptions.
  - T3 critic-validate: `op-script-validator` + `validate` + `topo` cycle/prereq/contradiction check.
  - T4 feasibility-gate: `policy.missingModalities` against the D15 probe; infeasible -> decline.
  - T5 extract-uncertainties: update `BeliefCard`, compute confusion score.
  - Exit: blocking uncertainties -> TALKING; feasible + resolved -> EXECUTING; repeated critic failure -> minimal safe plan; infeasible -> decline (TALKING/IDLE).
- **TALKING** (public):
  - triage via `policy.nextAction` (commit / ask-choice / ask-contrast / ask-open / draft-plan / decline).
  - ask: text for factual axes, contrastive stills for visual axes (`render` + `room-notifier` + `stills`).
  - await reply -> `applyUpdate` belief -> THINKING.
- **EXECUTING**:
  - select next ready node (`PlanExecutor` + `topo`), host-gated by `ActPolicy` (auto/step/ask).
  - invoke skill via `admitPromptRun` (dataflow or batch runtime per `execRuntimeFromEnv`).
  - consume observation via the exec-frame tap (`graphEventFromExec`); write artifacts to belief/memory.
  - branch: observation invalidates plan -> THINKING (autonomous replan, bounded by `MAX_REPLANS`); checkpoint declared -> ASK review; all done -> IDLE.

### Cross-cutting (unchanged, reused)
- One per-room serialization queue (today three exist: `ConversationController.queues`, `PlanExecutor` queue, `directorQueues`/`d7Queues`).
- One gateway `setInterval` sweeper over `activeRooms` (keep `tapControllerGraph`, `controllerRuns`).
- One env switch `MOVIE_AI_VOICE` arms the single `movieAgent` dep flag, replacing the former `MOVIE_CLARIFY_CONTROLLER` + `conversationController` + `conversationalDirector` rungs.
- Shot-prompt schema (S6) formalized as a typed contract: `{subject_action, setting_period, lighting, camera, style_continuity}`, LLM-filled, validated, routed through the style lexicon + model routing.

## Part C. Implementation roadmap (full unification)

- **Task 0 — Parity baseline**: run the existing offline verifiers (`scripts/verify-controller.ts`, `verify-director.ts`, `verify-builder.ts`) and record current behavior as the parity oracle. No source change.
- **Task 1 — Unified state + HSM skeleton**: add `AgentState` to `workspace-memory.ts`; create `movie-agent.ts` with a PURE `evaluateAgent(state, event) -> (decision, state')` + an async `MovieAgent` orchestrator with the same injected seams as today. Per-room queue + `submit()`.
- **Task 2 — THINKING substates**: wire T1-T5 reusing `planTurn`, `graph-builder`/`template`, validators, `missingModalities`, `BeliefCard`. Emit dual graphs.
- **Task 3 — TALKING substates**: fold the clarify `nextAction` ladder + `render` + contrastive stills, and the Phase-9 slot-ASK/menu rules, into one TALKING handler.
- **Task 4 — EXECUTING substates**: fold `PlanExecutor` (AUTO/STEP + host gate) + exec-frame tap; wire observation-driven autonomous replan reusing the `MAX_REPLANS` bound.
- **Task 5 — Gateway cutover**: in `gateway-server.ts`, construct `MovieAgent` and set `conversation = movieAgent`; delete the `clarify ?? controller` precedence and the director/D7 suppression branching so exactly one listener/sweeper/graph-tap drives the HSM.
- **Task 6 — Parity verification**: extend the verifiers to assert every ECA rule, every policy-ladder rung, the host gate, and the replan cap against `MovieAgent`. All green + `npm run typecheck` clean.
- **Task 7 — Delete redundant code**: remove `ConversationController` and `ClarifyController` classes and collapse the three env flags into the single `movieAgent` dep flag (armed by `MOVIE_AI_VOICE`) in `index.ts`; update `.env.example` (remember: never use a `DSH_` prefix).
- **Task 8 — Cold-boot manual test**: `./stop.sh` && `./start.sh`, drive a real room end-to-end (Notre-Dame walkthrough), confirm THINKING stays private, TALKING batches questions with stills, EXECUTING is host-gated, and a "lighting too dark" reply triggers a bounded replan.

## Open notes / risks
- Highest risk was Task 5/7 (cutover + deletion); mitigated by keeping the pure functions and seams identical and gating deletion behind Task 6 parity.
- Keep all new types server-local (no `protocol/` edits) to avoid the Vite `/@fs` stale-module pitfall.
- The proposal's `SKILL.md` naming collides conceptually with the existing family-schema files; the refined design keeps family-schema as the catalog rather than introducing a new file format.
- Accepted behavior loss from full unification: the director-exclusive per-turn `reportRouterReachability` AI-down detection was removed; boot + first-message AI status reporting (`warmUpRouter`/`onRoomMessageStatus`) still work.
