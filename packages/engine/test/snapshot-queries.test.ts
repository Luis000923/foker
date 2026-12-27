/**
 * The snapshot asks Git several things with one process (CI-013). Each answer must be the one that a separate `git`
 * query gives, because it is part of the digests: here they are compared for every way of writing them.
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureCandidate, sha256 } from '../src/integrity/index.js';
import { repoInfo } from '../src/integrity/snapshot.js';

let base: string;
let root: string;
const saved = { ...process.env };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
/** One separate query, as the snapshot did them: `null` when Git says no. */
const ask = (...args: string[]) => {
  try {
    return git(root, ...args).trim();
  } catch {
    return null;
  }
};

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'snapshot-queries-')));
  root = join(base, 'repo');
  mkdirSync(root);
  process.env['GIT_CONFIG_GLOBAL'] = join(base, 'global');
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  writeFileSync(join(base, 'global'), '');
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
});
afterEach(() => {
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TRACE2_EVENT'])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(base, { recursive: true, force: true });
});

function separateConfig() {
  const config: Record<string, string> = {};
  for (const key of ['autocrlf', 'eol', 'filemode', 'symlinks', 'ignorecase', 'precomposeunicode']) {
    const value = ask('config', `core.${key}`);
    if (value !== null) config[`core.${key}`] = value;
  }
  const filters = ask('config', '--get-regexp', '^filter\\.');
  if (filters) config['filter.*'] = sha256(filters);
  const path = ask('config', '--path', 'core.excludesfile');
  let excludes: string | null = null;
  if (path)
    try {
      excludes = sha256(
        readFileSync(path.startsWith('/') || /^[A-Za-z]:/.test(path) ? path : join(process.cwd(), path)),
      );
    } catch {}
  return { config, excludes };
}

const CONFIGS: Record<string, string> = {
  'nothing more than `git init`': '',
  'repeated names: the last one wins': '[core]\n\tautocrlf = true\n\teol = lf\n[core]\n\tautocrlf = input\n',
  'a name without a value': '[core]\n\tsymlinks\n\tignorecase\n[filter "x"]\n\trequired\n\tclean = cat\n',
  'empty values and outer spaces': '[core]\n\teol =\n\tautocrlf =\n[core]\n\tignorecase = 1\n[filter "x"]\n\tclean =\n',
  'names in other cases': '[CORE]\n\tAutoCRLF = Input\n[Filter "Mixed.Case x"]\n\tCLEAN = tr a b\n',
  'values with new lines, tabs and `=`':
    '[filter "x"]\n\tclean = "a\\nb\\tc=d"\n\tsmudge = "\\n"\n[core]\n\teol = "l\\nf"\n',
  'filters in several places':
    '[filter "b"]\n\tclean = 1\n[core]\n\teol = crlf\n[filter "a"]\n\tclean = 2\n[filter "b"]\n\tclean = 3 é\n',
  'names that only look like filters': '[filterx]\n\tclean = 1\n[a "filter.b"]\n\tclean = 2\n[filter]\n\tclean = 3\n',
  'file mode as a number': '[core]\n\tfilemode = 0\n',
  'file mode in another case': '[core]\n\tfilemode = OFF\n',
  'file mode without a value': '[core]\n\tfilemode\n',
};

describe('configuration', () => {
  for (const [name, text] of Object.entries(CONFIGS))
    it(name, async () => {
      const file = join(root, '.git/config');
      writeFileSync(file, `${readFileSync(file, 'utf8')}${text}`);
      const { inputs } = await captureCandidate(root);
      expect(inputs.git_config).toEqual(separateConfig().config);
      expect((await repoInfo(root)).fileMode).toBe(ask('config', '--bool', 'core.filemode') !== 'false');
    });

  it('a value that Git cannot read is refused, as before', async () => {
    git(root, 'config', 'core.filemode', 'maybe');
    await expect(captureCandidate(root)).rejects.toMatchObject({ code: 'FKR-MAP-001' });
  });

  it('global, included, conditional and worktree files, in the order of Git', async () => {
    writeFileSync(join(base, 'global'), '[core]\n\teol = lf\n\tautocrlf = true\n[filter "g"]\n\tclean = global\n');
    writeFileSync(join(base, 'included'), '[core]\n\teol = crlf\n[filter "i"]\n\tclean = included\n');
    git(root, 'config', 'include.path', '../../included');
    git(root, 'config', 'includeIf.onbranch:main.path', '../../branch');
    writeFileSync(join(base, 'branch'), '[filter "main"]\n\tclean = only-main\n');
    git(root, 'config', 'extensions.worktreeConfig', 'true');
    git(root, 'config', '--worktree', 'core.autocrlf', 'input');
    const main = (await captureCandidate(root)).inputs;
    expect(main.git_config).toEqual(separateConfig().config);
    expect(main.git_config).toMatchObject({ 'core.eol': 'crlf', 'core.autocrlf': 'input' });

    // Another worktree of the same repository has its own answers: nothing is kept from the first.
    const first = root;
    root = join(base, 'linked');
    git(first, 'worktree', 'add', '-q', '-b', 'other', root);
    git(root, 'config', '--worktree', 'core.autocrlf', 'false');
    const other = (await captureCandidate(root)).inputs;
    expect(other.git_config).toEqual(separateConfig().config);
    expect(other.git_config['core.autocrlf']).toBe('false');
    expect(other.git_config['filter.*']).not.toBe(main.git_config['filter.*']);
  });

  it('a change between two captures is seen by the second', async () => {
    const before = await captureCandidate(root);
    git(root, 'config', 'filter.x.clean', 'cat');
    git(root, 'config', 'core.eol', 'lf');
    const after = await captureCandidate(root);
    expect(before.inputs.git_config['filter.*']).toBeUndefined();
    expect(after.inputs.git_config).toEqual(separateConfig().config);
    expect(after.inputs.digest).not.toBe(before.inputs.digest);
  });

  it('the excludes file: absolute, in the home directory, relative, absent, empty and without a value', async () => {
    writeFileSync(join(base, 'ignore'), 'x\n');
    const absolute = join(base, 'ignore').replaceAll('\\', '/');
    const written = [
      absolute,
      `"${absolute} "`,
      '~/none',
      '%(prefix)/none',
      'package.json',
      '/none',
      '""',
      ':(optional)/none',
    ];
    for (const value of [...written.map((v) => ` = ${v}`), '']) {
      writeFileSync(join(base, 'global'), `[core]\n\texcludesfile${value}\n`);
      const captured = await captureCandidate(root).catch(() => null);
      // Git itself refuses to list the files without a value and, on Windows, with a space at the end of the path.
      const listed = ask('ls-files', '--others', '--exclude-standard') !== null;
      expect(captured !== null, value).toBe(listed);
      if (value === '') expect(listed).toBe(false);
      if (listed)
        expect(captured?.inputs.ignore_sources[1], value).toEqual({
          source: 'core.excludesfile',
          sha256: separateConfig().excludes,
        });
    }
    // Files that exist, so that a path taken as it is written would give another answer.
    const home = process.env['HOME'];
    process.env['HOME'] = base;
    try {
      for (const value of [absolute, '~/ignore']) {
        writeFileSync(join(base, 'global'), `[core]\n\texcludesfile = ${value}\n`);
        const { inputs } = await captureCandidate(root);
        expect(inputs.ignore_sources[1]?.sha256, value).toBe(sha256('x\n'));
      }
    } finally {
      if (home === undefined) delete process.env['HOME'];
      else process.env['HOME'] = home;
    }
  });
});

