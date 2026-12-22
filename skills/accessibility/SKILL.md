---
name: accessibility
description: "Ensures WCAG AA: contrast, semantics, keyboard, visible focus and alt text."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "design"
---

# accessibility

## Goal
Accessible interface.

## Inputs
Components and tokens.

## Outputs
Accessibility fixes and tests.

## Procedure
1. Use semantic elements and a single `<h1>` per page.
2. Check full keyboard navigation and visible focus.
3. Give controls and images an accessible name.
4. Verify contrast with the token pairs.

## Validation
Accessibility tests or role/name checks pass.

## Common mistakes
- Clickable `div` elements without a role.
- Removing the outline without an alternative.
