---
name: ui-design
description: Designs prototype screens with clear hierarchy from Design Tokens. Use before implementing new screens.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "design"
---

# ui-design

## Procedure
1. Work in `foker/project/design/prototype/`, from the routes and `DESIGN.md`.
2. Give each screen one `<h1>` and one main action that stands out.
3. Use only `tokens.css` variables; no scripts or external resources.
4. Show empty and error states, with real-looking content instead of filler text.
5. Keep repeated components identical across pages.
6. Run `npx foker autofoker approve-design --gate`.

## Validation
The design gate passes.

## Common mistakes
- Literal colors.
- Decoration that competes with the main action.
