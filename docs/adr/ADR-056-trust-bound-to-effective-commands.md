# ADR-056 · Trust bound to the effective validation commands

- Status: Proposed. Implemented in `main`, included in 0.1.6; acceptance pending
- Date: 2026-12-20
- Related: ADR-050 (authorization root, registry lock order), ADR-051 (deterministic resolution and
  pre-authorizations), ADR-053 (zero-config installer), ADR-054 (Autofoker continuity)

## Context

A trust record says that a person accepted the validation commands of a workspace. Today the record is bound to
`commandsHash = hash({ validation, env_allowlist })` (`packages/engine/src/config.ts`) and, in enforced mode, to a
signed `TrustSubject` (`root_realpath`, `commands_hash`, `config_digest`, `policy_digest`, `commands`).

That binds the **argv** of each check, not its **behaviour**. A check `run: [npm, run, test]` keeps its trust
when the body of `scripts.test` in `package.json` changes, when a `pretest`/`posttest` hook is added, when a script
it calls changes, when the package manager changes or when `.npmrc` switches `script-shell`. A person who trusted
`node --test` would keep trusting whatever `npm run test` runs next. Detected in the end-to-end demo of PR #50.

## Decision

### 1. Command binding

Foker computes a deterministic, read-only **command binding** for the validation configuration
(`resolveCommandBinding`, engine): for every check with `run`, the inputs that decide what the argv actually
executes, each reduced to a digest.

```
{ schema: "foker.command-binding/1",
  checks: { <name>: { kind, coverage: "complete" | "partial", inputs: [{ source, digest }], notes: [] } },
  digest }   // digest over checks: canonical JSON, the framework's canonicalDigest
```

`source` is a repository-relative locator (`package.json#scripts.test`, `.npmrc#script-shell`,
`packages/a/package.json#scripts.test`, `Makefile`), never file content. Values that may be secret are never stored,
only digests of selected non-secret keys.

Inputs by command kind:

