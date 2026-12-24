/**
 * scripts/verify-formal.mjs (issue #26): it must refuse a jar whose checksum differs from the pin,
 * explain missing tools, and never pass silently. TLC itself is not run here.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreSuites, derive, loadSuites, propertiesOf, traceMatrix } from '../../../scripts/lib/formal-suite.mjs';
import { realHome } from '../../../scripts/lib/isolation.mjs';

const script = resolve(__dirname, '../../../scripts/verify-formal.mjs');
const run = (env: Record<string, string>, args: string[] = []) =>
  spawnSync(process.execPath, [script, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });

describe('verify-formal runner', () => {
  it('refuses a jar that does not match the pinned sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'foker-formal-'));
    const fake = join(dir, 'tla2tools.jar');
    writeFileSync(fake, 'not the real jar');
    // The jar is checked before Java, so a tampered jar is refused even where Java is missing.
    const r = run({ TLA2TOOLS_JAR: fake });
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('TLC_INTEGRITY_FAILED');
  });

  it('explains a missing jar and fails unless --optional', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'foker-formal-')), 'absent.jar');
    const strict = run({ TLA2TOOLS_JAR: missing });
    expect(strict.status).toBe(3);
    expect(strict.stderr).toContain('NOT_VERIFIED');
    const optional = run({ TLA2TOOLS_JAR: missing }, ['--optional']);
    expect(optional.status).toBe(0);
    expect(optional.stderr).toContain('NOT_VERIFIED');
  });

  it('rejects an unknown check name', () => {
    const r = run({ TLA2TOOLS_JAR: join(tmpdir(), 'absent.jar') }, ['--only', 'Nope.cfg', '--optional']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('NOT_VERIFIED');
  });

  it('an unknown option or --help starts no check', () => {
    const wrong = run({}, ['--profle', 'fast']);
    expect(wrong.status).toBe(2);
    expect(wrong.stderr).toContain('--profle');
    for (const args of [
      ['--json', '--profle'],
      ['--profile', 'fast', '--skip'],
      ['--only', '--help'],
    ]) {
      const cut = run({}, args);
      expect(cut.status).toBe(2);
      expect(cut.stderr).toContain('without a value');
    }
    const help = run({}, ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--profile extended');
    expect(help.stdout).not.toContain('Profile ');
  });

  it('the weekly job checks apart what it skips', () => {
    const workflow = readFileSync(resolve(__dirname, '../../../.github/workflows/formal.yml'), 'utf8');
    const skipped = [...workflow.matchAll(/--skip ([\w.]+)/g)].map((m) => m[1]);
    expect(skipped).toEqual(['Autonomy.cfg']);
    for (const cfg of skipped) expect(workflow).toContain(`--profile deep --only ${cfg}`);
  });

  it('rejects an unknown profile', () => {
    const r = run({ TLA2TOOLS_JAR: join(tmpdir(), 'absent.jar') }, ['--profile', 'nope', '--optional']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('NOT_VERIFIED');
  });
});

// --fetch is exercised with a stub curl on PATH: no network, no real download. POSIX only (the stub
// is a shell script); the runner itself is platform-neutral.
const lockFile = JSON.parse(readFileSync(resolve(__dirname, '../../../formal/tlc.lock.json'), 'utf8'));
// Real home on purpose, read only: the TLA+ jar a developer already downloaded; tests run with a temporary HOME.
const realJar = join(realHome(), '.cache', 'foker-tools', 'tla', `v${lockFile.version}`, 'tla2tools.jar');
const posix = process.platform !== 'win32';

function stubCurl(mode: 'fail-partial' | 'corrupt' | 'copy', source = ''): string {
  const bin = mkdtempSync(join(tmpdir(), 'foker-curl-'));
  const body =
    mode === 'fail-partial'
      ? 'printf partial > "$out"; exit 18'
      : mode === 'corrupt'
        ? 'printf corrupt > "$out"; exit 0'
        : `sleep 0.2; cp "${source}" "$out"; exit 0`;
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then out="$2"; shift; fi; shift; done\n${body}\n`,
  );
  chmodSync(join(bin, 'curl'), 0o755);
  return bin;
}

const fetchEnv = (bin: string, jar: string) => ({
  PATH: `${bin}:${process.env['PATH'] ?? ''}`,
  TLA2TOOLS_JAR: jar,
});

describe.skipIf(!posix)('verify-formal --fetch (stub curl, no network)', () => {
  it('keeps formal/tlc.lock.json identical to the pin in the runner', () => {
    const src = readFileSync(script, 'utf8');
    for (const key of ['version', 'url', 'sha256'] as const) expect(src).toContain(`${key}: '${lockFile[key]}'`);
    expect(src).toContain(`java_min: ${lockFile.java_min}`);
    expect(lockFile.url.startsWith('https://github.com/tlaplus/tlaplus/releases/download/')).toBe(true);
  });

  it('publishes nothing when the download is interrupted', () => {
    const dest = mkdtempSync(join(tmpdir(), 'foker-fetch-'));
    const jar = join(dest, 'tla2tools.jar');
    const r = run(fetchEnv(stubCurl('fail-partial'), jar), ['--fetch']);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('nothing was published');
    expect(existsSync(jar)).toBe(false);
    expect(readdirSync(dest)).toEqual([]);
  });

  it('publishes nothing when the download is corrupted', () => {
    const dest = mkdtempSync(join(tmpdir(), 'foker-fetch-'));
    const jar = join(dest, 'tla2tools.jar');
    const r = run(fetchEnv(stubCurl('corrupt'), jar), ['--fetch']);
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('TLC_INTEGRITY_FAILED');
    expect(existsSync(jar)).toBe(false);
    expect(readdirSync(dest)).toEqual([]);
  });

  it.skipIf(!existsSync(realJar))(
    'concurrent fetches publish one verified jar and leave no temporary files',
    async () => {
      const dest = join(mkdtempSync(join(tmpdir(), 'foker-fetch-')), 'nested');
      mkdirSync(dest);
      const jar = join(dest, 'tla2tools.jar');
      const env = { ...process.env, ...fetchEnv(stubCurl('copy', realJar), jar) };
      const codes = await Promise.all(
        [0, 1, 2, 3].map(
          () =>
            new Promise<number | null>((done) => {
              const child = spawn(process.execPath, [script, '--fetch', '--only', 'Nope.cfg', '--optional'], {
                env,
                stdio: 'ignore',
              });
              child.on('exit', (code) => done(code));
            }),
        ),
      );
      expect(codes).toEqual([0, 0, 0, 0]);
      expect(createHash('sha256').update(readFileSync(jar)).digest('hex')).toBe(lockFile.sha256);
      expect(readdirSync(dest)).toEqual(['tla2tools.jar']);
    },
  );
});

describe('formal profiles (formal/budget/checks.json)', () => {
  const dir = resolve(__dirname, '../../../formal/budget');
  const suite = JSON.parse(readFileSync(join(dir, 'checks.json'), 'utf8')) as {
    checks: { cfg: string; expect: 'pass' | 'violation'; profiles: string[] }[];
  };
  /** Names listed under INVARIANTS and PROPERTIES in a TLC configuration. */
  const properties = (cfg: string) => {
    const names: string[] = [];
    let inList = false;
    for (const line of readFileSync(join(dir, cfg), 'utf8').split('\n')) {
      if (/^(INVARIANTS|PROPERTIES)\b/.test(line)) inList = true;
      else if (/^[A-Z]/.test(line)) inList = false;
      else if (inList && line.trim()) names.push(line.trim());
    }
    return names.sort();
  };

  const profiles = JSON.parse(readFileSync(resolve(dir, '../profiles.json'), 'utf8')) as Record<
    string,
    { about: string; check_timeout_s: number }
  >;

  it('declares the four gate profiles and uses only declared ones', () => {
    expect(Object.keys(profiles)).toEqual(expect.arrayContaining(['fast', 'standard', 'deep', 'release']));
    for (const c of suite.checks) for (const p of c.profiles) expect(Object.keys(profiles)).toContain(p);
  });

  it('keeps every negative control in every gate profile', () => {
    const controls = suite.checks
      .filter((c) => c.expect === 'violation')
      .map((c) => c.cfg)
      .sort();
    expect(controls).toEqual([
      'AutonomyControlAgentunblock.cfg',
      'AutonomyControlAutoreopen.cfg',
      'AutonomyControlEnforcedgrant.cfg',
      'AutonomyControlExpired.cfg',
      'AutonomyControlNobudget.cfg',
      'AutonomyControlNoevidence.cfg',
      'AutonomyControlNofence.cfg',
      'AutonomyControlNolease.cfg',
      'AutonomyControlNolimit.cfg',
      'AutonomyControlRacyuses.cfg',
      'AutonomyControlReset.cfg',
      'AutonomyControlSelftrust.cfg',
      'AutonomyControlSerial.cfg',
      'AutonomyControlTrustapproves.cfg',
      'AutonomyControlUnbound.cfg',
      'AutonomyControlUniversal.cfg',
      'AutonomyGrantsControlAnyhost.cfg',
      'AutonomyGrantsControlAnyitem.cfg',
      'AutonomyGrantsControlAnystate.cfg',
      'AutonomyGrantsControlDup.cfg',
      'AutonomyGrantsControlNobudget.cfg',
      'AutonomyGrantsControlNochecks.cfg',
      'AutonomyGrantsControlNolease.cfg',
      'AutonomyGrantsControlNoraise.cfg',
      'AutonomyGrantsControlNorequeue.cfg',
      'BudgetFeasibleNoReserve.cfg',
      'BudgetFeasibleThreshold.cfg',
      'BudgetImportNoCheck.cfg',
      'BudgetMultiNoLock.cfg',
      'BudgetNoLock.cfg',
      'BudgetPreFix.cfg',
    ]);
    for (const profile of ['fast', 'standard', 'deep', 'release'])
      expect(
        suite.checks
          .filter((c) => c.expect === 'violation' && c.profiles.includes(profile))
          .map((c) => c.cfg)
          .sort(),
      ).toEqual(controls);
  });

  it('smaller domains check exactly the same properties as the deep core', () => {
    const core = properties('BudgetCore.cfg');
    expect(core.length).toBeGreaterThan(15);
    expect(properties('BudgetFast.cfg')).toEqual(core);
    expect(properties('BudgetStandard.cfg')).toEqual(core);
    expect(properties('BudgetUpgradeFast.cfg')).toEqual(properties('BudgetUpgrade.cfg'));
    expect(properties('BudgetImportFast.cfg')).toEqual(properties('BudgetImport.cfg'));
    expect(properties('BudgetMultiAdaptive.cfg')).toEqual(properties('BudgetMulti.cfg'));
    expect(properties('AutonomyGrantsFast.cfg')).toEqual(properties('AutonomyGrants.cfg'));
    expect(properties('AutonomyGrantsStandard.cfg')).toEqual(properties('AutonomyGrants.cfg'));
  });
});

