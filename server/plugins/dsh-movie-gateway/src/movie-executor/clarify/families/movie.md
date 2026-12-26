---
name: movie
kind: family-schema
version: 1
description: Generate a short multi-shot film from a story idea.
---

# Movie family questionnaire

The film pipeline this family commits into is the shipped six-step short-drama
template: literary script → character/scene sheets → storyboard → clips →
montage. The questions below are the clarification axes; the policy loop only
asks the ones whose answers are expensive to get wrong and still uncertain.

## Classifier guidance

- Map vague aesthetic words onto the `style` options: "cinematic", "film look",
  "like a real movie" → `realistic`; "cartoon", "animation" → `anime`; "dark",
  "moody", "black and white" → `noir`; "painting", "soft", "picture-book" →
  `watercolor`. If the user's wording fits none of them, add it as a custom
  option instead of forcing the nearest one.
- Duration/length wording feeds `shotCount`: "short", "quick", "under a minute"
  → 4 shots; "longer", "more scenes" → 8 shots.
- Count constraints ("six shots", "about 8 scenes") fill `shotCount` directly.
- Any hard requirement ("no dialogue", "must end at sunrise", "vertical video")
  is a CONSTRAINT, not an axis answer — collect it verbatim in `constraints`.
- The `story` axis is open: extract the user's story idea verbatim (trim only).
  Never invent story content the user did not say.
- Once the film has produced storyboard frames / clips, a request to change
  exactly ONE of them while keeping the rest ("make the 2nd frame night", "redo
  clip 3 with rain", "change the last image but leave the others") is a
  per-item REVISION: reply `kind=revise` with `reviseTarget` (`frame` for a
  storyboard still, `clip` for a rendered shot), `reviseIndex` (1-based, as the
  user counts them) and `reviseInstruction` (the verbatim change). A whole-story
  change or a brand-new idea is still `kind=goal`, not a revision.
- Sometimes the user does NOT name the change in one shot: they QUOTE one
  produced frame/clip and then refine it across SEVERAL messages ("make it dusk"
  → "the sky should be warmer" → "also add a bird") before asking for the
  regenerate. While an item is quoted or already under discussion, a message that
  ADDS a note about it (without yet asking to regenerate) is `kind=discuss` with
  the note verbatim in `reviseInstruction` and NO `reviseIndex` (the anchor is
  already known). When the user finally says to apply it ("apply it",
  "regenerate", "looks good, do it", "go ahead and change it"), reply
  `kind=apply` — it fires on the open discussion, so no index/instruction is
  needed. A single self-contained "change frame 2 to night" with no ongoing
  discussion stays `kind=revise` and fires immediately.

## Question phrasings

- style: "Which visual style fits your film best?"
- shotCount: "How long should the film be (how many shots)?"
- story: "What is your story about? One or two sentences is plenty."

## Draft-plan guidance

You are drafting candidate outlines for a short-film automation pipeline. When
asked to draft outline candidates, produce at most three SHORT beat outlines
(3–6 beats each, one line per beat, beats separated by " -> ") that all honour
the user's story and constraints but differ meaningfully in structure, arc,
tone, or ending (e.g. linear rise, in-medias-res, bookended). Every outline must
be filmable as short generated scenes. Number them. Do not add beats that
contradict a constraint.

```json
{
  "displayName": "Short Film",
  "hints": ["movie", "film", "drama", "short", "story", "video", "clip", "scene", "cinema", "电影", "短片", "剧", "故事", "影片", "视频"],
  "requires": ["text", "image", "video"],
  "budget": { "asks": 3, "previewCredits": 120, "stillsPerTurn": 2 },
  "thresholds": { "commit": 0.35, "auto": 0.2, "diminishing": 0.05 },
  "planTemplate": "short-drama",
  "questions": [
    { "id": "story", "label": "the story", "ask": "What is your story about? One or two sentences is plenty.", "kind": "open", "weight": 0.9, "medium": "text", "cost": 1, "options": [], "default": "", "slot": "story" },
    { "id": "style", "label": "visual style", "ask": "Which visual style fits your film best?", "kind": "choice", "weight": 0.8, "medium": "image", "cost": 8, "options": ["watercolor", "noir", "anime", "realistic"], "default": "realistic", "slot": "style" },
    { "id": "shotCount", "label": "number of shots", "ask": "How long should the film be (how many shots)?", "kind": "choice", "weight": 0.4, "medium": "text", "cost": 1, "options": ["4", "6", "8"], "default": "6", "slot": "shotCount" }
  ]
}
```
