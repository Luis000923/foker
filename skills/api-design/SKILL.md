---
name: api-design
description: "Designs API contracts: resources, schemas, errors and authorization. Use before adding or changing an endpoint."
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# api-design

## Procedure
1. Follow the conventions of the existing endpoints. For a new API, use plural resources and standard HTTP verbs.
2. For each endpoint define the input schema, output schema, status codes and authorization rule.
3. Define errors with a stable code and a message that leaks no internals.
4. Paginate lists. Make retried writes safe (idempotency key or natural key).
5. Keep existing clients working: add fields, do not rename or remove them. If you must break a contract, stop and ask.

## Validation
Every endpoint declares validation, errors and authorization.

## Common mistakes
- Returning stack traces or database errors.
- Checking the session but not access to the resource.
