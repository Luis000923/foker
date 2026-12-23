#!/usr/bin/env node
// Dev-only formal verification (issue #26): runs TLC on formal/budget with the pinned tla2tools.jar.
// TLC and Java are development tools: they are never product or npm dependencies.
//
//   pnpm verify:formal                 STANDARD profile (related PRs; target under 10 minutes)
//   pnpm verify:formal:fast            FAST profile (local development; target under 60 seconds)
//   pnpm verify:formal:full            EXHAUSTIVE profile (schedule, manual, before releases)
//   pnpm verify:formal -- --profile extended   larger bounds that have not finished yet (hours)
//   (--full is kept as an alias of --profile exhaustive)
//   pnpm verify:formal -- --fetch      download the pinned jar first (sha256-verified) if missing;
//                                      needs curl (dev only), publishes atomically, never a bad file
//   pnpm verify:formal -- --only Budget.cfg
//   pnpm verify:formal -- --optional   missing tools print NOT_VERIFIED and exit 0 (local hooks)
//
// Env: TLA2TOOLS_JAR (jar path), FOKER_TLC_XMX (heap, default 4g), FOKER_TLC_TIMEOUT (seconds per
// check, default 1800), FOKER_TLC_WORKERS (default auto).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The pin lives in code: the download URL never comes from file data. formal/tlc.lock.json documents
// it for humans and tools and must match exactly (checked below and in tests).
const PIN = Object.freeze({
  version: '1.8.0',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar',
  sha256: 'b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7',
  java_min: 11,
});
const lock = JSON.parse(readFileSync(join(root, 'formal', 'tlc.lock.json'), 'utf8'));
const modelDir = join(root, 'formal', 'budget');
const suite = JSON.parse(readFileSync(join(modelDir, 'checks.json'), 'utf8'));
const args = process.argv.slice(2);
const has = (/** @type {string} */ f) => args.includes(f);
const flagValue = (/** @type {string} */ f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const optional = has('--optional');
const jar =
  process.env['TLA2TOOLS_JAR'] || join(homedir(), '.cache', 'foker-tools', 'tla', `v${PIN.version}`, 'tla2tools.jar');

/** @param {string} reason @param {string} [help] @returns {never} */
function notVerified(reason, help) {
  console.error(`NOT_VERIFIED: ${reason}`);
  if (help) console.error(help);
  process.exit(optional ? 0 : 3);
}

const sha256 = (/** @type {string} */ file) => createHash('sha256').update(readFileSync(file)).digest('hex');

if (['version', 'url', 'sha256', 'java_min'].some((k) => lock[k] !== PIN[/** @type {keyof typeof PIN} */ (k)]))
  notVerified('formal/tlc.lock.json does not match the pin in scripts/verify-formal.mjs; update both together.');

/**
 * Downloads the pinned jar with curl into a private temporary directory next to the destination,
 * checks its sha256 and publishes it with an atomic rename. Network bytes never pass through this
 * process. An interrupted, truncated or corrupted download is never published; the temporary
 * directory is always removed. Concurrent fetches each use their own directory and publish the same
 * verified bytes, so the last rename wins harmlessly.
 * @returns {{ code: 0 | 3 | 4, message?: string }}
 */
function fetchJar() {
  mkdirSync(dirname(jar), { recursive: true });
  const dir = mkdtempSync(join(dirname(jar), '.fetch-'));
  const part = join(dir, 'tla2tools.jar');
  try {
    console.log(`Downloading ${PIN.url}`);
    const curl = spawnSync(
      'curl',
      [
        '--fail',
        '--silent',
        '--show-error',
        '--location',
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '--tlsv1.2',
        '--retry',
        '2',
        '--max-time',
        '900',
        '--output',
        part,
        PIN.url,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    );
    if (curl.error) return { code: 3, message: 'curl was not found: install curl (dev only) or set TLA2TOOLS_JAR.' };
    if (curl.status !== 0 || !existsSync(part))
      return { code: 3, message: `download failed (curl exit ${curl.status ?? curl.signal}); nothing was published.` };
    const got = sha256(part);
    if (got !== PIN.sha256)
      return {
        code: 4,
        message: `TLC_INTEGRITY_FAILED: download has sha256 ${got}, pinned ${PIN.sha256}; nothing was published.`,
      };
    try {
      renameSync(part, jar);
    } catch (error) {
      // Windows refuses to replace a jar that another process has open: accept it if it is the pin.
      if (!existsSync(jar) || sha256(jar) !== PIN.sha256) throw error;
    }
    return { code: 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 1. Jar: pinned version and checksum
if (!existsSync(jar)) {
  if (has('--fetch')) {
    const fetched = fetchJar();
    if (fetched.code === 4) {
      console.error(fetched.message);
      process.exit(4);
    }
    if (fetched.code === 3) notVerified(fetched.message ?? 'download failed.');
  } else
    notVerified(
      `no tla2tools.jar at ${jar}.`,
      `Run "pnpm verify:formal -- --fetch" (downloads v${PIN.version} from the official release and checks sha256 ${PIN.sha256}), or set TLA2TOOLS_JAR.`,
    );
}
const digest = sha256(jar);
if (digest !== PIN.sha256) {
  console.error(`TLC_INTEGRITY_FAILED: ${jar} has sha256 ${digest}; the pin is ${PIN.sha256}.`);
  process.exit(4);
}

// 2. Java
// The JVM keeps its performance counters in /tmp/hsperfdata_<user> whatever TMPDIR says: off, nothing reads them.
const NO_PERF_DATA = '-XX:-UsePerfData';
const java = spawnSync('java', [NO_PERF_DATA, '-version'], { encoding: 'utf8' });
if (java.error) notVerified('java was not found.', `Install a JDK ${PIN.java_min}+ (dev only) and retry.`);
const major = Number(/version "(\d+)/.exec(java.stderr)?.[1] ?? 0);
if (major < PIN.java_min) notVerified(`java ${major} is older than ${PIN.java_min}.`);

// 3. Checks
const xmx = process.env['FOKER_TLC_XMX'] || '4g';
const timeout = Number(process.env['FOKER_TLC_TIMEOUT'] || 1800) * 1000;
const workers = process.env['FOKER_TLC_WORKERS'] || 'auto';
const only = flagValue('--only');
const profile = has('--full') ? 'exhaustive' : (flagValue('--profile') ?? 'standard');
if (!Object.hasOwn(suite.profiles, profile))
  notVerified(`unknown profile ${profile}; use one of ${Object.keys(suite.profiles).join(', ')}.`);
const checks = suite.checks.filter((/** @type {{cfg: string, profiles: string[]}} */ c) =>
  only ? c.cfg === only : c.profiles.includes(profile),
);
if (!checks.length) notVerified(`no check named ${only}.`);
console.log(`Profile ${only ? `--only ${only}` : profile}: ${suite.profiles[profile] ?? ''}`);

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
    /Temporal property (\w+) was violated/.exec(out)?.[1] ??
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

/** Peak resident set size of a process in MiB (Linux /proc only; null elsewhere). @param {number | undefined} pid */
function peakRssMb(pid) {
  if (platform() !== 'linux' || pid === undefined) return null;
  try {
    const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/** @param {string} cfg @param {string} spec @returns {Promise<{code: number | null, signal: string | null, out: string, seconds: number, peak_rss_mb: number | null}>} */
function runTlc(cfg, spec) {
  const meta = mkdtempSync(join(process.env['TMPDIR'] || tmpdir(), 'foker-tlc-'));
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(
      'java',
      [
        NO_PERF_DATA,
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
        spec,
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
    // VmHWM is the peak RSS so far; sample it until the JVM exits.
    let peak = /** @type {number | null} */ (null);
    const sampler = setInterval(() => {
      const v = peakRssMb(child.pid);
      if (v !== null) peak = Math.max(peak ?? 0, v);
    }, 1000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearInterval(sampler);
      rmSync(meta, { recursive: true, force: true });
      done({ code, signal, out, seconds: (Date.now() - started) / 1000, peak_rss_mb: peak });
    });
  });
}

let failed = 0;
const results = [];
for (const check of checks) {
  process.stdout.write(`TLC ${check.cfg} (expect ${check.expect}) ... `);
  const run = await runTlc(check.cfg, check.spec ?? suite.spec);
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
    `${verdict}  [${p.generated ?? '?'} generated, ${p.distinct ?? '?'} distinct, depth ${p.depth ?? '?'}, ${run.seconds.toFixed(1)}s, peak RSS ${run.peak_rss_mb ?? '?'} MiB]`,
  );
  if (!ok) console.log(run.out.split('\n').slice(-60).join('\n'));
  results.push({ ...check, verdict, tlc: p.version, ...p, seconds: run.seconds, peak_rss_mb: run.peak_rss_mb });
}
const report = flagValue('--json');
if (report)
  writeFileSync(
    report,
    `${JSON.stringify({ tool: PIN, profile: only ? null : profile, xmx, workers, results }, null, 2)}\n`,
  );
if (failed) {
  console.error(`FORMAL_CHECK_FAILED: ${failed} of ${checks.length} check(s).`);
  process.exit(1);
}
console.log(
  `FORMALLY_CHECKED_MODEL (${only ? only : profile}): ${checks.length} check(s) as expected with TLC ${results[0]?.tlc ?? PIN.version}. Bounded model checking of formal/budget, not a proof of the TypeScript code.`,
);
