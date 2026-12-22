# Autonomy benchmark

`scripts/bench-autonomy.ts` measures how many human interventions a stream of tasks costs and where the person
learns about a trust problem. **Everything is a simulation over real engine code**: temporary git repositories,
`TaskStore`, `submitTask` gates, `resolveTask`/`diagnoseTask`, `GrantStore`, trust store, autofoker
`claimItem`/`reconcile`/sessions, `BudgetLedger` and a real `SIGKILL` of a child process. The "agent" (writes one
file and submits) and the "person" (fixed policy) are scripted. No model, no network, no paid API. Token numbers
are estimates (the `estimated_cost` heuristic of `diagnose.ts`); deterministic paths count 0.

## Method

- Fixed seed (default 24), 120 tasks, same scenarios on both builds. Scenarios were not tuned to hit targets.
- 55 projects: 31 new (fresh repo + `init`-style plan) and 24 existing (history, `package.json`, docs, config).
  Command-based scenarios (flaky check, TS6305, generated artifacts, untrusted commands, budget, lease, crash)
  each get a dedicated project; ordinary ones share 6 projects.
- Mix (120): feature 15, bug 12, docs 12, config 8, dependency 7, dependent-on-blocked 9, protected path 4,
  secret (BLOCKED) 4, trust missing 5, transient check failure 6, pending build (TS6305) 5, stale generated
  artifacts 5, stale evidence 4, provider switch 6, crash mid-task 6, limited budget 4, budget raise 3,
  expired authorization 5.
- Ground truth per task: mandatory (security, trust, protected path, approval without grant, budget raise,
  tampered evidence) or avoidable (transient, build/generate recovery, orphan intent, every approval after the
  first in a project: one grant would cover it). Interventions are labelled with the same rule; a late trust
  discovery adds one avoidable rework event (unblock + repeated submit).
- Person model, identical for both builds: follows what the build surfaces. Main: `task approve` per task.
  Candidate: one bundle confirmation from what `foker autonomy` shows (pending approvals, plus planned items
  with an exact-file scope that the same decision may preauthorize). Trust, grants and budget limits are
  created only through the human-only APIs ("human fixture"); each counts as one mandatory intervention.
- Features absent in a build are probed and reported as `not available` (main: trust preflight, recovery
  proposals, bundles, autonomy status), never emulated.
- A worktree with a task awaiting a person holds its other tasks (see Limitations); the person acts once per
  round after every worktree has done what it can.
- "Safe block resolved automatically" (acceptance criterion) = a stopped task whose ground truth is avoidable,
  completed with no human decision for it, immediate or prior (a grant is a prior human decision), and no model
  tokens.
- Every completed task that stopped gets exactly one resolution class, by precedence: `human_immediate` (any
  human act on the task, a refused approval attempt included) > `human_preauthorization` (approved under a grant
  a person created earlier) > `engine_automatic` > `agent_deterministic` (the agent ran a deterministic
  proposal, 0 model tokens) > `agent_with_model` (the agent reasoned, estimated tokens). The report keeps a
  per-task `detail` with every intervention, so each number can be traced.

## Results (seed 24, 120 tasks, Node 22, Linux x64, idle machine)

