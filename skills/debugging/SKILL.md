---
name: debugging
description: Diagnoses check or test failures from evidence to root cause.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# debugging

## Goal
Find the cause, not the symptom.

## Inputs
Foker evidence and check output.

## Outputs
Minimal fix and test.

## Procedure
1. Read the `file:line` findings in the evidence.
2. Reproduce the failure in isolation.
3. Form a hypothesis and test it.
4. Fix the cause and add a test.

## Validation
The failing check passes.

## Common mistakes
- Silencing the error or disabling the test.
