---
name: debugging
description: Finds the root cause of a failure and fixes it. Use for failing checks, errors or wrong behavior.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "testing"
---

# debugging

## Procedure
1. Read the exact error and the `file:line` findings in the Foker evidence.
2. Reproduce the failure with the smallest command. If you cannot, say so; do not fix blind.
3. State one hypothesis and the observation that would disprove it. Test it before you change code.
4. Fix the cause and add a test that failed before the fix.
5. After two failed attempts, stop: report the evidence and the discarded hypotheses.

## Validation
The reproduction and the failing check now pass.

## Common mistakes
- Silencing the error, disabling the test or adding a retry.
- Changing several things at once.
