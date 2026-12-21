#!/usr/bin/env node
// Dev-only formal verification (issue #26): runs TLC on formal/budget with the pinned tla2tools.jar.
// TLC and Java are development tools: they are never product or npm dependencies.
//
//   pnpm verify:formal                 run the ci-profile checks in formal/budget/checks.json
//   pnpm verify:formal -- --full       also the larger bounds (local; may take hours)
//   pnpm verify:formal -- --fetch      download the pinned jar first (sha256-verified) if missing
//   pnpm verify:formal -- --only Budget.cfg
//   pnpm verify:formal -- --optional   missing tools print NOT_VERIFIED and exit 0 (local hooks)
//
// Env: TLA2TOOLS_JAR (jar path), FOKER_TLC_XMX (heap, default 4g), FOKER_TLC_TIMEOUT (seconds per
// check, default 1800), FOKER_TLC_WORKERS (default auto).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(readFileSync(join(root, 'formal', 'tlc.lock.json'), 'utf8'));
const modelDir = join(root, 'formal', 'budget');
const suite = JSON.parse(readFileSync(join(modelDir, 'checks.json'), 'utf8'));
const args = process.argv.slice(2);
const has = (/** @type {string} */ f) => args.includes(f);
const flagValue = (/** @type {string} */ f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const optional = has('--optional');
const jar =
  process.env['TLA2TOOLS_JAR'] || join(homedir(), '.cache', 'foker-tools', 'tla', `v${lock.version}`, 'tla2tools.jar');

/** @param {string} reason @param {string} [help] @returns {never} */
function notVerified(reason, help) {
  console.error(`NOT_VERIFIED: ${reason}`);
  if (help) console.error(help);
  process.exit(optional ? 0 : 3);
}

const sha256 = (/** @type {string} */ file) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function fetchJar() {
  mkdirSync(dirname(jar), { recursive: true });
  const part = `${jar}.part`;
  console.log(`Downloading ${lock.url}`);
  const res = await fetch(lock.url, { redirect: 'follow' });
  if (!res.ok) notVerified(`download failed: HTTP ${res.status}`);
  writeFileSync(part, Buffer.from(await res.arrayBuffer()));
  const got = sha256(part);
  if (got !== lock.sha256) {
    rmSync(part, { force: true });
    console.error(`TLC_INTEGRITY_FAILED: sha256 ${got} != pinned ${lock.sha256}; file deleted.`);
    process.exit(4);
  }
  renameSync(part, jar);
}

// 1. Java
const java = spawnSync('java', ['-version'], { encoding: 'utf8' });
if (java.error) notVerified('java was not found.', `Install a JDK ${lock.java_min}+ (dev only) and retry.`);
const major = Number(/version "(\d+)/.exec(java.stderr)?.[1] ?? 0);
if (major < lock.java_min) notVerified(`java ${major} is older than ${lock.java_min}.`);

// 2. Jar: pinned version and checksum
if (!existsSync(jar)) {
  if (has('--fetch')) await fetchJar();
  else
    notVerified(
      `no tla2tools.jar at ${jar}.`,
      `Run "pnpm verify:formal -- --fetch" (downloads v${lock.version} from the official release and checks sha256 ${lock.sha256}), or set TLA2TOOLS_JAR.`,
    );
}
const digest = sha256(jar);
if (digest !== lock.sha256) {
  console.error(`TLC_INTEGRITY_FAILED: ${jar} has sha256 ${digest}; formal/tlc.lock.json pins ${lock.sha256}.`);
  process.exit(4);
}

// 3. Checks
const xmx = process.env['FOKER_TLC_XMX'] || '4g';
const timeout = Number(process.env['FOKER_TLC_TIMEOUT'] || 1800) * 1000;
const workers = process.env['FOKER_TLC_WORKERS'] || 'auto';
const only = flagValue('--only');
const full = has('--full');
const checks = suite.checks.filter((/** @type {{cfg: string, profile: string}} */ c) =>
  only ? c.cfg === only : full || c.profile === 'ci',
);
if (!checks.length) notVerified(`no check named ${only}.`);

/** @param {string} out */
function parse(out) {
  // Last match wins: TLC prints progress lines before the final summary.
  const num = (/** @type {RegExp} */ re) => {
    const all = [...out.matchAll(new RegExp(re.source, 'g'))];
    const m = all.at(-1);
    return m ? Number((m[1] ?? '').replaceAll(',', '')) : null;
  };
  const version = /TLC2 Version (\S+)/.exec(out)?.[1] ?? null;
  const violated =
    /(?:Invariant|Action property) (\w+) is violated/.exec(out)?.[1] ??
    (/Temporal properties were violated/.test(out) ? 'temporal' : null);
  return {
    version,
    generated: num(/([\d,]+) states generated, [\d,]+ distinct states found/),
    distinct: num(/states generated, ([\d,]+) distinct states found/),
    depth: num(/depth of the complete state graph search is (\d+)/),
    completed: /Model checking completed\. No error has been found/.test(out),
    violated,
    errorText: /\*\*\*Parse Error\*\*\*|Semantic errors|TLC threw an unexpected exception/.test(out),
  };
}

/** @param {string} cfg @returns {Promise<{code: number | null, signal: string | null, out: string, seconds: number}>} */
function runTlc(cfg) {
  const meta = mkdtempSync(join(process.env['TMPDIR'] || tmpdir(), 'foker-tlc-'));
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(
      'java',
      [
        `-Xmx${xmx}`,
        '-XX:+UseParallelGC',
        '-cp',
        jar,
        'tlc2.TLC',
        '-noGenerateSpecTE',
        '-workers',
        workers,
        '-metadir',
        meta,
        '-config',
        cfg,
        suite.spec,
      ],
      { cwd: modelDir },
    );
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      // Progress lines go to stderr so long runs stay visible.
      for (const line of String(d).split('\n')) if (line.startsWith('Progress(')) process.stderr.write(`  ${line}\n`);
    });
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      rmSync(meta, { recursive: true, force: true });
      done({ code, signal, out, seconds: (Date.now() - started) / 1000 });
    });
  });
}

