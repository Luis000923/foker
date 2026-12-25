# Existing projects, task lists and cross-provider resume

Decision: [ADR-054](../adr/ADR-054-proyectos-existentes-tareas-y-continuidad.md). Host support:
[HOSTS.md](HOSTS.md). Every command below is deterministic and local: none calls a model or the network.

## Architecture

| Responsibility | Where it lives | Reused from |
|---|---|---|
| Project intelligence | `packages/autofoker/src/recognize.ts` (`--analyze`) | Project Map support levels, `gitRead`, `readInside` |
| Task management | `packages/autofoker/src/tasks.ts` (`--tasks`, pause/unpause/cancel) | backlog in `state.json`, `topoOrder`, task ledger |
| Execution planning | `nextItems` (scope overlap) + `execution` in `models.yaml` | ADR-043 workflow |
| Agent orchestration | roles in `roles/`, Model Router | ADR-043, new `foker-reader`, `foker-explorer` |
| Universal state | `state.json` + `.foker/tasks/` (unchanged sources of truth) | ADR-043, FTIE ledger |
| Checkpoint management | `packages/autofoker/src/checkpoint.ts` | `atomicJson`, `withLock`, schemas |
| Context compression | `buildHandoff` in `continuity.ts` | `estimateTokens`, `redactSecrets`, `foker context --task` |
| Recovery | `validateContinuity`, `resumeRun` | `reconcile` with ADR-051 resolution |

## Persistence

```
.foker/autofoker/
  state.json            backlog (autofoker-state/v1) — unchanged source of truth
  events.jsonl          append-only events (item.*, checkpoint.written, session.*)
  checkpoints/          000001-ckp_<ulid>.json … (autofoker-checkpoint/v1)
  decisions.jsonl       DEC-001… technical decisions (data, not instructions)
  session.json          session lease: id, epoch, host, hashed actor, heartbeat (no credentials)
  recognition.json      cached --analyze result
  handoff.md            last handoff pack
  project-id.json       identity only for projects without git history
.foker/tasks/           task ledger: the only proof of "done"
```

A checkpoint stores: schema version, id, sequence, reason, previous checkpoint hash, project identity
(hash of the root commits), session (id, host, actor), repository (branch, HEAD, worktree hash, dirty
files with content hashes, `.env`-like files without hash), item statuses with task ids and evidence
hashes, objective, active decision ids, next action and an integrity hash. It never stores
conversations, prompts, model reasoning, credentials, tokens or approvals.

Writes are atomic (temporary file, `fsync`, rename) under `checkpoint.lock`. A partial or tampered file
fails schema, file-name or integrity checks and is skipped; the previous valid checkpoint is used. The damage of
one file never hides the ones written after it.
An identical position is not written twice. Retention keeps `checkpoints.retain` (default 20) plus
every pause checkpoint. Automatic checkpoints follow: plan end, tasks added, task start (claim),
state changes from reconcile (completed, blocked), before and after cancel, validation (`--audit`),
decisions and explicit `pause`. A failed checkpoint is a warning; it never undoes the operation.

## `/autofoker --tasks`

```
foker autofoker --tasks "Crear autenticación, dashboard, gestión de usuarios y pruebas" --host claude-code
  U01 [foker-backend] Crear autenticación
  U02 [foker-frontend] Crear dashboard
  U03 [foker-backend] Crear gestión de usuarios
  U04 [foker-qa] Crear pruebas ← U01, U02, U03
```

Splitting is deterministic and linear (no model). Lines, list markers, `;` and `,` separate tasks; quoted
spans (`"…"`, `'…'`, `«…»`, `“…”`) are atomic. A conjunction (`y`, `e`, `and`) splits only with evidence:
both sides start with a verb and have two or more words ("Crear login y documentar la API"), or it closes a
comma enumeration of non-verb items ("Crear login, dashboard y reportes"). Otherwise the text stays whole
("Implementar descuentos e impuestos", "Crear API de ventas y compras") and `--tasks` warns about it.
`--preview` (with `--tasks` or `--tasks-file`) writes nothing, takes no session lease and prints the list as
YAML; edit it and pass it back with `--tasks-file`. In JSON, `data.tasks[].ambiguous` marks the kept-whole items.

Structured lists use `--tasks-file tasks.yaml` (`title`, `description`, `priority` 0–9, `deps` by id or
title, `scope`, `acceptance`, `files`, `agent`, `kind`). Duplicates of open or finished items are skipped
with a warning; a cycle or an unknown dependency rejects the whole list before any write. Tasks without
scope get `--scope` or the detected source modules. `next` hands out only items with disjoint scopes,
so incompatible writers never run together; a blocked item does not stop independent ones. An item is
done only when its Foker task is COMPLETED with evidence.

