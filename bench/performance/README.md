# Performance Engine example

A small static project with planted defects. `sh run.sh` (after `pnpm build`) copies it, stores a baseline,
applies the safe fixes, commits, applies the fixes that need review and prints the report kept in
[`report.txt`](report.txt).

- Static only: finding counts and image bytes come from reading files. No load time, Lighthouse score or
  Core Web Vital is measured here (that needs `performance.measures` and a real tool).
- The "before" column is the baseline; "after" reflects both runs. `PERF-DEP-001` is refused here on purpose:
  the fixture has nothing installed, so the removal cannot be proved safe.
- The restore id and nothing else changes between runs.
- The remaining findings are work for tasks.
