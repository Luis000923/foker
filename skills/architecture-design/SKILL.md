---
name: architecture-design
description: "Validates and documents the architecture: stack, modules, boundaries and decisions with alternatives."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# architecture-design

## Goal
Justified, maintainable architecture.

## Inputs
Sections stack, data, integrations, nfr and security.

## Outputs
ARCHITECTURE.md and ADRs.

## Procedure
1. Match each non-functional requirement to a decision.
2. Prefer what the repository already uses.
3. Write each decision with context, alternatives and consequences.
4. Flag risks and how they are mitigated.

## Validation
Every decision has a rationale and an alternative.

## Common mistakes
- Choosing technology by fashion.
- Adding dependencies without justification.