## `/autofoker --resume`

```
foker autofoker pause --note "usage limit"        # on the first host (optional; checkpoints are automatic)
foker autofoker --resume --host codex             # on the next host
```

Checks before anything changes: project identity, branch, HEAD ancestry, worktree, uncommitted files
since the checkpoint, backlog drift, live session lease, trust. Branch change or rewritten history → exit 6
with the decision to take (`--accept-changes`); a live lease of another session → `--takeover`.
The trust line shows the shared trust status (also `report.trust_status` in `--json`, `foker doctor --json`,
the installer status and MCP `foker_status`): `trusted` and `not_applicable` render as ok; `missing`, `revoked`,
`binding_changed`, `binding_missing`, `binding_unverifiable`, `invalid_signature`, `commands_changed` and `invalid`
render as failed lines (they do not change the exit code by themselves) and never grant anything. In legacy mode
`foker trust --revoke` deletes the record, so it reads as `missing`; `revoked` is the enforced state of a
signing identity that was revoked.
A done item whose evidence went stale is marked `evidence_stale` until `foker autofoker verify <id>` shows the
evidence is intact and its result is still current (see «Evidence: integrity and currency»).
Then: reconcile with the ledger, mark done items whose scope covers changed files for
`foker task verify` (they are not re-run), write a `resume` checkpoint and print the handoff:
session summary (≤500 tokens), task contract (≤300), decisions (≤300), constraints, file references,
validation and the next action — about 1500 estimated tokens in total, more only for essential data.
`foker autofoker continuity` shows the checks without changing anything.

## Source of truth per state

| What | Source of truth | Notes |
| --- | --- | --- |
| State of a Foker task (RUNNING, CANCELLED, COMPLETED…) | Task ledger (`.foker/tasks`) | Only the engine writes it. |
| Item status and user intent (paused, cancelled) | `state.json` | `claimed` and `done` are derived from the ledger by `reconcile`. |
| History | Checkpoints | Snapshots only. Never restored into item status: a checkpoint older than a cancellation cannot make the item active again. |
| Who may write | Session lease (`session.json`) | Not task state. |
| Handoff, `--status`, `continuity` | Derived views | `--resume` builds them after `reconcile`; `--status` and `continuity` read state plus ledger without writing. |

An item counts as **in flight** only if it is `claimed` and its ledger task is not terminal. A claimed item whose
task is already CANCELLED, FAILED or COMPLETED is reported as **released** (`report.released`): the next
reconcile settles it and it is never continued. A ledger CANCELLED moves the item to `paused` (with
`paused_from: pending`, no task id, `attempts + 1`) and the event log keeps `item.released` with the cancelled
task id. The item is not offered by `next` and `claim` refuses it until `foker autofoker unpause <id>`, which
then creates a new task. FAILED keeps its retry/escalation behaviour. `foker autofoker cancel <id>` refuses an
item whose task is already COMPLETED: reconcile it instead.

A `foker task cancel` from another process does not take the Autofoker session lock, so a handoff is a
snapshot: a cancellation that lands after its last ledger read still shows the item in flight until the next
`--status` or `--resume`. The engine refuses to submit a CANCELLED task, so no cancelled work can be completed
or approved through that window.

## Evidence: integrity and currency

`foker autofoker verify <id>` answers two separate questions about a done item:

- **Integrity** of the historical evidence (`ok`, `failed`, `legacy`, `missing`): the sealed evidence matches
  the ledger hash and its manifest. A later HEAD alone never changes it. Unreadable or tampered evidence is
  `failed` and the item asks to investigate.
- **Currency** of its result on the current tree:
  - `current`: same content tree, or a snapshot re-run with equal results, and no input changed.
  - `current_independent`: the only later changes are inert documentation outside the scope (`.md`, `.markdown`,
    `.rst`, `.adoc`, and the exact names `LICENSE`, `NOTICE`, `AUTHORS`, `CHANGELOG` with an optional text
    extension), not under a test or fixture directory, and no tracked or untracked (not ignored)
    non-documentation text file (Foker run data aside; a document with a shebang or an executable bit counts as
    code and is never inert) mentions their path, name, any ancestor directory or an extension pattern such as
    `*.md`. This is a conservative static proof: a program that enumerates the repository root without naming
    anything, or an interpreter run on a document without a shebang or executable bit, can still escape it,
    which is why enforced mode requires an exact match.
  - `revalidation_required`: files in the scope changed, dependency manifests or lockfiles, build/test/CI
    config, the Foker policy file, the policy, config, commands or scope digests sealed with the evidence (they
    are recomputed exactly like the seal, including the baseline policy floor), any other file outside the
    scope (independence cannot be proven), or a digest that cannot be read. Enforced authorization mode
    always requires an exact match, so `current_independent` becomes `revalidation_required` there.
  - `invalid`: the integrity check failed.

