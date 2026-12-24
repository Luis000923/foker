# Prompt engine evaluation (issue #21)

`node scripts/bench-prompt.ts` after `pnpm build`. Corpus: [`bench/prompt/corpus.json`](../../bench/prompt/corpus.json),
91 labelled requests in es and en, 43 of them in lay language (whole products, destructive and payment
actions, ambiguous words, slowness, phone and accessibility complaints, task splitting). Labels were written
before the code they measure. Every third case is held out.

Included skills only, no project recognition.

## Evidence-based selection

Skills are now scored by evidence (vocabulary, facets of the task, its kind and relations between skills)
instead of taken from the first rule that matches.

**Reserved measurement: pending.** It is the only one that counts; the goals for it are precision at least 0.85
and recall at least 0.80.

<!-- RESERVED-RESULTS: add here precision, recall, F1, no-skill accuracy and brief tokens of each reserved set. -->

`node scripts/bench-prompt.ts --set FILE` measures a set in the format of `bench/prompt/blind-3.json`.

### Development data (not evidence of quality on new requests)

`bench/prompt/dev-groups.json`: 166 es/en requests, 25 of them needing no skill, written by the engine's author
after the mechanism and before tuning it. Groups `ui`, `backend`, `security` and `quality` (103, `tune`) were
tuned on; `lay` and `mixed` (63, `check`: lay wording, typos, long and multi-intent) were only measured.

| Set | Before: precision / recall / F1 | After: precision / recall / F1 | Brief tokens before → after |
|---|---|---|---|
| tuned groups (103) | 0.82 / 0.46 / 0.59 | 0.95 / 0.99 / 0.97 | 188 → 190 |
| **check groups (63)** | **0.81 / 0.35 / 0.49** | **0.84 / 0.48 / 0.61** | 182 → 184 |
| blind set 3, now development data (20) | 0.75 / 0.46 / 0.57 | 1.00 / 1.00 / 1.00 | 205 → 204 |

- **The gap between tuned and unseen groups is large: recall 0.99 against 0.48.** Expect figures near the check
  groups, not the tuned ones, on new requests: the recall goal is not reached on them and precision is just
  under it.
- On the check groups the mechanism alone, before tuning, gave 0.84 / 0.44. Tuning on the other groups added
  nothing to them. The later fallback for unrecognised descriptions raised recall to 0.48.
- Requests needing no skill that got no unwanted one: 11/11 tuned, 13/14 check.
- Blind sets 1 to 3 are published and were used as development data: 1.00 / 1.00, 0.96 / 1.00 and 1.00 / 1.00.
- Selection takes about 1 ms per request after loading (95th percentile under 2 ms on the development
  requests, one machine).

## Independent blind measurements (history, first-match selection)

A reviewer (the agent coordinating this work), who did not write the engine, wrote these sets. When each was
first measured the engine's author had not seen its requests.

| Version | Set | Skill precision | Skill recall | Questions | Task split | Whole products |
|---|---|---|---|---|---|---|
| first (`ed76bd8`) | 28 requests | 0.57 | 0.54 | 21/24 | 22/24 | 0/4 |
| `be346a2` | set 1: categories known to the engine's author | 0.97 | 0.85 | 24/24 | 23/24 | 4/4 |
| `be346a2` | set 2: new requests, blind | 0.86 | 0.50 | 19/20 | 20/20 | 3/4 |
| `e5e4884` | set 2 repeated | 0.91 | 0.67 | 20/20 | not reported | 3/4 |
| `e5e4884` | **set 3: 20 new requests, blind** | **0.75** | **0.46** | 16/17 | not reported | 1/3 |

**Set 3 was the last independent measurement of the first-match selection**: on unseen wording more than half of the expected skills were
missed. In it, 6 of the 7 tasks with a missing skill were declared not confident. A held-out set written by the
engine's author overestimates by a wide margin.

The sets are published as `bench/prompt/blind-{1,2,3}.json`, so they are **no longer blind**. The first-match
selection was not tuned on them: after its code-review fixes it reported 0.97/0.85, 0.91/0.67 and 0.75/0.46
(precision/recall), questions 24/24, 20/20 and 15/17, products 4/4, 3/4 and 1/3. The evidence-based selection
does use them as development data; `node scripts/bench-prompt.ts --blind` reruns them.

**The engine is a deterministic first pass; the host model decides.** It says when it is unsure
(`skills_confident`, `kind_confident`, and one line in the brief that asks to choose with `foker skill list`).
The line costs 20-25 estimated tokens in English and 21-27 in Spanish, only when it appears.

## Current version, author-written corpus

Nine `fix` cases were relabelled after `be346a2` to also expect `debugging`. These figures only show that the
engine covers its author's examples.

| Metric | Tuned (61) | Held out (30, no longer blind) |
|---|---|---|
| Skill precision | 0.989 | 0.979 |
| Skill recall | 0.989 | 0.979 |
| Task kind accuracy (first task) | 1.000 | 1.000 |
| Request language accuracy | 1.000 | 1.000 |
| Number of tasks correct (43 labelled) | 1.000 | 0.929 |
| Whole products recognised | 1.000 | 1.000 |
| Question expected or not, correct | 1.000 | 1.000 |
| Forbidden quality expansions | 0 | 0 |
| Request tokens (average) | 12.7 | 13.5 |
| Brief tokens (average) | 208 | 211 |

The brief costs more input tokens than the raw request. **The quality of the final product with real models was
not measured**, nor whether the brief reduces correction rounds.
