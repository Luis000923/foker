# ADR-052 · AGPL-3.0-or-later, generated-output permission and English-First

- Status: Accepted
- Date: 2026-12-19

## Context

Foker was released under Apache-2.0 up to 0.1.5. The owner wants the framework and its derivatives to stay
free (including hosted modifications) while products built with Foker stay free to license commercially.
Agent and skill instructions were mostly Spanish, which mixed the language of the code with the language of
the person using the tool.

Rights audit (git history at `origin/main` 2fd6b07): every human commit is the owner's (direct or GitHub
merges with the owner's noreply address); the remaining commits and co-author trailers are AI tools. No
external human contributor needs to consent. One file is third-party derived code:
`packages/engine/src/compressor/toolschema.ts` (Apache-2.0, Julius Brussee). The other upstream projects in
NOTICE inspired ideas only; no code is redistributed.

Collaborators listed in COLLABORATORS.md (Andrea Nicole Landaverde Amaya, Bendji William) have no commits or
co-author trailers in `origin/main` at 2fd6b07; their contributions are in the unmerged PR #30, submitted while
the repository was Apache-2.0.

**Relicensing vs. licensing a derivative work.** Relicensing a contribution means replacing the license its
author granted; only the author can do that. Licensing the combined work is different: Apache-2.0 section 4
lets anyone reproduce and distribute derivative works under their own terms provided recipients receive the
Apache-2.0 license, modified files carry change notices, and copyright, patent, trademark, attribution and
NOTICE content are retained. Apache-2.0 is compatible with GPLv3-family licenses, so Foker as a whole can be
distributed under AGPL-3.0-or-later while those contributions remain available under Apache-2.0 from their
authors. Consequence: merging PR #30 does **not** require the collaborators' consent, before or after this
change, as long as their copyright and attribution are preserved and the Apache-2.0 grant on their original
contributions is not claimed away. Explicit consent is only needed to offer those contributions *solely* under
AGPL. Contributions made after this change follow CONTRIBUTING's inbound=outbound clause.

The 37 `skills/*/SKILL.md` files declare `license: MIT` in their frontmatter. **Owner decision (final):** they
stay MIT. MIT is compatible with AGPL distribution and with LICENSE-EXCEPTION.md; the frontmatter is the license
statement for each skill.

## Decision

1. **License.** `AGPL-3.0-or-later` for Foker's own code. `LICENSE` holds the official GNU text verbatim
   (SHA-256 `0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0`, checked word by word against
   the choosealicense.com and SPDX copies). The choice of "or later" is stated in NOTICE and metadata, never in
   the license body. Not retroactive: 0.1.5 and earlier keep Apache-2.0.
2. **Third-party code keeps its license.** `toolschema.ts` carries `SPDX-License-Identifier: Apache-2.0`
   and stays Apache-2.0 inside the AGPL work (Apache-2.0 is compatible with GPLv3-family licenses); its
   attribution and `LICENSES/Apache-2.0.txt` remain.
3. **Generated output.** `LICENSE-EXCEPTION.md` is an additional permission under AGPL section 7 for the
   copies Foker writes into user projects (templates, skills, roles, managed instruction blocks, generated
   configuration and documents). It excludes Foker's own code, copies inside Foker or its forks, and
   third-party material. NOTICE explains intent and is not itself an exception.
4. **Network services.** NOTICE explains section 13: it binds modified versions of Foker offered over a
   network, not independent applications built with Foker.
5. **Trademark.** Forks may not present themselves as official Foker or claim endorsement (section 7(e)); no
   restriction on the rights the AGPL grants over the code.
6. **Packaging.** `scripts/native-pack.mjs` exports `copyLegal()`: `LICENSE`, `NOTICE` and
   `LICENSE-EXCEPTION.md` go into every staged package (`pack-local`, release and native packages).
   `deny.toml` is unchanged: own crates are ignored (`private.ignore`) and AGPL is not added to the allow list
   for dependencies.
7. **English-First.** New code, tests, commits, technical docs, agent instructions and skills in technical
   English (CONTRIBUTING.md). Legacy identifiers are not mass-translated; public APIs, persisted structures,
   error codes and user-facing CLI messages are unchanged in this decision.
8. **Language separation.** `INTERNAL_LANGUAGE = English`; `RESPONSE_LANGUAGE` = user's preference. The
   managed `AGENTS.md` block tells agents in user projects to reply in the project's configured language or,
   if none, the user's language, and that app content language is independent of code language.

9. **Final owner decisions (2026-12-19).** Core: AGPL-3.0-or-later. Skills: MIT (37, unchanged). Applicable
   Apache-2.0 attributions preserved (`toolschema.ts`, NOTICE, `LICENSES/Apache-2.0.txt`). English-First Code
   Policy kept. Autofoker `BACKLOG.md` output stays in its current language (user-facing content).

## Alternatives

- *Keep Apache-2.0*: permits closed hosted forks of the framework. Rejected.
- *GPL-3.0*: does not cover network use of modified versions. Rejected.
- *AGPL without an output permission*: would leave copied templates and skills ambiguous for proprietary
  products. Rejected.
- *Relicense templates to MIT now*: possible (owner holds the rights) but left for a separate decision;
  recorded as future work.

## Consequences

- (+) Hosted modifications of Foker must share their source; user products remain freely licensable.
- (−) Some organizations avoid AGPL dependencies; the output permission and NOTICE reduce, but do not
  remove, that friction.
- (−) Copyrightability of AI-generated portions is uncertain in some jurisdictions; it does not change who
  may relicense (no other human holder exists) but limits what any license can protect.
- (−) Not legal advice: a lawyer should review LICENSE-EXCEPTION.md before the first AGPL release.
