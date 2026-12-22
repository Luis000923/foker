---
name: react-component
description: Creates or modifies accessible React components with predictable state.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
---

# react-component

## Procedure
1. Read nearby components and reuse their conventions and styles.
2. Define typed props and separate minimal state from derived values.
3. Use semantic HTML, accessible labels and keyboard navigation.
4. Keep hooks unconditional and clean up subscriptions and effects; avoid effects for pure computations.
5. Test interactions and loading, empty and error states. Run typecheck, lint and test.

## Common mistakes
- Duplicating derived state or using indexes as keys of mutable lists.
- Creating controls without a label or visible focus.
