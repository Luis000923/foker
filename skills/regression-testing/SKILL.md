---
name: regression-testing
description: Pins a fixed defect with a test that fails without the fix. Use after fixing a bug or a finding.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# regression-testing

## Procedure
1. Write the test at the lowest level that reproduces the defect.
2. See it fail without the fix, for the expected cause, and pass with it.
3. Name it after the behavior, with the finding id if there is one (`Fxx`).

## Validation
You ran both states: without the fix it fails, with the fix it passes.

## Common mistakes
- Assuming that the test would have failed.
