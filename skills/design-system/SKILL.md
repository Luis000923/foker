---
name: design-system
description: Defines and applies Design Tokens and base components consistent between prototype and implementation.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "design"
---

# design-system

## Goal
A single visual system.

## Inputs
`foker/design-tokens.json` and `tokens.css`.

## Outputs
Documented tokens and components.

## Procedure
1. Start from the generated tokens; do not invent parallel scales.
2. Document each component with the tokens it uses.
3. In code, import `tokens.css` and use its variables.

## Validation
No literal color or font in components.

## Common mistakes
- Duplicating tokens in another file.
