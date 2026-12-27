import { constants } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { estimateTokens } from '@foker/core';
import type { CompactResult } from './compact.js';
import { logDir } from './store.js';

const FILE = 'compact.jsonl';
const MAX_BYTES = 1024 * 1024;

/** Numbers only: never the text, the command or a path. A failure to write them is not a reason to fail. */
async function append(root: string, event: Record<string, unknown>): Promise<void> {
  try {
    const dir = await logDir(root, true);
    if (!dir) return;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(join(dir, FILE), flags, 0o600);
    try {
      if ((await handle.stat()).size < MAX_BYTES)
        await handle.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
    } finally {
      await handle.close();
    }
  } catch {
    // No numbers this time.
  }
}

export function recordCompaction(root: string, r: CompactResult): Promise<void> {
  return append(root, {
    event: 'compact',
    mode: r.mode,
    method: r.method,
    before: r.estimated_tokens.before,
    after: r.estimated_tokens.after,
    ms: r.duration_ms,
    ...(r.ref ? { ref: r.ref } : {}),
    ...(r.external_rejected ? { rejected: true } : {}),
  });
}
/** Reading back what was left out costs tokens too, so it counts against the saving. */
export function recordRetrieval(root: string, ref: string, text: string): Promise<void> {
  return append(root, { event: 'log', ref, tokens: estimateTokens(text) });
}

export interface CompactUsage {
  basis: 'estimated';
  estimator: 'bytes-lf/3.2@1';
  runs: number;
  shortened: number;
  tokens_before: number;
  tokens_after: number;
  retrievals: number;
  tokens_retrieved: number;
  /** Before, less after, less what was read back. The instruction of each session is not in it. */
  tokens_net: number;
  external_rejected: number;
  processing_ms: number;
  /** The file reached its limit: later runs were not counted. */
  full: boolean;
}
export async function compactUsage(root: string): Promise<CompactUsage> {
  const u: CompactUsage = {
    basis: 'estimated',
    estimator: 'bytes-lf/3.2@1',
    runs: 0,
    shortened: 0,
    tokens_before: 0,
    tokens_after: 0,
    retrievals: 0,
    tokens_retrieved: 0,
    tokens_net: 0,
    external_rejected: 0,
    processing_ms: 0,
    full: false,
  };
  const dir = await logDir(root, false);
  if (!dir) return u;
  const path = join(dir, FILE);
  const text = await readFile(path, 'utf8').catch(() => '');
  u.full = text !== '' && (await stat(path)).size >= MAX_BYTES;
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  for (const line of text.split('\n')) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e['event'] === 'compact') {
      u.runs++;
      if (e['ref'] || e['method'] === 'json') u.shortened++;
      if (e['rejected']) u.external_rejected++;
      u.tokens_before += number(e['before']);
      u.tokens_after += number(e['after']);
      u.processing_ms += number(e['ms']);
    } else if (e['event'] === 'log') {
      u.retrievals++;
      u.tokens_retrieved += number(e['tokens']);
    }
  }
  u.tokens_net = u.tokens_before - u.tokens_after - u.tokens_retrieved;
  u.processing_ms = Math.round(u.processing_ms);
  return u;
}
