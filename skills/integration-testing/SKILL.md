---
name: integration-testing
description: Tests real modules together (API, data, auth). Use when a defect could hide between modules.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# integration-testing

## Procedure
1. Choose flows that cross modules, from the `AC-*` criteria and the API contract.
2. Use the real modules; replace only the external network.
3. Use deterministic, isolated data. Clean up after each test.
4. Check success, error and access denied, and the stored result as well as the response.

## Validation
Tests pass alone, together and in any order.

## Common mistakes
- Mocking the module under test.
- Depending on an external network or on the clock.
