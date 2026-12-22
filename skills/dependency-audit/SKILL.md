---
name: dependency-audit
description: "Audits third-party packages: vulnerabilities, licenses, typosquatting, updates. Use before adding or updating a dependency."
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# dependency-audit

## Procedure
1. Run `npx foker check-deps`. It works offline by default; `--online` adds CVE and registry data.
2. For each update read the changelog and breaking changes, and check whether the project uses the affected part.
3. Propose one update per task, never in bulk.
4. A new dependency needs human approval: give the reason and what it replaces.

## Validation
`npx foker check-deps` has no blocking findings and tests pass after each update.

## Common mistakes
- Reporting an offline run as "no vulnerabilities".
- Updating everything to the latest version.