describe('models of formal/core', () => {
  const root = resolve(__dirname, '../../..');
  const core = coreSuites(root);
  const cfg = (name: string) => propertiesOf(readFileSync(join(root, 'formal/core', name), 'utf8'));
  type Trace = { property: string; requirement: string; code: string[]; tests: string[]; no_mutant?: string };

  it.each(core.map((m) => [m.model, m] as const))(
    '%s: every property is traced to code and tests that exist',
    (_, m) => {
      const checked = new Set<string>();
      for (const c of m.configs) for (const n of Object.values(cfg(c.cfg)).flat()) if (n !== 'TypeOK') checked.add(n);
      const trace = m.trace as Trace[];
      expect(trace.map((t) => t.property).sort()).toEqual([...checked].sort());
      for (const t of trace) {
        expect(t.requirement.length).toBeGreaterThan(20);
        expect(t.code.length).toBeGreaterThan(0);
        for (const ref of [...t.code, ...t.tests]) {
          const [file, text] = [ref.slice(0, ref.indexOf('#')), ref.slice(ref.indexOf('#') + 1)];
          expect(readFileSync(join(root, file), 'utf8').includes(text), ref).toBe(true);
        }
        // A property that no known defect violates may be vacuous: that needs a stated reason.
        const mutants = m.mutants.filter((x: { violates: string }) => x.violates === t.property);
        if (mutants.length === 0) expect(t.no_mutant, `${m.model}.${t.property} has no mutant`).toMatch(/.{20}/);
        else expect(t.no_mutant).toBeUndefined();
      }
    },
  );

  it.each(core.map((m) => [m.model, m] as const))('%s: a smaller profile never checks fewer properties', (_, m) => {
    const safety = m.configs
      .map((c: { cfg: string }) => cfg(c.cfg))
      .filter((p: ReturnType<typeof cfg>) => p.properties.length === 0 || p.invariants.length > 2);
    for (const p of safety) expect(new Set(p.invariants)).toEqual(new Set(safety[0]?.invariants));
    // Each profile checks every property of the model, in a domain of its own size.
    const all = new Set(m.trace.map((t: Trace) => t.property));
    for (const profile of ['standard', 'deep', 'release']) {
      const configs = m.configs.filter((c: { profiles: string[] }) => c.profiles.includes(profile));
      const seen = new Set(configs.flatMap((c: { cfg: string }) => Object.values(cfg(c.cfg)).flat()));
      for (const name of all) expect(seen, `${m.model} ${profile}`).toContain(name);
    }
  });

  it('runs every mutant and witness in every gate profile, also in fast', () => {
    const checks = loadSuites(root, mkdtempSync(join(tmpdir(), 'foker-formal-')));
    const derived = checks.filter((c) => c.kind !== 'config' && c.dir.endsWith('core'));
    expect(derived.length).toBeGreaterThan(80);
    for (const c of derived) expect(c.profiles).toEqual(['fast', 'standard', 'deep', 'release']);
    expect(new Set(checks.map((c) => c.id)).size).toBe(checks.length);
  });

  it('a derived configuration checks one property with the changed constant', () => {
    const base = 'SPECIFICATION Spec\nCONSTANTS\n  Variant = "ok"\n  N = 2\nINVARIANTS\n  A\n  B\n';
    const text = derive(base, { Variant: '"bad"' }, 'B', true);
    expect(propertiesOf(text)).toEqual({ invariants: ['B'], properties: [] });
    expect(text).toContain('Variant = "bad"');
    expect(() => derive(base, { Missing: '1' }, 'B', true)).toThrow(/Missing/);
  });

  it('docs/formal/traceability.md is the table of the manifests', () => {
    // To renew it: node scripts/verify-formal.mjs --matrix
    const doc = readFileSync(join(root, 'docs/formal/traceability.md'), 'utf8');
    expect(doc).toContain(traceMatrix(root));
  });

  it('CI runs the models when any modelled source changes', () => {
    const workflow = readFileSync(join(root, '.github/workflows/formal.yml'), 'utf8');
    const globs = [...workflow.matchAll(/^ {6}- (\S+)$/gm)].map((x) => x[1] ?? '');
    for (const m of core)
      for (const file of m.source as string[]) {
        const hit = globs.some((g) => (g.endsWith('/**') ? file.startsWith(g.slice(0, -2)) : g === file));
        expect(hit, file).toBe(true);
      }
  });
});
