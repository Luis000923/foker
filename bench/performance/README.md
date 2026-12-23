# Performance Engine example

A small static project with planted defects. `sh run.sh` (after `pnpm build`) copies it, stores a baseline,
applies the safe fixes and prints the report kept in [`report.txt`](report.txt).

- Static only: finding counts and image bytes come from reading files. No load time, Lighthouse score or
  Core Web Vital is measured here (that needs `performance.measures` and a real tool).
- The "after" column reflects only the four safe fixes. The remaining findings are work for tasks.
