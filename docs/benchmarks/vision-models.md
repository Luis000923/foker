# Vision Engine with real models: method and budget

> **NOT RUN.** No model has been called and nothing has been spent. This page fixes the method, the limits and
> the criterion before the first run, so that the result cannot choose them.

[ADR-060](../adr/ADR-060-vision-engine.md) and the [estimated benchmark](../vision.md#benchmark) count tokens with a
published formula. Two things are still unknown (issue #25): what a provider bills, and whether a model that reads
the record answers as well as one that sees the picture.

## Design

- **Pictures:** 12 synthetic screens, built from a fixed seed, in four sizes from 390×844 to 1920×1080. Nothing
  private is sent.
- **Questions:** 6 per picture with a known answer: colour name, colour value, count, side, larger element, and
  whether there is a circle. The record is likely to miss the last one: it measures what is lost.
- **Arms:** each question is asked with the picture and, separately, with the text of `foker vision show`.
- **Ways of working**, computed from those two arms: picture every time; record only; and record first, with the
  picture when the model answers `UNKNOWN` (both calls are charged). The last one is what Foker recommends.
- **Models:** Claude Opus 5.6, Claude Sonnet 5.6 and Claude Haiku 5.5, effort `low`, two repetitions.
- **Grading:** by program, exact match (16 of 255 per channel for colour values). No model grades another.
- **Criterion, fixed in advance:** "record first" is *not worse* if the 95 % interval of the accuracy difference
  excludes a loss of more than 5 points. The interval resamples pictures, not answers. An unfinished run, or one with
  fewer than 10 pictures, gives no verdict.

## Budget (ESTIMATED)

List prices read on 2026-12-23 from the [pricing page](https://platform.claude.com/docs/en/about-claude/pricing).

| Model | Calls | Expected | Worst case |
|---|---:|---:|---:|
| Claude Opus 5.6 | 288 | 2.12 USD | 7.17 USD |
| Claude Sonnet 5.6 | 288 | 1.06 USD | 3.59 USD |
| Claude Haiku 5.5 | 288 | 0.05 USD | 0.18 USD |
| **Total** | **864** | **3.23 USD** | **10.94 USD** |

Expected: 200 output tokens per answer. Worst case: every answer uses the 1024 tokens allowed.

## Running it

It needs a person who decides to spend. Without `--run` the script only prints the plan.

```sh
pnpm build
node scripts/bench-vision-models.ts                       # plan and budget, no calls
node scripts/bench-vision-models.ts --run --max-usd 11 --log run.jsonl --out result.json
```

- `FOKER_BENCH_API_KEY` holds the key. `ANTHROPIC_API_KEY` is ignored on purpose. Use a key of a workspace with a
  spending limit of its own.
- A call starts only if its worst case fits below `--max-usd`. A call without an answer counts as fully spent,
  also when the run continues later.
- `--log` keeps every paid answer. The same command continues from it.
- `--base-url http://127.0.0.1:PORT` runs against a local server. The report then says `SIMULATED`, no key is
  sent, and a log cannot mix both kinds.
- For a first look: `--models claude-haiku-5-5 --max-usd 0.2`.

## Limits

- Flat synthetic screens are the easy case. A good result does not carry over to photographs, dense designs or
  text that needs OCR.
- Each question is a separate request, as in work across tasks and sessions. **Inside one conversation the picture
  is usually cached**, and a cached token of these models costs 5 % to 10 % of the input price: the saving there is much smaller.
- Only Anthropic models. Other providers count image tokens in another way.
- Requests go over HTTP without the provider's SDK, so the repository does not gain a dependency for a benchmark.
