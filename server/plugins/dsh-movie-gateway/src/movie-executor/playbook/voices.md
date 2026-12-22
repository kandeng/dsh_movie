---
name: voices
kind: playbook
version: 1
description: State-driven bank of the remaining whole-line sayings (recover / clarify / handoff).
---

The state-driven canned-dialogue bank (Phase 11, Part J, Task 14).

These entries organize the bot's remaining **whole-line sayings** by HSM `state`
and `move`. Each `textKey` reproduces the pre-playbook `render.ts` /
`plan-executor.ts` literal byte-identically, so wiring those call sites to
delegate through `playbookLine(...)` proves the bank without changing any
outbound text (J.6 degrade-safe: the original literal stays as the fallback).

Boundary (intentional): composite bodies are NOT fractured here — the numbered
capability menu, the dynamic commit manifest, the contrast/outline packets, and
the template-authored checkpoint questions (already data, rendered via `t()`)
keep their assembly logic. The net-new `object` (contradiction) and `opening`
voices are behavior changes and land separately, not in this byte-identical pass.

The `open-ask-hint` entry (Task 15) doubles as the family-parameterization
demonstration: `renderOpenAsk` selects it with the family's own inline
`playbook` list consulted first, so a family may re-voice this hint for itself
only while every other family keeps this global line.

```json
[
  {
    "id": "recover.executing.node-error",
    "state": "executing",
    "situation": "node-error",
    "move": "recover",
    "textKey": "Something went wrong while making \"{0}\" ({1}). I will pick it back up — tell me if you want changes.",
    "args": ["nodeLabel", "message"],
    "tone": "warm"
  },
  {
    "id": "recover.executing.run-error",
    "state": "executing",
    "situation": "run-error",
    "move": "recover",
    "textKey": "The run stopped: {0}. Ask me to try again when you are ready.",
    "args": ["message"]
  },
  {
    "id": "recover.talking.draft-failed",
    "state": "talking",
    "situation": "draft-failed",
    "move": "recover",
    "textKey": "I could not sketch your story just now — tell me a bit more about it and I will try again.",
    "tone": "warm"
  },
  {
    "id": "clarify.talking.await-reply.ask-wait-note",
    "state": "talking.await-reply",
    "situation": "ask-wait-note",
    "move": "clarify",
    "textKey": "I will wait quietly for your reply now — if I hear nothing for about four minutes I will check in once, and if it is still quiet I will prepare everything with my own choices for your approval. Nothing runs until you approve it."
  },
  {
    "id": "handoff.executing.host-gate.awaiting-mode",
    "state": "executing.host-gate",
    "situation": "awaiting-mode",
    "move": "handoff",
    "textKey": "How should I run this? Reply \"auto\" to run every step automatically, or \"step\" to approve each step before it runs. (This request expires in 6 hours.)"
  },
  {
    "id": "clarify.talking.await-reply.open-ask-hint",
    "state": "talking.await-reply",
    "situation": "open-ask-hint",
    "move": "clarify",
    "textKey": "A sentence or two is plenty — I will take it from there."
  }
]
```
