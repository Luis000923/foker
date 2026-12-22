---
name: backend-development
description: Implements endpoints, services and business logic. Use for server-side changes.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# backend-development

## Procedure
1. Validate input with a schema before using it.
2. Check authorization on the resource, not just the session.
3. Put multi-step writes in a transaction. Set a timeout on external calls.
4. Return errors with a stable code; log the detail without secrets or personal data.
5. Test the happy path, invalid input and access denied.

## Validation
Typecheck, lint and tests pass.

## Common mistakes
- Trusting ids, prices or roles sent by the client.
- Swallowing an error and returning success.
