---
name: backend-development
description: Implements business logic and endpoints with server-side validation, authorization and error handling.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# backend-development

## Goal
Correct, secure backend.

## Inputs
Brief and API contract.

## Outputs
Handlers, services and tests.

## Procedure
1. Validate input with a schema before using it.
2. Check authorization on the resource, not just the session.
3. Handle errors without leaking internal details.
4. Write tests for the happy path, error and access denied.

## Validation
Typecheck, lint and tests pass.

## Common mistakes
- Trusting client data.
- Logging secrets or personal data.
