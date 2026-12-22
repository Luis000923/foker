#!/usr/bin/env node
// Privacy gate: agent session links and session identifiers never reach the repository, its commit messages or
// a pull request. Runs before push (.githooks/pre-push) and in CI.
//
//   node scripts/check-privacy.mjs --staged              staged files
//   node scripts/check-privacy.mjs --all                 every tracked file
//   node scripts/check-privacy.mjs --range BASE..HEAD    messages and added lines of every commit in the range
//   node scripts/check-privacy.mjs --since BRANCH        same, for the commits of HEAD that origin/BRANCH lacks (CI)
//   node scripts/check-privacy.mjs --pre-push REMOTE [--push-url URL]   git pre-push hook (refs read from stdin)
//   node scripts/check-privacy.mjs --tag-ref REF         the annotated tag chain a ref points to (CI tag push)
//   node scripts/check-privacy.mjs --text-env NAME       text in an environment variable (repeatable: title, body)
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
/**
 * git with revisions on standard input (`--stdin`): any number of them, never one argument each.
 * @param {string[]} args
 * @param {string[]} revs
 */
const gitRevs = (args, revs) =>
  execFileSync('git', [...args, ...(revs.length ? ['--stdin'] : [])], {
    encoding: 'utf8',
    input: revs.length ? `${revs.join('\n')}\n` : '',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
const ZERO = /^0+$/;

/** A path as it may be printed: withheld when the name matches or holds characters that could hide a match. */
const shown = (/** @type {string} */ path) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is being refused
  scanText(path).length || /[\u0000-\u001f\u007f\\"]/.test(path) ? '<file name withheld>' : path;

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
 * Contents of many blobs with one `git cat-file --batch`; binary blobs are read as text too (a link in a binary file
 * is still a link).
 * @param {string[]} ids
 * @returns {Map<string, string>}
 */
function readBlobs(ids) {
  /** @type {Map<string, string>} */
  const out = new Map();
  if (!ids.length) return out;
  const buf = execFileSync('git', ['cat-file', '--batch'], {
    input: `${ids.join('\n')}\n`,
    maxBuffer: 2 * 1024 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let at = 0;
  while (at < buf.length) {
    const eol = buf.indexOf(10, at);
    if (eol < 0) break;
    const [id = '', type, size] = buf.subarray(at, eol).toString('latin1').split(' ');
    at = eol + 1;
    if (type === undefined || size === undefined) continue; // "<id> missing"
    const end = at + Number(size);
    out.set(id, buf.subarray(at, end).toString('utf8'));
    at = end + 1;
  }
  return out;
}

/**
 * Files with their blob ids from a NUL-separated listing, scanned through one `git cat-file --batch`: no path is
 * passed on a command line.
 * @param {'staged' | string} which `staged`, or a tree-ish (HEAD, a tree id)
 * @param {string[]} findings
 */
function scanTree(which, findings) {
  /** @type {{ path: string, blob: string }[]} */
  const files = [];
  if (which !== 'staged') {
    // "<mode> <type> <blob>\t<path>"
    for (const entry of git('ls-tree', '-r', '-z', which).split('\0').filter(Boolean)) {
      const tab = entry.indexOf('\t');
      const [, type, blob = ''] = entry.slice(0, tab).split(' ');
      // Every entry's name is scanned; only blobs have content (a gitlink names a commit of another repository).
      files.push({ path: entry.slice(tab + 1), blob: type === 'blob' ? blob : '' });
    }
  } else {
    // ":<old mode> <new mode> <old blob> <new blob> <status>" then the path.
    const raw = git('diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-filter=ACMRT').split(
      '\0',
    );
    for (let i = 0; i < raw.length; i++) {
      const field = raw[i] ?? '';
      if (!field.startsWith(':')) continue;
      const blob = field.split(' ')[3] ?? '';
      const path = raw[++i] ?? '';
      if (!/^0+$/.test(blob)) files.push({ path, blob });
    }
  }
  const blobs = readBlobs([...new Set(files.map((f) => f.blob).filter(Boolean))]);
  for (const f of files) scanNamed(f.path, blobs.get(f.blob) ?? '', '', findings);
}

/**
 * Every commit `git log <args>` names (merged side branches included): its message, and each file it adds or changes
 * (merges against their first parent; the
 * whole tree for a root commit), read as the full blob that commit wrote. A link added in one commit and removed in a
 * later one is found, also in binary files or files that attributes mark as binary. Three git processes in all.
 * @param {string[]} revArgs options and revisions on the command line (few)
 * @param {string[]} findings
 * @param {string[]} [revs] revisions on standard input (any number, e.g. `^<tip>` for every remote tip)
 */
function scanCommits(revArgs, findings, revs = []) {
  const messages = gitRevs(['log', '-z', '--format=%H%n%B', ...revArgs], revs)
    .split('\0')
    .filter(Boolean);
  for (const entry of messages) {
    const nl = entry.indexOf('\n');
    const sha = entry.slice(0, nl < 0 ? entry.length : nl);
    for (const f of scanText(nl < 0 ? '' : entry.slice(nl + 1)))
      findings.push(`commit ${sha.slice(0, 12)} message:${f.line}: ${f.kind}`);
  }
  // Raw diffs, NUL-separated: paths arrive unquoted. `\x01<sha>` starts each commit.
  const raw = gitRevs(
    [
      'log',
      '-z',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '--diff-filter=ACMRT',
      // Merges diffed against their first parent, without limiting the walk to first parents.
      '--diff-merges=first-parent',
      '--root',
      '--format=%x01%H',
      ...revArgs,
    ],
    revs,
  ).split('\0');
  /** @type {{ sha: string, path: string, blob: string }[]} */
  const changes = [];
  let sha = '';
  for (let i = 0; i < raw.length; i++) {
    let field = raw[i] ?? '';
    const mark = field.lastIndexOf('\x01');
    if (mark >= 0) {
      sha = field.slice(mark + 1).split('\n')[0] ?? '';
      field = field.slice(mark + 1 + sha.length).replace(/^\n+/, '');
    }
    field = field.replace(/^\n+/, '');
    if (!field.startsWith(':')) continue;
    // ":<old mode> <new mode> <old blob> <new blob> <status>" then the path in the next field.
    const blob = field.split(' ')[3] ?? '';
    const path = raw[++i] ?? '';
    if (/^[0-9a-f]{40,64}$/.test(blob) && !/^0+$/.test(blob)) changes.push({ sha, path, blob });
  }
  const blobs = readBlobs([...new Set(changes.map((c) => c.blob))]);
  for (const c of changes) scanNamed(c.path, blobs.get(c.blob) ?? '', `commit ${c.sha.slice(0, 12)} `, findings);
}

/**
 * The commits among `ids` this clone has, with one `git cat-file --batch-check`.
 * @param {string[]} ids
 * @returns {Set<string>}
 */
function present(ids) {
  if (!ids.length) return new Set();
  const out = execFileSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: `${ids.join('\n')}\n`,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return new Set(
    out
      .split('\n')
      .map((l) => l.split(' '))
      .filter(([, type]) => type === 'commit')
      .map(([id = '']) => id),
  );
}

/**
 * What the destination has, as `git ls-remote` reports it now (tips present in this clone). When it cannot be asked,
 * there is no safe base: refuse rather than trust remote-tracking refs that may be stale.
 * @param {string} remote
 * @returns {string[]}
 */
function remoteTips(remote) {
  let listing;
  try {
    listing = git('ls-remote', '--heads', '--tags', '--', remote);
  } catch {
    // The remote is never printed: a URL may carry credentials or an identifier.
    console.error('privacy: cannot list the remote: what this push adds cannot be told apart; push refused');
    exit(1);
  }
  const advertised = listing
    .split('\n')
    .map((l) => l.split('\t')[0] ?? '')
    .filter((sha) => /^[0-9a-f]{40,64}$/.test(sha));
  return [...present([...new Set(advertised)])];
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
    // A tag (or ref) to a tree or a blob: no history to walk; its content is scanned by scanPushedObjects.
    if (!present([`${local}^{commit}`]).size) continue;
    if (remoteSha && !ZERO.test(remoteSha) && present([remoteSha]).size) {
      out.push([`${remoteSha}..${local}`]);
      continue;
    }
    // A new branch, or a remote tip this clone does not have (force push, stale refs).
    tips ??= remoteTips(remote);
    out.push([local, ...tips.map((t) => `^${t}`)]);
  }
  return out;
}

/**
 * What a push sends besides commits: annotated tag messages (the whole chain), and a tree or blob a tag or ref
 * points to directly.
 * @param {string} input
 * @param {string[]} findings
 */
function scanPushedTags(input, findings) {
  for (const row of input.split('\n')) {
    let sha = row.trim().split(/\s+/)[1] ?? '';
    // The whole chain of tag objects, however long (each object is visited once).
    const seen = new Set();
    while (/^[0-9a-f]{40,64}$/.test(sha) && !ZERO.test(sha) && !seen.has(sha)) {
      seen.add(sha);
      let type = '';
      try {
        type = git('cat-file', '-t', sha).trim();
      } catch {
        break;
      }
      if (type === 'blob') {
        scanNamed(`object ${sha.slice(0, 12)}`, readBlobs([sha]).get(sha) ?? '', 'pushed ', findings);
        break;
      }
      if (type === 'tree') {
        scanTree(sha, findings);
        break;
      }
      if (type !== 'tag') break;
      const text = git('cat-file', 'tag', sha);
      for (const f of scanText(text)) findings.push(`tag ${sha.slice(0, 12)} message:${f.line}: ${f.kind}`);
      sha = /^object ([0-9a-f]+)$/m.exec(text)?.[1] ?? '';
    }
  }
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
  // An option this version does not know fails the run: a caller written for another version must never pass
  // unchecked (CI runs the default branch's copy with this revision's workflow).
  const SWITCHES = new Set(['--staged', '--all']);
  const VALUED = new Set(['--range', '--since', '--tag-ref', '--text-env', '--pre-push', '--push-url']);
  if (!args.length) {
    console.error('privacy: nothing to check; see the usage at the top of scripts/check-privacy.mjs');
    exit(2);
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (SWITCHES.has(a)) continue;
    if (VALUED.has(a) && i + 1 < args.length && !(args[i + 1] ?? '').startsWith('--')) {
      i++;
      continue;
    }
    console.error('privacy: unknown or incomplete option; this checker cannot do what was asked');
    exit(2);
  }
  /** @type {string[]} */
  const findings = [];
  if (args.includes('--staged')) scanTree('staged', findings);
  if (args.includes('--all')) scanTree('HEAD', findings);
  // History checks need the whole history: a shallow clone hides commits beyond its boundary.
  const history = ['--pre-push', '--range', '--since', '--tag-ref'].some((a) => args.includes(a));
  if (history && git('rev-parse', '--is-shallow-repository').trim() === 'true') {
    console.error('privacy: shallow clone: commits beyond its boundary cannot be checked; fetch the full history');
    exit(1);
  }
  const range = value('--range');
  if (range) scanCommits([], findings, [range]);
  // Commits of HEAD on no other branch of origin (CI push with no usable base: a new branch, a force push). In CI the
  // remote-tracking refs come from the checkout's own full fetch, so they are current.
  // Only the default branch is excluded, never other pushed branches: two branches pushed together at one tip
  // would otherwise exclude each other's commits.
  const since = value('--since');
  const notIn = since ? [`refs/remotes/origin/${since}`] : ['--remotes=origin'];
  if (since && !value('--tag-ref')) scanCommits(['HEAD', '--not', ...notIn], findings);
  // Each variable on its own: joining a title and a body could hide a trailer at the start of the body.
  for (const [i, arg] of args.entries())
    if (arg === '--text-env' && args[i + 1]) {
      const name = args[i + 1] ?? '';
      for (const f of scanText(env[name] ?? '')) findings.push(`${name}:${f.line}: ${f.kind}`);
    }
  const tagRef = value('--tag-ref');
  if (tagRef) {
    let sha = '';
    try {
      sha = git('rev-parse', '--verify', '--end-of-options', tagRef).trim();
    } catch {
      console.error('privacy: the pushed tag object is not in this clone; it cannot be checked');
      exit(1);
    }
    scanPushedTags(`${tagRef} ${sha}`, findings);
    // The commits it points to that the default branch (or, without --since, every origin branch) lacks.
    if (present([`${sha}^{commit}`]).size) scanCommits([`${sha}^{commit}`, '--not', ...notIn], findings);
  }
  if (args.includes('--pre-push')) {
    // The destination as the push sees it: its URL (a pushurl may differ from the fetch URL), else the remote name.
    const remote = value('--push-url') || value('--pre-push') || 'origin';
    const input = await readStdin();
    scanPushedTags(input, findings);
    for (const revs of pushRevs(remote, input)) scanCommits([], findings, revs);
  }
  if (findings.length) {
    console.error(`privacy: ${findings.length} finding(s); remove agent session links and identifiers:`);
    for (const f of findings.slice(0, 50)) console.error(`  ${f}`);
    exit(1);
  }
  console.log('privacy: OK');
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) await main();
