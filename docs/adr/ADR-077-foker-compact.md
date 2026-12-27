# ADR-077 · Foker Compact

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
   came. When it is on, the session hook tells the agent in one short line. Less than some 300
   estimated tokens pass as they came. There is no `init` flag.
3. **Only what is recognized as a log.** Source, patches, documents and unknown text pass whole. JSON loses white space
   only, or takes the table form when no value changes.
   - `balanced` leaves out lines of closed kinds: progress, passed tests, repetitions, the time of each line in Actions.
   - `aggressive` also joins equal diagnostics in groups and prints every other line once. If that does not fit, it keeps both
     ends, the diagnostics, their places, their context and every line that is not like five others, and counts the rest.
   - `adaptive` is `balanced` until the result passes a limit (4000 estimated tokens, or that of the token budget), and
     then the groups, only if there are errors and all of them fit. No model takes part.
4. **Everything can be read back.** The redacted text goes to `.foker/logs` first. If it cannot be saved whole, nothing is
   left out. If the answer is not at least 40 estimated tokens shorter, the text passes whole.
5. **Redaction comes first**, with memory of open private keys between lines.
6. **No other program takes part.** Foker Compact starts no process and opens no connection. An adapter for the engine of
   Caveman was built, measured and withdrawn: see the alternatives. An approval file that a trial left is not read.
7. **Canonical data does not change.** Evidence, ledger, trust, approvals, gates and MCP contracts do not use this filter.

## Consequences

- Two old defects are corrected. `foker exec` left the body of a private key in its log, because it redacted line by line.
  `shrinkPayload` lost notices such as `process killed`, and changed long numbers and repeated keys in JSON.
- The redaction has memory. The length of a key has no limit, and its body is also known without the BEGIN line: by the first
  bytes of the usual formats, or by whole lines of the width of a PEM body. A token with a known prefix that the end of a
  line cuts is hidden on both sides if the rest has a digit. `foker log` redacts again when it reads, because an older
  version may have stored a key.
- The output of programs also has rules by name and place: `client_secret:`, `--password x`, `.env`, JSON and YAML values,
  credentials in URLs, headers and cookies, without a need for digits. Over 64,319 lines of real logs and documents they
  changed one line.
- Its limits: a value without a name next to it, or a short or oddly cut piece of a secret, without its beginning or its end, cannot be told from other text. A
  base64 line of the width of a PEM body is hidden even if it is no key, and while a key is open, so is what looks like it.
- Logs are files `0600` in a folder `0700`, already redacted, that Git ignores. On Windows those modes do not exist: they
  have the permissions of the folder of the project. At most 200 logs and 200 MB are kept. They do not expire by age unless
  the person says so with `foker compact keep DAYS`.
- **In the recorded benchmark sessions it would have saved almost nothing**: 0.2 % and 0.0 % of the estimated tokens of tool
  results, replayed without a model, because small projects print few long logs. Four long CI logs of this repository, 1,527,762
  estimated tokens, went down 37 % with `balanced` and 52 % with `aggressive`, in less than a second each. A script with
  other expressions than the filter looked for their errors, warnings, places and exit codes: all were still there. So the use is long logs, and not every session.
- [The benchmark](../benchmarks/compact.md) gives estimates. No run with a model has shown a saving in money. The past
  runs suggest that it is small in short tasks: one more turn to read a log back costs what some 1500 tokens cost.

## Alternatives

- **The engine of Caveman, as an optional external program.** Built, measured and withdrawn. The engine of the reviewed
  commit gave no better answer than the native filter in any of 111 combinations (37 cases, three modes), nor in long CI
  logs: it was not shorter, or it lost or changed a diagnostic. A run with it took three to five times as long. It did not
  justify an approval, a private copy, a digest check and a program that Foker cannot keep from the network.
- **Caveman as a dependency.** Refused: its launchers download programs, its CLI sends telemetry unless told not to, and
  its proxy handles the credentials of providers.
- **More copied code.** Not needed now. Its model to choose lines would add 3.5 MB and a second engine to maintain.
- **A hook that rewrites commands or their output.** Refused: the four hosts do not offer the same, and it would change
  what a person approved.
- **Shorter MCP descriptions.** Not done: they are some 450 estimated tokens, and a change breaks the cache of providers.
- **Telegraphic style.** Not imposed. Whoever wants it can install the skills of Caveman, which work beside Foker.

The study of Caveman, by Julius Brussee and its contributors, set the questions of this decision. No code of it is in Foker
Compact. The tool catalog compressor of ADR-040 does come from it, and keeps its notice in `NOTICE`.
