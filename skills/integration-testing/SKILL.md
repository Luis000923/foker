---
name: integration-testing
description: Writes integration tests between real modules (API, data, auth) with deterministic fixtures.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# integration-testing

## Goal
Detect failures between modules.

## Inputs
AC-* criteria and API contract.

## Outputs
Integration tests.

## Procedure
1. Choose flows that cross modules.
2. Use deterministic, isolated test data.
3. Check success, error and access denied.

## Validation
Tests pass and are deterministic.

## Common mistakes
- Depending on an external network.
