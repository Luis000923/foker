---
name: secure-form
description: Builds forms with one zod schema for client and server. Use when adding or changing a form.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
---

# secure-form

## Procedure
1. Read the form and its action or endpoint; delimit the accepted fields.
2. Define a shared zod schema: on the client for feedback, on the server before using data.
3. Show errors tied to their controls; keep valid data, focus and submit states. Prevent a double submit.
4. Check authorization and origin protection on the server. Render text with React's normal escaping; do not use dangerouslySetInnerHTML.
5. Test invalid input, limits and successful submit. Run typecheck, lint and test.

## Common mistakes
- Relying only on browser validation.
- Rendering received HTML or returning sensitive information.
