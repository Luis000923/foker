/**
 * Foker Compact (ADR-077): shortens the output that a program already printed, for the agent that reads it.
 *
 * It runs nothing and decides nothing: text comes in and text goes out. `balanced` only leaves out lines of closed kinds
 * that carry no result (progress, passed tests, repetitions), so every error stays as its tool wrote it. The digest of
 * `foker exec` is for what is still long. Whatever is left out is counted and stays, redacted, in `.foker/logs`.
 * Source code, patches and JSON are never cut.
 */
import { estimateTokens } from '@foker/core';
import { DEFAULT_POLICY, lineRedactor, redact } from '@foker/policy';
import { isSignal, shrinkPayload } from '../compressor/shrink.js';
import { ALL_LOCATIONS, cleanLine, escapeTag, isCodeFrame, OutputDigest, renderDigest } from './digest.js';
import { LOG_LIMITS, type LogLimits, LogWriter, pruneLogs } from './store.js';

export const COMPACT_MODES = ['off', 'balanced', 'aggressive', 'adaptive'] as const;
export type CompactMode = (typeof COMPACT_MODES)[number];
export type CompactKind = 'json' | 'diff' | 'log' | 'text';

/** Above this size (estimated tokens) `adaptive` passes from leaving out noise to the digest. */
export const ADAPTIVE_LIMIT = 4000;
const DIGEST_BUDGET = 1500;
/** What is saved has to be worth more than the mark that says so. */
const MIN_SAVED = 40;
/** `aggressive`: lines kept at each end of a long text in which nothing was recognized. */
const EDGE = 40;

// Closed list, with the exact shape that each tool prints. A line that also reads as a diagnostic is always kept.
const NOISE: [string, RegExp][] = [
  [
    'passed tests',
    /^\s*(?:[✓✔] .*\d ?m?s\)?$|PASS\s+\S+\.\w+(?: \([\d.]+ m?s\))?$|ok \d+\s+-|test \S.* \.\.\. (?:ok|ignored)$|[^\s:]+(?:::[^\s:]+)+ PASSED\b)/,
  ],
  [
    'progress lines',
    /^\s*(?:(?:Compiling|Checking|Downloaded|Fresh) \S+ v\d\S*(?: \(\S+\))?$|Updating (?:crates\.io|git repository) |Progress: resolved \d|npm http fetch \w+ (?:2\d\d|304) |Collecting [\w.[\]-]+(?:[<>=!~]\S*)?(?: \(from [^()]*\))?$|(?:Downloading|Using cached) \S+\.(?:whl|tar\.gz|zip)(?:\.metadata)?(?: \([\d.]+ \w?B\))?$|Requirement already satisfied: |(?:remote: )?(?:Receiving objects|Resolving deltas|Counting objects|Compressing objects|Writing objects|Enumerating objects):\s+\d|##\[(?:group|endgroup|debug)\]|\[\d+\/\d+\] (?:Building|Compiling|Linking|Generating|Fetching|Copying) \S+$)/,
  ],
];
/** Lines of a log are its own. Documents quote some, so a few among many do not make a log. */
const LOG_LINES = 3;
const LOG_SHARE = 0.05;
/** The time that GitHub Actions puts before each line, after the job and the step in `gh run view --log`. */
const STAMP =
  /^(?:\uFEFF)?(?:([^\t]{1,200})\t([^\t]{1,200})\t)?(?:\uFEFF)?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z(?: (.*))?$/;

export interface CompactOptions {
  mode: CompactMode;
  env?: NodeJS.ProcessEnv;
  envAllowlist?: readonly string[];
  limits?: LogLimits;
  /** Lower limit for `adaptive`, for instance when a token budget is running out. */
  adaptiveLimit?: number;
  /** Optional external compressor. Its answer is used only when it is proven to keep what matters. */
  external?: { name: string; run: (text: string) => Promise<string> };
}
export interface CompactResult {
  text: string;
  /** `off` and `none` give the text as it came (`none` is redacted). */
  method: 'off' | 'none' | 'noise' | 'digest' | 'edges' | 'json' | 'external';
  kind: CompactKind;
  mode: CompactMode;
  /** Log with the whole redacted text. Only when something was left out. */
  ref?: string;
  chars: { before: number; after: number };
  bytes: { before: number; after: number };
  /** Estimates of `bytes-lf/3.2@1`. They are not observed tokens, and no money. */
  estimated_tokens: { before: number; after: number };
  omitted: Record<string, number>;
  /** Why the external compressor was not used. */
  external_rejected?: string;
  duration_ms: number;
}

