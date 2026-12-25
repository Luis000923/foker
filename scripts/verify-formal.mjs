#!/usr/bin/env node
// Dev-only formal verification: runs TLC on every model of formal/ with the pinned tla2tools.jar.
// TLC and Java are development tools: they are never product or npm dependencies.
//
//   pnpm verify:formal:fast            FAST: every pull request, local work
//   pnpm verify:formal                 STANDARD: integrations into main
//   pnpm verify:formal:deep            DEEP: weekly, manual (--full and --profile exhaustive are aliases)
//   pnpm verify:formal:release         RELEASE: before publishing
//   pnpm verify:formal -- --profile extended   larger bounds that have not finished yet (hours)
//   pnpm verify:formal -- --fetch      download the pinned jar first (sha256-verified) if missing;
//                                      needs curl (dev only), publishes atomically, never a bad file
//   pnpm verify:formal -- --only Budget.cfg | TaskTxn | TaskTxn:nomarker    one check, or one model
//   pnpm verify:formal -- --skip Autonomy.cfg   leaves one check out, and says so
//   pnpm verify:formal -- --optional   missing tools print NOT_VERIFIED and exit 0 (local hooks)
//   pnpm verify:formal -- --json FILE --traces DIR
//
// A check is a configuration that must pass, a mutant (a known defect that must violate one named
// property) or a witness (an interesting state that must be reachable). Mutants and witnesses come
// from formal/core/<Model>.checks.json. An action that never happens in a profile is a failure.
//
// Env: TLA2TOOLS_JAR (jar path), FOKER_TLC_TIMEOUT (seconds per check, default of the profile),
// FOKER_TLC_JOBS (small checks at the same time), FOKER_TLC_SMALL_XMX (their heap, default 1g),
// FOKER_TLC_XMX (heap of a large check, default 4g), FOKER_TLC_WORKERS (its workers, default auto),
// FOKER_TLC_HEAVY_JOBS (large checks at the same time, after the small ones, default 1),
// FOKER_TLC_STATES (where TLC writes its states: a disk with some 10 GB free, default ~/.cache/foker-tools/tla/states).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, freemem, homedir, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deadActions, loadSuites, takenActions, traceMatrix } from './lib/formal-suite.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The pin lives in code: the download URL never comes from file data. formal/tlc.lock.json documents
// it for humans and tools and must match exactly (checked below and in tests).
const PIN = Object.freeze({
  version: '1.7.4',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar',
  sha256: '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88',
  java_min: 11,
});
const lock = JSON.parse(readFileSync(join(root, 'formal', 'tlc.lock.json'), 'utf8'));
const profiles = JSON.parse(readFileSync(join(root, 'formal', 'profiles.json'), 'utf8'));
const args = process.argv.slice(2);
const has = (/** @type {string} */ f) => args.includes(f);
const flagValue = (/** @type {string} */ f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const usage = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  .split('\n')
  .slice(1)
  .filter((_line, i, all) => all.slice(0, i + 1).every((l) => l.startsWith('//')))
  .map((line) => line.slice(3))
  .join('\n');
const VALUED = ['--profile', '--only', '--skip', '--json', '--traces'];
const PLAIN = ['--', '--full', '--fetch', '--optional', '--matrix', '--help'];
// A wrong option must not start minutes of work.
let unknown;
for (let i = 0; i < args.length && unknown === undefined; i++) {
  const arg = args[i] ?? '';
  if (VALUED.includes(arg)) {
    i += 1;
    if (!args[i] || args[i]?.startsWith('--')) unknown = `${arg} without a value`;
  } else if (!PLAIN.includes(arg)) unknown = arg;
}
if (unknown !== undefined || has('--help')) {
  if (unknown !== undefined) console.error(`Unknown option: ${unknown}\n`);
  console.log(usage);
  process.exit(unknown === undefined ? 0 : 2);
}
const optional = has('--optional');
if (has('--matrix')) {
  // Renews the table of docs/formal/traceability.md. Needs neither Java nor TLC.
  const doc = join(root, 'docs', 'formal', 'traceability.md');
  const text = readFileSync(doc, 'utf8');
  writeFileSync(doc, `${text.slice(0, text.indexOf('\n## ') + 1)}${traceMatrix(root)}`);
  process.exit(0);
}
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
const only = flagValue('--only');
const asked = has('--full') ? 'deep' : (flagValue('--profile') ?? 'standard');
const profile = asked === 'exhaustive' ? 'deep' : asked;
if (!Object.hasOwn(profiles, profile))
  notVerified(`unknown profile ${profile}; use one of ${Object.keys(profiles).join(', ')}.`);
// Large models get the whole machine one at a time; the small ones (most) share it.
const xmx = process.env['FOKER_TLC_XMX'] || '4g';
const smallXmx = process.env['FOKER_TLC_SMALL_XMX'] || '1g';
const timeout = Number(process.env['FOKER_TLC_TIMEOUT'] || profiles[profile].check_timeout_s) * 1000;
const threads = availableParallelism();
const jobs = Math.max(1, Number(process.env['FOKER_TLC_JOBS']) || Math.min(8, Math.ceil(threads / 2)));
const heavyJobs = Math.max(1, Number(process.env['FOKER_TLC_HEAVY_JOBS']) || 1);
const workers =
  process.env['FOKER_TLC_WORKERS'] || (heavyJobs > 1 ? String(Math.max(1, Math.floor(threads / heavyJobs))) : 'auto');
const generated = mkdtempSync(join(process.env['TMPDIR'] || tmpdir(), 'foker-tlc-cfg-'));
process.on('exit', () => rmSync(generated, { recursive: true, force: true }));
const all = loadSuites(root, generated);
// --only takes one check whatever its profile, or the checks of one model in the profile.
const skip = flagValue('--skip');
if (skip && !all.some((c) => c.id === skip)) notVerified(`no check named ${skip}.`);
const checks = all.filter(
  (c) => c.id !== skip && ((only && c.id === only) || ((!only || c.model === only) && c.profiles.includes(profile))),
);
if (!checks.length) notVerified(only === skip ? `--only and --skip name the same check.` : `no check named ${only}.`);
if (skip) console.log(`NOT CHECKED in this run: ${skip} (--skip)`);
console.log(`Profile ${only ? `--only ${only}` : profile}: ${profiles[profile].about}`);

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
    taken: takenActions(out),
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

// TLC writes gigabytes of states there. Not the temporary folder: on many systems it is memory, and a full one ends TLC.
const stateDir = process.env['FOKER_TLC_STATES'] || join(homedir(), '.cache', 'foker-tools', 'tla', 'states');
mkdirSync(stateDir, { recursive: true });
// The longest go first, so nothing long starts at the end. The times of the last run on this computer only decide the
// order: every check runs again. Without them, temporal properties and then the other configurations are the slow ones.
const timesFile = join(dirname(stateDir), 'times.json');
/** @type {Record<string, number>} */
let times = {};
try {
  times = JSON.parse(readFileSync(timesFile, 'utf8'));
} catch {}
const guess = (/** @type {import('./lib/formal-suite.mjs').Check} */ c) =>
  times[c.id] ?? (c.expect !== 'pass' ? 1 : /Live/.test(c.id) ? 30 : 10);
// Where the computer has room two large checks run beside the small ones, and take every thread once those have ended.
// Outside FAST the small ones are not so small: fewer at once end sooner than all of them fighting for the cores.
const together = jobs > 4 && !process.env['FOKER_TLC_WORKERS'] && !process.env['FOKER_TLC_HEAVY_JOBS'];
let small = 0;
/** @param {import('./lib/formal-suite.mjs').Check} check @returns {Promise<{code: number | null, signal: string | null, out: string, seconds: number, peak_rss_mb: number | null}>} */
function runTlc(check) {
  const meta = mkdtempSync(join(stateDir, 'foker-tlc-'));
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(
      'java',
      [
        NO_PERF_DATA,
        // In a short check the full compiler costs more than it gives. Most mutants stop at once, at the violation.
        ...(guess(check) > 8 ? [] : ['-XX:TieredStopAtLevel=1']),
        `-Xmx${check.heavy ? xmx : smallXmx}`,
        '-XX:+UseParallelGC',
        // Eight processes with a collector thread per core each spend their time waiting for each other.
        `-XX:ParallelGCThreads=${check.heavy ? Math.max(2, Math.floor(threads / heavyJobs / 2)) : 2}`,
        // TLC unpacks its standard modules there under fixed names: two processes must not share it.
        `-Djava.io.tmpdir=${meta}`,
        '-cp',
        jar,
        'tlc2.TLC',
        '-workers',
        check.heavy ? (together && small > 0 ? '4' : workers) : check.expect === 'pass' ? '2' : '1',
        ...(check.coverage ? ['-coverage', '1'] : []),
        // Temporal properties are checked once, on the whole graph, and not again and again while it grows.
        ...(check.expect === 'pass' ? ['-lncheck', 'final'] : []),
        '-metadir',
        meta,
        '-config',
        check.path,
        check.spec,
      ],
      { cwd: check.dir },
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
/** @type {Record<string, unknown>[]} */
const results = [];
/** @type {Map<string, Map<string, number>[]>} actions taken in each configuration that measures the coverage of a model */
const coverage = new Map();
// Without --traces, a private folder that only exists when there is something to keep.
let traces = flagValue('--traces');

/** @param {import('./lib/formal-suite.mjs').Check} check */
async function verify(check) {
  const run = await runTlc(check);
  const p = parse(run.out);
  let verdict;
  if (run.signal) verdict = `TIMEOUT after ${run.seconds.toFixed(0)}s`;
  else if (p.errorText) verdict = 'MODEL_ERROR';
  else if (check.expect === 'pass')
    verdict =
      p.completed && run.code === 0
        ? 'OK'
        : p.violated
          ? `UNEXPECTED_VIOLATION ${p.violated}`
          : `BROKEN_RUN exit ${run.code}`;
  // TLC ends with 12 (safety) or 13 (temporal) when a property fails; any other code is a run that broke.
  else if (p.violated && run.code !== 12 && run.code !== 13) verdict = `MODEL_ERROR exit ${run.code}`;
  else if (!p.violated) verdict = check.kind === 'witness' ? 'UNREACHABLE' : 'MISSED_VIOLATION';
  else if (check.property && p.violated !== check.property && !(p.violated === 'temporal' && check.temporal))
    verdict = `OTHER_VIOLATION ${p.violated}`;
  else
    verdict = check.kind === 'witness' ? 'OK (reached)' : `OK (violates ${check.property ?? p.violated} as expected)`;
  const ok = verdict.startsWith('OK');
  if (!ok) failed++;
  if (ok && check.coverage) coverage.set(check.model, [...(coverage.get(check.model) ?? []), p.taken]);
  console.log(
    `TLC ${check.id} (expect ${check.expect}) ... ${verdict}  [${p.generated ?? '?'} generated, ${p.distinct ?? '?'} distinct, depth ${p.depth ?? '?'}, ${run.seconds.toFixed(1)}s, peak RSS ${run.peak_rss_mb ?? '?'} MiB]`,
  );
  if (!ok) {
    // The whole counterexample is kept: it is the input of the reproduction test.
    traces = resolve(traces ?? mkdtempSync(join(tmpdir(), 'foker-formal-traces-')));
    mkdirSync(traces, { recursive: true });
    const file = join(traces, `${check.id.replace(/[^\w.-]/g, '-')}.txt`);
    writeFileSync(file, run.out);
    console.log(`${run.out.split('\n').slice(-60).join('\n')}\nFull trace: ${file}`);
  }
  const { path: _path, dir: _dir, ...named } = check;
  results.push({
    ...named,
    verdict,
    tlc: p.version,
    ...p,
    taken: Object.fromEntries(p.taken),
    seconds: run.seconds,
    peak_rss_mb: run.peak_rss_mb,
  });
}

const begun = Date.now();
/** @param {boolean} heavy @param {number} at_once */
const pool = async (heavy, at_once) => {
  if (!heavy) small = at_once;
  const queue = checks.filter((c) => c.heavy === heavy).sort((a, b) => guess(b) - guess(a));
  await Promise.all(
    Array.from({ length: at_once }, async (_, lane) => {
      while (queue.length) {
        // A second large check only starts with memory for it; the first lane goes on alone.
        if (heavy && lane > 0 && freemem() < 5 * 2 ** 30) return;
        await verify(/** @type {import('./lib/formal-suite.mjs').Check} */ (queue.shift()));
      }
      if (!heavy) small--;
    }),
  );
};
if (together) await Promise.all([pool(false, profile === 'fast' ? jobs : jobs - 3), pool(true, 2)]);
else {
  await pool(false, jobs);
  await pool(true, heavyJobs);
}
for (const r of results) if (String(r['verdict']).startsWith('OK')) times[String(r['id'])] = Number(r['seconds']);
try {
  writeFileSync(`${timesFile}.${process.pid}`, JSON.stringify(times));
  renameSync(`${timesFile}.${process.pid}`, timesFile);
} catch {}

// An action that never happens makes the invariants say nothing about it. Coverage slows TLC down by a third, so one
// configuration of FAST measures it for each model, in every profile.
if (!only)
  for (const [model, reports] of coverage) {
    const allowed = new Set(all.find((c) => c.model === model)?.mutant_only_actions ?? []);
    const never = deadActions(reports).filter((a) => !allowed.has(a));
    if (never.length) {
      failed++;
      console.log(`DEAD_ACTIONS ${model}: ${never.join(', ')} never happen in this profile.`);
    }
  }
const total = (Date.now() - begun) / 1000;
const peak = Math.max(0, ...results.map((r) => Number(r['peak_rss_mb'] ?? 0)));
const states = results.reduce((n, r) => n + Number(r['distinct'] ?? 0), 0);
console.log(`${checks.length} checks, ${states} distinct states, ${total.toFixed(1)}s, largest peak RSS ${peak} MiB.`);
const report = flagValue('--json');
if (report)
  writeFileSync(
    report,
    `${JSON.stringify({ tool: PIN, profile: only ? null : profile, skipped: skip ? [skip] : [], xmx, workers, jobs, heavy_jobs: heavyJobs, seconds: total, peak_rss_mb: peak, results }, null, 2)}\n`,
  );
if (failed) {
  console.error(`FORMAL_CHECK_FAILED: ${failed} of ${checks.length} check(s).`);
  process.exit(1);
}
console.log(
  `FORMALLY_CHECKED_MODEL (${only ? only : profile}${skip ? ` without ${skip}` : ''}): ${checks.length} check(s) as expected with TLC ${results[0]?.['tlc'] ?? PIN.version}. Bounded model checking of formal/, not a proof of the TypeScript code.`,
);
