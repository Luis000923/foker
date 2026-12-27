# Foker Compact: deterministic benchmark

Written by `node scripts/bench-compact.ts`. Do not edit.

Estimated tokens (`bytes-lf/3.2@1`). They are not observed tokens, and they are no money: no model has run.
The cases were chosen by hand, so the total does not say what a session saves.

| Case | Before | balanced | aggressive | adaptive |
| --- | --- | --- | --- | --- |
| biome-fail | 1153 | as it came | as it came | as it came |
| biome-pass-repo | 20 | as it came | as it came | as it came |
| cargo-check-fail | 503 | as it came | 444 (digest) | as it came |
| cargo-check-pass-repo | 23 | as it came | as it came | as it came |
| cargo-test-fail | 383 | as it came | 322 (digest) | as it came |
| cargo-test-pass-repo | 1126 | 716 (noise) | 716 (noise) | 716 (noise) |
| clippy-pass-repo | 23 | as it came | as it came | as it came |
| clippy-repetitive | 8008 | as it came | 2390 (digest) | as it came |
| dependency-security-repo | 95 | as it came | as it came | as it came |
| killed-loop | 579 | as it came | as it came | as it came |
| secret-scan-fail | 60 | as it came | as it came | as it came |
| static-security-fail | 182 | as it came | as it came | as it came |
| static-security-repo | 333 | as it came | as it came | as it came |
| tsc-fail | 169 | as it came | as it came | as it came |
| tsc-pass-repo | 70 | as it came | as it came | as it came |
| tsc-repetitive | 9967 | as it came | 1556 (digest) | 1556 (digest) |
| vitest-fail | 796 | as it came | as it came | as it came |
| vitest-interrupted | 10 | as it came | as it came | as it came |
| vitest-pass-repo-verbose | 5324 | 2444 (noise) | 2444 (noise) | 2444 (noise) |
| npm-install-conflict | 2829 | 78 (noise) | 78 (noise) | 78 (noise) |
| actions-late-failure | 8048 | 75 (noise) | 75 (noise) | 75 (noise) |
| spanish-and-neutral-words | 2747 | 72 (noise) | 72 (noise) | 72 (noise) |
| errors-that-differ-in-a-number | 1673 | 705 (noise) | 705 (noise) | 705 (noise) |
| git-status | 20 | as it came | as it came | as it came |
| git-diff | 2318 | as it came | as it came | as it came |
| git-log | 828 | as it came | as it came | as it came |
| source-file | 10737 | as it came | as it came | as it came |
| long-npm-install | 35736 | 83 (noise) | 83 (noise) | 83 (noise) |
| long-cargo-build | 6420 | 530 (noise) | 346 (digest) | 530 (noise) |
| long-tsc-errors | 21295 | as it came | as it came | as it came |
| long-vitest-suite | 30602 | 84 (noise) | 84 (noise) | 84 (noise) |
| dependency-audit | 2833 | as it came | as it came | as it came |
| migration-with-errors | 3371 | as it came | as it came | as it came |
| unknown-format-failures | 27800 | as it came | as it came | as it came |
| mixed-log-odd-failure | 36135 | 60 (noise) | 60 (noise) | 60 (noise) |
| short-failure | 36 | as it came | as it came | as it came |
| document | 18217 | as it came | as it came | as it came |
| **Total** | 240469 | 114676 (-52 %) | 100343 (-58 %) | 106265 (-56 %) |

Diagnostics lost: 0. Texts that must stay as they are and changed: 0.
