# Foker Compact

Shortens long tool output before your agent reads it. It is **off** until you turn it on, it runs no command, and it works
without any other program. The reasons are in [ADR-077](adr/ADR-077-foker-compact.md).

```bash
foker compact mode balanced                     # for you, in this copy of the project
set -o pipefail; pnpm install 2>&1 | foker compact
gh run view 123 --log | foker compact --mode aggressive   # only this time
foker compact status                            # mode, uses and estimated tokens
foker compact mode off                          # as before
```

| Mode | What it does |
| --- | --- |
| `off` | The same bytes come out. Nothing is saved |
| `balanced` | Leaves out progress, passed tests, repeated lines and the time of each line in Actions |
| `aggressive` | Also joins equal diagnostics, or keeps the ends, the diagnostics, their places and their context. A failure told in words that Foker does not know may be among the lines that it counts and leaves out |
| `adaptive` | `balanced`; if the result is still long and has errors, groups them |

Source code, patches and text that is not recognized as a log pass whole. A program decides that from the shape of the lines,
so use the pipe for logs, not to read files. In JSON only the form changes. Secrets are
redacted. What is left out is counted, and `foker log LOG-NNNN` gives it back.

Without `set -o pipefail` (Bash, Zsh), the exit code of the pipe is that of `foker compact`, not that of your command.
For the checks of the project use `foker exec`, which knows how they ended.

## Your agent

With Foker installed in the project, the session hook tells the agent how to use it while the mode is not `off`. Your agent
still answers you in your language and normal style. A host without that hook changes nothing: ask the agent to use the pipe.

| Host | How it learns the mode |
| --- | --- |
| Claude Code, Codex, Antigravity | Session hook of `@foker/install`, once you approve it in the host |
| OpenCode | Plugin of Foker |

## Caveman, if you have it

**Experimental, and with no benefit shown**: in the benchmark of Foker it never beat the native filter, and it takes longer.
It may be withdrawn.

[Caveman](https://github.com/JuliusBrussee/caveman) is a separate project by Julius Brussee. Foker does not install,
download or need it. If its `caveman-engine` is in your PATH:

```bash
foker compact caveman on      # shows the path and the SHA-256, and asks you
foker compact caveman off
```

Its answer is used only when it keeps every diagnostic and is shorter than the one of Foker. Foker passes it redacted text,
hides the variables of your session and deletes the folder where it keeps originals. It does not check who made the program
and does not isolate it from the network. Its skills and plugins work beside Foker, with their own settings.

## What is stored

What `foker compact` leaves out is in `.foker/logs`, on your computer, redacted before it is written and readable only by your
user. Foker keeps the last 200 logs, up to 200 MB, and does not delete them by age. To delete them all: `rm -r .foker/logs`.
Redaction knows keys and tokens by their shape. A loose piece of a secret may pass: do not take it as a guarantee.

## What the numbers mean

Expect little in small projects: over recorded sessions it would have saved 0.2 % or nothing. It helps with long logs, such as
those of CI or a repeated compiler warning.

`status` counts **estimated** tokens, from bytes, less what was read back with `foker log`. They are not the tokens that your
provider counted, and they are not money. [The benchmark](benchmarks/compact.md) uses the same estimate:
`pnpm bench:compact`.
