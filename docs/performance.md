# Performance Engine

`foker optimize` analyses the product of a project (not Foker itself) and gives a deterministic verdict.
Design: [ADR-059](adr/ADR-059-performance-engine.md).

```bash
foker optimize                      # static analysis and thresholds; exit 1 when they fail
foker optimize --area seo,database  # only some areas
foker optimize --baseline           # store .foker/performance/baseline.json
foker optimize --compare            # before/after table (also the default once a baseline exists)
foker optimize --measure            # also run performance.measures (needs "foker trust")
foker optimize --fix [--dry-run]    # adds <html lang> on a clean work tree; --dry-run writes nothing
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

A configured threshold is met only by complete data. Otherwise it fails as:

- `unmeasured`: there is no value;
- `partial`: a file it depends on was not read (too large, binary, invalid JSON or YAML), a measure that
  provides the metric did not succeed, or `--area` left other areas out of `max_errors`/`max_warnings`;
- `not_evaluated`: `--area` excluded the area of the threshold.

Findings are counted before the 1000 listed. With `--measure`, any measure that did not measure makes the
exit code nonzero. The implicit `max_errors: 0` does not require complete data: skipped files are listed in
`truncated`.

### Trust

A measure is a command of the project. It is bound to the workspace trust exactly like a validation check
([ADR-056](adr/ADR-056-trust-bound-to-effective-commands.md)): adding or changing it, or the script it runs,
requires `foker trust` again. Without trust its status is `untrusted`; with a missing tool it is
`unavailable`; a failing command is `failed`; unreadable output or a stale report file is `invalid`. None of
them counts as a pass. Projects without `performance.measures` keep the same command hash.

## Safe fixes

`--fix` does one thing: it adds `<html lang>` when it is missing and `performance.lang` is set. It edits only
`.html`/`.htm` files that are tracked by Git and unmodified, not protected (`policy.protected_paths`), not
vendored, generated or minified, and that are exact UTF-8, and re-reads each one before writing. It needs a
clean work tree, writes atomically and records the changes in `.foker/performance/fixes.json`. `--dry-run`
writes nothing, also with `--baseline` or `--tasks`.

Image dimensions are never written, because a stylesheet may size the image: the finding suggests the
`width` and `height` read from the image header. CSS is never edited and no file is created.

## Autofoker

A planned run has the item `O01` before delivery. Planning records the errors that already exist in
`.foker/performance/gate.json` and keeps the hash of that file in the Autofoker state. When the task of `O01`
is submitted, `reconcile` fails it only for:

- errors that were not there when the run was planned, matched by rule and content: a renamed file or an
  edited page does not make old errors new, and fixing one element does not hide another broken one (a file
  that is renamed and edited at once can count its whole-file errors as new, and so does an element that is
  edited without fixing its error);
- thresholds written in `foker.config.yaml` (there is no implicit `max_errors: 0` here).

While it fails, fix tasks are queued and `O01` waits for them, or it stays blocked when a task cannot help.
Files that were not analysed are listed in the result: an error inside them is not seen.

If the record is missing or does not match its hash, the gate stays closed. It cannot be rebuilt: a clone that
has the state without that file needs a person to cancel `O01` in that run. This detects accidents and silent
edits of the record; it does not protect against an agent that can write the whole run state.

Measures run only when a configured threshold needs them. Their results are reused only while the content of
the project, the configuration and the trust state are unchanged; the analysis and the verdict are computed
every time. To leave the gate (a false finding, a tool nobody can run), a person runs
`foker autofoker cancel O01` in a terminal and confirms; an agent session is refused. The confirmation is the
same declarative test as other human confirmations, not proof of identity. A finished run is not reopened.

## What is reported as an error

`error` is used for facts found in `.html`, `.htm`, `.jsx` and `.tsx` markup, for a served or referenced
image above 1 MiB and for a bundle above 500 KiB gzip of a project with pages. Nothing is reported for tests,
fixtures, mocks, benchmarks, documentation, generated, vendored or minified files.

## Coverage of the request (issue #22)

Partial, on purpose:

- dependencies and dead code: detection only; nothing is removed, automatically or as a "safe removal";
- SEO and accessibility: automatic correction is limited to `lang`; the rest are findings and tasks;
- images, fonts, CSS and JavaScript are not transformed or minified;
- CPU, RAM and load behaviour are only known through measures the project provides;
- a real Lighthouse run is not part of this repository's tests.

## Limits

- At most 5000 files, 1 MiB per source file, 64 MiB read in total, 500 bundle files of 8 MiB, 1000 findings
  listed. Every cut is listed in `truncated`.
- Links are not followed; secret files (`policy.secret_globs`), `.gitignore` entries and `map.exclude` are
  skipped. Files ignored only through `.git/info/exclude` are analysed but never edited. Bundle size is
  measured on `dist`, `build`, `out`, `.next/static` and `public/build`.
- Source scanning is textual, not a parser: dynamic attributes are accepted, not evaluated, and `.vue`,
  `.svelte` and `.astro` never produce errors.
- Contrast is checked by the design gate (`foker autofoker approve-design`), not here.

A reproducible before/after example lives in [`bench/performance`](../bench/performance/README.md).