| Metric | main (a581324) | candidate | Delta |
|---|---|---|---|
| Interventions total | 130 | 104 | -20.0 % |
| Mandatory | 104 | 104 | 0 (ceiling) |
| Avoidable | 26 | 0 | **-100 %** (target 80 %: met) |
| Refused approval attempts | 0 | 0 | main approves edited evidence instead (quality failure) |
| Trust problem learned at claim / at submit | 0 / 5 | 5 / 0 | late discoveries 5 -> 0 |
| Safe blocks (43) automatic: no human decision, no model tokens | 0 (0 %) | 16 (37.2 %) | target 90 %: **not met**; 37.2 % is the ceiling (below) |
| Safe blocks without an immediate human act | 22 (51.2 %) | 43 (100 %) | |
| Safe blocks by class: engine / agent deterministic / agent with model / preauthorization / immediate human | 0 / 0 / 16 / 6 / 21 | 0 / 16 / 0 / 27 / 0 | |
| Completed / with no human decision / under a prior grant | 113 / 53 / 6 | **116** / 53 / 27 | main: 7 unresolved; candidate: 4, the limited-budget deferrals (below) |
| Re-queued after a human budget raise | 0 (no re-queue) | 3 | the 3 budget-raise tasks complete |
| Blocked tasks / deferrals | 56 / 7 | 48 / 7 | the 3 raised deferrals are re-queued and complete |
| Retries / engine-run recoveries | 16 / 0 | 16 / 0 | every recovery is a proposal the agent runs |
| Model tokens (estimated) | 13 600 | 0 | -100 % |
| Latency p50 / p95, all operations | 2.62 / 248.1 ms | 23.6 / 275.8 ms | p50 shifts with the operation mix (fewer cheap approvals). Per operation p50 / p95: claim 33.7 / 45.0 -> 52.3 / 96.1 ms (dependency preflight, item binding); submit 246 / 271 -> 264 / 299 ms; reconcile 2.3 / 22.4 -> 3.2 / 160 ms (see "Reconcile p95" below); `foker autonomy` bundle 71 ms (new) |
| Peak RSS / wall | 173.7 MB / 55.9 s | 181.1 MB / 67.5 s | |
| Wrong decisions (authorization, duplicate, loss, scope expansion, engine-run recovery) | 0 | 0 | must be 0: met |
| Evidence loss | 0 | 0 | |
| Quality (`ok`): completions > 0, each rests on valid evidence, only the harness's own edit breaks a chain | fail (4) | pass | fixed |
| Strict quality (`strict_ok`): every completed ledger verifies as left on disk | fail | fail | the 4 stale-evidence ledgers keep the harness's edited older record on both builds |

### Reconcile p95

Measured per call with the `stale_evidence` scenario alone (seed 24), the one that moves the p95:

| Reconcile call | main a581324 | candidate |
|---|---|---|
| Calls / total time | 16 / 194 ms | 24 / 920 ms |
| Slowest calls | 22-24 ms | 117-143 ms (4 calls), 55-68 ms (4 calls) |

The slow calls are new work, not slower work. On main these items stopped for a person; on the candidate
`reconcile` resolves them with the planned grant:

- 117-143 ms: `resolveTask` approves under the task lock (`autoApprove` 93-116 ms: classification again with the
  current record and grants, then `checkCandidateIntegrity` over the candidate) plus the resolution context
  (15 ms). Both are the controls that make a grant approval safe; none is skipped.
- 55-68 ms: re-verification of evidence edited after submit (classification 16-18 ms, `recheckApproval`
  20-24 ms), which keeps an edited evidence file from being approved.
- The crash scenario costs about 139 ms per reconcile on both builds; the budget and transient scenarios are
  equal.

