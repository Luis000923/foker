---
name: regression-testing
description: Pins fixed defects and risky behaviors with tests.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# regression-testing

## Goal
Keep a defect from returning.

## Inputs
Fixed finding or failure.

## Outputs
Regression test.

## Procedure
1. Reproduce the defect with a test that fails before the fix.
2. Check that it passes with the fix.
3. Name it with the finding id (Fxx).

## Validation
The test fails without the fix and passes with it.

## Common mistakes
- Tests that do not fail before the fix.
