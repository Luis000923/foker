# Performance Engine

`foker optimize` analyses the product of a project (not Foker itself) and gives a deterministic verdict.
Design: [ADR-059](adr/ADR-059-performance-engine.md).

```bash
foker optimize                      # static analysis and thresholds; exit 1 when they fail
foker optimize --area seo,database  # only some areas
foker optimize --baseline           # store .foker/performance/baseline.json
foker optimize --compare            # before/after table (also the default once a baseline exists)
foker optimize --measure            # also run performance.measures (needs "foker trust")
foker optimize --dry-run            # unified diff of what --fix would change; writes nothing
foker optimize --fix                # applies the safe fixes on a clean work tree
foker optimize --fix --only PERF-SEO-005 --only PERF-SEO-007   # only these, "review" ones included
foker optimize --restore [id]       # puts the original bytes back (--dry-run previews)
foker optimize --tasks              # findings grouped by area as Autofoker tasks
foker autofoker --optimize          # existing project: analysis, baseline and tasks
```

The default run is diagnosis only. For each rule it shows what was found, why it matters, how to solve it and
whether `--fix` can do it. Sentences follow the developer language (`foker language`, Spanish by default);
rule ids, threshold reasons and metric names in `--json` never change. `consequence` and `fix_class` are
additive fields of `foker.performance/1`.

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
  lang: en                # language of the pages; --fix uses it to add <html lang>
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

## Fixes

| Rule | Change | Class | Refused when |
|---|---|---|---|
| `PERF-SEO-003` | `lang` on `<html>` | safe | `performance.lang` is not set |
| `PERF-FE-010` | `rel="noopener"` on `target="_blank"` links without any `rel` | safe | the link already has a `rel` |
| `PERF-SEO-007` | `<meta charset="utf-8">` first in `<head>` | review | no single `<head>` |
| `PERF-SEO-005` | viewport meta | review | no single `<head>` |
| `PERF-INF-003` | new `.dockerignore` next to a root `Dockerfile` | review | the file exists, or the Dockerfile copies `.git`, `node_modules` or `.env` by name; `node_modules` is excluded only when a `RUN` installs the project |
| `PERF-DEP-001` | the dependency is removed from `package.json` | review | see below |

`safe` means the change cannot alter behaviour and that can be seen in the file. `review` changes are
deterministic but a person must look at them: a charset changes how the browser decodes the page and its
subresources, a viewport changes the mobile layout, `.dockerignore` changes the build context and removing a
dependency changes what is installed. `--fix` runs only `safe` ones; `review` ones run only when named with
`--only`, which also limits the run to the named rules.

Markup fixes apply to static `.html`/`.htm` pages only (no template syntax). Every edited file must be
tracked by Git and unmodified, exact UTF-8 (a BOM and CRLF are kept), not protected
(`policy.protected_paths`), not secret (`policy.secret_globs`, and nothing found by the secret scanner), not a
symlink and not test, vendored, documentation, generated or minified content. Writing needs a clean work tree.
Anything refused is listed with its reason.

### Removing a dependency

`package.json` keeps its formatting and key order. The search covers every file of the whole Git repository
(tracked, or untracked and not ignored), text or not: build output, `vendor/`, sibling packages and excluded
files included; lockfiles are skipped. Git-ignored files outside `node_modules` and build or cache folders are
searched too (up to 2000; secret files are never opened) and a mention refuses, naming the file. It is refused when any of this is true: a file could not be read (more
than 8 MiB, 256 MiB or 20000 files in all, UTF-32, a link); any file mentions the package; a source file loads
a module by a computed name; compilers or bundlers inject it (`@babel/runtime`, `@swc/helpers`,
`regenerator-runtime`, `core-js`, `tslib`, `react`, `vue`, `svelte` and the like); any installed package,
direct or not, declares it as a peer, or the peers cannot be read; the package or another dependency of the
manifest is not installed; it installs a command; its name is that of a plugin or preset; it is also declared
as peer, optional, bundled or override; the manifest is the root of a workspace with other packages.

