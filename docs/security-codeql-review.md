# Review of the open CodeQL alerts

Five alerts were open in `main` on 2026-12-26 (`f3429cd`). Each was read against the code. None was dismissed: that decision
belongs to the maintainer. All five are judged false positives in their present context, for the reason in each row.

| Alert | Rule and severity | Place | Assessment |
| --- | --- | --- | --- |
| [#51](https://github.com/Luis000923/Foker/security/code-scanning/51) | `js/regex/missing-regexp-anchor`, high | `packages/policy/src/secrets/index.ts:92` | The expression looks for the address of a Slack webhook inside any text, to report a leaked secret. It does not decide whether an address is trusted. An anchor would make it miss secrets |
| [#54](https://github.com/Luis000923/Foker/security/code-scanning/54) | `rust/access-invalid-pointer`, high | `crates/foker-napi/src/engine.rs:645` | The pointer is in the code that the `#[napi]` macro generates, not in a line of the project |
| [#94](https://github.com/Luis000923/Foker/security/code-scanning/94) | `js/file-access-to-http`, medium | `scripts/private-beta.mjs:162` | Only the port comes from a file. It must be an integer from 1 to 65535, and the host is always `127.0.0.1`. Maintainer script, not published |
| [#120](https://github.com/Luis000923/Foker/security/code-scanning/120) | `js/bad-code-sanitization`, medium | `bench/migrations/jquery-react/check/browser.mjs:75` | The selectors are constants of the same file, and the code runs in a headless browser that the script starts. Benchmark, not published |
| [#121](https://github.com/Luis000923/Foker/security/code-scanning/121) | `js/http-to-file-access`, medium | `bench/migrations/jquery-react/check/browser.mjs:129` | It saves what that browser saw of the local demonstration page, in a path given by whoever starts it. The content does not choose the path. Benchmark, not published |

## When to look again

- **#51**: if the expression is used to accept an address.
- **#54**: when `napi` is updated, or if the project writes `unsafe` code in that file.
- **#94**: if the host stops being constant.
- **#120, #121**: if the script visits a page that is not the local one, or takes a selector or a path from it.
