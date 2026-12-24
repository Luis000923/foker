---
name: react-component
description: Creates or changes accessible React components with predictable state. Use for work on a single component.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-applies-to: "react"
---

# react-component

## Procedure
1. Read nearby components and reuse their conventions and styles.
2. Define typed props. Keep minimal state and derive the rest during render.
3. Use semantic HTML, accessible labels and keyboard navigation.
4. Use effects only to synchronize with something external, and clean them up.
5. Test interactions and loading, empty and error states. Run typecheck, lint and test.

## Common mistakes
- Duplicating derived state or using indexes as keys of mutable lists.
- Creating controls without a label or visible focus.
