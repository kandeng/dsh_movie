---
name: _universal
kind: family-schema
version: 1
description: Understand any goal, even ones no pipeline can build yet.
---

# Universal floor questionnaire

The fallback family for goal kinds with no dedicated schema. It asks the five
questions every deliverable has (purpose, audience, tone, length, format) and
records the rest as open constraints. It has NO plan template: committing a
universal card produces an honest "here is what I understood; I cannot build
this kind of thing yet — here is what I can make" reply with the capability
menu, never a fake run. This keeps the controller general in the strict sense:
known kinds get rich questionnaires, unknown kinds degrade gracefully,
impossible kinds get an honest decline.

## Classifier guidance

- `purpose`: what the user ultimately wants to achieve (one short sentence).
- `audience`: who will see/read/use the result ("kids", "my boss", "public").
- `tone`: the register ("formal", "playful", "dramatic", "factual").
- `length`: any size/duration/quantity wording, kept verbatim.
- `format`: the deliverable shape ("video", "slides", "poster", "essay",
  "song"). Extract it even when it names something we cannot build.
- Everything else the user states as a hard requirement goes to `constraints`
  verbatim.

## Question phrasings

- purpose: "What is this for — what should it achieve?"
- audience: "Who is it for?"
- tone: "What tone should it have?"
- length: "How long or how big should it be?"
- format: "What kind of thing should I make (video, slides, poster, text…)?"

```json
{
  "displayName": "Something else",
  "hints": [],
  "requires": ["text"],
  "budget": { "asks": 3, "previewCredits": 0, "stillsPerTurn": 0 },
  "thresholds": { "commit": 0.35, "auto": 0.2, "diminishing": 0.05 },
  "planTemplate": "",
  "questions": [
    { "id": "purpose", "label": "the purpose", "ask": "What is this for — what should it achieve?", "kind": "open", "weight": 0.9, "medium": "text", "cost": 1, "options": [], "default": "" },
    { "id": "audience", "label": "the audience", "ask": "Who is it for?", "kind": "open", "weight": 0.4, "medium": "text", "cost": 1, "options": [], "default": "" },
    { "id": "tone", "label": "the tone", "ask": "What tone should it have?", "kind": "choice", "weight": 0.3, "medium": "text", "cost": 1, "options": ["formal", "playful", "dramatic", "factual"], "default": "factual" },
    { "id": "length", "label": "the length", "ask": "How long or how big should it be?", "kind": "open", "weight": 0.3, "medium": "text", "cost": 1, "options": [], "default": "" },
    { "id": "format", "label": "the output format", "ask": "What kind of thing should I make (video, slides, poster, text…)?", "kind": "open", "weight": 0.7, "medium": "text", "cost": 1, "options": [], "default": "" }
  ]
}
```
