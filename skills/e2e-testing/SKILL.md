---
name: e2e-testing
description: Writes end-to-end tests of critical user flows. Use when a flow crosses screens and server.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# e2e-testing

## Procedure
1. Use the project's E2E runner. If there is none, ask before you add one.
2. Cover the critical flows from the acceptance criteria, not every variant.
3. Select by role and accessible name.
4. Wait for a state, never for a fixed time.
5. Create the data each test needs, so that tests run alone and in any order.

## Validation
Specs pass twice in a row.

## Common mistakes
- Selectors based on CSS classes.
- Raising the timeout to hide a race.