| Kind | Detected when | Inputs |
| --- | --- | --- |
| `package-script` | argv[0] is `npm`, `pnpm`, `yarn` or `bun` and the argv runs a script (`run`, `run-script`, `test`, `start`, pnpm/yarn/bun shorthand when the name is a script) | Body of the script; `pre<name>`/`post<name>` (with the manager's pre/post semantics, e.g. pnpm `enable-pre-post-scripts`); bodies of scripts it references (`npm run x`, `pnpm x`, `yarn x`, `bun run x`, recursively, cycle-safe, bounded depth); the package manager identity (`packageManager` field and the lockfile kind present, not its content); execution-relevant manager config keys (`.npmrc`: `script-shell`, `ignore-scripts`, `node-options`, `shell-emulator`, `enable-pre-post-scripts`, `scripts-prepend-node-path`; `.yarnrc.yml`: `enableScripts`, `nodeLinker`; values hashed, never stored); for workspace flags (`-r`, `--recursive`, `--filter`, `-w`/`--workspace`, `--workspaces`, `-ws`), the same closure in every workspace package that defines the script; the declared version spec of the package whose bin the script invokes first (e.g. `vitest` in `devDependencies`) |
| `package-bin` | argv is `npx`/`bunx`/`pnpx`, or `npm exec`/`pnpm exec|dlx`/`yarn exec|dlx`/`bun x` | Declared spec of the executed package, dependency-resolution fields (`overrides`, `resolutions`, `pnpm`, `config`), manager identity and the manager config chain; always `partial`: the resolved version comes from the lockfile or the registry |
| `make` / `just` | argv[0] is `make` or `just` | Digest of `Makefile`/`GNUmakefile`/`makefile` or `justfile` (whole file: targets are not parsed) |
| `local-file` | argv[0] is a path inside the repository (`./scripts/test.sh`, `scripts/x.mjs` run by `node`/`bash`/`sh`/`python`/`deno`/`tsx`/`ts-node`) | Digest of that file. The same rule applies to every command segment of every bound script body, relative to the script's package directory |
| `argv` | anything else (`cargo test`, `pytest`, `go test`) | None beyond the argv already in `commandsHash`; `coverage: "partial"` |

Coverage is `partial` whenever the closure cannot be resolved statically: a script body with shell constructs that
hide a script reference (`$npm_execpath`, variables, `eval`, `npm-run-all`/`run-s`/`run-p` globs), depth or size
limits reached, an unreadable or invalid file. Partial coverage is shown to the person at trust time; it does not
make trust automatic or wider.

Changes **outside** the inputs (documentation, sources, other scripts, other workspace packages not targeted, the
lockfile content) do not invalidate trust: independence is proven by construction, because they are not inputs.

### 2. What trust guarantees

Trust stays valid only while `commandsHash` **and** the binding digest recorded with it match the current ones.
Foker does **not** promise to cover dynamic dependencies of an arbitrary execution: transitive packages, lockfile
resolution, binaries on `PATH`, environment values, files read by tests, network. Those remain the person's
responsibility, as before, and are listed in the trust prompt.

### 3. Records

- Legacy (`foker/trust.json`, L0/L1): an entry gains `binding_digest` and `binding_sources` (locator → digest, so
  `foker trust` can explain which input changed). Older Foker versions ignore the extra fields.
- Enforced (`foker.trust/2`, L2): the signed `TrustSubject` gains `binding_digest`. New challenges include it.
- A record whose binding differs, or that has **no** binding (written before this ADR), is not trusted. The reason
  is `binding_changed` or `binding_missing`; the person renews trust with the usual command (`foker trust` in a
  terminal, or a signed `trust.grant` in enforced mode). Nothing is migrated automatically into a wider record, no
  trust is created and no approval is simulated.
- `foker trust` shows, before asking, every check with its kind, coverage and inputs, and, when a previous record
  exists for the root, which sources were added, removed or changed.
- `foker trust --revoke` removes the record of the current root (lowering privilege needs no TTY; MCP still cannot
  grant).
- Legacy writes take a lock so concurrent `approve`/`revoke` calls do not lose updates.

### 4. Where it is checked

Every consumer goes through the binding-aware check: gates, exec, MCP, `foker doctor`, the installer's trust status
and Autofoker continuity (the last three read the legacy store directly today and must use the shared check).

## Invariants kept

- ADR-050: the registry lock order and the operation-specific signature stay; the binding is part of the signed
  subject, never a substitute for the signature.
- ADR-051: pre-authorizations never reach trust; their digests are unchanged.
- MCP never grants trust; `--yes --ci` stays L0 automation, never a human authorization.
- Fail closed: an unreadable or invalid input yields `partial` coverage at grant time and a mismatch (renewal) at
  check time, never a silent match.

## Alternatives

- Hash the whole `package.json` or the lockfile: invalidates trust on every unrelated edit or dependency bump.
- Execute the package manager to resolve scripts (`npm run --json`): runs untrusted code to decide trust.
- Keep legacy records valid until first change: cannot tell whether the binding changed since the grant.

## Consequences

Every existing record needs one renewal after upgrading. Trust checks read a few small files per validation run;
the measured overhead is reported with the implementation.

## Implementation notes

- Module: `packages/engine/src/command-binding.ts` (`resolveCommandBinding`, `bindingSources`, `diffBindingSources`).
  Each input is `{ source, digest }`; a missing input has the fixed digest `ABSENT_DIGEST`, so adding a `pretest`, a
  `.npmrc` key or a workspace script changes the binding, while edits to anything that is not an input do not.
- `TrustState.reason` gains `binding_missing` and `binding_changed`; `TrustState.binding` lists the changed, added and
  removed locators when the record carried `binding_sources`. In enforced mode `binding_sources` is unsigned
  explanatory metadata; only the signed `binding_digest` decides.
- Gates evaluate the binding on the tree where the commands run (`bindingRoot`, the snapshot for isolated runs) and
  the trust record of the real root. A candidate that edits a bound script therefore blocks until a person renews.
- Reads: each file once per call, at most 1 MiB, path resolved with `realpath` and required to stay inside the root;
  content that is invalid, binary or too large to parse yields `partial` coverage and a digest of its bytes; an I/O
  error makes the binding `unverifiable` (see the review amendments).
- `foker trust --revoke` removes only the record of the current root. `trust.json.lock` serializes `put` and
  `revoke` (15 s wait, fail closed; see the review amendments).
- Not covered, by design: transitive packages, lockfile content, PATH binaries, environment values, files read by
  tests, network, user-level or global package manager config.

## Review amendments

- **Unparsable files stay bound to their bytes.** A binary file, or one above the 1 MiB parse limit, is hashed
  whole (streamed, up to 64 MiB): editing it changes the binding even if it stays unparsable. Above 64 MiB it is
  `unverifiable`.
- **I/O errors are unverifiable.** Only `ENOENT`/`ENOTDIR` mean "absent" (fixed digest). Any other read, stat or
  directory-listing error (`EACCES`, `EIO`, `EISDIR`, ...) marks the check and the binding `unverifiable`
  (`CheckBinding.unverifiable`, `CommandBinding.unverifiable` listing `locator (code)`). Trust checks deny with
  `binding_unverifiable` whatever the digest says; a grant (`foker trust`, `approveLegacyTrust`, `trustChallenge`,
  `grantTrust`) is refused until permissions are fixed. Readable but invalid or oversized content keeps a
  deterministic digest of its bytes and `partial` coverage: the content is real and unchanged.
- **Target directory first.** `--prefix`, `--dir`, `-C`, `--cwd` and `check.cwd` select the directory whose
  `package.json`, pre/post settings and manager config are read. Config files of that directory and every ancestor up
  to the repository root are inputs (`.npmrc`, `.yarnrc.yml`/`.yarnrc`, `bunfig.toml`, `.pnpmfile.cjs`); pnpm hooks
  count as enabled if any file in the chain enables them (conservative: extra inputs never weaken the binding).
- **Resolution inputs.** `package.json#overrides`, `#resolutions`, `#pnpm`, `#config` are bound (absent is a fixed
  digest) for script and package-bin checks.
- **Locks.** `trust.json.lock` holds `{pid, hostname, token, created}` and is created whole and atomically (temp file
  plus `link`). Only its owner (matching token) releases it. Someone else removes it only when the owner is provably
  gone (same host, no such process): age never makes a lock stale, so a live but paused owner is never displaced.
  Removal is claimed first with an exclusive `<lock>.<token>.claim`, so exactly one process may delete a given dead
  token, and it deletes it only while the path still holds that token (the dead owner cannot release it); a claim
  whose holder died is recovered the same way. A lock from another host, or one whose owner cannot be checked, is
  never removed: the writer fails closed naming the path to delete by hand. The writer also checks it still holds
  the lock before replacing `trust.json`. Residual: PID reuse makes a dead owner look alive (fails closed, never
  open); a shared configuration directory across hosts needs a manual removal after a crash.
- Manager and launcher names are matched case-insensitively without `.cmd/.exe/.ps1/.bat` (`NPM.cmd`, `Pnpm.EXE`).
- Not covered, in addition: user-level and global package manager configuration outside the repository, and the
  versions that a lockfile or registry resolve for executed packages.
