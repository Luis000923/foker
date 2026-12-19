---
name: write-tests
description: Adds Vitest tests that prove regressions through fail-to-pass.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
---

# write-tests

## Procedure
1. Read the expected behavior and existing tests; identify an observable case.
2. Write a Vitest test that reproduces the failure and run it before the change: it must fail for the expected cause (fail-to-pass).
3. Implement the minimal fix and check that the same test passes.
4. Cover relevant edges and errors; isolate clock, network and randomness with deterministic fixtures and restore mocks.
5. Run typecheck, lint and test; record the initial failure and the final result.
6. New identifiers, comments and tests follow the English-First Code Policy: English by default; do not mass-translate legacy code. Exceptions: localized UI text, user-requested content, proper nouns, external APIs, legacy contracts, legal texts.

## Common mistakes
- Tests that copy the implementation or do not fail before the fix.
- Depending on execution order or external resources.
