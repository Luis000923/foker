---
name: next-route
description: Implements Next.js pages and route handlers with explicit trust boundaries. Use when adding or changing a route.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-applies-to: "nextjs"
---

# next-route

## Procedure
1. Identify whether the change is a page or a route handler, and follow the conventions and Next.js version of the project.
2. Keep secrets and data access on the server; validate received parameters and body.
3. In mutating route handlers, check the origin before processing input. Reuse the project's helper (`assertSameOrigin` in Foker templates) and test that a foreign origin is rejected.
4. Check authentication and authorization before reading or mutating resources; answer with the right HTTP status without leaking internal data.
5. Decide caching on purpose: never cache a response that depends on the user.
6. Run typecheck, lint and test, including rejected cases.

## Common mistakes
- Exposing secrets in client components.
- Omitting the origin check or authorization in mutations.