describe('layout', () => {
  const separate = () => {
    const top = realpathSync.native(ask('rev-parse', '--show-toplevel') as string);
    const at = (option: string) => realpathSync.native(resolve(top, git(top, 'rev-parse', option).trim()));
    return { toplevel: top, gitDir: at('--absolute-git-dir'), commonDir: at('--git-common-dir') };
  };

  it('from a folder inside the repository, and through a link to it', async () => {
    const top = root;
    mkdirSync(join(top, 'sub/deep'), { recursive: true });
    symlinkSync(join(top, 'sub/deep'), join(base, 'link'), 'junction');
    for (const from of [join(top, 'sub/deep'), join(base, 'link')]) {
      root = from;
      expect(await repoInfo(from)).toMatchObject(separate());
      expect((await repoInfo(from)).toplevel).toBe(top);
      expect((await captureCandidate(from)).manifest_digest).toBe((await captureCandidate(top)).manifest_digest);
    }
  });

  it('`core.worktree` in a folder that does not lead to the repository is refused, as before', async () => {
    const tree = join(base, 'tree');
    mkdirSync(tree);
    git(root, 'config', 'core.worktree', tree.replaceAll('\\', '/'));
    await expect(repoInfo(join(root, '.git'))).rejects.toMatchObject({ code: 'FKR-MAP-001' });
  });
});

describe('one listing for the candidates and for the state of Git', () => {
  it('a retry reads it again: a file added in the first attempt is in the candidate', async () => {
    const snapshot = await captureCandidate(root, {
      hooks: {
        afterHash: (attempt) => {
          if (attempt !== 1) return;
          writeFileSync(join(root, 'late.txt'), 'late\n');
          git(root, 'add', 'late.txt');
          writeFileSync(join(root, 'loose.txt'), 'loose\n');
        },
      },
    });
    expect(snapshot.stats.attempts).toBe(2);
    expect(snapshot.manifest.entries.map((e) => e.path)).toEqual(['a.txt', 'late.txt', 'loose.txt']);
    expect(snapshot.manifest_digest).toBe((await captureCandidate(root)).manifest_digest);
  });

  it.each([
    ['a new file', () => writeFileSync(join(root, `new-${Date.now()}-${Math.random()}`), '')],
    ['a changed file', () => writeFileSync(join(root, 'a.txt'), String(Math.random()))],
    ['a new commit', () => git(root, 'commit', '-qm', 'more', '--allow-empty')],
    ['another branch', () => git(root, 'checkout', '-q', '-b', `b${Math.random()}`)],
    ['a change of the index alone', () => git(root, 'update-index', `--chmod=${flip()}`, 'a.txt')],
  ])('refuses a repository that keeps changing: %s', async (_name, change) => {
    const options = { hooks: { afterHash: () => void change() } };
    await expect(captureCandidate(root, options)).rejects.toMatchObject({ code: 'FKR-MAP-001' });
  });
});

let bit = false;
const flip = () => {
  bit = !bit;
  return bit ? '+x' : '-x';
};

it('asks Git with 20 processes for a capture of a plain repository, instead of 31', async () => {
  const trace = join(base, 'trace');
  mkdirSync(trace);
  process.env['GIT_TRACE2_EVENT'] = trace.replaceAll('\\', '/');
  await captureCandidate(root);
  delete process.env['GIT_TRACE2_EVENT'];
  const started = readdirSync(trace).flatMap((file) =>
    readFileSync(join(trace, file), 'utf8')
      .split('\n')
      .filter((line) => line.includes('"event":"start"'))
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv.slice(7).join(' ')),
  );
  expect(started, started.join('\n')).toHaveLength(20);
});
