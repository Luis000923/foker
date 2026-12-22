---
name: threat-modeling
description: Models threats (STRIDE) and assigns controls. Use when a design adds an actor, a data flow or an integration.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# threat-modeling

## Procedure
1. List assets, actors and trust boundaries from the architecture, not from a generic list.
2. Apply STRIDE to each data flow that crosses a boundary.
3. Give each threat a control and its verification (ASVS or CWE id, and a test).
4. Order by impact and likelihood. Record accepted risks and who must accept them.
5. Write the result in `docs/security/threat-model.md`.

## Validation
Every high threat has a control and a test.

## Common mistakes
- Generic threats without a concrete flow.
- Listing a control that the code does not have as present.
