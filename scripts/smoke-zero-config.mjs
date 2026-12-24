// Integration smoke test of the packed @foker/install outside the monorepo (issue #23, INSTALL-001.1).
//
// Usage: node scripts/smoke-zero-config.mjs [--keep]
//
// 1. Packs every package with pack-local (the real distribution mechanism).
// 2. Installs @foker/install into a separate "runner" directory, standing in for the npx cache: the code runs
//    from outside the project, exactly as `npx @foker/install` does.
// 3. Runs the single command against temporary projects with npm and the local bundle
//    (FOKER_INSTALL_SOURCE), with no registry access for Foker packages.
// Requires `pnpm build` and `pnpm build:native`. Exits 1 on the first failure.

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProcess } from './lib/isolation.mjs';
import { packLocal } from './pack-local.mjs';

const keep = process.argv.includes('--keep');
const work = mkdtempSync(join(tmpdir(), 'foker zero config ñ '));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const shell = process.platform === 'win32';
let failures = 0;
// Temporary HOME and configuration for everything this script starts (scripts/lib/isolation.mjs).
isolateProcess(work);

/** @param {string} label @param {boolean} ok @param {string} [detail] */
function check(label, ok, detail = '') {
  if (!ok) {
    failures++;
    console.log(`FAIL ${label}${detail ? `: ${detail.slice(0, 600)}` : ''}`);
  } else console.log(`ok   ${label}`);
}

/** @param {string} path */
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));

