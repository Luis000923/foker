# ADR-069 · Earlier changes as evidence in the Context Engine

- **Status**: Proposed.
- **Extends**: ADR-061 (lexical evidence), ADR-062 (detail), ADR-064 (projects in any language).

## Context

In 14 development repositories, 592 files that a change touched were not in the pack. Read one by one: 330 are sources,
170 tests, 48 configuration, and 44 are the test of a chosen file or the reverse. Most of them share no word with the
request and no import with the files that do: the template of a page, a file that carries a version, the
configuration behind a feature. Two sources of the repository know those relations and were not used: its history and
its build manifests.

## Decision

1. The engine reads the subject and the files of the last 500 changes without merges, only with `git log`, in the
   folder of the project. Without Git, or after two seconds, there is no history and the request goes on.
2. A change is compared with the request by the words that they share, weighted by how rare each one is. It votes for
   its files: the square of the likeness over the square root of the number of files. The best 20 files with at least
   0.03 add up to `history_blend` (1.2) times the best PageRank score. They get the reason `HISTORY`.
3. Changes of more than 20 files (a sweep) and histories of fewer than 12 changes do not count. A file that is no longer
   in the map gets nothing.
4. **A subject only moves a score. It never reaches the pack**: anybody who ever committed wrote it.
5. The files that declare the build of a project (`pom.xml`, `go.mod`, `composer.json`, `pyproject.toml`, the project
   files of .NET) enter the map of projects that are not npm or Cargo. Credentials in XML elements are hidden like the
   others. `*.properties` and YAML stay out: nothing in their form tells a credential from another value.
6. `core_fraction` goes from 0.05 to 0.025, which pays for the files that the history adds.

`git log` cannot start a program of the repository here: signatures, external diff, text conversion, file monitor and
fetching of missing objects are off, and a format that verifies signatures is refused.

The parameters are internal, like the ones of ADR-061. There is no rule about a repository, a folder or a name of one.

## Measurement

Oracle of ADR-061: the subject of a commit is the request and the code files that it changed are the gold. The history
ends at the parent of the commit. Parameters were chosen on the development sets. The ten repositories of the last set
were chosen before looking at any result, and measured once.

| Set (tasks with gold) | Version | Recall | Tokens | File precision |
|---|---|---:|---:|---:|
| Development, external (825) | 0.1.6-beta.3 | 0.766 | 2581 | 0.070 |
| | this ADR | 0.785 | 2573 | 0.079 |
| Development, Foker with its history (149) | 0.1.6-beta.3 | 0.871 | 4076 | 0.081 |
| | this ADR | 0.878 | 3647 | 0.098 |
| Validation used before by ADR-064 (432) | 0.1.6-beta.3 | 0.855 | 2927 | — |
| | this ADR | 0.871 | 2790 | 0.095 |
| **Validation, not seen before (486)** | 0.1.6-beta.3 | 0.855 | 2395 | 0.063 |
| | this ADR | **0.883** | **2358** | **0.073** |

Not seen before: commons-csv, FluentValidation, eShopOnWeb, Slim, duplicate-post, requests, healthchecks, viper, rack
and koa. Recall falls in viper (0.909 to 0.876) and koa (0.959 to 0.955), stays in eShopOnWeb (0.431) and
duplicate-post, and rises in the other six.

`pnpm bench:selfdev` extracts each commit without `.git`, so it measures this version without
history: recall 0.871 as before, with 3828 tokens instead of 4024.

## Limits

- The request of the oracle is a commit subject, and the history is made of commit subjects of the same authors. A
  person who writes in other words, or in another language than the commits, gets less from it.
- Four of the eleven repositories behind the figure 0.824 of 0.1.6-beta.3 were used for development here. On those 618
  tasks this version gives 0.831 with 2914 tokens (before, 3062): the goal of 0.85 is reached on the new set and not on that one.
- A repository with few commits, or with subjects like "fix", gains nothing.
- The pack depends on the history: two clones with a different depth may get different files.
- One more `git log` for each request: 25 to 250 ms in the repositories measured.
- eShopOnWeb and Polly stay near 0.4: one request there touches files that share nothing that Foker reads.

## Alternatives

- **Links between files that change together, whatever the request.** They lift the hubs of the repository again.
- **Showing the subject as explanation.** It would put text of third parties in the pack.
- **Linking each type of Java or C# with the file that declares it.** Measured for ADR-064: worse.
