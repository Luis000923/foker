---
name: ui-design
description: Designs prototype screens and layouts with clear hierarchy using only Design Tokens.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "design"
---

# ui-design

## Goal
Clear, consistent screens.

## Inputs
Routes, tokens and DESIGN.md.

## Outputs
Pages in `foker/project/design/prototype/`.

## Procedure
1. Define each screen's hierarchy: one `<h1>`, main actions visible.
2. Use only `tokens.css` variables.
3. Keep repeated components identical across pages.
4. Run `foker autofoker approve-design --gate`.

## Validation
The design gate passes.

## Common mistakes
- Literal colors.
- Scripts or external resources in the prototype.
