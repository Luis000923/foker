---
name: database-design
description: Designs schemas, migrations, indexes and queries. Use when persistent data changes.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# database-design

## Procedure
1. Define keys, relations and NOT NULL, UNIQUE and foreign key constraints in the database, not only in code.
2. Write reversible migrations. Split a breaking change: add, backfill, switch, remove later.
3. Add an index only for a known query, and check that the query uses it.
4. Test constraints and migration up and down with existing rows, not only on an empty database.

## Validation
Model and migration tests pass.

## Common mistakes
- Deleting data or a column without human approval.
- A NOT NULL column without a default on a table with rows.
