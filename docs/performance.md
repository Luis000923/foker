# Performance Engine

`foker optimize` analyses the product of a project (not Foker itself) and gives a deterministic verdict.
Design: [ADR-059](adr/ADR-059-performance-engine.md).

```bash
foker optimize                      # static analysis and thresholds; exit 1 when they fail
foker optimize --area seo,database  # only some areas
foker optimize --baseline           # store .foker/performance/baseline.json
foker optimize --compare            # before/after table (also the default once a baseline exists)
foker optimize --measure            # also run performance.measures (needs "foker trust")
foker optimize --fix [--dry-run]    # safe deterministic fixes on a clean work tree
foker optimize --tasks              # findings grouped by area as Autofoker tasks
foker autofoker --optimize          # existing project: analysis, baseline and tasks
```

Areas: `frontend`, `backend`, `database`, `infrastructure`, `dependencies`, `seo`, `accessibility`.

## What is static and what is measured

| Source | Gives | Nature |
|---|---|---|
| Static analysis | findings `PERF-<AREA>-NNN`, image bytes, raw and gzip size of the existing build output | heuristics with a `confidence`; no project code runs |
| `performance.measures` | Lighthouse scores, LCP, CLS, INP/TBT, FCP, your benchmark numbers | the real tool, run by you |

The static analysis never claims a load time or a score. A finding of low confidence is a lead, not a proof.

## Configuration

```yaml
version: 1
performance:
  lang: en                # only used by --fix to add <html lang>
  exclude: [examples/**]
  thresholds:
    max_errors: 0         # default: only error findings fail
    max_warnings: 20
    max_bundle_gzip_kb: 300
    max_image_kb: 500
    min_scores: { performance: 90, accessibility: 95, seo: 90, best_practices: 90 }
    max_lcp_ms: 2500
    max_cls: 0.1
    max_tbt_ms: 200
    metrics:
      load.rps: { min: 100 }
  measures:
    lighthouse:
      run: [npx, lighthouse, "http://localhost:3000", --output=json, --output-path=stdout, --quiet]
      parser: lighthouse
    load:
      run: [node, scripts/load.mjs]
      parser: regex-number      # or json (metric: dot.path)
      metrics: { rps: "rps: ([0-9.]+)" }
```

A configured threshold without its measurement fails as `unmeasured`.

### Trust

A measure is a command of the project. It is bound to the workspace trust exactly like a validation check
([ADR-056](adr/ADR-056-trust-bound-to-effective-commands.md)): adding or changing it, or the script it runs,
requires `foker trust` again. Without trust its status is `untrusted`; with a missing tool it is
`unavailable`; a failing command is `failed`; unreadable output or a stale report file is `invalid`. None of
them counts as a pass. Projects without `performance.measures` keep the same command hash.

## Safe fixes

`--fix` only creates a missing `.dockerignore`, adds `font-display: swap` in `.css` files, adds `width` and
`height` to `<img>` in static HTML from the image header (never when the element has `style`, `class`,
`sizes` or `srcset`, nor when a stylesheet sizes images) and adds `<html lang>` when `performance.lang` is
set. It needs a clean Git work tree, writes atomically and records the changes in
`.foker/performance/fixes.json`. Dependencies and code are never removed or rewritten: they become tasks.

## Autofoker

A planned run has the item `O01` before delivery. When its task is submitted, `reconcile` evaluates the
thresholds (running the trusted measures). While they fail the item is not done: the findings are queued as
tasks that `O01` waits for, or it stays blocked when a task cannot help (a missing measurement). Runs planned
before this phase finish as before.

## Limits

- At most 5000 files, 1 MiB per source file, 64 MiB read in total, 500 bundle files of 8 MiB, 1000 findings.
  Every cut is listed in `truncated`.
- Links are not followed; secret files (`policy.secret_globs`), `.gitignore` entries and `map.exclude` are
  skipped. Bundle size is measured on the build directories `dist`, `build`, `out`, `.next/static` and
  `public/build`.
- Scanning of JSX, TSX, Vue, Svelte and Astro is textual: dynamic attributes are accepted, not evaluated.
- Contrast is checked by the design gate (`foker autofoker approve-design`), not here.

A reproducible before/after example lives in [`bench/performance`](../bench/performance/README.md).