It is `review` because it cannot see ignored build output and secret files, other repositories, tools outside the project,
runtime configuration (environment variables such as `NODE_OPTIONS` set outside the repository) or names built
at run time in other languages. No package manager is run: the report names the install command that updates
the lockfile.

### Undo

Before anything is written, `.foker/performance/fixes/<id>/` gets the original bytes of each file and a
manifest with modes and hashes before and after. `--restore` puts back the latest application (or `id`) only
when every file still holds exactly what `--fix` wrote; otherwise it names the conflicts, changes nothing and
exits 1. An interrupted `--fix` or `--restore` is completed by running `--restore`. A manifest or backup that
is tracked by Git is ignored, and `--restore` never writes under `node_modules`, `vendor/` or `.git`, nor a
file that is not tracked (except the `.dockerignore` it created). File modes are left as they are. The fixes
folder has its own `.gitignore`, because backups hold project content.

After applying, the report shows the findings before and after and names what to run (`foker validate` when the
project has checks). Foker does not run it for you. `--dry-run` writes nothing, also with `--baseline` or
`--tasks`.

Never written automatically: image dimensions (a stylesheet may size the image), `loading="lazy"` (static
markup does not say what is below the fold, and lazy loading the main image makes it slower), `<title>`,
descriptions, canonical URLs, `alt` and labels (they are content; `package.json` is not a source for them),
`defer`/`async` (changes execution order), CSS including `font-display`, SQL, Dockerfile stages, image
recompression (lossy) and source files that nothing imports.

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

"Partial" means that part of the sentence of the issue is not done.

| Request | State | How | Evidence | Limit |
|---|---|---|---|---|
| Runs automatically in the final phase of `--full` | implemented | plan item `O01` before delivery | `packages/autofoker/test/performance.test.ts` | it blocks only on new errors and configured thresholds; it applies no fix |
| Usable on its own on existing projects (`--optimize`) | implemented | `foker autofoker --optimize`, `foker optimize` | `packages/cli/test/optimize.test.ts` | creates tasks; applies no fix |
| Frontend: images, fonts, JavaScript, CSS, rendering, load times | partial | findings `PERF-FE-*`, bundle and image sizes; fixes only `noopener` | `bench/performance` | no image, font, CSS or JavaScript is transformed; load times need a measure |
| Backend: algorithms, endpoints, concurrency, cache, response times | partial | heuristics `PERF-BE-*` turned into tasks | `packages/engine/test/performance.test.ts` | no algorithm analysis, no automatic change; response times need a measure |
| Database: queries, indexes, connections | partial | findings `PERF-DB-*` turned into tasks | same | no SQL is edited and no query plan is read |
| Infrastructure: CPU, RAM, storage, Docker image size | partial | findings `PERF-INF-*`; `.dockerignore` fix | `performance-fixes.test.ts` | CPU, RAM and image size are not measured unless a measure does it |
| Dependencies: detection and safe removal of unused libraries, dead code and redundancy | partial | `PERF-DEP-*`; reviewed removal of unused dependencies | `performance-fixes.test.ts` | dead code and redundant libraries are reported, not removed |
| SEO and accessibility: audit and automatic correction | partial | audit plus `lang`, charset, viewport, `noopener` | `performance-fixes.test.ts`, `bench/performance` | what needs content (title, description, `alt`, labels) is left to a task |
| Performance tests: Lighthouse, Core Web Vitals, load tests, benchmarks | partial | `performance.measures` with `lighthouse`, `json` and `regex-number` parsers | parser and trust tests in `performance.test.ts` | the project installs and configures the tools; no real Lighthouse or load test runs in this repository |
| Configurable quality thresholds that must pass before finishing | implemented | `performance.thresholds`, `O01` | `performance.test.ts` of engine and autofoker | a person can cancel `O01` |
| Report with before and after metrics | implemented | baseline, `--compare`, table after `--fix` | `bench/performance/report.txt` | only what was analysed or measured |
| Regression prevention: functionality, security, maintainability | partial | comparison flags regressions, `O01` blocks new errors, tasks require `foker validate`, fixes are reversible | `optimize.test.ts`, `performance-fixes.test.ts` | `--fix` does not run the project's checks: it names the command |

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
