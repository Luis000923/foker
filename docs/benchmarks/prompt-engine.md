# Prompt engine evaluation (issue #21)

`node scripts/bench-prompt.ts` after `pnpm build`. Corpus: [`bench/prompt/corpus.json`](../../bench/prompt/corpus.json),
91 labelled requests in es and en, 43 of them in lay language (whole products, destructive and payment
actions, ambiguous words, slowness, phone and accessibility complaints, task splitting). Labels were written
before the code they measure. Every third case is held out.

Included skills only, no project recognition.

## Selection by decomposition (current)

Each request is split into what kind of speech it is, what is asked to be done, to what and with which
qualities; rules over those general classes choose the skills.

**Reserved measurement** (blind set 5, `bench/prompt/blind-5.json`): 60 requests written by someone who had not read
the engine, measured once, after the code was finished. It is the figure to expect on new requests.

| Version | Precision | Recall | F1 | No skill when none is needed | Brief tokens (estimated) |
|---|---:|---:|---:|---:|---:|
| Before this change | 0.54 | 0.24 | 0.33 | 15/16 | 235 |
| This version, reserved measurement | 0.66 | 0.44 | 0.53 | 15/16 | 236 |

**The goals (precision 0.85, recall 0.80) are not met.** The selection improves at the same cost, but rules written
by hand reach far better figures on requests their author has seen. More vocabulary has not closed that gap in two
rounds. The skills are a suggestion: the agent that reads the brief still has the whole catalogue
(`foker skill list`). Set 5 is published now, so the next measurement needs a new one.

The reserved figure belongs to the version before the safety fixes (orders that mention a failure, and
secure-coding for any request about money). Those fixes also keep the task kind and the payment and destructive
questions exactly as on the main branch: the wider reading of failures only selects skills. The final version gives 0.63 / 0.43 / 0.51 on set 5, now development
data and not tuned on.

`node scripts/bench-prompt.ts --set FILE` measures a set in the format of `bench/prompt/blind-4.json`.

### Control requests

`bench/prompt/control-2.json`: 80 es/en requests, 24 needing no skill, committed before the code of this
version and measured once when it was finished; nothing was tuned on them.

| Version | Precision | Recall | F1 | No skill wanted, none added | Brief tokens |
|---|---|---|---|---|---|
| previous (per-skill word lists) | 0.67 | 0.18 | 0.28 | 20/24 | 195 |
| current | 0.88 | 0.84 | 0.86 | 23/24 | 200 |

**These are not independent.** The engine's author wrote both the requests and the classes, one after the
other. The author's own held-out figures have overestimated blind ones by a wide margin before: expect less on
blind set 5.

### Blind set 4: real history

A reviewer who did not write the engine wrote 60 requests (`bench/prompt/blind-4.json`). Measured while unseen:

| Version | Precision | Recall | F1 | No skill |
|---|---|---|---|---|
| first-match rule chain | 0.60 | 0.32 | 0.42 | 13/16 |
| per-skill word lists | 0.63 | 0.49 | 0.55 | 11/16 |

The word lists had reached 0.95/0.99 on the groups they were tuned on and 0.84/0.48 on unseen groups of the
author's own requests: they did not generalise. The set was then published and used as development data for the
current version, which reports 0.89/0.93 on it. That figure says nothing about new requests.

### Other development data

| Set | Precision / recall with the current version |
|---|---|
| `dev-groups.json`, groups tuned on in the previous iteration (103) | 0.95 / 0.97 |
| `dev-groups.json`, its check groups (63) | 0.84 / 0.54 |
| blind sets 1, 2 and 3 | 0.88 / 0.77, 0.92 / 1.00, 0.94 / 0.85 |

Selection takes about 1 ms per request after loading (95th percentile under 2 ms, one machine).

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
(precision/recall), questions 24/24, 20/20 and 15/17, products 4/4, 3/4 and 1/3. Later versions use them as
development data; `node scripts/bench-prompt.ts --blind` reruns them.

**The engine is a deterministic first pass; the host model decides.** It says when it is unsure
(`skills_confident`, `kind_confident`, and one line in the brief that asks to choose with `foker skill list`).
The line costs 20-25 estimated tokens in English and 21-27 in Spanish, only when it appears.

## Current version, author-written corpus

Nine `fix` cases were relabelled after `be346a2` to also expect `debugging`. These figures only show that the
engine covers its author's examples.

| Metric | Tuned (61) | Held out (30, no longer blind) |
|---|---|---|
| Skill precision | 0.977 | 0.960 |
| Skill recall | 0.989 | 1.000 |
| Task kind accuracy (first task) | 1.000 | 1.000 |
| Request language accuracy | 1.000 | 1.000 |
| Number of tasks correct (43 labelled) | 1.000 | 0.929 |
| Whole products recognised | 1.000 | 1.000 |
| Question expected or not, correct | 1.000 | 1.000 |
| Forbidden quality expansions | 0 | 0 |
| Request tokens (average) | 12.7 | 13.5 |
| Brief tokens (average) | 207 | 212 |

The brief costs more input tokens than the raw request. **The quality of the final product with real models was
not measured**, nor whether the brief reduces correction rounds.
