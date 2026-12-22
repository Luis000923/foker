---
name: secrets-management
description: Keeps credentials out of the repository. Use when code needs a key or token, or after a leak.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# secrets-management

## Procedure
1. Read secrets only from environment variables validated at startup. Never send one to client code.
2. Document the variable in `.env.example` without a value. Do not open real `.env` files.
3. After a leak, tell the human to revoke and rotate the secret first: removing it from the code does not undo the leak.
4. Run `npx foker check-security`.

## Validation
The scanner detects no secrets.

## Common mistakes
- Copying the secret into a report, log or test.
- Rewriting git history without approval.
