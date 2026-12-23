# ADR-054 · Existing projects, task lists and cross-provider continuity

- **Status**: Proposed (issues #19 and #20). Implemented in `main`, included in 0.1.6; acceptance pending
- **Extends**: ADR-043 (Autofoker), ADR-042 (requirements), ADR-051 (deterministic resolution).
- **Architecture**: [docs/autofoker/CONTINUITY.md](../autofoker/CONTINUITY.md) · host matrix: [docs/autofoker/HOSTS.md](../autofoker/HOSTS.md)

## Context

Autofoker only started from discovery answers for a new product. Issue #19 asks to adopt Foker in
existing projects, to accept lists of tasks and to make requirements optional. Issue #20 asks that a
run started with one AI provider continues with another one (Claude, Codex, Gemini…) when a usage
limit or an interruption stops the first, without exporting conversations.

## Decision

1. **One state, no new ledger.** `.foker/autofoker/state.json` (`autofoker-state/v1`, additive optional
   fields) stays the backlog and `.foker/tasks/` stays the only proof of "done". User tasks are backlog
   items with `origin: user` and ids `U01…`; they reuse `next`, `claim`, `reconcile` and the router.
2. **Existing projects.** `foker autofoker --analyze` is a read-only recognition (manifests, lockfiles,
   workspaces, tests, entry points, persistence, git) with three levels: *detected* (manifest evidence),
   *mapped* (language indexed by the Project Map: TS/JS/Rust) and *verifiable* (mapped and a test
   framework found). It never runs scripts, installs packages or opens secret files. Cached by fingerprint.
3. **Optional requirements.** `REQUIREMENTS.md` stays canonical; `REQUERIMIENTOS.md` is accepted.
   `foker requirements init` writes a template. Without answers or tasks, `--plan` returns grouped
   questions that skip what recognition already knows.
4. **`--tasks`.** Deterministic split, sanitization, duplicate detection, dependency resolution (ids or
   titles; tests and docs wait for features of the same list), cycle rejection before any write,
   priority order and scope-based exclusion of incompatible writers. Items can be paused, resumed and
   cancelled; a claimed item's task is cancelled in the ledger, never silently dropped.
5. **Checkpoints.** `autofoker-checkpoint/v1` files in `.foker/autofoker/checkpoints/`: hash-chained,
   integrity-hashed, written atomically under a lock, incremental (an identical position is not written
   again), with configurable retention (`checkpoints.retain`, pause checkpoints kept). They hold the
   repository position (branch, HEAD, worktree hash, dirty files with content hashes), item statuses and
   ledger references, active decisions and the next action. They never hold conversations, prompts,
   credentials, `.env` content, approvals or trust, and nothing reads them to authorize anything.
   The CLI writes them after every state-changing command, so a crash loses at most the last command.
6. **Resume.** `foker autofoker --resume --host <host>` (the `/autofoker --resume` of every host)
   validates project identity (root commits), branch, HEAD ancestry, worktree, uncommitted changes,
   backlog drift, live sessions and trust. A changed branch, rewritten history or another live session
   needs the person (`--accept-changes`, `--takeover`); nothing is written then. Otherwise it reconciles
   with the ledger (ADR-051 pre-authorizations included), marks only affected evidence for
   `foker task verify`, writes a `resume` checkpoint and prints a handoff pack of references within
   ~1500 estimated tokens.
7. **Execution modes.** `execution.mode: single|multi` and `max_parallel` in `models.yaml`. New public
   read-only roles `foker-reader` and `foker-explorer` (economy). Models stay configured by the person;
   a missing model falls back to inheritance, never to an unauthorized provider.

8. **Revision 2 (CORE-019-020.1).**
   - *Data protection*: one boundary (`protect.ts`) redacts and minimises every free-text field before it
     is persisted (state, decisions, events, checkpoints, handoff) or exported (CLI output and errors).
   - *Session leases*: ownership is a unique session id with an epoch, not a host name or pid. Writing
     commands run under `session.lock` and only the owner writes; `--takeover` fences the previous owner.
   - *Read-only `.git`*: candidate capture writes objects to a temporary store outside the repository when
     the repository store is read-only (Codex CLI sandbox). Identity is unchanged; the verified commit and
     snapshot isolation still require a writable `.git` and stay pending until then.
   - *Parallel scopes*: narrowed only where the Project Map proves independence; otherwise sequential.
   - *Handoff*: values that can be rebuilt locally (checkpoint ids and times, repeated task ids, empty
     sections) are left out.
9. **Revision 3 (CORE-019-020.2).**
   - *Host conversation*: when the host exposes a conversation id to shell commands
     (`CLAUDE_CODE_SESSION_ID` in Claude Code, `CODEX_THREAD_ID` in Codex CLI, or `FOKER_HOST_SESSION`,
     which wins), the lease stores its hash and later commands of that conversation own the lease without
     `--session`. Other conversations stay fenced. Both host ids present (a host started from another
     host's shell) is ambiguous and recognises nothing. Identity is cooperative, not authentication: it
     prevents accidental concurrent writers; `--session` remains the portable mechanism.
   - *Older logs*: `foker autofoker protect` reports unredacted text left by earlier versions without
     printing it; `--apply` keeps byte-exact originals in `.foker/backups/` and rewrites the logs
     atomically. Checkpoints are evidence and are never rewritten.
   - *Language*: new user-facing messages follow `integrations.language` (default Spanish); error codes,
     identifiers and the agent handoff stay unchanged.
10. **Revision 4 (CORE-019-020.3).** `--host human` is a session-kind label for a terminal used directly by
    a person, accepted wherever a session host is (resume, status, checkpoints, decisions, claim, task
    flags) and rejected where an integration target is required (`route`, `usage`). It is never evidence of
    a human identity and grants no trust, approval, authorization or takeover; leases, epochs, fencing and
    `enforced` mode are unchanged. It only narrows ownership: a human session is not bound through
    `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` (only `--session`, `FOKER_SESSION`, `FOKER_HOST_SESSION`),
    and an agent environment next to `--host human` yields a warning (declared, not verified).
11. **Revision 5 (ADF-035).** Source of truth per state: the task ledger decides the state of each Foker task;
    `state.json` decides item status and user intent; checkpoints are history and never restore item status;
    the session lease only says who may write; handoff and `--status` are derived views. In flight means
    `claimed` with a non-terminal ledger task; items whose task already ended are reported as `released`.
    Rationale for CANCELLED → `paused` (before: `pending`): a cancelled task is a decision of the person or a
    hook, and `pending` made the next agent pick it up and re-run it automatically. `paused` keeps it out of
    planning until `unpause`; history keeps the cancelled task id (`item.released`). No schema change
    (`paused_from: pending` already exists). `cancel` refuses COMPLETED tasks so finished work is not discarded.
12. **Revision 6 (ADF-036).** `foker autofoker verify` separates the integrity of historical evidence from the
    currency of its result. Before, the engine's exact candidate match made any later commit look like a
    mismatch to investigate. The engine `foker.verify/1` record is unchanged; Autofoker classifies the
    changed paths and recomputes the sealed policy, config, commands and scope digests. Independence is
    accepted only for inert, unreferenced documentation outside the scope; anything it cannot prove requires a
    new validation, and enforced mode requires an exact match. See `docs/autofoker/CONTINUITY.md`.

## Alternatives

1. *A new `.foker/state/` tree with copies of tasks and decisions*: duplicates the ledger and creates two
   sources of truth. Rejected; checkpoints reference state and ledger by hash and id.
2. *Export the provider conversation*: depends on private storage, leaks reasoning and secrets, and is
   not portable. Rejected.
3. *Checkpoint only on session end hooks*: hooks are host-specific and a killed process emits none.
   Rejected in favour of per-command checkpoints.

## Consequences

- (+) Any host that runs a shell can resume: the state belongs to the project, not to the provider.
- (+) Done means verified across providers; in-flight work is continued, not restarted.
- (−) Recognition is manifest-based; Python and PHP stay *detected* until the map indexes them.
- (−) Without a Project Map, or when the map cannot prove independence, task scopes stay broad and
  writers are serialized.
- (−) Secret redaction is pattern-based: unknown formats are not recognised.
- (−) Agents must pass `--session` after `--resume`; without it a live lease refuses their writes.
- (−) Token counts are estimates (`estimateTokens`), not provider billing.
