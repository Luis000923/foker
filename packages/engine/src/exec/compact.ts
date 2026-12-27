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
import { ALL_LOCATIONS, cleanLine, escapeTag, OutputDigest, renderDigest } from './digest.js';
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

// Closed list. Each expression is anchored; a line that also reads as a diagnostic is always kept. A check mark needs its
// time, because a list in a document has check marks too.
const NOISE: [string, RegExp][] = [
  [
    'passed tests',
    /^\s*(?:[✓✔] .*\d ?m?s\)?$|PASS\s+\S+\.\w+|ok \d+\s+-|test \S.* \.\.\. (?:ok|ignored)$|\S+::\S+ PASSED\b)/,
  ],
  [
    'progress lines',
    /^\s*(?:(?:Compiling|Checking|Downloaded|Fresh) \S+ v\d|Updating (?:crates\.io|git repository) |Progress: resolved |npm http |(?:Collecting|Downloading|Using cached) \S+|Requirement already satisfied|remote: (?:Counting|Compressing|Enumerating) objects|(?:Receiving objects|Resolving deltas|Counting objects|Compressing objects|Writing objects|Enumerating objects):|##\[(?:group|endgroup|debug)\]|\[\d+\/\d+\] (?:Building|Compiling|Linking|Generating|Resolving|Fetching|Copying) )/,
  ],
];
/** Fewer noisy lines than this do not make a log: any document can quote one. */
const NOISY = 3;
/** `gh run view --log`: job, step, time and text. Actions prints the time in the logs that are downloaded too. */
const STAMP =
  /^(?:\uFEFF)?(?:([^\t]{1,200})\t([^\t]{1,200})\t)?(?:\uFEFF)?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?(.*)$/;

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
  if (lines.filter((l) => noiseOf(cleanLine(l)) || STAMP.test(l)).length >= NOISY) return 'log';
  if (lines.some((l, i) => l.trim().length > 20 && l === lines[i + 1] && l === lines[i + 2])) return 'log';
  // A diagnostic with the format of a known tool. A generic one is not enough: source code speaks of errors too.
  const digest = new OutputDigest();
  for (const line of lines) digest.push('stdout', line);
  return digest.snapshot().groups.some((g) => !g.code.startsWith('generic/') && KNOWN.test(g.code)) ? 'log' : 'text';
}
const KNOWN = /^(?:TS\d|E\d{4}|clippy::|cargo|vitest\/|node-test\/|rust\/|lint\/|assist\/)/;
function noiseOf(line: string): string | undefined {
  return NOISE.find(([, re]) => re.test(line))?.[0];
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: an answer of another program must not drive a terminal.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
/**
 * An answer of another program is data that nobody checked. It is good only if every line that matters is still there as
 * it was, and if it brings no control characters. Otherwise the reason is returned.
 */
export function rejectExternal(original: readonly string[], answer: string): string | undefined {
  if (!answer.trim()) return 'empty';
  if (CONTROL.test(answer)) return 'control characters';
  const have = new Map<string, number>();
  for (const line of answer.split('\n')) have.set(line.trim(), (have.get(line.trim()) ?? 0) + 1);
  for (const line of original) {
    const text = cleanLine(line).trim();
    if (!text || (!isSignal(text) && !DETAIL.test(text))) continue;
    const left = have.get(text) ?? 0;
    if (!left) return 'a diagnostic is missing or changed';
    have.set(text, left - 1);
  }
  return undefined;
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
    const digest = new OutputDigest('exact', ALL_LOCATIONS);
    for (const line of raw) digest.push('stdout', line);
    const snapshot = digest.snapshot();
    const render = (ref: string, budgetTokens: number) =>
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
    // An error that does not fit is not left out: the digest grows, or it is not used.
    const important = snapshot.groups.some((g) => options.mode === 'aggressive' || g.kind !== 'warning');
    const budget = [DIGEST_BUDGET, DIGEST_BUDGET * 4].find((b) => {
      const { groups, locations } = render('LOG-0000', b).omitted;
      return groups === 0 && locations === 0;
    });
    // With warnings only, a digest may hide the answer that was asked for: that is for who chose `aggressive`.
    if (important && budget && snapshot.signal_lines.length === 0) {
      method = 'digest';
      omitted = { 'lines behind the digest': snapshot.lines };
      digested = (ref) => render(ref, budget).text;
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
    if (digested) return digested(ref);
    const what = Object.entries(omitted).map(([name, n]) => `${n} ${name}`);
    return `<foker:output ref="${ref}" trust="tool-output">\n${escapeTag(lines.join('\n'))}\n</foker:output>\nLeft out: ${what.join(', ')}. All of it: foker log ${ref}\n`;
  };
  let rejected: string | undefined;
  if (options.external) {
    const own = { method, lines, omitted, digested, tokens: estimateTokens(body('LOG-0000')) };
    try {
      const answer = (await options.external.run(safe)).replace(/\r\n/g, '\n').replace(/\n+$/, '');
      rejected = rejectExternal(raw, answer);
      if (!rejected) {
        method = 'external';
        digested = undefined;
        // Its marks may name a store that is already gone, so the reference of Foker is the one that counts.
        lines = answer.split('\n').map(lineRedactor((line) => redact(line, env, allowlist)));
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
