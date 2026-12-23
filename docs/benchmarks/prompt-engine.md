# Prompt engine evaluation (issue #21)

`node scripts/bench-prompt.ts` after `pnpm build`. Corpus: [`bench/prompt/corpus.json`](../../bench/prompt/corpus.json),
91 labelled requests in es and en, 43 of them in lay language (whole products, destructive and payment
actions, ambiguous words, slowness, phone and accessibility complaints, task splitting). Labels were written
before the code they measure. Every third case is held out.

Included skills only, no project recognition.

## Independent blind measurements

A reviewer (the agent coordinating this work), who did not write the engine, wrote these sets. The engine's
author never saw the requests.

| Version | Set | Skill precision | Skill recall | Questions | Task split | Whole products |
|---|---|---|---|---|---|---|
| first (`ed76bd8`) | 28 requests | 0.57 | 0.54 | 21/24 | 22/24 | 0/4 |
| `be346a2` | set 1: categories known to the engine's author | 0.97 | 0.85 | 24/24 | 23/24 | 4/4 |
| `be346a2` | set 2: 24 new requests, fully blind | **0.86** | **0.50** | 19/20 | 20/20 | 3/4 |

Set 2 is the honest figure for `be346a2`: on unseen wording about half of the expected skills were missed. The
held-out third of the first version had reported 0.92 recall while the independent set gave 0.54, so a held-out
set written by the engine's author overestimates.

**The engine is a deterministic first pass; the host model decides.** The version after `be346a2` says when it is
unsure (`skills_confident`, `kind_confident`, and one line in the brief that asks to choose with
`foker skill list`) and adds defaults per task kind. No independent requests have measured it. The line costs
20-25 estimated tokens in English and 21-27 in Spanish, only when it appears.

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