Only `current` and `current_independent` clear `evidence_stale`; verify grants no approval and never
re-runs the item. The result is applied only if the item still has the same task, evidence, status and scope
it had when verification started, and every run appends an `item.verified` event.

## Sessions and writers

`--resume` opens a **session lease** in `session.json`: a unique session id (`ses_<ulid>`), an epoch that
grows with every new owner, the host, a hashed actor, the worktree and a heartbeat. The handoff tells the
agent to add `--session <id>` (or `FOKER_SESSION`) to every autofoker command.

Agents do not have to carry the id by hand when their host identifies the conversation. Claude Code
exposes `CLAUDE_CODE_SESSION_ID` and Codex CLI exposes `CODEX_THREAD_ID` to shell commands; any host or
wrapper can set `FOKER_HOST_SESSION`, which wins. The lease stores a hash of that id, and later commands of
the same conversation are recognised as the owner without `--session`. Another conversation, even of the
same host, user and machine, has another id and stays fenced. Child processes inherit these variables, so a
host started from another host's shell (Codex launched from Claude Code, for example) sees both ids: that
is ambiguous, nothing is recognised and `--session` is required. This identity is cooperative, like the
session id itself (readable in `session.json` and printed in the handoff): it prevents accidental
concurrent writers, it is not authentication against a process that copies the id on purpose.

- Every writing command runs under `session.lock` and checks the lease first (`withSessionWriter`): the
  owner renews its heartbeat and writes; a session whose id is not the owner has lost ownership and is
  refused (`FKR-TSK-002`); a command without id may write only while no live lease exists (single-agent
  runs and runs from before leases keep working).
- Ownership is decided by session id, never by pid or host name: two Claude Code (or Codex) instances of
  one user on one machine are different sessions. A pid cannot prove liveness (CLI calls are short-lived
  and sandboxed hosts use their own pid namespace).
- `--takeover` replaces the lease inside the same lock, so the previous owner's next write fails: two
  writers never act at once. A lease without heartbeat for 10 minutes is abandoned and the run can be
  resumed without `--takeover`.
- **`--session` format.** Exactly the id `--resume` prints: `ses_` followed by a 26-character ULID
  (`ses_01J…`). Any other value is refused with that format; never invent one (`--session claude-s1`) or copy
  another agent's.
- **A session id is not shared between hosts.** When the lease was opened with a declared host
  (`--host claude-code`) and a command declares another one (`--host codex`) with the same id, it is refused
  (`FKR-TSK-002`) both when rejoining and when writing: the other agent opens its own session with `--resume`
  (and `--takeover` while the first lease is alive), which starts a new epoch and fences the previous owner.
  Undeclared hosts are not compared.
- The task ledger adds its own guard: a claimed item cannot be claimed twice.
- Tested with real concurrent processes (`packages/cli/test/autofoker-sessions.test.ts`): Claude/Claude,
  Codex/Codex, Claude/Codex and two plain terminals.

## Human terminal

`foker autofoker --resume --host human` resumes from a terminal a person uses directly: status, pending
tasks, manual next steps (claim, edit, run the project tests, `foker task submit`, `foker autofoker decide`) and
the hand-off command (`foker autofoker --resume --host <claude-code|codex> --takeover`). `human` is accepted by
`--resume`, `--status`, `continuity`, `next`, `brief`, `claim`, `checkpoint`, `checkpoints`, `decide`, `pause`,
`unpause`, `cancel` and the task-writing flags; `route` and `usage` need an integration target and reject it.

Guarantees:

- It is a session-kind label only. It is never evidence of a human identity and grants no trust, no approval,
  no authorization and no takeover. A process that declares `--host human` gets exactly what any other
  session gets; no code path compares the host with `human` to relax a check.
- `foker trust` still needs a TTY confirmation (or CI L0 in legacy mode); `approve-design` and the
  authorization registry (`enforced` mode) are unchanged.
- Leases, epochs, heartbeats and fencing are unchanged: a human session needs `--takeover` to replace a live
  agent lease, and an agent needs `--takeover` to replace a human lease.
