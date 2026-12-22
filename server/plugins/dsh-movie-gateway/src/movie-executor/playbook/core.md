---
name: core
kind: playbook
version: 1
description: Core state-driven outbound lines (report + silence ladder).
---

The seed messaging playbook (Phase 11, Part J, Task 13).

Each entry reproduces an existing `clarify/render.ts` line byte-identically, so
wiring `render.ts` to delegate through `playbookLine(...)` proves the seam
without changing any outbound text. Task 14 enriches this bank per HSM state and
migrates the remaining render / template / slash / mode-gate lines.

Selection is deterministic: `(state, situation)` picks at most one entry. The
`state` token mirrors the movie-agent HSM vocabulary (`phase` or
`phase.subphase`); `situation` is the named trigger. `textKey` is the
canonical-English bot-i18n key (localized for free, English fallback per key).

```json
[
  {
    "id": "report.executing.run-done",
    "state": "executing",
    "situation": "run-done",
    "move": "report",
    "textKey": "All done — your work is posted above."
  },
  {
    "id": "report.executing.heartbeat",
    "state": "executing",
    "situation": "heartbeat",
    "move": "report",
    "textKey": "Still working on it — I will let you know the moment there is something to show."
  },
  {
    "id": "clarify.talking.silence-nudge",
    "state": "talking.await-reply",
    "situation": "silence-nudge",
    "move": "clarify",
    "textKey": "Still there? Just reply with a number or a word — or say \"skip\" and I will decide for you.",
    "next": "handoff.talking.silence-force-commit"
  },
  {
    "id": "handoff.talking.silence-force-commit",
    "state": "talking.await-reply",
    "situation": "silence-force-commit",
    "move": "handoff",
    "textKey": "No reply for a while, so I prepared everything with my own choices — nothing will run until you approve it below."
  }
]
```
