---
name: database-design
description: Designs schemas, relations, reversible migrations and indexes with integrity.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# database-design

## Goal
Intact data and efficient queries.

## Inputs
Preliminary data model.

## Outputs
Types, schemas and migrations with tests.

## Procedure
1. Define keys, relations and NOT NULL/UNIQUE constraints.
2. Write reversible migrations.
3. Add indexes only for known queries.
4. Test validation of each entity.

## Validation
Model tests pass.

## Common mistakes
- Irreversible deletions without approval.
- Speculative indexes.
