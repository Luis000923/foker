---
name: asvs-l2-review
description: Reviews a change against OWASP ASVS Level 2. Use before delivering code that handles auth, tenants, webhooks or untrusted input.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
---

# asvs-l2-review

## Procedure
1. Run `npx foker check-security` and read each `FKR-SEC-NNN` finding.
2. Fix high severity first: raw SQL, webhooks without HMAC, handlers without authorization.
3. Check by hand what the rules cannot see: every query filters by tenant and role, and the webhook signature is verified over the raw body before parsing.
4. Access data through the project's ORM. Check that responses carry CSP and HSTS and that no input reaches `eval` or a shell.
5. Repeat step 1 until no findings remain. Report a false positive with its reason.

## Validation
No open findings, or each one justified. A clean scan does not certify ASVS: say what you did not review.

## Common mistakes
- Silencing a rule instead of fixing the code.
