---
name: performance-optimization
description: Optimizes performance from a measured bottleneck, never by speculation.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# performance-optimization

## Goal
Measurable performance gain.

## Inputs
Target (frontend, backend, database), measurement command.

## Outputs
Before and after measurement, minimal change.

## Procedure
1. Choose a metric and a reproducible command.
2. Measure the baseline.
3. Locate the bottleneck (profile, EXPLAIN, bundle analyzer).
4. Apply one change and measure again.
5. Revert if it does not improve.

## Validation
The metric improves and tests still pass.

## Common mistakes
- Optimizing without measuring.
- Changing several things at once.
