---
name: ts-strict-change
description: Changes strict TypeScript while keeping contracts and precise types. Use for any TypeScript edit.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-applies-to: "typescript"
---

# ts-strict-change

## Procedure
1. Get context for the symbols, consumers and related tests.
2. Define precise types and narrow `unknown` before using external data.
3. Keep public contracts; handle null and errors explicitly. Do not use `any`, assertions or `@ts-ignore` to hide errors.
4. Change the fewest files within scope and add tests for edge cases.
5. Run typecheck, lint and test; fix findings before submit.

## Common mistakes
- Silencing the compiler instead of fixing the type.
- Changing contracts without reviewing consumers.
