# Token Budget benchmark (SIMULATED)

Seed 26, 120 tasks over 103 real repository files; estimator bytes-lf/3.2@1. Command: `node scripts/bench-token-budget.ts --tasks 120 --seed 26`.

Not a provider measurement: no model was called. Both configurations replay the same deterministic trace; outputs, retries and validations are identical by construction. Cost and human interventions are not measured.

| Metric | A (no budget) | B (Token Budget) | Reduction |
|---|---:|---:|---:|
| Input/context tokens transferred | 13962810 | 5559272 | 60.2% |
| Unnecessary context (unchanged re-sends, rebuilds) | 8531532 | 40770 | 99.5% |
| Redundant read tokens | 7111811 | 40770 (refs) | 99.4% |
| Output tokens | 336000 | 336000 | 0% |
| Retries | 117 | 117 | 0 |
| Tasks completed | 120 | 120 | — |
| Time (ms, local) | 4 | 710 | — |

Accounting: 120 events replayed twice → 120 duplicates detected, confirmed usage lost 0, synthetic secret exposed: false.

| Scenario | Input A | Input B | Reduction |
|---|---:|---:|---:|
| recognition | 2103821 | 501249 | 76.2% |
| feature | 1284875 | 464834 | 63.8% |
| bugfix | 683176 | 213659 | 68.7% |
| refactor | 1280736 | 595529 | 53.5% |
| review | 800631 | 486405 | 39.2% |
| testing | 1602703 | 581311 | 63.7% |
| docs | 469040 | 247822 | 47.2% |
| resume | 2000917 | 658016 | 67.1% |
| provider-switch | 2114775 | 743178 | 64.9% |
| multi-agent | 1622136 | 1067269 | 34.2% |
