#!/usr/bin/env node
// Privacy gate: agent session links and session identifiers never reach the repository, its commit messages or
// a pull request. Runs before push (.githooks/pre-push) and in CI.
//
//   node scripts/check-privacy.mjs --staged              staged files
//   node scripts/check-privacy.mjs --all                 every tracked file
//   node scripts/check-privacy.mjs --range BASE..HEAD    commit messages and files changed in the range
//   node scripts/check-privacy.mjs --pre-push REMOTE     git pre-push hook (ranges read from stdin)
//   node scripts/check-privacy.mjs --text-env NAME       text in an environment variable (pull request title/body)
//
// A finding names the place and the kind of match, never the matched text, so the report itself does not repeat
// the link. Exit 1 on any finding.
import { execFileSync } from 'node:child_process';
import { argv, env, exit, stdin } from 'node:process';
import { pathToFileURL } from 'node:url';

/** Patterns built from parts so that this file does not match itself. */
const host = (/** @type {string} */ h) => h.replaceAll('.', '\\.');
export const PATTERNS = [
  {
    kind: 'agent session link',
    re: new RegExp(`${host('claude' + '.ai')}/(?:code/session_|chat/|share/|project/)[A-Za-z0-9_-]{6,}`, 'i'),
  },
  {
    kind: 'agent session link',
    re: new RegExp(`${host('chatgpt' + '.com')}/(?:c/|share/|codex/tasks/)[A-Za-z0-9_-]{6,}`, 'i'),
  },
  { kind: 'session trailer', re: new RegExp(`^\\s*${'Claude' + '-Session'}\\s*:`, 'im') },
  { kind: 'session identifier', re: new RegExp(`\\b${'session' + '_01'}[0-9A-Za-z]{20,}\\b`) },
];

/**
 * Findings for one text: `{ kind, line }` (1-based), never the matched text.
 * @param {string} text
 * @returns {{ kind: string, line: number }[]}
 */
export function scanText(text) {
  /** @type {{ kind: string, line: number }[]} */
  const out = [];
  const lines = text.split('\n');
  for (const { kind, re } of PATTERNS) {
    const single = new RegExp(re.source, re.flags.replace('m', ''));
    lines.forEach((/** @type {string} */ line, /** @type {number} */ i) => {
      if (single.test(line)) out.push({ kind, line: i + 1 });
    });
  }
  return out;
}

/** @param {string[]} args */
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
/** @param {string[]} args */
const gitBuf = (...args) =>
  execFileSync('git', args, { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
const ZERO = /^0+$/;

/**
 * @param {string} spec
 * @param {string} place
 * @param {string[]} findings
 */
function scanBlob(spec, place, findings) {
  let buf;
  try {
    buf = gitBuf('show', spec);
  } catch {
    return; // deleted or not a blob
  }
  if (buf.subarray(0, 8000).includes(0)) return; // binary
  for (const f of scanText(buf.toString('utf8'))) findings.push(`${place}:${f.line}: ${f.kind}`);
}

/**
 * @param {string[]} names
 * @param {string | null} rev
 * @param {string[]} findings
 */
function scanFiles(names, rev, findings) {
  for (const name of names) scanBlob(rev === null ? `:${name}` : `${rev}:${name}`, name, findings);
}

/**
 * @param {string} range
 * @param {string[]} findings
 */
function scanRange(range, findings) {
  const [base = '', head = 'HEAD'] = range.split('..');
  const commits = git('rev-list', range).split('\n').filter(Boolean);
  for (const sha of commits)
    for (const f of scanText(git('log', '-1', '--format=%B', sha)))
      findings.push(`commit ${sha.slice(0, 12)} message:${f.line}: ${f.kind}`);
  const changed = git('diff', '--name-only', '--diff-filter=ACMR', '-z', base, head).split('\0').filter(Boolean);
  scanFiles(changed, head, findings);
}

/** The range a push adds: from the remote tip, or from what the remote already has when the branch is new. */
/**
 * @param {string} remote
 * @param {string} input
 * @returns {string[]}
 */
function pushRanges(remote, input) {
  /** @type {string[]} */
  const ranges = [];
  for (const line of input.split('\n')) {
    const [, local, , remoteSha] = line.trim().split(/\s+/);
    if (!local || ZERO.test(local)) continue; // deletion
    if (remoteSha && !ZERO.test(remoteSha)) {
      ranges.push(`${remoteSha}..${local}`);
      continue;
    }
    const known = git('rev-list', local, '--not', `--remotes=${remote}`).split('\n').filter(Boolean);
    if (!known.length) continue;
    const oldest = known.at(-1);
    /** @type {string | null} */
    let parent = null;
    try {
      parent = git('rev-parse', `${oldest}^`).trim();
    } catch {
      // root commit
    }
    ranges.push(parent ? `${parent}..${local}` : local);
  }
  return ranges;
}

async function readStdin() {
  let data = '';
  for await (const chunk of stdin) data += chunk;
  return data;
}

async function main() {
  const args = argv.slice(2);
  const value = (/** @type {string} */ flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  /** @type {string[]} */
  const findings = [];
  if (args.includes('--staged'))
    scanFiles(
      git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').split('\0').filter(Boolean),
      null,
      findings,
    );
  if (args.includes('--all'))
    scanFiles(git('ls-tree', '-r', '--name-only', '-z', 'HEAD').split('\0').filter(Boolean), 'HEAD', findings);
  const range = value('--range');
  if (range) scanRange(range, findings);
  const textEnv = value('--text-env');
  if (textEnv) for (const f of scanText(env[textEnv] ?? '')) findings.push(`${textEnv}:${f.line}: ${f.kind}`);
  if (args.includes('--pre-push')) {
    const remote = value('--pre-push') ?? 'origin';
    for (const r of pushRanges(remote, await readStdin()))
      if (r.includes('..')) scanRange(r, findings);
      else {
        for (const sha of git('rev-list', r).split('\n').filter(Boolean))
          for (const f of scanText(git('log', '-1', '--format=%B', sha)))
            findings.push(`commit ${sha.slice(0, 12)} message:${f.line}: ${f.kind}`);
        scanFiles(git('ls-tree', '-r', '--name-only', '-z', r).split('\0').filter(Boolean), r, findings);
      }
  }
  if (findings.length) {
    console.error(`privacy: ${findings.length} finding(s); remove agent session links and identifiers:`);
    for (const f of findings.slice(0, 50)) console.error(`  ${f}`);
    exit(1);
  }
  console.log('privacy: OK');
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) await main();
