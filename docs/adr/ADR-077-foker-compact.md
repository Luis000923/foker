# ADR-077 · Foker Compact and optional use of Caveman

- **Status**: Proposed
- **Date**: 2026-12-27
- **Extends**: [ADR-040](ADR-040-compresor-catalogo-herramientas.md), [ADR-073](ADR-073-proportionate-execution.md)

## Context

An agent pays for each log that it reads, and pays again, as cache reads, in each later turn. `foker exec` already
shortens the checks of the project, but only those: the output of an install, of `gh run view --log` or of any other
command arrives whole. [Caveman](https://github.com/JuliusBrussee/caveman) (Apache-2.0) solves this and more with a proxy,
hooks, skills and engines in Go. Commit `95227c7` was reviewed.

Foker already has what most of its parts do: summaries with a log to go back to, context that is not sent twice, short
JSON answers, handoffs by reference, output rules in the roles and a tool catalog compressor ported from Caveman.

## Decision

1. **A filter, not a launcher.** `COMMAND 2>&1 | foker compact` shortens what arrives through the pipe. It runs no command,
   so it needs no trust and adds no way to run one.
2. **Off by default and personal.** The mode lives in `.foker/personal.json`, not in `foker.config.yaml`: an older Foker
   refuses a key that it does not know, and one person must not decide for a team. When it is off, the bytes pass as they
   came. When it is on, the session hook tells the agent in one sentence. There is no `init` flag.
3. **Only what is recognized as a log.** Source, patches, documents and unknown text pass whole. JSON loses white space
   only, or takes the table form when no value changes.
   - `balanced` leaves out lines of closed kinds: progress, passed tests, repetitions, the time of each line in Actions.
   - `aggressive` also joins equal diagnostics in groups and prints every other line once. If that does not fit, it keeps both
     ends, the diagnostics, their places and their context, and counts the rest.
   - `adaptive` is `balanced` until the result passes a limit (4000 estimated tokens, or that of the token budget), and
     then the groups, only if there are errors and all of them fit. No model takes part.
4. **Everything can be read back.** The redacted text goes to `.foker/logs` first. If it cannot be saved whole, nothing is
   left out. If the answer is not at least 40 estimated tokens shorter, the text passes whole.
5. **Redaction comes first**, with memory of open private keys between lines.
6. **Caveman is optional and external.** If `caveman-engine` is in the PATH, a person can accept it with
   `foker compact caveman on`. Foker records its path and SHA-256; another file is not used until they accept it. It gets
   redacted text, no variables of the session and a folder that is deleted. Its answer can only choose lines of the
   original, in their order. It is used only if every diagnostic, place and expected value is there, and if it is shorter
   than the one of Foker.
7. **Canonical data does not change.** Evidence, ledger, trust, approvals, gates and MCP contracts do not use this filter.

## Consequences

- Two old defects are corrected. `foker exec` left the body of a private key in its log, because it redacted line by line.
  `shrinkPayload` lost notices such as `process killed`, and changed long numbers and repeated keys in JSON.
- The redaction has memory. The length of a key has no limit, and its body is also known without the BEGIN line: by the first
  bytes of the usual formats, or by whole lines of the width of a PEM body. A token with a known prefix that the end of a
  line cuts is hidden on both sides if the rest has a digit, and so are the values of variables such as `NPM_TOKEN`. `foker log` redacts again when it reads, because an older version may have stored a key.
- Its limits: a short or oddly cut piece of a secret, without its beginning or its end, cannot be told from other text. A
  base64 line of the width of a PEM body is hidden even if it is no key, and while a key is open, so is what looks like it.
- Logs are files `0600` in a folder `0700`, already redacted. At most 200 logs and 200 MB are kept; they do not expire by age.
- **In the recorded benchmark sessions it would have saved almost nothing**: 0.2 % and 0.0 % of the estimated tokens of tool
  results, replayed without a model, because small projects print few long logs. One downloaded CI log of this repository
  went from 556,008 to 293,325 estimated tokens. So the use is long logs, and not every session.
- [The benchmark](../benchmarks/compact.md) gives estimates. No run with a model has shown a saving in money. The past
  runs suggest that it is small in short tasks: one more turn to read a log back costs what some 1500 tokens cost.
- **The real Caveman engine gave no benefit.** Built from the reviewed commit, it gave no better answer than the native
  filter in any of the 37 cases and three modes, nor in long CI logs: it was not shorter, or it lost or changed a diagnostic.
  A run with it took three to four times as long. The recommendation is to withdraw the adapter before a stable version,
  unless another corpus shows a benefit. Nothing of the native filter depends on it.
- The adapter runs a private copy of the program, and only after checking the digest of that copy.

## Alternatives

- **Caveman as a dependency.** Refused: its launchers download programs, its CLI sends telemetry unless told not to, and
  its proxy handles the credentials of providers.
- **More copied code.** Not needed now. Its model to choose lines would add 3.5 MB and a second engine to maintain.
- **A hook that rewrites commands or their output.** Refused: the four hosts do not offer the same, and it would change
  what a person approved.
- **Shorter MCP descriptions.** Not done: they are some 450 estimated tokens, and a change breaks the cache of providers.
- **Telegraphic style.** Not imposed. Whoever wants it can install the skills of Caveman, which work beside Foker.
