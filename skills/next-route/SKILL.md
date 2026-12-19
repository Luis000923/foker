---
name: next-route
description: Implements Next.js routes and route handlers with explicit trust boundaries.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
---

# next-route

## Procedure
1. Identify whether the change is a page or a route handler and review project conventions.
2. Keep secrets and data access on the server; validate received parameters and body.
3. For mutating route handlers, use assertSameOrigin before processing input, per §22.2; review the existing helper and test rejection of foreign origins.
4. Check authentication and authorization before reading or mutating resources; respond with appropriate HTTP statuses without leaking internal data.
5. Define caching and error handling deliberately. Run typecheck, lint and test, and test rejected cases.

## Common mistakes
- Exposing secrets in client components.
- Omitting assertSameOrigin or authorization in mutations.
