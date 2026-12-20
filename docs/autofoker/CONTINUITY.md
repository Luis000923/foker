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
  session.json          current session: host, actor, heartbeat (no credentials)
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
fails schema, file-name or integrity checks and is skipped; the previous valid checkpoint is used.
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
since the checkpoint, backlog drift, live session of another host, trust. Branch change or rewritten
history → exit 6 with the decision to take (`--accept-changes`); another host that ran a command in the
last two minutes → `--takeover` (a pid cannot prove liveness: CLI calls are short-lived and sandboxed hosts
use their own pid namespace). Two writers on one item are also stopped by the ledger: a claimed item cannot
be claimed again. Two sessions of the *same* host and user on one machine are indistinguishable.
A done item whose evidence went stale is marked `evidence_stale` until `foker autofoker verify <id>` re-runs
its validation and the result matches.
Then: reconcile with the ledger, mark done items whose scope covers changed files for
`foker task verify` (they are not re-run), write a `resume` checkpoint and print the handoff:
session summary (≤500 tokens), task contract (≤300), decisions (≤300), constraints, file references,
validation and the next action — about 1500 estimated tokens in total, more only for essential data.
`foker autofoker continuity` shows the checks without changing anything.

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

## Limits

- Recognition reads manifests and file names. Python and PHP are *detected* only: the Project Map does
  not index them, so architecture there is inferred from files.
- Token figures are `estimateTokens` estimates, not provider billing.
- Codex CLI in `-s workspace-write` keeps `.git` read-only: `foker task submit` there ends BLOCKED
  (FKR-VAL-006, candidate identity). Resume and editing work; submit from a host or shell with git write access.
- Information that was never persisted (for example an unfinished thought of the previous agent) cannot
  be recovered; the handoff says what the ledger and checkpoints prove.
