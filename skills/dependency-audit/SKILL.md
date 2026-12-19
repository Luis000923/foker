---
name: dependency-audit
description: "Audits dependencies: vulnerabilities, licenses, typosquatting and updates with changelog."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# dependency-audit

## Goal
Secure, justified dependencies.

## Inputs
Manifests and lockfile.

## Outputs
Report and change proposals.

## Procedure
1. Run `foker check-deps` and `foker autofoker --audit`.
2. For each update, review the changelog, breaking changes and CVEs.
3. Propose one update per task; never in bulk.
4. New dependencies require human approval.

## Validation
`foker check-deps` has no blocking findings.

## Common mistakes
- Updating everything to the latest version without tests.
