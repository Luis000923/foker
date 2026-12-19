---
name: secure-coding
description: "Applies secure coding: validation, output encoding, authorization and error handling (OWASP ASVS)."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# secure-coding

## Goal
Code free of common vulnerabilities.

## Inputs
Code in scope.

## Outputs
Fixes and tests.

## Procedure
1. Validate and normalize all input on the server.
2. Use parameterized queries and output encoding.
3. Check authorization per resource.
4. Run `foker validate --profile security`.

## Validation
Security profile passes.

## Common mistakes
- Building SQL by concatenation.
- Error messages with internal details.