- The one difference narrows ownership: a human session does not bind to, or rejoin through,
  `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. Only `--session ses_...`, `FOKER_SESSION` or
  `FOKER_HOST_SESSION` count.
- With an agent environment present the command warns that the label is declared, not verified.

## Protected data

`packages/autofoker/src/protect.ts` is the single boundary for what Autofoker persists or exports:
`state.json` (on every save), decisions, events, checkpoints, the handoff and the JSON, text and error
output of `foker autofoker`. It removes control characters, redacts secrets before truncating, and
replaces the OS user in actors by a stable hash. It reuses the secret catalog of `@foker/engine` (#24)
and adds provider keys with an `sk-` prefix, URL credentials, secret assignments (`password=`,
`"apiKey": …`), bearer tokens and JWTs. States written before this protection are redacted on their next
save. Older local logs (`decisions.jsonl`, `events.jsonl`, usage and router logs, the session actor,
`handoff.md`) are migrated only on request: `foker autofoker protect` reports what still holds unredacted
text without printing it (`--resume` warns when there is any), and `protect --apply` keeps the exact
original files in `.foker/backups/autofoker-protect-<time>/` (mode 0600) before rewriting them atomically,
so nothing is lost and you delete the backup once checked. Checkpoints are evidence protected by a hash
chain and are never rewritten; the report counts the ones that hold unredacted text. Pattern matching is a safety net, not a guarantee: a secret in an unknown format, split across
fields or encoded is not recognised. Keep secrets out of task text; Foker never reads `.env` content into
state (dirty `.env`-like files are recorded without hash).

## Parallel scopes

`--tasks` without an explicit scope proposes narrower scopes from the Project Map (`proposeScopes`): a task
whose title names exactly one mapped module gets `<module>/**`, only inside the authorized scope, and only
when the map shows no dependency between that module and the other new or open items, the module holds no
shared files (lockfiles, root manifests, schemas, config, public `index.ts`, `.d.ts`) and the map has no
diagnostics. Otherwise the task keeps the authorized scope and the overlap rule runs it sequentially.
Without `foker map` nothing is narrowed. The proposal is reported in `data.scopes`.

## Execution modes

```yaml
# foker/config/models.yaml
execution: { mode: multi, max_parallel: 3 }   # or { mode: single }
checkpoints: { retain: 20 }
agents: { foker-reviewer: my-reviewer-model }
```

`single` gives every task to one agent with the session model, one at a time. `multi` (experimental)
routes each item to its role and model tier; a missing model falls back to inheritance. Foker never
switches provider or spends on a model the person did not authorize.

## Test detection

`foker autofoker --analyze` reads manifests and file names only, never test or source file contents; it never runs scripts, package managers or project code. Each entry in `tests` carries `status`, `evidence` (relative paths, at most 5) and `verified`:

- `configured`: a `package.json` script (root or workspace member) runs the framework, for example `node --test` in any documented form (flags before or after `--test`, env prefixes, `npx`, chained commands). `script` names it.
- `detected`: only dependency or file-name evidence exists. For `node-test`, files matching Node's default patterns (`*.test.{js,mjs,cjs}`, `*-test.*`, `*_test.*`, `test-*.*`, `test.*`, files under `test/`) count only when no other JS test framework (vitest, jest, mocha, playwright, cypress, ava, tap, uvu) is a dependency or configured script. `.ts` variants count only with an evident TS loader (`--import tsx`, `--experimental-strip-types`, `tsx` in dependencies).
- `verified` is always `false` in recognition. Tests count as verified only after Foker validation (`task submit`).

## Limits

- Recognition reads manifests and file names. Python and PHP are *detected* only: the Project Map does
  not index them, so architecture there is inferred from files.
- Token figures are `estimateTokens` estimates, not provider billing.
- Codex CLI in `-s workspace-write` keeps `.git` read-only (official docs: the workspace root's `.git` stays
  read-only; system temp directories are writable). `foker task submit` computes the candidate identity
  there with a temporary object store outside the repository (same tree id, nothing written to `.git`), so
  validation and completion work with default permissions. What still needs a writable `.git`: the verified
  commit (`foker task commit` refuses with `manifest_invalid`: the approved tree is not in the object
  database) and `isolation.mode: snapshot` (refused with an explicit message). A task begun with `--commit`
  stays VALIDATED/APPROVED, not COMPLETED, until that commit runs: work and evidence are kept and the commit
  is resumed later where `.git` is writable. Foker never widens the sandbox.
- Crash safety: abrupt process termination (SIGKILL) is tested; loss of power is not (see the crash tests).
- MCP tools for `--tasks` and `--resume` are a later task; today hosts use the CLI and the skill.
- Information that was never persisted (for example an unfinished thought of the previous agent) cannot
  be recovered; the handoff says what the ledger and checkpoints prove.

## Continuing while a person decides

When an item needs a person (a task in `AWAITING_APPROVAL` that no grant covers, a `BLOCKED` task, stale trust, or a budget decision), Foker keeps going with everything that does not depend on it. Nothing is cancelled and no reservation is released.

- **State kept.** The blocked item keeps its task, scope, evidence and reservations. Its scope stays held, so another item that touches the same files is reported as `held`, not claimed.
- **Independent work continues.** `next` and `claim` only offer items whose dependencies are done. Items that depend (directly or not) on a blocked, failed or paused item are listed in `waiting` with the reason (`depends_on_blocked`, `depends_on_paused`, `depends_on_failed`). `waiting` is derived on every read: the backlog is never rewritten and the items are never marked failed.
- **Uncommitted blocked work stays in its worktree.** `claim` refuses an item while uncommitted files lie outside its scope (its checks would run on that work). `autonomy` reports such items under `continues.elsewhere`, never in `continues.ready`, with the number of files and their `owners`. With owners, the files are a blocked item's unvalidated work: the item goes on in another worktree or once a person resolves the owners, and nobody commits blocked work to continue. Without owners, finished work is uncommitted: commit it first.
- **Secret files are committed by the person.** Agents may not touch secret files (policy `secret_globs`), so finished work that includes one (such as `.npmrc` after FKR-DEP-004) is a `commit` decision in `autonomy pending`, with the exact `git add -- … && git commit … -- …` command, which commits only the listed paths; the person checks first that the secret file holds no credentials. It is offered only for one done item whose other files are still exactly the candidate its task validated (sealed evidence, same HEAD), with nothing else uncommitted or staged and no other item (done, started or planned) claiming the files; otherwise nothing is proposed. A manual step for a file that feeds the command binding (`.npmrc`, `.yarnrc`, `.yarnrc.yml`, `pnpm-workspace.yaml`, `package.json`) also asks for `foker trust` before `foker task unblock`.
- **Manual steps come first.** When only a person can fix a block by changing a secret file (such as `.npmrc` for FKR-DEP-004), the blocked entry and its pending decision carry `first`: a fixed instruction built from the finding code and the path, never from finding text, shown before the `foker task unblock` command.
- **Checkpoint.** `reconcile` already writes a `blocked` checkpoint. Its `next_action` names the next ready item first and then the stopped ones (`foker autonomy pending`), so a session that resumes later sees both.
- **Cancellation is final.** A cancelled task parks its item as `paused`; only a person brings it back, with `foker autofoker unpause <id>` in their own terminal or a signed `item.resume` ([ADR-070](../adr/ADR-070-who-leaves-a-pause.md)).
- **The ledger decides.** `autonomy` reads the task ledger, not only `state.json`: a `claimed` item whose task is already `AWAITING_APPROVAL` is reported as blocked with `reconcile_needed`.

### `foker autonomy`

Read-only; it never approves, trusts, unblocks or resumes anything. Text follows `integrations.language` (es/en); `--json` is stable (`foker.autonomy/1`).

| Command | Answers |
|---|---|
| `foker autonomy status` | What runs without you, what is blocked or waiting and why, the grouped decisions, and what happens if you wait (`if_wait`). Also holds the report: `recovery_cost`, `checkpoint`. |
| `foker autonomy pending` | Only the decisions for a person, one exact command each, plus the bundle proposal when grants can cover several approvals. |
| `foker autonomy explain <item\|task>` | Cause, evidence, who can resolve it, safe alternatives, estimated cost, exact next command and which items it holds back. |

`foker doctor` adds an `autonomy` check when a run exists. Decisions are deduplicated by command: one `foker trust` for every active item, one approval bundle for every approval a grant can cover, one `task approve|unblock` per remaining task, one budget decision per open request.

Rejected options: separate `doctor`/`report` subcommands (folded into `foker doctor` and `status --json`) and any MCP tool (the tool catalog is budgeted, ADR-030).

### Recovery cost and retries (token budget)

- A recovery whose diagnosis has no model cost is **Foker-managed**: 0 model tokens, recorded as a `foker_managed` activity event.
- A recovery an external agent would perform is **advisory**: its `estimated_cost` is recorded with source `external_unobservable` and is never a saving.
- A new attempt that fails exactly like an earlier one (same failure key: cause and gate results, not the attempt number) is advised against; the advice is recorded once (`item.retry_refused`). Reconciling again within the same attempt only observes. The advice blocks nothing by itself: the hard limits are the engine's (`max_attempts`, recovery attempt limits and cycle detection).
- An advisory recovery never draws from the protected testing/review shares (`qa_reserve`). Skipped or deferred work is never counted as savings.