try {
  const dist = packLocal(join(work, 'dist'));
  const bundle = json(join(dist, 'install-local.json'));
  /** @param {string} name */
  const tarball = (name) =>
    join(dist, readdirSync(dist).find((f) => f.startsWith(`${name}-0`) && f.endsWith('.tgz')) ?? `${name}.missing`);

  // Runner: @foker/install installed outside any project (stand-in for the npx cache).
  const runner = join(work, 'runner');
  mkdirSync(runner);
  const overrides = { ...bundle.overrides, '@foker/cli': `file:${tarball('foker-cli')}` };
  delete overrides['@foker/install'];
  writeFileSync(join(runner, 'package.json'), JSON.stringify({ name: 'runner', private: true, overrides }));
  /** @param {string} a */
  const q = (a) => (shell && /\s/.test(a) ? `"${a}"` : a);
  const r = spawnSync(npm, ['install', '--no-audit', '--no-fund', q(tarball('foker-install'))], {
    cwd: runner,
    shell,
    encoding: 'utf8',
  });
  check('runner install', r.status === 0, r.stderr);
  const bin = join(runner, 'node_modules', '@foker', 'install', 'dist', 'bin.js');

  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    FOKER_INSTALL_SOURCE: dist,
    XDG_CONFIG_HOME: join(work, 'xdg'),
    APPDATA: join(work, 'xdg'),
    CI: '',
  };
  for (const k of [
    'CLAUDECODE',
    'CODEX_SANDBOX',
    'CODEX_SANDBOX_NETWORK_DISABLED',
    'OPENCODE',
    'npm_config_user_agent',
  ])
    delete env[k];
  /** Runs the cached installer. */
  /** @param {string} cwd @param {string[]} args @param {NodeJS.ProcessEnv} [extra] */
  const run = (cwd, args, extra = {}) =>
    spawnSync(process.execPath, [bin, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
  /** Runs the project's own installed copy. */
  /** @param {string} cwd @param {string[]} args @param {NodeJS.ProcessEnv} [extra] */
  const local = (cwd, args, extra = {}) =>
    spawnSync(process.execPath, [join(cwd, 'node_modules', '@foker', 'install', 'dist', 'bin.js'), ...args], {
      cwd,
      env: { ...env, ...extra },
      encoding: 'utf8',
    });
  /** @param {string} name @param {Record<string, unknown> | null} [manifest] */
  const project = (name, manifest) => {
    const dir = join(work, name);
    mkdirSync(dir, { recursive: true });
    if (manifest !== null)
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest ?? { name, version: '1.0.0' }));
    return dir;
  };
  /**
   * Files under `dir`, outside node_modules and .git*, walked one directory at a time (symlinked directories
   * included; a link back to an ancestor is not followed). Replaces `readdirSync(dir, { recursive: true })`: on a macOS runner a
   * snapshot listed an existing-looking file as absent although the cached session wrote nothing (#59).
   * @param {string} dir @returns {string[]}
   */
  const files = (dir) => {
    /** @type {string[]} */
    const out = [];
    /** @param {string} rel @param {Set<string>} ancestors real paths of the directories above */
    const walk = (rel, ancestors) => {
      const real = realpathSync(join(dir, rel));
      if (ancestors.has(real)) return;
      const chain = new Set(ancestors).add(real);
      for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
        const path = rel ? join(rel, entry.name) : entry.name;
        if (!rel && (entry.name.startsWith('node_modules') || entry.name.startsWith('.git'))) continue;
        const st = statSync(join(dir, path));
        if (st.isDirectory()) walk(path, chain);
        else if (st.isFile()) out.push(path);
      }
    };
    walk('', new Set());
    return out.sort();
  };
  /** Files with size and mtime: any write changes it. */
  /** @param {string} dir */
  const snapshot = (dir) =>
    JSON.stringify(files(dir).map((p) => [p, statSync(join(dir, p)).size, statSync(join(dir, p)).mtimeMs]));
  /**
   * Paths whose entry differs between two snapshots of `dir` (added, removed or rewritten).
   * @param {string} dir
   * @param {string} before
   * @param {string} after
   */
  const changed = (dir, before, after) => {
    /** @param {string} snap */
    const entries = (snap) =>
      new Map(JSON.parse(snap).map((/** @type {[string, number, number]} */ e) => [e[0], JSON.stringify(e)]));
    const a = entries(before);
    const b = entries(after);
    return [...new Set([...a.keys(), ...b.keys()])]
      .filter((p) => a.get(p) !== b.get(p))
      .map((p) => `${a.get(p) ?? 'absent'} -> ${b.get(p) ?? `absent (exists: ${existsSync(join(dir, p))})`}`)
      .join('; ');
  };

  // 1. Single command in a directory without package.json (also: path with spaces and Unicode).
  const empty = project('sin package json', null);
  let out = run(empty, ['--non-interactive', '--language', 'es', '--host', 'claude-code']);
  check('single command, no package.json', out.status === 0 && /ready/.test(out.stdout), out.stderr + out.stdout);
  const created = json(join(empty, 'package.json'));
  check(
    'direct devDependencies added (exact)',
    created.devDependencies?.['@foker/install'] &&
      created.devDependencies?.['@foker/cli'] &&
      !/[\^~]/.test(JSON.stringify(created.devDependencies)),
  );
  check('foker bin linked', existsSync(join(empty, 'node_modules', '.bin', shell ? 'foker.cmd' : 'foker')));
  check('language persisted', /language: es/.test(readFileSync(join(empty, 'foker.config.yaml'), 'utf8')));

  // 2. Rerun: no installs, zero writes; session fast path writes nothing either.
  out = run(empty, ['--non-interactive']);
  check(
    'rerun (Foker already installed)',
    out.status === 0 && /changes: none/.test(out.stdout),
    out.stdout + out.stderr,
  );
  local(empty, ['session']);
  const snap = snapshot(empty);
  out = local(empty, ['session']);
  check('session context < 500 tokens (chars/4 estimate)', out.stdout.length / 4 < 500, String(out.stdout.length));
  const after = snapshot(empty);
  check(
    'session without changes writes nothing',
    after === snap,
    `${changed(empty, snap, after)} | ${out.stdout.slice(0, 200)}`,
  );

  // 3. Existing project with custom config and a declared, older-looking version: kept as declared.
  const custom = project('custom', { name: 'custom', version: '1.0.0', scripts: { test: 'node -e 0' } });
  out = run(custom, ['--non-interactive', '--language', 'en', '--host', 'codex']);
  check('existing project', out.status === 0, out.stderr);
  check('trust pending reported, not granted', /trust: pending/.test(out.stdout), out.stdout);
  writeFileSync(
    join(custom, 'foker.config.yaml'),
    `${readFileSync(join(custom, 'foker.config.yaml'), 'utf8')}# mine\n`,
  );
  out = local(custom, ['--non-interactive', '--host', 'opencode']);
  check(
    'custom config kept, host added on demand',
    /# mine/.test(readFileSync(join(custom, 'foker.config.yaml'), 'utf8')) && existsSync(join(custom, 'opencode.json')),
    out.stderr,
  );
  spawnSync(
    process.execPath,
    [join(custom, 'node_modules', '@foker', 'cli', 'dist', 'bin.js'), 'trust', '--yes', '--ci'],
    { cwd: custom, env: { ...env, CI: 'true' } },
  );
  out = local(custom, ['--non-interactive']);
  check('valid trust recognized, not asked again', /trust: trusted/.test(out.stdout), out.stdout);

  // 4. Nested workspace: the package that runs the command is the root.
  // npm applies `overrides` only at the workspace root: the bundle pins go there (a registry needs none).
  const mono = project('mono', { name: 'mono', private: true, workspaces: ['packages/*'], overrides });
  const web = project(join('mono', 'packages', 'web'), { name: 'web', version: '1.0.0' });
  out = run(web, ['--non-interactive', '--language', 'en', '--host', 'codex']);
  check(
    'nested workspace configured in place',
    out.status === 0 && existsSync(join(web, 'foker.config.yaml')) && !existsSync(join(mono, 'foker.config.yaml')),
    out.stderr,
  );

  // 5. Transitive dependency: a package inside node_modules is never configured.
  const dep = join(empty, 'node_modules', '@foker', 'cli');
  out = run(dep, ['status', '--json']);
  check(
    'transitive dependency is not a project',
    out.status !== 0 || !JSON.parse(out.stdout || '{}').root?.includes('node_modules'),
    out.stdout,
  );

  // 6. Package manager failure: package.json and lockfile restored byte for byte.
  const broken = project('broken', { name: 'broken', version: '1.0.0' });
  const original = readFileSync(join(broken, 'package.json'), 'utf8');
  out = run(broken, ['--non-interactive', '--language', 'en'], { FOKER_INSTALL_SOURCE: join(work, 'missing-bundle') });
  check('failure reported', out.status !== 0, out.stdout);
  check('package.json restored after failure', readFileSync(join(broken, 'package.json'), 'utf8') === original);
  out = run(broken, ['--non-interactive', '--language', 'en', '--host', 'codex']);
  check('resume after fixing the cause', out.status === 0, out.stderr);

  // 7. Offline with a warm cache: the same bundle, npm offline.
  const offline = project('offline');
  out = run(offline, ['--non-interactive', '--language', 'en', '--host', 'codex'], { npm_config_offline: 'true' });
  check('offline install from cache/bundle', out.status === 0, out.stderr);

  // 8. Concurrent single commands on one project.
  const conc = project('concurrent');
  run(conc, ['--non-interactive', '--language', 'en', '--host', 'codex']);
  const runs = await Promise.all(
    [1, 2, 3, 4].map(
      () =>
        new Promise((resolve) => {
          const child = spawn(
            process.execPath,
            [join(conc, 'node_modules', '@foker', 'install', 'dist', 'bin.js'), '--non-interactive'],
            { cwd: conc, env },
          );
          child.on('exit', (code) => resolve(code));
        }),
    ),
  );
  check(
    'concurrent runs all succeed',
    runs.every((c) => c === 0),
    JSON.stringify(runs),
  );

  // 9. Host detection from the active session signal.
  const active = project('active');
  out = run(active, ['--non-interactive', '--language', 'en'], { CLAUDECODE: '1' });
  check(
    'active host detected (CLAUDECODE)',
    /claude-code/.test(out.stdout) && existsSync(join(active, '.claude', 'settings.json')),
    out.stdout,
  );

  // 10. No lifecycle scripts: npm install --ignore-scripts behaves the same and writes nothing to the project.
  const ignore = project('ignore');
  writeFileSync(join(ignore, 'package.json'), JSON.stringify({ name: 'ignore', version: '1.0.0', overrides }));
  spawnSync(npm, ['install', '-D', '--ignore-scripts', '--no-audit', '--no-fund', q(tarball('foker-install'))], {
    cwd: ignore,
    shell,
  });
  check('install with --ignore-scripts writes no Foker files', !existsSync(join(ignore, 'foker.config.yaml')));
  out = local(ignore, ['--non-interactive', '--language', 'en', '--host', 'codex']);
  check('explicit setup after --ignore-scripts', out.status === 0, out.stderr);

  // 11. Projects that already override the Foker packages (install-local.json pasted by hand) and no
  // FOKER_INSTALL_SOURCE: npm refused the direct dependency with EOVERRIDE and pnpm looked for it in the registry.
  const pinned = { ...bundle.overrides, '@foker/cli': `file:${bundle.foker}` };
  /** @param {string} dir */
  const direct = (dir) => json(join(dir, 'package.json')).devDependencies ?? {};
  /** @param {string} cmd @param {string[]} args @param {string} cwd */
  const pm = (cmd, args, cwd) =>
    spawnSync(shell && cmd !== 'bun' ? `${cmd}.cmd` : cmd, args.map(q), {
      cwd,
      shell,
      encoding: 'utf8',
      env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
    });
  /** The package manager's own reinstall must accept the result. @type {Record<string, string[]>} */
  const reinstall = {
    npm: ['install', '--ignore-scripts', '--no-audit', '--no-fund'],
    pnpm: ['install', '--ignore-scripts', '--frozen-lockfile'],
    yarn: ['install', '--mode=skip-build'],
    bun: ['install', '--ignore-scripts'],
  };
  for (const name of ['npm', 'pnpm', 'yarn', 'bun']) {
    const version = pm(name, ['--version'], work);
    if (version.status !== 0 || (name === 'yarn' && version.stdout.startsWith('1.'))) {
      console.log(`skip existing overrides with ${name}: not available`);
      continue;
    }
    const field = name === 'yarn' ? 'resolutions' : 'overrides';
    const dir = project(`overrides ${name}`, {
      name: `overrides-${name}`,
      private: true,
      ...(name === 'pnpm' ? {} : { [field]: pinned }),
    });
    if (name === 'pnpm')
      writeFileSync(join(dir, 'pnpm-workspace.yaml'), `packages: []\noverrides: ${JSON.stringify(pinned)}\n`);
    if (name === 'yarn') {
      writeFileSync(join(dir, 'yarn.lock'), '');
      writeFileSync(join(dir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    }
    const original = json(join(dir, 'package.json'))[field];
    out = run(dir, ['--non-interactive', '--language', 'en', '--host', 'codex', '--pm', name], {
      FOKER_INSTALL_SOURCE: undefined,
    });
    check(`existing overrides (${name}): install`, out.status === 0, out.stderr + out.stdout);
    check(
      `existing overrides (${name}): kept as written and linked`,
      JSON.stringify(json(join(dir, 'package.json'))[field]) === JSON.stringify(original) &&
        Boolean(direct(dir)['@foker/install'] && direct(dir)['@foker/cli']) &&
        existsSync(join(dir, 'node_modules', '@foker', 'cli', 'dist', 'bin.js')),
      JSON.stringify(direct(dir)),
    );
    const again = pm(name, reinstall[name] ?? [], dir);
    check(`existing overrides (${name}): reinstall accepted`, again.status === 0, again.stderr + again.stdout);
  }
  // The documented manual route: the CLI tarball installed with npm first, then the installer.
  const manual = project('manual bundle', { name: 'manual', private: true, overrides: bundle.overrides });
  const cliInstall = pm(npm.replace('.cmd', ''), ['install', '--no-audit', '--no-fund', bundle.foker], manual);
  check('manual bundle: CLI installed', cliInstall.status === 0, cliInstall.stderr);
  out = run(manual, ['--non-interactive', '--language', 'en', '--host', 'codex'], { FOKER_INSTALL_SOURCE: undefined });
  check('manual bundle: installer added to an existing project', out.status === 0, out.stderr + out.stdout);
  out = run(manual, ['--non-interactive']);
  check('manual bundle: rerun changes nothing', /changes: none/.test(out.stdout), out.stdout + out.stderr);

  // 12. `pnpm dlx` starts the installer with NODE_PATH pointing at its cache: that copy is not the project's.
  const dlx = project('dlx node path');
  out = run(dlx, ['--non-interactive', '--language', 'en', '--host', 'codex'], {
    NODE_PATH: join(runner, 'node_modules'),
  });
  check(
    'NODE_PATH of the launcher: packages still installed in the project',
    out.status === 0 && Boolean(direct(dlx)['@foker/install'] && direct(dlx)['@foker/cli']),
    out.stderr + out.stdout,
  );

  // 13. Uninstall leaves only the developer's files.
  writeFileSync(join(custom, 'index.js'), 'app\n');
  out = local(custom, ['uninstall', '--purge']);
  check(
    'uninstall',
    out.status === 0 && existsSync(join(custom, 'index.js')) && !existsSync(join(custom, '.codex')),
    out.stderr + out.stdout,
  );
} catch (error) {
  failures++;
  console.log(`FAIL unexpected: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  if (keep) console.log(`kept: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
console.log(failures ? `${failures} failure(s)` : 'smoke-zero-config: all checks passed');
process.exit(failures ? 1 : 0);
