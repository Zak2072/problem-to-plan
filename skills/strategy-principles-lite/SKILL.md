---
name: strategy-principles-lite
description: Four problem-definition moves from a longer set of strategy principles, cut down for a small local model (Gemma 12B). Problem to Plan reads the sections below into its ① Problems prompts. Not for larger models; the full strategy-principles skill stays as it is.
---

# Strategy principles, lite

The full skill has 20 ranked principles. A 12B model loses track of instructions that long, so this file keeps only the four moves that belong in ① Problems. Each section below is read by `server/principles.ts` and added to the one prompt it belongs to. Keep each section short and plain; change the wording here, not in the code.

The section names (after `## `) are what the code looks for. Don't rename them.

| Move | Principle | Where it goes |
|---|---|---|
| cause-guess | 1 and 3: diagnose before you prescribe; start with a hypothesis | Discuss, once the user has answered a few questions |
| structure | 2: structure it MECE | The link review: missing problems, problems that are really one |
| outside-view | 4: take the outside view | The research hand-off to Gemini |
| bottleneck | 7 and 8: the binding constraint, the vital few | Challenge briefs |

## cause-guess

The user has now answered several of your questions. Give your best guess at what is really going on.
- causeGuess: one or two sentences on the underlying CAUSE of this problem, not its symptoms. Build it from what the user has told us and from the map.
- It is a guess about the cause, never a solution. Do not say what anyone should do, start, stop, introduce, change or try.
- wouldDisprove: one sentence on what the user could check or tell you that would prove the guess wrong.
- In "reply", ask at most one other question; the guess is the main point of this turn.

## structure

Check the list of problems itself, not the links.
- duplicates: go through the problems one at a time and compare each with every other. Two problems are duplicates when they describe the SAME difficulty in different words, for example "the hall's rent went up" and "hiring the hall now costs more". Test: if one were fixed, would the other disappear too, because it is the same thing? A cause and its effect are NOT duplicates: that is a link. Two different difficulties on the same topic are NOT duplicates. List every pair you find (0–2).
- missing: a problem that clearly belongs on this map but is not on the list. Take it only from what the situation, the facts and the problems already say; do not guess at problems the text does not point to. Phrase it as a problem, never as a solution. 0–2, usually none.

## outside-view

ALSO ANSWER THIS, EVERY TIME: how have similar organisations got on when they tried to fix this problem?
- Find 1–3 comparable cases: organisations of a similar kind, size or situation that faced the same difficulty.
- For each, say what they tried and what happened, with numbers and dates where you can.
- Give each case as a FACT line with its SOURCE.
- If you find no comparable case, say so plainly in the ANSWER line. Do not invent one.

## bottleneck

- bottleneck: the one constraint that limits the rest of this brief. Choose it ONLY from the "Bottleneck candidates" listed above; they come from the map, not from you. Pick the candidate whose easing would most loosen the others, give its number in "bottleneckProblem", and say why in one sentence using the facts.
- If no candidate clearly limits the others, or there are no candidates, give 0 and an empty "bottleneck". Do not name a problem that is not a candidate.
