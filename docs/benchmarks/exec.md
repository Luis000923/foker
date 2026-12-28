# Benchmark de `foker exec` (determinista)

Generado por `pnpm bench:exec` sobre `bench/exec-corpus/` (salidas reales congeladas; `pnpm bench:exec:corpus` las regenera).
Tokens **estimados** con `bytes-lf/3.2@1`; no hay tokenizador local del modelo. Latencia y CPU dependen de la máquina
(13th Gen Intel(R) Core(TM) i7-13620H ×16, node v22.23.2). Criterios v1 en la cabecera de `scripts/bench-exec.ts`.

| Fixture | Caso | Estado | Tokens raw | tail50 | shrink | compact | standard | Red. compact | Gold | En resumen | Ref. | Perdidos | FP | Exit ok | ms |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:-:|---:|
| biome-fail | fail | fail | 1153 | 615 | 829 | 215 | 202 | 81.4 % | 6 | 5 | 1 | 0 | 0 | ✔ | 0.26 |
| biome-pass-repo | pass | pass | 20 | 20 | 19 | 56 | 56 | -180 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.01 |
| cargo-check-fail | fail | fail | 503 | 503 | 434 | 150 | 192 | 70.2 % | 4 | 4 | 0 | 0 | 0 | ✔ | 0.1 |
| cargo-check-pass-repo | pass | pass | 23 | 23 | 23 | 65 | 65 | -182.6 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.01 |
| cargo-test-fail | fail | fail | 383 | 369 | 311 | 152 | 152 | 60.3 % | 3 | 3 | 0 | 0 | 0 | ✔ | 0.1 |
| cargo-test-pass-repo | large-pass | pass | 1126 | 612 | 894 | 132 | 330 | 88.3 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.11 |
| clippy-pass-repo | pass | pass | 23 | 23 | 23 | 64 | 64 | -178.3 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.01 |
| clippy-repetitive | repetitive | pass | 8008 | 546 | 2145 | 226* | 240 | 97.2 % | 62 | 5 | 57 | 0 | 0 | ✔ | 1.48 |
| dependency-security-repo | pass | pass | 95 | 95 | 94 | 100 | 100 | -5.3 % | 1 | 1 | 0 | 0 | 0 | ✔ | 0.02 |
| killed-loop | interrupted | killed | 579 | 297 | 126 | 112 | 112 | 80.7 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.16 |
| secret-scan-fail | fail | fail | 60 | 60 | 60 | 90 | 90 | -50 % | 2 | 2 | 0 | 0 | 0 | ✔ | 0.02 |
| static-security-fail | fail | fail | 182 | 182 | 182 | 226 | 226 | -24.2 % | 3 | 3 | 0 | 0 | 0 | ✔ | 0.03 |
| static-security-repo | fail | fail | 333 | 333 | 333 | 287 | 287 | 13.8 % | 5 | 5 | 0 | 0 | 0 | ✔ | 0.03 |
| tsc-fail | fail | fail | 169 | 169 | 169 | 182 | 182 | -7.7 % | 7 | 7 | 0 | 0 | 0 | ✔ | 0.03 |
| tsc-pass-repo | pass | pass | 70 | 70 | 69 | 50 | 50 | 28.6 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.02 |
| tsc-repetitive | repetitive | fail | 9967 | 1250 | 9966 | 102 | 111 | 99 % | 400 | 2 | 398 | 0 | 0 | ✔ | 0.71 |
| vitest-fail | fail | fail | 796 | 499 | 590 | 225 | 246 | 71.7 % | 4 | 4 | 0 | 0 | 0 | ✔ | 0.11 |
| vitest-interrupted | interrupted | killed | 10 | 10 | 9 | 54 | 54 | -440 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.01 |
| vitest-pass-repo-verbose | large-pass | pass | 5324 | 1567 | 4627 | 80 | 80 | 98.5 % | 0 | 0 | 0 | 0 | 0 | ✔ | 0.11 |

\* excede el presupuesto objetivo (la cabecera, los críticos y la evidencia mínima de un fallo nunca se recortan).

## Totales

- Tokens estimados: raw 28824, tail50 7243, shrink 20903, compact 2568, standard 2839.
- Diagnósticos del gold: 497. Perdidos: compact 0, standard 0, tail50 469, shrink 408.
- Falsos positivos (compact): 0. Integridad del exit code: 19/19.
- Latencia añadida máxima (mediana por fixture): 1.48 ms.
- RAM (RSS máxima, proceso limpio): base 107344 KiB; fixture mayor (tsc-repetitive) 112932 KiB; log sintético de 50 MiB en streaming 138516 KiB.
