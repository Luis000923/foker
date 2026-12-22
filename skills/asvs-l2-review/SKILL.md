---
name: asvs-l2-review
description: Reviews a change against OWASP ASVS Level 2 defensive rules (ORM, webhooks, tenant, headers) before handoff.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
---

# asvs-l2-review

## Procedure
1. Run `foker check-security` on the task scope and read each `FKR-SEC-NNN` finding.
2. Fix high-severity ones first: raw SQL, webhooks without HMAC, handlers without authorization.
3. Access data only through the ORM (Drizzle or Prisma) and always filter by tenant and role.
4. Verify responses carry CSP and HSTS and no input reaches `eval` or a shell.
5. Repeat `foker check-security` until no findings remain, or justify the false positive in the handoff.

## Common mistakes
- Silencing a rule instead of fixing the code.
- Validating the webhook after processing its body.
