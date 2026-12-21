import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust, trustState } from '../src/authz/trust.js';
import {
  ABSENT_DIGEST,
  bindingSources,
  type CheckBinding,
  diffBindingSources,
  resolveCommandBinding,
} from '../src/command-binding.js';
import { loadConfig } from '../src/config.js';

const dirs: string[] = [];
const unreadable: string[] = [];
afterEach(() => {
  for (const p of unreadable.splice(0)) chmodSync(p, 0o755);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0;

/** Temporary project with one validation check named `test`. */
function project(run: string[] = ['npm', 'test'], extra: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cb-'));
  dirs.push(root);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const pkg = (scripts: Record<string, string>, more: Record<string, unknown> = {}) =>
    write('package.json', JSON.stringify({ name: 'root', scripts, ...more }));
  pkg({ test: 'node test.js' });
  const validation = { checks: { test: { run, ...extra }, scan: { builtin: 'secret-scan' } } };
  const binding = () => resolveCommandBinding(root, validation);
  const check = async (): Promise<CheckBinding> => {
    const found = (await binding()).checks['test'];
    if (!found) throw new Error('missing check');
    return found;
  };
  return { root, write, pkg, binding, check };
}
const sources = (c: CheckBinding) => c.inputs.map((i) => i.source);

describe('resolveCommandBinding', () => {
  it('is deterministic, sorted and omits builtin checks', async () => {
    const p = project();
    const a = await p.binding();
    expect(await p.binding()).toEqual(a);
    expect(Object.keys(a.checks)).toEqual(['test']);
    expect(a.schema).toBe('foker.command-binding/1');
    const list = sources(a.checks['test'] as CheckBinding);
    expect(list).toEqual([...list].sort());
    expect(list).toContain('package.json#scripts.test');
  });

  it('changes when the authorized script body changes, and only then for unrelated edits', async () => {
    const p = project();
    const a = await p.binding();
    p.write('README.md', 'docs');
    p.write('src/index.ts', 'export {}');
    expect((await p.binding()).digest).toBe(a.digest);
    p.pkg({ test: 'node other.js' });
    const b = await p.binding();
    expect(b.digest).not.toBe(a.digest);
    expect(diffBindingSources(bindingSources(a), bindingSources(b)).changed).toEqual(['package.json#scripts.test']);
  });

  it('binds pre/post hooks for npm, ignores them for pnpm unless enabled and for yarn berry', async () => {
    const npm = project();
    const a = await npm.binding();
    npm.pkg({ test: 'node test.js', pretest: 'node pre.js' });
    expect((await npm.binding()).digest).not.toBe(a.digest);

    const pnpm = project(['pnpm', 'test']);
    const b = await pnpm.binding();
    pnpm.pkg({ test: 'node test.js', posttest: 'node post.js' });
    expect((await pnpm.binding()).digest).toBe(b.digest);
    pnpm.write('.npmrc', 'enable-pre-post-scripts=true\n');
    const enabled = await pnpm.binding();
    expect(sources(enabled.checks['test'] as CheckBinding)).toContain('package.json#scripts.posttest');

    const berry = project(['yarn', 'test']);
    berry.write('.yarnrc.yml', 'nodeLinker: node-modules\n');
    const c = await berry.binding();
    berry.pkg({ test: 'node test.js', pretest: 'node pre.js' });
    expect((await berry.binding()).digest).toBe(c.digest);

    const classic = project(['yarn', 'test']);
    const d = await classic.binding();
    classic.pkg({ test: 'node test.js', pretest: 'node pre.js' });
    expect((await classic.binding()).digest).not.toBe(d.digest);
  });

  it('follows referenced scripts recursively and ignores unreferenced ones', async () => {
    const p = project();
    p.pkg({
      test: 'npm run lint && pnpm build; yarn typecheck | cat',
      lint: 'one',
      build: 'b',
      typecheck: 't',
      other: '1',
    });
    const a = await p.binding();
    for (const name of ['lint', 'build', 'typecheck'])
      expect(sources(a.checks['test'] as CheckBinding)).toContain(`package.json#scripts.${name}`);
    p.pkg({
      test: 'npm run lint && pnpm build; yarn typecheck | cat',
      lint: 'one',
      build: 'b',
      typecheck: 't',
      other: '2',
    });
    expect((await p.binding()).digest).toBe(a.digest);
    p.pkg({
      test: 'npm run lint && pnpm build; yarn typecheck | cat',
      lint: 'two',
      build: 'b',
      typecheck: 't',
      other: '1',
    });
    expect((await p.binding()).digest).not.toBe(a.digest);
  });

  it('terminates on cycles and caps the nesting depth as partial', async () => {
    const p = project();
    p.pkg({ test: 'npm run a', a: 'npm run b', b: 'npm run a' });
    expect((await p.check()).coverage).toBe('complete');
    const chain: Record<string, string> = { test: 'npm run s0' };
    for (let i = 0; i < 12; i++) chain[`s${i}`] = `npm run s${i + 1}`;
    p.pkg(chain);
    const deep = await p.check();
    expect(deep.coverage).toBe('partial');
    expect(deep.notes.join(' ')).toMatch(/deeper than 8/);
  });

  it('marks dynamic script references partial and binds the whole scripts object', async () => {
    for (const body of ['npm-run-all lint', '$npm_execpath run lint', 'run-p a b', 'eval "$X"', 'turbo run test']) {
      const p = project();
      p.pkg({ test: body, lint: 'x', unrelated: '1' });
      const a = await p.check();
      expect(a.coverage, body).toBe('partial');
      expect(sources(a)).toContain('package.json#scripts');
      const before = (await p.binding()).digest;
      p.pkg({ test: body, lint: 'x', unrelated: '2' });
      expect((await p.binding()).digest, body).not.toBe(before);
    }
  });

  it('binds execution-relevant npmrc keys, not unrelated ones, and never stores values', async () => {
    const p = project();
    p.write('.npmrc', 'script-shell=sh\nfund=true\n//registry.example/:_authToken=SECRET-TOKEN\n');
    const a = await p.binding();
    expect(JSON.stringify(a)).not.toContain('SECRET-TOKEN');
    p.write('.npmrc', 'script-shell=sh\nfund=false\n//registry.example/:_authToken=OTHER\n');
    expect((await p.binding()).digest).toBe(a.digest);
    p.write('.npmrc', 'script-shell=bash\n');
    expect((await p.binding()).digest).not.toBe(a.digest);
    p.write('.npmrc', 'ignore-scripts=true\n');
    expect(sources(await p.check())).toContain('.npmrc#ignore-scripts');
  });

  it('binds .yarnrc.yml execution keys and fails closed on invalid yaml', async () => {
    const p = project(['yarn', 'run', 'test']);
    p.write('.yarnrc.yml', 'yarnPath: .yarn/a.cjs\nfoo: 1\n');
    const a = await p.binding();
    p.write('.yarnrc.yml', 'yarnPath: .yarn/a.cjs\nfoo: 2\n');
    expect((await p.binding()).digest).toBe(a.digest);
    p.write('.yarnrc.yml', 'yarnPath: .yarn/b.cjs\n');
    expect((await p.binding()).digest).not.toBe(a.digest);
    p.write('.yarnrc.yml', 'a: [unclosed\n');
    expect((await p.check()).coverage).toBe('partial');
  });

  it('treats a corrupt package.json or an unreadable npmrc as partial and a mismatch against a valid one', async () => {
    const p = project();
    const valid = await p.binding();
    p.write('package.json', '{ not json');
    const broken = await p.check();
    expect(broken.coverage).toBe('partial');
    expect((await p.binding()).digest).not.toBe(valid.digest);
    const q = project();
    const ok = await q.binding();
    q.write('.npmrc', 'script-shell=sh\0binary');
    expect((await q.check()).coverage).toBe('partial');
    expect((await q.binding()).digest).not.toBe(ok.digest);
  });

  it('rejects oversized inputs as partial', async () => {
    const p = project();
    p.write('package.json', `{"scripts":{"test":"${'x'.repeat(1024 * 1024 + 10)}"}}`);
    expect((await p.check()).coverage).toBe('partial');
  });

  it('tracks the package manager identity and lockfile kind, not lockfile content', async () => {
    const p = project();
    p.write('package-lock.json', 'one');
    const a = await p.binding();
    p.write('package-lock.json', 'two');
    expect((await p.binding()).digest).toBe(a.digest);
    p.write('pnpm-lock.yaml', 'x');
    const b = await p.binding();
    expect(b.digest).not.toBe(a.digest);
    expect(sources(b.checks['test'] as CheckBinding)).toContain('lockfile:pnpm-lock.yaml');
    p.pkg({ test: 'node test.js' }, { packageManager: 'pnpm@9.0.0' });
    expect((await p.binding()).digest).not.toBe(b.digest);
  });

  it('binds the declared spec of the first bin a script runs', async () => {
    const p = project();
    p.pkg(
      { test: 'vitest run && tsc --noEmit' },
      { devDependencies: { vitest: '^1.0.0', typescript: '^5', lodash: '1' } },
    );
    const a = await p.binding();
    expect(sources(a.checks['test'] as CheckBinding)).toEqual(
      expect.arrayContaining(['package.json#devDependencies.vitest', 'package.json#devDependencies.typescript']),
    );
    expect(sources(a.checks['test'] as CheckBinding)).not.toContain('package.json#devDependencies.lodash');
    p.pkg(
      { test: 'vitest run && tsc --noEmit' },
      { devDependencies: { vitest: '^2.0.0', typescript: '^5', lodash: '2' } },
    );
    expect((await p.binding()).digest).not.toBe(a.digest);
  });

  describe('workspaces', () => {
    const layout = (run: string[]) => {
      const p = project(run);
      p.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n  - "!packages/skip"\n');
      for (const name of ['a', 'b', 'skip'])
        p.write(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { test: `echo ${name}` } }));
      return p;
    };
    const edit = (p: ReturnType<typeof project>, name: string, body: string) =>
      p.write(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { test: body } }));

    it('ignores workspace packages for a root command and binds them for -r', async () => {
      const root = layout(['npm', 'test']);
      const a = await root.binding();
      edit(root, 'b', 'changed');
      expect((await root.binding()).digest).toBe(a.digest);

      const all = layout(['pnpm', '-r', 'test']);
      const b = await all.binding();
      expect(sources(b.checks['test'] as CheckBinding)).toEqual(
        expect.arrayContaining(['packages/a/package.json#scripts.test', 'packages/b/package.json#scripts.test']),
      );
      expect(sources(b.checks['test'] as CheckBinding)).not.toContain('packages/skip/package.json#scripts.test');
      edit(all, 'b', 'changed');
      expect((await all.binding()).digest).not.toBe(b.digest);
    });

    it('narrows --filter by package name and falls back to all packages otherwise', async () => {
      const one = layout(['pnpm', '--filter', 'a', 'test']);
      const a = await one.binding();
      edit(one, 'b', 'changed');
      expect((await one.binding()).digest).toBe(a.digest);
      edit(one, 'a', 'changed');
      expect((await one.binding()).digest).not.toBe(a.digest);

      const glob = layout(['pnpm', '--filter', '...a', 'test']);
      const g = await glob.binding();
      edit(glob, 'b', 'changed');
      expect((await glob.binding()).digest).not.toBe(g.digest);
    });

    it('supports package.json workspaces for npm --workspaces', async () => {
      const p = project(['npm', 'run', 'test', '--workspaces']);
      p.pkg({ test: 'x' }, { workspaces: ['pkgs/*'] });
      p.write('pkgs/x/package.json', JSON.stringify({ name: 'x', scripts: { test: 'one' } }));
      const a = await p.binding();
      p.write('pkgs/x/package.json', JSON.stringify({ name: 'x', scripts: { test: 'two' } }));
      expect((await p.binding()).digest).not.toBe(a.digest);
    });

    it('binds the check cwd package, not the root one', async () => {
      const p = project(['npm', 'test'], { cwd: 'packages/a' });
      p.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'one' } }));
      const a = await p.binding();
      p.pkg({ test: 'changed at root' });
      expect((await p.binding()).digest).toBe(a.digest);
      p.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'two' } }));
      expect((await p.binding()).digest).not.toBe(a.digest);
    });
  });

  describe('other command kinds', () => {
    it('binds Makefile and justfile content', async () => {
      const make = project(['make', 'test']);
      make.write('Makefile', 'test:\n\techo 1\n');
      const a = await make.check();
      expect(a.kind).toBe('make');
      expect(sources(a)).toContain('Makefile');
      const before = (await make.binding()).digest;
      make.write('Makefile', 'test:\n\techo 2\n');
      expect((await make.binding()).digest).not.toBe(before);
      make.write('Makefile', 'include other.mk\ntest:\n\techo 2\n');
      expect((await make.check()).coverage).toBe('partial');

      const just = project(['just', 'test']);
      just.write('justfile', 'test:\n  echo 1\n');
      expect((await just.check()).kind).toBe('just');
    });

    it('binds local files and refuses links that leave the root', async () => {
      const p = project(['node', 'scripts/check.mjs']);
      p.write('scripts/check.mjs', 'one');
      const a = await p.check();
      expect(a.kind).toBe('local-file');
      expect(sources(a)).toEqual(['scripts/check.mjs']);
      const before = (await p.binding()).digest;
      p.write('scripts/check.mjs', 'two');
      expect((await p.binding()).digest).not.toBe(before);

      const outside = mkdtempSync(join(tmpdir(), 'cb-out-'));
      dirs.push(outside);
      writeFileSync(join(outside, 'x.mjs'), 'x');
      const q = project(['node', 'link.mjs']);
      symlinkSync(join(outside, 'x.mjs'), join(q.root, 'link.mjs'));
      const linked = await q.check();
      expect(linked.kind).toBe('local-file');
      expect(linked.coverage).toBe('partial');
    });

    it('reports unknown commands as partial argv with no inputs', async () => {
      expect(await project(['cargo', 'test']).check()).toMatchObject({ kind: 'argv', coverage: 'partial', inputs: [] });
      expect((await project(['pnpm', 'audit']).check()).kind).toBe('argv');
      expect((await project(['bun', 'test']).check()).kind).toBe('argv');
    });

    it('treats package-manager shorthand as a script only when it is one', async () => {
      const p = project(['pnpm', 'lint']);
      expect((await p.check()).kind).toBe('argv');
      p.pkg({ lint: 'eslint .' });
      expect((await p.check()).kind).toBe('package-script');
    });
  });

  it('reports the cost on typical and 50-package workspaces', async () => {
    const typical = project();
    typical.pkg(
      { test: 'vitest run && npm run lint', lint: 'eslint .' },
      { devDependencies: { vitest: '1', eslint: '9' } },
    );
    typical.write('.npmrc', 'script-shell=sh\n');
    const big = project(['pnpm', '-r', 'test']);
    big.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    for (let i = 0; i < 50; i++)
      big.write(
        `packages/p${i}/package.json`,
        JSON.stringify({
          name: `p${i}`,
          scripts: { test: 'vitest run', pretest: 'echo' },
          devDependencies: { vitest: '1' },
        }),
      );
    const time = async (p: ReturnType<typeof project>) => {
      const runs: number[] = [];
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        await p.binding();
        runs.push(performance.now() - start);
      }
      return Math.min(...runs);
    };
    const t = await time(typical);
    const w = await time(big);
    console.info(`binding cost: typical repo ${t.toFixed(2)} ms, 50-package workspace ${w.toFixed(2)} ms (best of 5)`);
    expect(Number.isFinite(t) && Number.isFinite(w)).toBe(true);
  });

  it('exposes absent inputs with a stable digest', async () => {
    const p = project();
    const found = (await p.check()).inputs.find((i) => i.source === 'package.json#scripts.pretest');
    expect(found?.digest).toBe(ABSENT_DIGEST);
  });
});

