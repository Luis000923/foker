---
name: performance-optimization
description: Improves a measured bottleneck. Use when something is slow or heavy, never by speculation.
license: MIT
metadata:
  foker-skill-version: "1.2.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# performance-optimization

## Procedure
Task from `foker optimize`: `npx foker optimize --area <area> --json` lists the findings. `--dry-run` previews the diff, `--fix` applies the safe corrections, `--fix --only ID` the ones to review, `--restore` undoes. Fix the rest by hand. Done when those ids are gone.

1. Choose one metric and a reproducible command.
2. Measure the baseline several times and note the spread.
3. Locate the bottleneck with a profile, `EXPLAIN` or a bundle analyzer.
4. Apply one change and measure again under the same conditions.
5. Revert it if the gain is not larger than the spread.

## Validation
Report before, after and spread. Tests still pass.

## Common mistakes
- Optimizing without measuring.
- A cache without an invalidation rule.
