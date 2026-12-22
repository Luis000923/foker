---
name: architecture-design
description: Decides stack, modules and boundaries, and records them as ADRs. Use for decisions that affect several modules.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# architecture-design

## Procedure
1. Read the requirements first: PROJECT.md sections stack, data, integrations, nfr and security.
2. Match each non-functional requirement to a decision.
3. Prefer what the repository already uses. A new dependency needs a written reason and human approval.
4. Update `foker/project/ARCHITECTURE.md` and write one ADR per decision in `docs/adr/`: context, decision, discarded alternative, consequences.
5. State each risk with its mitigation and what would make you change the decision.

## Validation
Every decision has a reason and a discarded alternative.

## Common mistakes
- Layers or services for needs that no requirement states.
- An ADR that describes the choice but not its cost.