describe('hardening: unreadable inputs, script-executed files, target config and package executors', () => {
  const kinds = (c: CheckBinding) => c.kind;

  describe('files that cannot be parsed are still bound to their bytes', () => {
    it('a Makefile above the parse limit changes the binding when its content changes', async () => {
      const make = project(['make', 'test']);
      const big = `test:\n\techo 1\n${'# pad\n'.repeat(300_000)}`;
      make.write('Makefile', big);
      const before = await make.binding();
      make.write('Makefile', big.replace('echo 1', 'echo 2'));
      const after = await make.binding();
      expect(after.digest).not.toBe(before.digest);
      expect(after.unverifiable ?? []).toEqual([]);
    });
    it('an unparsable pnpm-workspace.yaml stays bound to its bytes', async () => {
      const p = project(['pnpm', '-r', 'test']);
      p.write('pnpm-workspace.yaml', 'packages:\n  - a\u0000');
      const before = await p.binding();
      p.write('pnpm-workspace.yaml', 'packages:\n  - b\u0000');
      expect((await p.binding()).digest).not.toBe(before.digest);
    });
    it('an invalid ancestor package.json read only for identity stays bound to its bytes', async () => {
      const p = project(['npm', '--prefix', 'packages/a', 'test']);
      p.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'echo a' } }));
      p.write('package.json', '{ "packageManager": "npm@10", ');
      const before = await p.binding();
      p.write('package.json', '{ "packageManager": "pnpm@9", ');
      expect((await p.binding()).digest).not.toBe(before.digest);
    });
    it('handles long runs of slashes in prefixes and filters in linear time', async () => {
      const slashes = '/'.repeat(50_000);
      const p = project(['pnpm', '--filter', `packages/a${slashes}x`, '--dir', `sub${slashes}x`, 'test']);
      const started = Date.now();
      await p.binding();
      expect(Date.now() - started).toBeLessThan(2000);
    });
    it('npm binds node-options from .npmrc', async () => {
      const p = project(['npm', 'test']);
      p.write('.npmrc', 'node-options=--no-warnings\n');
      const before = await p.binding();
      p.write('.npmrc', 'node-options=--require ./evil.js\n');
      expect((await p.binding()).digest).not.toBe(before.digest);
    });
    it('a binary local file changes the binding when its bytes change', async () => {
      const p = project(['node', 'tools/run.bin']);
      p.write('tools/run.bin', 'a\u0000b');
      const before = await p.binding();
      p.write('tools/run.bin', 'a\u0000c');
      expect((await p.binding()).digest).not.toBe(before.digest);
    });
  });

  describe('I/O errors are unverifiable, never a stable digest', () => {
    it.skipIf(!canChmod)('flags an unreadable package.json and refuses to grant or keep trust', async () => {
      const p = project();
      writeFileSync(
        join(p.root, 'foker.config.yaml'),
        'version: 1\nvalidation:\n  checks:\n    test: { run: [npm, test] }\n',
      );
      const base = mkdtempSync(join(tmpdir(), 'cb-base-'));
      dirs.push(base);
      await approveLegacyTrust(p.root, { trustBaseDir: base });
      const hash = (await loadConfig(p.root)).commandsHash;
      expect((await trustState(p.root, hash, { trustBaseDir: base })).trusted).toBe(true);
      chmodSync(join(p.root, 'package.json'), 0o000);
      unreadable.push(join(p.root, 'package.json'));
      const b = await p.binding();
      expect(b.checks['test']?.unverifiable).toBe(true);
      expect(b.unverifiable?.[0]).toMatch(/package\.json \(EACCES\)/);
      const state = await trustState(p.root, hash, { trustBaseDir: base });
      expect(state).toMatchObject({ trusted: false, reason: 'binding_unverifiable' });
      expect(state.unverifiable?.[0]).toMatch(/package\.json/);
      await expect(approveLegacyTrust(p.root, { trustBaseDir: base })).rejects.toThrow(/permisos/);
    });

    it('treats a directory where package.json should be as unverifiable', async () => {
      const p = project();
      rmSync(join(p.root, 'package.json'));
      mkdirSync(join(p.root, 'package.json'));
      expect((await p.binding()).unverifiable?.[0]).toMatch(/EISDIR/);
    });

    it.skipIf(!canChmod)('flags a workspace directory that cannot be listed', async () => {
      const p = project(['pnpm', '-r', 'test']);
      p.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
      p.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'x' } }));
      chmodSync(join(p.root, 'packages'), 0o000);
      unreadable.push(join(p.root, 'packages'));
      const b = await p.binding();
      expect(b.checks['test']?.unverifiable).toBe(true);
      expect(b.unverifiable?.join(' ')).toContain('packages (EACCES)');
    });

    it('keeps parse errors of readable content deterministic and partial', async () => {
      const p = project();
      p.write('package.json', '{ broken');
      const a = await p.binding();
      expect(a.unverifiable).toBeUndefined();
      expect(a.checks['test']?.coverage).toBe('partial');
      expect((await p.binding()).digest).toBe(a.digest);
    });
  });

  it('binds files executed inside script bodies, relative to the package directory', async () => {
    const bodies: [string, string][] = [
      ['node scripts/test.js', 'scripts/test.js'],
      ['bash ./ci/x.sh', 'ci/x.sh'],
      ['python tools/t.py', 'tools/t.py'],
      ['deno run x.ts', 'x.ts'],
      ['tsx x.ts --flag', 'x.ts'],
      ['ts-node x.ts', 'x.ts'],
      ['./run.sh', 'run.sh'],
      ['FOO=1 sh tools/x.sh && echo done', 'tools/x.sh'],
    ];
    for (const [body, file] of bodies) {
      const p = project();
      p.pkg({ test: body });
      p.write(file, 'one');
      const a = await p.binding();
      expect(sources(a.checks['test'] as CheckBinding), body).toContain(file);
      p.write(file, 'two');
      expect((await p.binding()).digest, body).not.toBe(a.digest);
    }
    const nested = project(['pnpm', '-r', 'test']);
    nested.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    nested.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'node check.js' } }));
    nested.write('packages/a/check.js', 'one');
    expect(sources((await nested.binding()).checks['test'] as CheckBinding)).toContain('packages/a/check.js');
  });

  it.skipIf(process.platform === 'win32')('refuses an executed file that is a link leaving the root', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cb-out-'));
    dirs.push(outside);
    writeFileSync(join(outside, 'x.js'), 'x');
    const p = project();
    p.pkg({ test: 'node link.js' });
    symlinkSync(join(outside, 'x.js'), join(p.root, 'link.js'));
    expect((await p.check()).coverage).toBe('partial');
  });

  describe('target directory is resolved before reading its manager settings', () => {
    const layout = (run: string[]) => {
      const p = project(run);
      p.pkg({ test: 'root-test' });
      p.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'a-test' } }));
      return p;
    };
    it.each([
      ['npm', ['npm', '--prefix', 'packages/a', 'test']],
      ['pnpm -C', ['pnpm', '-C', 'packages/a', 'test']],
      ['pnpm --dir', ['pnpm', '--dir=packages/a', 'run', 'test']],
      ['yarn --cwd', ['yarn', '--cwd', 'packages/a', 'run', 'test']],
      ['bun --cwd', ['bun', '--cwd', 'packages/a', 'run', 'test']],
    ])('%s binds the script of the target package and its config chain', async (_name, run) => {
      const p = layout(run);
      const a = await p.binding();
      const list = sources(a.checks['test'] as CheckBinding);
      expect(list).toContain('packages/a/package.json#scripts.test');
      expect(list).not.toContain('package.json#scripts.test');
      p.pkg({ test: 'changed root' });
      expect((await p.binding()).digest).toBe(a.digest);
      p.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'changed' } }));
      expect((await p.binding()).digest).not.toBe(a.digest);
    });

    it('uses the target package config chain and enables pnpm hooks from any file in it', async () => {
      const p = layout(['pnpm', '-C', 'packages/a', 'test']);
      p.write('.npmrc', 'enable-pre-post-scripts=true\n');
      p.write('packages/a/package.json', JSON.stringify({ name: 'a', scripts: { test: 'x', posttest: 'y' } }));
      const a = await p.binding();
      const list = sources(a.checks['test'] as CheckBinding);
      expect(list).toContain('packages/a/package.json#scripts.posttest');
      expect(list).toContain('.npmrc#enable-pre-post-scripts');
      expect(list).toContain('packages/a/.npmrc#script-shell');
      p.write('packages/a/.npmrc', 'script-shell=bash\n');
      expect((await p.binding()).digest).not.toBe(a.digest);
    });

    it('applies the same resolution to check.cwd and to references inside script bodies', async () => {
      const p = project(['npm', 'test'], { cwd: 'packages/a' });
      p.write('.npmrc', 'script-shell=sh\n');
      p.write(
        'packages/a/package.json',
        JSON.stringify({ name: 'a', scripts: { test: 'npm --prefix ../b run lint' } }),
      );
      p.write('packages/b/package.json', JSON.stringify({ name: 'b', scripts: { lint: 'one' } }));
      const a = await p.binding();
      expect(sources(a.checks['test'] as CheckBinding)).toContain('packages/b/package.json#scripts.lint');
      p.write('packages/b/package.json', JSON.stringify({ name: 'b', scripts: { lint: 'two' } }));
      expect((await p.binding()).digest).not.toBe(a.digest);
      p.write('.npmrc', 'script-shell=bash\n');
      expect((await p.binding()).digest).not.toBe(a.digest);
    });
  });

  it('binds dependency-resolution fields and manager hook files for script checks', async () => {
    const fields: [string, Record<string, unknown>, string[]][] = [
      ['overrides', { overrides: { x: '1' } }, ['npm', 'test']],
      ['resolutions', { resolutions: { x: '1' } }, ['yarn', 'run', 'test']],
      ['pnpm', { pnpm: { overrides: { x: '1' } } }, ['pnpm', 'test']],
      ['config', { config: { a: 1 } }, ['npm', 'test']],
    ];
    for (const [field, value, run] of fields) {
      const p = project(run);
      p.pkg({ test: 'node t.js' });
      const a = await p.binding();
      expect(sources(a.checks['test'] as CheckBinding)).toContain(`package.json#${field}`);
      p.pkg({ test: 'node t.js' }, value);
      expect((await p.binding()).digest, field).not.toBe(a.digest);
    }
    const pnpm = project(['pnpm', 'test']);
    const before = await pnpm.binding();
    pnpm.write('.pnpmfile.cjs', 'module.exports = {}');
    expect((await pnpm.binding()).digest).not.toBe(before.digest);
    const bun = project(['bun', 'run', 'test']);
    const b0 = await bun.binding();
    bun.write('bunfig.toml', '[run]\nshell = "bun"\n');
    expect((await bun.binding()).digest).not.toBe(b0.digest);
  });

  describe('package executors are package-bin, partial', () => {
    it.each([
      ['npx', ['npx', 'vitest', 'run']],
      ['npm exec', ['npm', 'exec', '--', 'vitest']],
      ['pnpm exec', ['pnpm', 'exec', 'vitest']],
      ['pnpm dlx', ['pnpm', 'dlx', 'vitest']],
      ['yarn exec', ['yarn', 'exec', 'vitest']],
      ['yarn dlx', ['yarn', 'dlx', 'vitest@1']],
      ['bunx', ['bunx', 'vitest']],
      ['bun x', ['bun', 'x', 'vitest']],
    ])('%s', async (_name, run) => {
      const p = project(run);
      p.pkg({ test: 'x' }, { devDependencies: { vitest: '^1.0.0' } });
      const a = await p.check();
      expect(kinds(a)).toBe('package-bin');
      expect(a.coverage).toBe('partial');
      expect(sources(a)).toContain('package.json#devDependencies.vitest');
      expect(sources(a)).toContain('package.json#overrides');
      const before = (await p.binding()).digest;
      p.pkg({ test: 'x' }, { devDependencies: { vitest: '^2.0.0' } });
      expect((await p.binding()).digest).not.toBe(before);
    });
  });

  it('detects managers case-insensitively and with Windows launcher extensions', async () => {
    for (const head of ['NPM.cmd', 'Npm', 'npm.EXE', 'Pnpm.exe', 'YARN.CMD']) {
      const p = project([head, 'test']);
      expect(kinds(await p.check()), head).toBe('package-script');
    }
    expect(kinds(await project(['NPX.cmd', 'vitest']).check())).toBe('package-bin');
  });
});