let failed = 0;
const results = [];
for (const check of checks) {
  process.stdout.write(`TLC ${check.cfg} (expect ${check.expect}) ... `);
  const run = await runTlc(check.cfg);
  const p = parse(run.out);
  let verdict;
  if (run.signal) verdict = `TIMEOUT after ${run.seconds.toFixed(0)}s`;
  else if (p.errorText) verdict = 'MODEL_ERROR';
  else if (check.expect === 'pass')
    verdict = p.completed && run.code === 0 ? 'OK' : `UNEXPECTED_VIOLATION ${p.violated ?? `exit ${run.code}`}`;
  else if (!p.violated) verdict = 'MISSED_VIOLATION';
  else if (check.property && p.violated !== check.property) verdict = `OTHER_VIOLATION ${p.violated}`;
  else verdict = `OK (violates ${p.violated} as expected)`;
  const ok = verdict.startsWith('OK');
  if (!ok) failed++;
  console.log(
    `${verdict}  [${p.generated ?? '?'} generated, ${p.distinct ?? '?'} distinct, depth ${p.depth ?? '?'}, ${run.seconds.toFixed(1)}s]`,
  );
  if (!ok) console.log(run.out.split('\n').slice(-60).join('\n'));
  results.push({ ...check, verdict, tlc: p.version, ...p, seconds: run.seconds });
}
const report = flagValue('--json');
if (report) writeFileSync(report, `${JSON.stringify({ tool: lock, xmx, workers, results }, null, 2)}\n`);
if (failed) {
  console.error(`FORMAL_CHECK_FAILED: ${failed} of ${checks.length} check(s).`);
  process.exit(1);
}
console.log(
  `FORMALLY_CHECKED_MODEL: ${checks.length} check(s) as expected with TLC ${results[0]?.tlc ?? lock.version}. Bounded model checking of formal/budget, not a proof of the TypeScript code.`,
);
