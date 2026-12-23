# Prompt engine evaluation (issue #21)

`node scripts/bench-prompt.ts` after `pnpm build`. Corpus: [`bench/prompt/corpus.json`](../../bench/prompt/corpus.json),
91 labelled requests in es and en, 43 of them in lay language (whole products, destructive and payment
actions, ambiguous words, slowness, phone and accessibility complaints, task splitting). Labels were written
before the code they measure. Every third case is held out.

Included skills only, no project recognition.

## Independent blind measurements

A reviewer (the agent coordinating this work), who did not write the engine, wrote these sets. When each was
first measured the engine's author had not seen its requests.

| Version | Set | Skill precision | Skill recall | Questions | Task split | Whole products |
|---|---|---|---|---|---|---|
| first (`ed76bd8`) | 28 requests | 0.57 | 0.54 | 21/24 | 22/24 | 0/4 |
| `be346a2` | set 1: categories known to the engine's author | 0.97 | 0.85 | 24/24 | 23/24 | 4/4 |
| `be346a2` | set 2: new requests, blind | 0.86 | 0.50 | 19/20 | 20/20 | 3/4 |
| `e5e4884` | set 2 repeated | 0.91 | 0.67 | 20/20 | not reported | 3/4 |
| `e5e4884` | **set 3: 20 new requests, blind** | **0.75** | **0.46** | 16/17 | not reported | 1/3 |

**Set 3 is the current independent measurement**: on unseen wording more than half of the expected skills were
missed. In it, 6 of the 7 tasks with a missing skill were declared not confident. A held-out set written by the
engine's author overestimates by a wide margin.

The sets are now published as `bench/prompt/blind-{1,2,3}.json`, so they are **no longer blind**, and the
engine is **not tuned on them**. `node scripts/bench-prompt.ts --blind` reruns them through the library (the
table above used the CLI). After the code-review fixes it reports 0.97/0.85, 0.91/0.67 and 0.75/0.46
(precision/recall), questions 24/24, 20/20 and 15/17, products 4/4, 3/4 and 1/3.

**The engine is a deterministic first pass; the host model decides.** It says when it is unsure
(`skills_confident`, `kind_confident`, and one line in the brief that asks to choose with `foker skill list`).
The line costs 20-25 estimated tokens in English and 21-27 in Spanish, only when it appears.

## Current version, author-written corpus

After `be346a2`, nine `fix` cases were relabelled to also expect `debugging`, following the new default. These
figures only show that the rules cover their author's examples.

| Metric | Tuned (61) | Held out (30, no longer blind) |
|---|---|---|
| Skill precision | 0.989 | 0.960 |
| Skill recall | 1.000 | 1.000 |
| Task kind accuracy (first task) | 1.000 | 1.000 |
| Request language accuracy | 1.000 | 1.000 |
| Number of tasks correct (43 labelled) | 1.000 | 0.929 |
| Whole products recognised | 1.000 | 1.000 |
| Question expected or not, correct | 1.000 | 1.000 |
| Forbidden quality expansions | 0 | 0 |
| Request tokens (average) | 12.7 | 13.5 |
| Brief tokens (average) | 206 | 210 |

The brief costs more input tokens than the raw request. **The quality of the final product with real models was
not measured**, nor whether the brief reduces correction rounds.