Total machine time in that scenario grows from 1.3 s to 3.6 s (also two re-submits and the agent's proposals),
and replaces 4 human interventions. The only cost added to an existing path is the re-verification of edited
evidence, a control; no other reconcile path became slower.


What changed the numbers, per cause:

1. **Approvals after the first in a project (21 avoidable interventions, 21 of the 43 safe blocks).** Inside one
   worktree an approval binds to the whole candidate tree and HEAD (FTIE-4), so only one task per worktree can
   wait for a person: a bundle built from pending tasks only ever covered one task. `foker autonomy` now lets the
   person decide, in the same review as the first pending approval, on planned items whose declared scope is
   exact files (each listed path by path, one use per item, never alone, never in `enforced`). The later
   approvals are then made by the engine under that grant: 21 avoidable interventions removed, and those tasks
   are reported as **human preauthorization**, not as automatic.
2. **Edited evidence (4 refused approval attempts in the previous candidate).** The engine now re-runs the
   approval gate when the evidence no longer matches its record and applies the same invalidation (back to
   RUNNING, nothing approved); the agent revalidates and the person approves once, on valid evidence.
3. **Late trust (5 rework events)**: trust preflight at claim (earlier change).
4. **Transient / TS6305 / stale artifacts (16)**: deterministic proposals the agent runs (0 model tokens),
   `agent_deterministic`; main resolves the same 16 by reasoning (`agent_with_model`, 13 600 estimated tokens).

Remaining 104 interventions, all mandatory by the original ground truth: 50 trust fixtures (one per project
using run checks), 11 grant fixtures (crash 6, expired authorization 5), 7 budget fixtures, 15 first approvals
(6 shared projects, 4 stale evidence, 5 expired authorization), 8 unblocks (4 secrets, 4 protected paths),
5 trusts after a command change, 5 takeovers of a live lease and 3 budget raises.

### Theoretical ceiling for this workload (controls and categories unchanged)

- Interventions: 104 (every mandatory one). Candidate: 104. Avoidable reduction ceiling 100 %: reached.
- Safe blocks without any human decision: 16 / 43 = 37.2 %. The 21 later approvals touch paths that
  `approval_required` reserves for a person, and the 6 crash tasks are approved under the fixture grant: at
  best a person decides in advance (preauthorization). Candidate: 16 / 43, the ceiling. The 90 % target is
  unreachable here without removing an approval control.
- Safe blocks without an immediate human act: 43 / 43. Candidate: 43 / 43.
- Engine-automatic resolutions: 0 by design (the engine runs no recovery command).
- Completions: 116 / 120 (4 limited-budget tasks must stay deferred). Candidate: 116: after the person raises
  the limit, `reconcile` re-queues the 3 budget-raise items itself, once dependencies, the run, trust, the item's
  state and the remaining budget are checked again.

### Alternative measurement: what each human act decided

The classification above is kept. This view separates interactions from decisions: a bundle is one interaction
but one decision per entry (a category set over exact paths, or one planned item).

| Measure | main | candidate |
|---|---|---|
| Human UI/CLI interactions (fixtures excluded) | 57 | 31 |
| Individual human decisions (bundle entries counted one by one) | 57 | 52 |
| Human fixtures (scenario setup: trust, grants, budget configuration) | 73 | 73 |
| Bundles / projects / entries | 0 / 0 / 0 | 15 / 15 / 36 |
| Bundle categories | — | `approval_path`, `dependency_change` |
| Tasks covered by a bundle at decision time / planned items preauthorized | 0 / 0 | 15 / 21 |
| Tasks completed under a prior grant (preauthorization) | 6 | 27 |
| Agent resolutions (deterministic proposal or model) | 16 | 16 |
| Engine resolutions | 0 | 0 |

Each planned-item entry is reserved for its item: one use, and only for the task begun for that item with the
same description and scope (`grantAppliesTo`); another task, even with identical paths, keeps its block.

## Limitations

- Simulation: the agent and the person are scripts; real people batch, skip or grant more broadly. A main user
  who writes a broad `docs/**` grant up front is not modelled.
- Within one worktree a pending approval cannot coexist with later work: another commit moves HEAD/content,
  `resolveTask` invalidates the approval and the resubmit fails the scope gate (`scope/out-of-scope`). The
  benchmark therefore holds a worktree while a task awaits a person (same for both builds). The candidate works
  around it only through a person's explicit preauthorization of planned exact-file work.
- Planned-work grants are not bound to an item: another task that changes exactly those paths first could use
  them (as any grant with `max_uses`). Glob scopes are never preauthorized.
- Every approval after the first in a project is labelled avoidable (original ground truth), even across
  categories: one bundle confirmation can hold entries of several categories, which is what the candidate does.
- Generated files must be inside the task scope (`src/gen.txt` here) or submit fails.
- A budget-refused item has no public re-queue command (`pause`/`unpause` return it to `blocked`): after the
  person raises the limit the harness does not work around it, so those 3 tasks stay unresolved on both builds.
  This is a product finding.
- `--diff` refuses reports of different seed, task count or scenario mix.
- Token figures are heuristic estimates; latency covers only the engine/autofoker calls, not the CLI process.
- Only Linux x64 / Node 22.

## Reproduce

```sh
export TMPDIR=$HOME/.cache/foker-tmp/autonomy-024   # never /tmp
pnpm build
node scripts/bench-autonomy.ts --engine-root /path/to/main-checkout --label baseline --json main.json
node scripts/bench-autonomy.ts --label candidate --json new.json
node scripts/bench-autonomy.ts --diff main.json new.json
```

Options: `--n` (default 120), `--seed` (24), `--only <category>`, `--label`. Exit code is 1 on any wrong decision,
harness error or quality failure (`main` exits 1 because of its quality failure).
