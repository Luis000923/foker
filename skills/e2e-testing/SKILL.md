---
name: e2e-testing
description: Writes E2E tests of critical user flows with accessible selectors.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# e2e-testing

## Goal
Verify complete flows.

## Inputs
Routes and acceptance criteria.

## Outputs
E2E specs.

## Procedure
1. Cover the MVP flows end to end.
2. Select by role and accessible name.
3. Avoid fixed waits; wait for states.

## Validation
Specs pass.

## Common mistakes
- Fragile selectors based on CSS classes.
