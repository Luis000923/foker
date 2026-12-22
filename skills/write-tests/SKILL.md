---
name: write-tests
description: Adds tests that prove behavior and fail without the change. Use when code changes or lacks coverage.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
---

# write-tests

## Procedure
1. Read the expected behavior and existing tests; use the project's runner (Vitest in Foker templates) and its conventions.
2. For a defect, write the test first and run it: it must fail for the expected cause (fail-to-pass). Then apply the minimal fix.
3. Test observable behavior through the public interface, with relevant edges and errors.
4. Isolate clock, network and randomness with deterministic fixtures and restore mocks.
5. Run typecheck, lint and test; report the initial failure and the final result.

Write test names and comments in English unless the project or the user says otherwise.

## Common mistakes
- Tests that copy the implementation or cannot fail.
- Weakening an assertion to make a test pass.
- Depending on execution order or external resources.
