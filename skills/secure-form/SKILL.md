---
name: secure-form
description: Builds forms with zod on client and server and safe output.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
---

# secure-form

## Procedure
1. Read the form and its action or endpoint; delimit the accepted fields.
2. Define a shared zod schema; validate on the client for feedback and on the server before using data.
3. Show errors tied to their controls; keep valid data, focus and submit states.
4. Check authorization and origin protection on the server. Render text with React's normal escaping; do not use dangerouslySetInnerHTML.
5. Test invalid input, limits and successful submit. Run typecheck, lint and test.

## Common mistakes
- Relying only on browser validation.
- Rendering received HTML or returning sensitive information.
