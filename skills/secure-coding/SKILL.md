---
name: secure-coding
description: Applies OWASP ASVS defenses while writing code. Use for code that handles input, auth, files or external data.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "security"
---

# secure-coding

## Procedure
1. Validate and normalize all input on the server; reject what is not expected.
2. Use parameterized queries and the framework's output encoding.
3. Check authorization per resource and deny by default.
4. For files and URLs from users: resolve the path inside an allowed root, and allow only known hosts.
5. Use the platform's cryptography and session library; do not write your own.
6. Run `npx foker validate --profile security`.

## Validation
The security profile passes and tests cover the rejected cases.

## Common mistakes
- Building SQL, shell commands or HTML by concatenation.
- Error messages with internal details.
