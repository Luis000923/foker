---
name: requirements-analysis
description: Turns needs into clear requirements, user stories and verifiable acceptance criteria, detecting ambiguities.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# requirements-analysis

## Goal
Unambiguous, verifiable requirements.

## Inputs
Sections identity, problem, audience, functional and mvp of PROJECT.md.

## Outputs
Updated PROJECT.md and stories in `foker/project/stories/`.

## Procedure
1. List each requirement as "actor + action + result".
2. Flag ambiguities: vague terms, quantities without a number, roles without permissions.
3. Resolve with reasonable defaults and record them as assumptions.
4. Write one story per MVP feature with 2–4 binary criteria.
5. Move non-essential items to "Future features".

## Validation
Every criterion can be checked with a test or a command.

## Common mistakes
- Subjective criteria ("fast", "pretty").
- Duplicating information between sections.