/** What the text is, `text` when in doubt. Anything that looks like a patch is a patch: cutting one would hide a change from a review. */
export function detectKind(lines: readonly string[]): CompactKind {
  const text = lines.join('\n').trim();
  if (/^[[{]/.test(text)) {
    try {
      JSON.parse(text);
      return 'json';
    } catch {
      // Several documents, or not JSON.
    }
  }
  if (lines.some((l) => /^(?:diff --git |@@ -\d|@@@ -\d|Index: |\*\*\* Begin Patch)/.test(l))) return 'diff';
  // A document with a quoted log.
  if (lines.some((l) => /^\s*(?:```|~~~)/.test(l))) return 'text';
  const digest = new OutputDigest('exact', 0);
  let own = 0;
  for (const raw of lines) {
    const line = cleanLine(raw);
    digest.push('stdout', line);
    if (noiseOf(line) || STAMP.test(line)) own++;
  }
  // A diagnostic with the format of a known tool. A generic one is not enough: source code speaks of errors too.
  for (const g of digest.snapshot().groups) if (KNOWN.test(g.code)) own += g.count;
  return own >= LOG_LINES && own >= lines.length * LOG_SHARE ? 'log' : 'text';
}
const KNOWN = /^(?:TS\d|E\d{4}|clippy::|cargo|vitest\/|node-test\/|rust\/|lint\/|assist\/)/;
function noiseOf(line: string): string | undefined {
  return line.length > 1000 ? undefined : NOISE.find(([, re]) => re.test(line))?.[0];
}

interface Filtered {
  lines: string[];
  omitted: Record<string, number>;
}
/** Leaves out noise and repetitions. Every other line stays as it was, in its order. */
function withoutNoise(raw: readonly string[]): Filtered {
  const omitted: Record<string, number> = {};
  const count = (what: string) => {
    omitted[what] = (omitted[what] ?? 0) + 1;
  };
  const stamped = raw.filter((l) => STAMP.test(l)).length * 2 > raw.length;
  const lines: string[] = [];
  let section = '';
  let repeated = 1;
  let last: string | undefined;
  const flush = () => {
    if (last !== undefined) lines.push(repeated > 1 ? `${last} (×${repeated})` : last);
    last = undefined;
    repeated = 1;
  };
  for (const entry of raw) {
    let line = cleanLine(entry);
    const stamp = stamped ? line.match(STAMP) : null;
    if (stamp) {
      line = stamp[3] ?? '';
      count('timestamps');
      const here = stamp[1] ? `[${stamp[1]} · ${stamp[2]}]` : '';
      if (here !== section) {
        flush();
        section = here;
        if (here) lines.push(here);
      }
    }
    if (!line.trim()) {
      count('blank lines');
      continue;
    }
    const noise = isSignal(line) ? undefined : noiseOf(line);
    if (noise) {
      count(noise);
      continue;
    }
    if (line === last) {
      repeated++;
      count('repeated lines');
      continue;
    }
    flush();
    last = line;
  }
  flush();
  return { lines, omitted };
}

/** Where something is, and what was expected of it: without them an error cannot be fixed. */
const DETAIL = /[\w)\]]\.\w{1,8}[:(]\d+|^\s*(?:[-+]\s|(?:expected|actual|received)\b)/i;
/** Lines after a diagnostic that explain it: the start of a stack, a hint. */
const CONTEXT = 3;
function edges(lines: readonly string[]): Filtered | undefined {
  if (lines.length <= EDGE * 3) return undefined;
  const kept: string[] = [];
  let hidden = 0;
  let gap = false;
  let context = 0;
  for (const [i, line] of lines.entries()) {
    const signal = isSignal(line);
    if (signal) context = CONTEXT;
    if (i < EDGE || i >= lines.length - EDGE || signal || context > 0 || DETAIL.test(line)) {
      kept.push(line);
      gap = false;
      if (!signal) context--;
      continue;
    }
    if (!gap) kept.push('…');
    gap = true;
    hidden++;
  }
  return hidden ? { lines: kept, omitted: { 'other lines': hidden } } : undefined;
}

/** Lines that Caveman adds to say what it left out. Foker says it in its own way. */
const EXTERNAL_MARK = /^\s*(?:…|\.\.\. |<<ccr:|\[?ccr:\/\/)/;
/**
 * An answer of another program is data that nobody checked, so it can only choose: every line has to be one of the original,
 * in the same order, and those that matter have to be there. Gives those lines, or the reason to refuse it.
 */
export function acceptExternal(original: readonly string[], answer: string): { lines: string[] } | { reason: string } {
  const lines = answer.split('\n').filter((l) => l.trim() && !EXTERNAL_MARK.test(l));
  if (!lines.length) return { reason: 'empty' };
  let next = 0;
  for (const entry of original) {
    const line = cleanLine(entry);
    if (next < lines.length && lines[next]?.trim() === line.trim()) next++;
    else if (line.trim() && (isSignal(line) || DETAIL.test(line)))
      return { reason: 'a diagnostic is missing or changed' };
  }
  return next === lines.length ? { lines } : { reason: 'it has lines that the output did not have' };
}

const FRAME_LABEL = /^[ \d]*\|.*(?:\^|~|--) *[A-Za-z`'"]/;
/**
 * Groups the diagnostics of known tools and prints every other line once, as it was. Only repetitions, noise and excerpts of
 * source are left out, and they are counted. Nothing if the groups do not fit whole.
 */
function digestOf(
  raw: readonly string[],
  warningsToo: boolean,
): { render: (ref: string) => string; omitted: Record<string, number> } | undefined {
  const digest = new OutputDigest('exact', ALL_LOCATIONS);
  const others = new Map<string, number>();
  let excerpts = 0;
  let grouped = 0;
  let routine = 0;
  // Source is quoted next to its diagnostic. Elsewhere, `1 | 2 files` is a line like any other.
  let near = false;
  for (const entry of raw) {
    digest.push('stdout', entry);
    const line = cleanLine(entry).replace(STAMP, '$3');
    if (!line.trim() || (!isSignal(line) && noiseOf(line))) continue;
    if (digest.told) grouped++;
    else if (digest.routine) routine++;
    // What a compiler writes under the source, after `^^^^`, is a part of the diagnostic.
    else if (near && !FRAME_LABEL.test(line) && (isCodeFrame(line.trim()) || /^\s*\d+ [-+] /.test(line))) excerpts++;
    else {
      others.set(line, (others.get(line) ?? 0) + 1);
      near = false;
      continue;
    }
    near = true;
  }
  const snapshot = digest.snapshot();
  // With warnings only, a digest may hide the answer that was asked for: that is for who chose `aggressive`.
  if (!snapshot.groups.some((g) => warningsToo || g.kind !== 'warning')) return undefined;
  const text = (ref: string, budgetTokens: number) =>
    renderDigest({
      ref,
      check: 'compact',
      status: 'unknown',
      exitCode: null,
      signal: null,
      budgetTokens,
      mode: 'full-locations',
      digest: snapshot,
    });
  const budget = [DIGEST_BUDGET, DIGEST_BUDGET * 4].find((b) => {
    const { groups, locations } = text('LOG-0000', b).omitted;
    return groups === 0 && locations === 0;
  });
  if (!budget) return undefined;
  const rest = [...others].map(([line, n]) => (n > 1 ? `${line} (×${n})` : line));
  const close = '</foker:output>\n';
  return {
    render: (ref) => {
      const whole = text(ref, budget).text;
      return rest.length ? `${whole.slice(0, -close.length)}${escapeTag(rest.join('\n'))}\n${close}` : whole;
    },
    omitted: {
      'lines joined in groups': grouped,
      ...(excerpts ? { 'source excerpts': excerpts } : {}),
      ...(routine ? { 'routine lines of the test runner': routine } : {}),
    },
  };
}

export async function compactText(root: string, input: string, options: CompactOptions): Promise<CompactResult> {
  const started = performance.now();
  const finish = (
    text: string,
    rest: Pick<CompactResult, 'method' | 'kind'> &
      Partial<Pick<CompactResult, 'ref' | 'omitted' | 'external_rejected'>>,
  ): CompactResult => ({
    omitted: {},
    ...rest,
    text,
    mode: options.mode,
    chars: { before: input.length, after: text.length },
    bytes: { before: Buffer.byteLength(input), after: Buffer.byteLength(text) },
    estimated_tokens: { before: estimateTokens(input), after: estimateTokens(text) },
    duration_ms: Math.round((performance.now() - started) * 100) / 100,
  });
  if (options.mode === 'off') return finish(input, { method: 'off', kind: 'text' });

  const env = options.env ?? process.env;
  const allowlist = options.envAllowlist ?? DEFAULT_POLICY.env_allowlist;
  const clean = lineRedactor((line) => redact(line, env, allowlist));
  // Redaction first: nothing below, on disk or in another program, ever sees the text as it came.
  const raw = input.split('\n').map(clean);
  const safe = raw.join('\n');
  const before = estimateTokens(safe);
  const kind = detectKind(raw);
  const none = (why?: string) => finish(safe, { method: 'none', kind, ...(why ? { external_rejected: why } : {}) });
  // A patch, a source file or anything not recognized: the reader asked for it, and a cut would change it.
  if (kind === 'diff' || kind === 'text') return none();
  if (kind === 'json') {
    const small = shrinkPayload(safe.trim(), { format: 'json' }).text;
    return before - estimateTokens(small) >= MIN_SAVED ? finish(`${small}\n`, { method: 'json', kind }) : none();
  }

  let method: CompactResult['method'] = 'noise';
  let { lines, omitted } = withoutNoise(raw);
  let digested: ((ref: string) => string) | undefined;
  const limit = options.mode === 'aggressive' ? 0 : (options.adaptiveLimit ?? ADAPTIVE_LIMIT);
  if (options.mode !== 'balanced' && estimateTokens(lines.join('\n')) > limit) {
    const grouped = digestOf(raw, options.mode === 'aggressive');
    if (grouped && estimateTokens(grouped.render('LOG-0000')) < estimateTokens(lines.join('\n'))) {
      method = 'digest';
      omitted = { ...omitted, ...grouped.omitted };
      digested = grouped.render;
    } else if (options.mode === 'aggressive') {
      const cut = edges(lines);
      if (cut) {
        method = 'edges';
        lines = cut.lines;
        omitted = { ...omitted, ...cut.omitted };
      }
    }
  }

  const body = (ref: string) => {
    const what = Object.entries(omitted).map(([name, n]) => `${n} ${name}`);
    if (digested) return `${digested(ref)}Left out: ${what.join(', ')}. All of it: foker log ${ref}\n`;
    return `<foker:output ref="${ref}" trust="tool-output">\n${escapeTag(lines.join('\n'))}\n</foker:output>\nLeft out: ${what.join(', ')}. All of it: foker log ${ref}\n`;
  };
  let rejected: string | undefined;
  if (options.external) {
    const own = { method, lines, omitted, digested, tokens: estimateTokens(body('LOG-0000')) };
    try {
      const answer = acceptExternal(raw, await options.external.run(safe));
      if ('reason' in answer) rejected = answer.reason;
      else {
        method = 'external';
        digested = undefined;
        lines = answer.lines;
        omitted = { [`lines by ${options.external.name}`]: Math.max(0, raw.length - lines.length) };
        if (estimateTokens(body('LOG-0000')) >= own.tokens) {
          ({ method, lines, omitted, digested } = own);
          rejected = 'not shorter';
        }
      }
    } catch (error) {
      rejected = (error as Error).message.slice(0, 200);
    }
  }
  if (before - estimateTokens(body('LOG-0000')) < MIN_SAVED) return none(rejected);

  // Without a log to go back to, nothing is left out.
  let ref: string;
  try {
    const writer = await LogWriter.create(root, options.limits ?? LOG_LIMITS);
    ref = writer.id;
    for (const line of raw.at(-1) === '' ? raw.slice(0, -1) : raw) await writer.line('stdout', line);
    await writer.close({
      schema: 'foker.exec-log/v1',
      id: ref,
      check: 'compact',
      operation: 'compact',
      argv: null,
      cwd: '.',
      started_at: new Date().toISOString(),
      status: 'unknown',
      exit_code: null,
      signal: null,
      duration_ms: 0,
      lines: raw.length,
      original_tokens: before,
      bytes: Buffer.byteLength(safe),
      summary_tokens: estimateTokens(body(ref)),
      estimator: 'bytes-lf/3.2@1',
      digest_version: 1,
    });
    if (writer.truncatedBytes > 0) return none('the log does not hold the whole output');
    await pruneLogs(root, ref, options.limits ?? LOG_LIMITS);
  } catch (error) {
    return none(`no log: ${(error as Error).message}`.slice(0, 200));
  }
  return finish(body(ref), {
    method,
    kind,
    ref,
    omitted,
    ...(rejected ? { external_rejected: rejected } : {}),
  });
}
