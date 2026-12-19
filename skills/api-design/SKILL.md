---
name: api-design
description: "Designs consistent API contracts: resources, verbs, validation, errors and authorization."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# api-design

## Goal
Predictable, secure API.

## Inputs
Entities and routes.

## Outputs
Endpoint contract.

## Procedure
1. Name resources in plural and use correct HTTP verbs.
2. Define input and output schema per endpoint.
3. Define errors with a stable code and message, without leaking internals.
4. State the authorization rule of each endpoint.

## Validation
Every endpoint declares validation and authorization.

## Common mistakes
- Returning error traces to the client.
