# ADR-064 · Map and context for projects in any language

- **Status**: Proposed.
- **Extends**: ADR-020, ADR-047 (Rust extractor), ADR-061 and ADR-062. Their status does not change.

## Context

The map knew TypeScript, JavaScript and Rust. In a PHP site it answered "1 file, correct" and the context pack was empty,
with no warning. A tool that adapts to the project of the user cannot start by not seeing it.

Legacy projects also break assumptions that hold in npm: there may be no manifest, the relation between files is a path
built at run time, one file mixes PHP, HTML, SQL and JavaScript, and the encoding is often Windows-1252.

## Decision

1. **Three depths of extraction.** Each language declares the one it has; the map never pretends to more.

   | Depth | Languages | What it gives |
   |---|---|---|
   | Grammar | TypeScript, JavaScript, Rust, PHP, Python; scripts of HTML, Vue, Svelte and Astro | Symbols, signatures, documentation, imports |
   | Outline | Java, Kotlin, C#, Go, Ruby, Dart, Swift, C, C++, shell, PowerShell, SQL | Declarations found by pattern outside comments and strings |
   | References or text | HTML, templates, CSS, server configuration; any other text file | Links to other files, or only its words |

2. **References by name are heuristic.** An `include` with a literal path is a resolved edge. A path with a variable, a
   class found by name, a view, a route string or a call to a function of another file is an edge with confidence
   `heuristic`, and may have several targets. An ambiguous name gives no edge.
3. **Pages, styles, SQL and unknown text are part of the application** except in a repository that is mainly npm or
   Cargo, where nothing changes. The other languages have to be a tenth of the code, or `map.include` has to ask for them.
4. **Bundled dependencies are left out** when a file that only they have proves it (`vendor/autoload.php`,
   `wp-includes/version.php`, `pyvenv.cfg`…), with a `FKR-MAP-103` diagnostic. Copies such as `jquery-3.6.0.js` too.
5. **A file that its symbols do not describe is shown by its matching lines**, with what is left out counted.
6. **Literal credentials and the rows of SQL dumps** are replaced in the map and in the context. This is a heuristic over
   names and known calls. It does not prove that a text has no credentials, and it does not apply to TypeScript,
   JavaScript and Rust.
7. An anchor that exists and is not in the map says so, instead of "file does not exist".

## Validation

Oracle of ADR-061: the subject of a commit is the query and the files it changed are the gold; up to six files, last 50
commits without merges. The four repositories were cloned after the rules were written and nothing was tuned on them.
"Before" is 0.1.6-beta.1.

| Repository (tasks) | Recall before | Recall now | Tokens now |
|---|---:|---:|---:|
| `fluxbb`, PHP without Composer (40) | 0.000 | 0.645 | 3808 |
| `laravel.io`, Laravel (28) | 0.019 | 0.660 | 2662 |
| `flask`, Python (30) | 0.000 | 0.803 | 3324 |
| `djangoproject.com`, Django (5) | 0.050 | 0.850 | 2175 |
| This repository, TypeScript and Rust (31) | 0.911 | 0.911 | 4025 to 4046 |

Five tasks of Django are too few for a conclusion. File precision is 0.04 to 0.08, like in the other sets.

`pnpm bench:selfdev -- --repo DIR --code 'php|html|css|js'` repeats the measurement on any repository.

## Consequences

- The addon grows from 11.7 to 13.5 MB by the two grammars.
- `EXTRACTOR_VERSION` is 3: maps are rebuilt once. A stored map with Rust files used to be rejected and rebuilt on every
  command; it is now read back.

## Limits

- No types, no type inference and no dynamic dispatch. A class loaded by a string built at run time is not found.
- An outline can miss declarations with unusual formatting, macros or generated code.
- The short tag `<?` is supported; ASP-style tags `<% %>` in PHP are not.
- Template languages other than Blade, Twig, Jinja and Django are read as text.
