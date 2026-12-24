# ADR-063: A trained classifier chooses the skills of a request

Status: Proposed. It changes point 2 of [ADR-058](ADR-058-prompt-engine.md).

## Context

Hand-written rules reached 0.88–0.94 precision on the requests their author had seen and 0.63/0.43 (precision/recall)
on new ones. Three rounds of vocabulary did not close that gap. The goals are 0.85, 0.80 and F1 0.82, locally, in
Spanish and English, with little memory and no paid service.

## Decision

1. The included skills are chosen by one logistic regression per skill over TF-IDF of words, word pairs and pieces of
   three to five letters, plus the first two words. The rules and their vocabulary are deleted.
2. The weights are in `packages/autofoker/model/skills.bin` (45,000 features, 8-bit weights). `scripts/train-prompt-skills.ts` writes
   it from `bench/prompt/train/` in a few seconds, without dependencies. Requests are data, not code.
3. One probability threshold and one share of the best choice, both calibrated by cross-validation on the training
   data. Below them nothing is chosen, and a text without a known word gets nothing. A second level marks weak choices.
4. When a request is split into tasks, each task mixes its own probability with the one of the whole request.
5. One safety rule stays outside the model: creating or changing a charge, a new product that charges, or writing code
   about payments, refunds or billing adds `secure-coding`, and no other skill takes its place. The words of that rule
   are a list: a payment told in other words depends on the model, and a sentence that only mentions an invoice can get
   the skill without need. For refunds and billing it does not cover refactors, schemas, tests or documents. The questions about payments and destruction do not depend on the model.
6. Training, calibration and final evaluation use different requests. A set is used once for a final measurement and
   then published.

## Evidence

Final measurement: 0.835 precision, 0.875 recall, F1 0.855, against 0.600, 0.493 and 0.541 for the rules on the same
160 requests. With the payments rule widened after review, 0.831, 0.875 and 0.852. Alternatives, intervals and limits: [measurements](../benchmarks/prompt-engine.md).

## Consequences

- A wrong choice is corrected by adding labelled requests and training again, not by writing a rule. New or renamed
  included skills need examples: a test fails when the model and the skills differ.
- The package grows by 1 MB. Embeddings would add 0.03 of F1 for 241 MB and 736 MB of memory; not worth it now.
- Some reviewed phrases that the rules solved are wrong now. They stay in the tests as known limits.
- Precision is 0.015 to 0.02 under its goal. Labels and requests come from AI agents: real use has to confirm them.
- Project skills keep their own matching by name and description.
