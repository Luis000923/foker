---
name: secrets-management
description: "Manages secrets: validated environment variables, `.env.example` without values and rotation after a leak."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# secrets-management

## Goal
No secret in the repository.

## Inputs
Secrets finding or integration.

## Outputs
Code that reads secrets from the environment.

## Procedure
1. Read secrets only from environment variables validated at startup.
2. Document the variable in `.env.example` without a value.
3. If a leak occurred, tell the human to rotate the secret.
4. Run the secrets scanner.

## Validation
The scanner detects no secrets.

## Common mistakes
- Copying the secret into a report.
- Deleting git history without approval.
