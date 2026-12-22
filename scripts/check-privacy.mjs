#!/usr/bin/env node
// Privacy gate: agent session links and session identifiers never reach the repository, its commit messages or
// a pull request. Runs before push (.githooks/pre-push) and in CI.
//
//   node scripts/check-privacy.mjs --staged              staged files
//   node scripts/check-privacy.mjs --all                 every tracked file
//   node scripts/check-privacy.mjs --range BASE..HEAD    messages and added lines of every commit in the range
//   node scripts/check-privacy.mjs --new-branch NAME     same, for commits of HEAD on no other origin branch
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

/** A path as it may be printed: withheld when the name itself matches. */
const shown = (/** @type {string} */ path) => (scanText(path).length ? '<file name withheld>' : path);

/**
 * @param {string} path
 * @param {string} text
 * @param {string} prefix
 * @param {string[]} findings
 */
function scanNamed(path, text, prefix, findings) {
  for (const f of scanText(path)) findings.push(`${prefix}<file name withheld>: ${f.kind} in the file name`);
  for (const f of scanText(text)) findings.push(`${prefix}${shown(path)}:${f.line}: ${f.kind}`);
}

/**
 * @param {string} spec
 * @param {string} path
 * @param {string[]} findings
 */
function scanBlob(spec, path, findings) {
  let buf;
  try {
    buf = gitBuf('show', spec);
  } catch {
    return; // deleted or not a blob
  }
  if (buf.subarray(0, 8000).includes(0)) return scanNamed(path, '', '', findings); // binary: the name only
  scanNamed(path, buf.toString('utf8'), '', findings);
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
 * Lines a commit adds, file by file (against its first parent; the whole tree for a root commit), so a link added
 * in one commit and removed in a later one is still found.
 * @param {string} sha
 * @param {string[]} findings
 */
function scanPatch(sha, findings) {
  const patch = git(
    '-c',
    'core.quotePath=false',
    'diff-tree',
    '-p',
    '-r',
    '--root',
    '-m',
    '--first-parent',
    '--no-color',
    '--no-ext-diff',
    '--no-renames',
    '--diff-filter=ACMRT',
    sha,
  );
  const prefix = `commit ${sha.slice(0, 12)} `;
  let path = '';
  let line = 0;
  for (const row of patch.split('\n')) {
    if (row.startsWith('+++ ')) {
      path = row === '+++ /dev/null' ? '' : row.slice(4).replace(/^b\//, '');
      if (path)
        for (const f of scanText(path)) findings.push(`${prefix}<file name withheld>: ${f.kind} in the file name`);
    } else if (row.startsWith('@@')) {
      line = Number(/\+(\d+)/.exec(row)?.[1] ?? 0);
    } else if (row.startsWith('+') && path) {
      for (const f of scanText(row.slice(1))) findings.push(`${prefix}${shown(path)}:${line}: ${f.kind}`);
      line++;
    } else if (row.startsWith(' ')) line++;
  }
}

/**
 * Every commit `git rev-list <args>` names: its message and the lines it adds.
 * @param {string[]} revArgs
 * @param {string[]} findings
 */
function scanCommits(revArgs, findings) {
  for (const sha of git('rev-list', ...revArgs)
    .split('\n')
    .filter(Boolean)) {
    for (const f of scanText(git('log', '-1', '--format=%B', sha)))
      findings.push(`commit ${sha.slice(0, 12)} message:${f.line}: ${f.kind}`);
    scanPatch(sha, findings);
  }
}

const exists = (/** @type {string} */ sha) => {
  try {
    git('cat-file', '-e', `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
};

/**
 * What the destination already has: its tips as `git ls-remote` reports them (present here), or the local
 * remote-tracking refs when it cannot be reached. Commits reachable from none of them are checked.
 * @param {string} remote
 * @returns {string[]}
 */
function remoteTips(remote) {
  try {
    const tips = git('ls-remote', '--heads', '--tags', remote)
      .split('\n')
      .map((l) => l.split('\t')[0] ?? '')
      .filter((sha) => /^[0-9a-f]{40,64}$/.test(sha) && exists(sha));
    return [...new Set(tips)];
  } catch {
    return git('for-each-ref', '--format=%(objectname)', `refs/remotes/${remote}`).split('\n').filter(Boolean);
  }
}

/**
 * rev-list arguments for what a push adds (pre-push hook input: `<local ref> <local sha> <remote ref> <remote sha>`).
 * @param {string} remote
 * @param {string} input
 * @returns {string[][]}
 */
function pushRevs(remote, input) {
  /** @type {string[][]} */
  const out = [];
  /** @type {string[] | undefined} */
  let tips;
  for (const row of input.split('\n')) {
    const [, local, , remoteSha] = row.trim().split(/\s+/);
    if (!local || ZERO.test(local)) continue; // deletion
    if (remoteSha && !ZERO.test(remoteSha) && exists(remoteSha)) {
      out.push([`${remoteSha}..${local}`]);
      continue;
    }
    // A new branch, or a remote tip this clone does not have (force push, stale refs).
    tips ??= remoteTips(remote);
    out.push(tips.length ? [local, '--not', ...tips] : [local]);
  }
  return out;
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
  if (git('rev-parse', '--is-shallow-repository').trim() === 'true')
    console.error('privacy: shallow clone: commits beyond its boundary are not checked');
  const range = value('--range');
  if (range) scanCommits([range], findings);
  // Commits of HEAD on no other branch of the remote (CI push with no usable base: a new branch, a force push).
  const branch = value('--new-branch');
  if (branch) scanCommits(['HEAD', '--not', `--exclude=origin/${branch}`, '--remotes=origin'], findings);
  const textEnv = value('--text-env');
  if (textEnv) for (const f of scanText(env[textEnv] ?? '')) findings.push(`${textEnv}:${f.line}: ${f.kind}`);
  if (args.includes('--pre-push')) {
    const remote = value('--pre-push') ?? 'origin';
    for (const revs of pushRevs(remote, await readStdin())) scanCommits(revs, findings);
  }
  if (findings.length) {
    console.error(`privacy: ${findings.length} finding(s); remove agent session links and identifiers:`);
    for (const f of findings.slice(0, 50)) console.error(`  ${f}`);
    exit(1);
  }
  console.log('privacy: OK');
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) await main();
