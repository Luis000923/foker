---
name: requirements-analysis
description: Turns needs into requirements, user stories and verifiable criteria. Use before planning or when a request is ambiguous.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# requirements-analysis

## Procedure
1. Read PROJECT.md sections identity, problem, audience, functional and mvp. Do not ask what they answer.
2. Write each requirement as actor + action + result.
3. Find ambiguities: vague terms, quantities without a number, roles without permissions.
4. Resolve them with reasonable defaults and record each as an assumption. Ask only when the answer changes scope, cost or security, in one message.
5. Write one story per MVP feature in `foker/project/stories/`, with 2–4 binary criteria, including one failure case.
6. Move non-essential items to "Future features".

## Validation
Every criterion can be checked with a test or a command.

## Common mistakes
- Subjective criteria ("fast", "pretty").
- Repeating information between sections.
