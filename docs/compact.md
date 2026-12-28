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
| `aggressive` | Also joins equal diagnostics, or leaves out the lines that look like five or more others. A failure that repeats that often, in words that Foker does not know, is counted and left out |
| `adaptive` | `balanced`; if the result is still long and has errors, groups them |

Source code, patches and text that is not recognized as a log pass whole. A program decides that from the shape of the lines,
so use the pipe for logs, not to read files. In JSON only the form changes. Secrets are
redacted. What is left out is counted, and `foker log LOG-NNNN` gives it back.

Less than some 300 estimated tokens pass as they came: there is nothing to gain.

## How your command ended

A pipe gives the exit code of its last program. `foker compact` cannot know that of yours, and does not guess it.

| Shell | How to keep it |
| --- | --- |
| Bash, Zsh, Ksh | `set -o pipefail` before the pipe |
| Bash | `${PIPESTATUS[0]}` after the pipe |
| Zsh, Fish | `$pipestatus[1]` after the pipe |
| Any POSIX `sh` | `COMMAND > out.log 2>&1; code=$?; foker compact < out.log; rm out.log; exit $code` |
| PowerShell | `COMMAND *> out.log; $code = $LASTEXITCODE; Get-Content out.log \| foker compact; exit $code` |

`out.log` is not redacted: delete it. Bash and Zsh were tested; the lines for the other shells come from their manuals.
For the checks of the project use `foker exec CHECK`: it runs the command, keeps its exit code and needs no pipe.

## Your agent

With Foker installed in the project, the session hook tells the agent how to use it while the mode is not `off`. Your agent
still answers you in your language and normal style. A host without that hook changes nothing: ask the agent to use the pipe.

| Host | How it learns the mode |
| --- | --- |
| Claude Code, Codex, Antigravity | Session hook of `@foker/install`, once you approve it in the host |
| OpenCode | Plugin of Foker |

## What is stored

Only when something is left out, the whole text goes to `.foker/logs`, on your computer. It is redacted before it is written,
readable only by your user, and ignored by Git. On Windows those permissions do
not exist: whoever can read the folder of the project can read its logs. In a shared computer, keep the project in your user
folder.

Foker keeps the last 200 logs, up to 200 MB. They do not expire by age unless you say so:

```bash
foker compact keep 30        # deletes those older than 30 days, now and each time that a log is saved
foker compact keep always    # no limit of time, as at first
```

It applies to the logs of `foker exec` too. To delete them all: `rm -r .foker/logs`.

Redaction knows keys and tokens by their shape, and other secrets by their name or place: `client_secret:`, `--password x`,
`https://user:x@host`, headers, also with the value in the next lines. It cannot know a value with nothing that tells what it is, and
a quoted value in several lines is hidden only up to the first line with a space. Do not take it as a guarantee.

## Logs of older versions

Older versions of Foker hid fewer secrets, so a log in `.foker/logs` may keep one that a newer version would hide.

- Updating Foker does not delete or rewrite those logs, and does not undo what an agent and its provider already received.
- `foker log` redacts again when it reads, with the rules of the version that you have now. The file itself does not change:
  any other program that opens it sees what it had.
- If a program printed a real credential, **rotate it**. To delete a log is not enough, and neither is to hide it.
- To delete the logs is your decision: `foker compact keep DAYS` removes the old ones and `rm -r .foker/logs` removes all.
- On Windows Foker sets no permissions of its own on a log. Check who can read the folder of the project.

## Limits

- `aggressive` leaves out a line that looks like five or more others, without its numbers and paths. A failure that repeats so
  often, in words that Foker does not know, is counted but not shown. Use `balanced` when the cause does not appear.
- What was left out comes back with `foker log LOG-NNNN`, complete or with `--grep` and `--lines`, while the log is kept. The
  text there is redacted: Foker does not keep the original.
- Without `pipefail` a pipe ends well even if your command failed. Read the diagnostics, not only the exit code.
- Fish, Ksh, `sh`, PowerShell and `cmd` have not been tested.

## What the numbers mean

Expect little in small projects: over recorded sessions it would have saved 0.2 % or nothing. It helps with long logs, such as
those of CI or a repeated compiler warning.

`status` counts **estimated** tokens, from bytes, less what was read back with `foker log`. They are not the tokens that your
provider counted, and they are not money. **No saving of money has been proven**: no run with a model has measured it.

| Data | `balanced` | `aggressive` |
| --- | --- | --- |
| Recorded sessions (observed) | 0 to 0.2 % less | the same |
| Four long CI logs (observed) | 37 % less | 51 % less |
| 37 cases chosen by hand (synthetic) | 52 % less | 58 % less |

[The benchmark](benchmarks/compact.md) uses the same estimate:
`pnpm bench:compact`.

## Origin

The study of [Caveman](https://github.com/JuliusBrussee/caveman), by Julius Brussee, set the questions that this answers. Foker
Compact is its own work: it does not use or need Caveman. [ADR-077](adr/ADR-077-foker-compact.md) has the measures.
