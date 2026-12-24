# Prompt engine evaluation (issue #21)

`node scripts/bench-prompt.ts` after `pnpm build`. Corpus: [`bench/prompt/corpus.json`](../../bench/prompt/corpus.json),
91 labelled requests in es and en, 43 of them in lay language (whole products, destructive and payment
actions, ambiguous words, slowness, phone and accessibility complaints, task splitting). Labels were written
before the code they measure. Every third case is held out.

Included skills only, no project recognition.

## Trained classifier (current, ADR-063)

**Final measurement.** `final-a` (100 requests) and `final-b` (60) were written and labelled by agents that wrote no
training data, and kept apart until the model was frozen in a commit. Then they were measured once. Git does not prove
that they existed before: they were added after the measurement.

| Selection | Set | Precision | Recall | F1 | No skill when none is needed |
|---|---|---:|---:|---:|---:|
| Rules (main) | final-a | 0.61 | 0.50 | 0.55 | 20/24 |
| Rules (main) | final-b | 0.57 | 0.48 | 0.52 | 16/17 |
| Classifier | final-a | 0.83 | 0.90 | 0.86 | 21/24 |
| Classifier | final-b | 0.85 | 0.84 | 0.85 | 14/17 |
| **Classifier** | **both (160)** | **0.835** | **0.875** | **0.855** | 35/41 |
| Rules (main) | both (160) | 0.600 | 0.493 | 0.541 | 36/41 |

Goals: precision 0.85, recall 0.80, F1 0.82. **Recall and F1 are met; precision is 0.015 short.** The model and its
thresholds did not change afterwards. A review then found that code about refunds and billing had lost
`secure-coding`; with that safety rule restored, **the version in this repository gives 0.831 / 0.875 / 0.852** on the
same 160 requests. Bootstrap intervals at 95%: precision 0.78–0.89, recall 0.82–0.93, F1 0.81–0.90. English (80):
0.79/0.84. Spanish (80): 0.88/0.91. These figures are of the frozen version. A second reviewer who labelled `final-b` again agrees with the first at F1 0.95.

**By author.** Each author measured with a model that did not see that author, 2,580 requests: precision 0.83, recall
0.80, F1 0.82, from 0.79 to 0.86 (`node scripts/train-prompt-skills.ts --by-author`; the classifier alone). The whole
engine, which also splits requests and applies the payments rule, gives 0.79 / 0.81 / 0.80 on them.

What the figures do not say: the authors and the labels are AI agents with one labelling guide, so real requests may
differ. Two requests of `final-a` (a goodbye and a definition) also appear in the training data; both need no skill
and do not change precision or recall. The final sets are published now: a new claim needs new sets.

| Cost | Rules | Classifier |
|---|---:|---:|
| Time per request, p50 / p95 (one Linux machine, other work running) | 2.5 / 9.9 ms | 1.2 / 5.9 ms |
| Memory after loading | — | 1 to 3 MB |
| Size in the package | — | 0.99 MB |

### Other languages, old code and migrations (0.1.6-beta.2)

The model was trained again with 166 more requests (`train/l.json`): PHP, Python, Java, Go, Ruby and C# work, old code,
and changes of technology, with the skills `legacy-maintenance` and `technology-migration`. The same author wrote
`multi-1.json` (40 requests) before training. **It is not an independent set**: it had been measured once when 62 of the
166 training requests were added, without looking at its individual errors.

| Set | Before P / R / F1 | After P / R / F1 |
|---|---|---|
| final-a | 0.820 / 0.895 / 0.856 | 0.821 / 0.895 / 0.857 |
| final-b | 0.852 / 0.840 / 0.846 | 0.852 / 0.840 / 0.846 |
| control-2 | 0.955 / 1.000 / 0.977 | 0.956 / 1.000 / 0.977 |
| blind-5 | 0.938 / 1.000 / 0.968 | 0.938 / 1.000 / 0.968 |
| multi-1 | 0.644 / 0.450 / 0.530 | 0.815 / 0.875 / 0.844 |

Before, two of the skills that `multi-1` expects did not exist.

### Alternatives

Compared in isolated prototypes that are not part of the repository. F1 on blind set 5, left out of the training, with about 450 and then 1,250 examples.

| Method | F1 | Cost |
|---|---|---|
| BM25 over the skill descriptions / whole skills | 0.19 / 0.20 | under 1 ms |
| TF-IDF similarity with the skill documents | 0.21 | under 1 ms |
| Nearest labelled requests (TF-IDF) | 0.45, then 0.66 | 0.7 ms |
| Multilingual MiniLM embeddings, linear | 0.58, then 0.75 | 241 MB on disk, 736 MB of memory, 4–30 ms |
| Reciprocal rank fusion with MiniLM | 0.58 | the same |
| Potion embeddings, linear | 0.39 | 507 MB on disk, 2.4 GB of memory |
| Mean of MiniLM and linear TF-IDF | 0.66, then 0.83 | the same as MiniLM |
| **Linear TF-IDF (chosen)** | 0.49, then 0.80 | 1 MB, 0.2 ms |

Searching the skill texts does not work: people describe problems, not skills. The limit was the number of labelled
requests: more examples gave more than any other change. Embeddings added 0.03 at more than a hundred times the
size. Rules as extra features, and rules as a filter for requests that need no skill, made it worse.

### Why 0.75/0.46 and 0.54/0.24 are both true

The set changed, not the engine. Commits `fdc16b5` and `e5e4884` give 0.75/0.46 on blind set 3 (17 scored requests,
12 different skills) and 0.54/0.24 on blind set 5 (60 requests, 33 skills). Set 3 was too small and too narrow.

## Selection by decomposition (history)

Replaced by the classifier. Every set of this section is training data now, so the current engine cannot be measured
with it.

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

## Rules version, author-written corpus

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
