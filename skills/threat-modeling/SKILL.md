---
name: threat-modeling
description: Models threats (STRIDE) over assets, actors and flows; prioritizes controls.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# threat-modeling

## Goal
Know attack surfaces and controls.

## Inputs
Architecture, roles, data and integrations.

## Outputs
`docs/security/threat-model.md`.

## Procedure
1. List assets, actors and trust boundaries.
2. Apply STRIDE per data flow.
3. Assign each threat a control and its verification (ASVS, CWE).
4. Prioritize by impact and likelihood.

## Validation
Every high threat has a control and a test.

## Common mistakes
- Generic threats without a concrete flow.
