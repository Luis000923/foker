---
name: frontend-development
description: Implements pages and components from the approved design. Use for user-facing changes.
license: MIT
metadata:
  foker-skill-version: "1.2.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# frontend-development

## Procedure
1. In an Autofoker project, wait for design approval (D02) and follow the approved prototype.
2. Reuse existing components and patterns before you create new ones.
3. Cover loading, error, empty and success states.
4. Use the Design Tokens; nothing literal.
5. Keep business logic and data access out of components.
6. Add one test per visible behavior.

## Reference images
Run `npx foker vision show <image> --for frontend` before you open a reference. Open it only if the text is
not enough, then store what you saw: `npx foker vision note <image> --kind ui --host <host> --text "..."`.
Validate a capture with `npx foker vision compare <reference> <capture> --threshold 0.02 --diff <new.png>`.

## Validation
Typecheck, lint and tests pass. If you did not look at the result in a browser, say so.

## Common mistakes
- Implementing only the state with data.
- Restyling what the task did not ask for.
