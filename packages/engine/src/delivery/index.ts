/**
 * Can the person start what is delivered? Two questions, answered apart: the commands that the project documents name
 * things that exist (`deliveryProblems`, runs nothing), and the last commit installs and starts from nothing
 * (`verifyDelivery`, runs only commands that a person trusted, ADR-056). See ADR-080.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_POLICY, redactFreeText, runCheck } from '@foker/policy';
import { trustOptions, trustState } from '../authz/trust.js';
import { resolveCommandBinding } from '../command-binding.js';
import { loadConfig } from '../config.js';
import { gitRead } from '../git.js';
import { atomicJson } from '../tasks/storage.js';

export interface DeliveryProblem {
  check: 'script' | 'document';
  file: string;
  /** `npm start` */
  command: string;
  expected: string;
  actual: string;
  reason: 'missing_file' | 'missing_script';
  /** It worked in the last commit: this work broke it. */
  introduced: boolean;
}
export type DeliveryState = 'VERIFIED' | 'FAILED' | 'NOT_RUN';
export interface DeliveryResult {
  state: DeliveryState;
  /** The commit that was tried. */
  commit: string | null;
  steps: { step: string; ok: boolean; detail?: string }[];
  reason?: string;
  /** The same commit and commands passed before: nothing was repeated. */
  reused?: true;
}

const run = promisify(execFile);
/** For what `gitRead` refuses because it writes: only into the folder that this module makes, and with no hook. */
const git = (cwd: string, ...args: string[]) =>
  run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1' },
  }).then(
    (r) => r.stdout,
    () => null,
  );

const MAX_MANIFESTS = 50;
const LAUNCHERS = /^(node|tsx|ts-node|bun|deno|python3?|ruby|php|bash|sh)$/;
const SOURCE = /^[\w@./-]+\.(?:[cm]?[jt]sx?|py|rb|php|sh)$/;
/** `npm start`, `npm run build`. Other words after the program are commands of the program itself. */
/** The command is for another package: the script does not have to be in this one. */
const ELSEWHERE = /\bcd\s+\S|--(?:workspace|prefix|filter|dir|cwd)\b|\s-[wCF]\s/;
const DOCUMENTED = /\b(npm|pnpm|yarn)\s+(?:run\s+([\w:.-]+)|(start|test))\b/g;

/** Files that the commands of a script start directly. After a `cd`, they are looked for there. */
function startedBy(script: string): string[] {
  let folder = '.';
  return script.split(/&&|\|\||;|\|/).flatMap((part) => {
    const words = part.trim().split(/\s+/);
    while (/^[A-Za-z_]\w*=/.test(words[0] ?? '') || words[0] === 'cross-env') words.shift();
    if (words[0] === 'cd') folder = posix.join(folder, (words[1] ?? '').replace(/^["']|["']$/g, ''));
    // A folder that a variable names cannot be read here.
    if (!LAUNCHERS.test(words[0] ?? '') || /[$%~`]/.test(folder)) return [];
    const file = words.slice(1).find((w) => !w.startsWith('-') && w !== 'run' && w !== 'watch');
    return file && SOURCE.test(file) ? [posix.join(folder, file)] : [];
  });
}
function scriptsOf(text: string | null | undefined): Record<string, string> {
  try {
    const found = (JSON.parse(text ?? '{}') as { scripts?: unknown }).scripts;
    return typeof found === 'object' && found
      ? Object.fromEntries(Object.entries(found).filter((e): e is [string, string] => typeof e[1] === 'string'))
      : {};
  } catch {
    return {};
  }
}
const list = async (root: string, args: string[]) => ((await git(root, ...args)) ?? '').split('\0').filter(Boolean);

/** What the documented commands name and is not there. It reads files and runs nothing of the project. */
export async function deliveryProblems(root: string): Promise<DeliveryProblem[]> {
  const now = new Set(
    (await list(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).filter((p) =>
      existsSync(join(root, p)),
    ),
  );
  const text = (path: string) => (now.has(path) ? readFile(join(root, path), 'utf8').catch(() => null) : null);
  const old = (path: string) => gitRead(root, ['show', `HEAD:./${path}`]);
  const manifests = [...now].filter((p) => /(^|\/)package\.json$/.test(p) && !p.includes('node_modules/'));
  const problems: DeliveryProblem[] = [];
  // `cd web && npm run dev` or `--workspace web` in the README of the root: the script is the one of another package.
  const anywhere = new Set<string>();
  for (const path of manifests) for (const name of Object.keys(scriptsOf(await text(path)))) anywhere.add(name);
  for (const path of manifests.slice(0, MAX_MANIFESTS)) {
    const dir = posix.dirname(path);
    const scripts = scriptsOf(await text(path));
    const earlier = scriptsOf(await old(path));
    const at = (file: string) => posix.normalize(posix.join(dir, file));
    for (const [name, script] of Object.entries(scripts))
      for (const file of startedBy(script)) {
        const full = at(file);
        // What git ignores is made by a build: its absence says nothing.
        if (now.has(full) || full.startsWith('../') || (await git(root, 'check-ignore', '--', full))) continue;
        problems.push({
          check: 'script',
          file: path,
          command: name === 'start' || name === 'test' ? `npm ${name}` : `npm run ${name}`,
          expected: full,
          actual: '(nothing)',
          reason: 'missing_file',
          introduced: earlier[name] !== script || (await old(full)) !== null,
        });
      }
    const readme = [...now].find((p) => posix.dirname(p) === dir && /^readme\.md$/i.test(posix.basename(p)));
    if (!readme) continue;
    const said = (value: string | null | undefined) =>
      new Set([...(value ?? '').matchAll(DOCUMENTED)].map((m) => m[2] ?? (m[3] as string)));
    const written = (await text(readme)) ?? '';
    const saidBefore = said(await old(readme));
    // On its own line, or a `cd` on an earlier one: then only a script that this package had is known to be its own.
    const away = said(
      written
        .split('\n')
        .filter((line) => ELSEWHERE.test(line))
        .join('\n'),
    );
    const other = (name: string) =>
      anywhere.has(name) && (away.has(name) || (ELSEWHERE.test(written) && earlier[name] === undefined));
    for (const name of said(written)) {
      if (scripts[name] !== undefined || other(name) || (name === 'start' && now.has(at('server.js')))) continue;
      problems.push({
        check: 'document',
        file: readme,
        command: name === 'start' || name === 'test' ? `npm ${name}` : `npm run ${name}`,
        expected: `scripts.${name} in ${path}`,
        actual: '(nothing)',
        reason: 'missing_script',
        introduced: !saidBefore.has(name) || earlier[name] !== undefined,
      });
    }
  }
  return problems;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });

export interface DeliveryOptions {
  trustBaseDir?: string | undefined;
  configPath?: string | undefined;
  env?: NodeJS.ProcessEnv;
}
const RECORD = '.foker/state/delivery.json';

/** What was found for the commit that is checked out; null when nobody tried it. */
export async function lastDelivery(root: string): Promise<DeliveryResult | null> {
  const [record, commit] = await Promise.all([
    readFile(join(root, RECORD), 'utf8').then(
      (t) => (JSON.parse(t) as { result?: DeliveryResult }).result ?? null,
      () => null,
    ),
    gitRead(root, ['rev-parse', '--verify', 'HEAD']),
  ]).catch(() => [null, null] as const);
  return record && commit && record.commit === commit.trim() ? record : null;
}

/**
 * Installs and starts the last commit in an empty folder, with the commands of `delivery` in the configuration. They
 * are commands: without the trust of a person nothing runs and the answer is NOT_RUN, never a pass.
 */
export async function verifyDelivery(root: string, options: DeliveryOptions = {}): Promise<DeliveryResult> {
  const commit = (await gitRead(root, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? null;
  const not = (reason: string): DeliveryResult => ({ state: 'NOT_RUN', commit, steps: [], reason });
  const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  const delivery = loaded.config.validation.delivery;
  if (!delivery) return not('foker.config.yaml has no `delivery`: nobody said how to install and start the product');
  if (!commit) return not('there is no commit');
  if ((await gitRead(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.']))?.length)
    return not('there is work that is not in the commit');
  const trust = await trustState(root, loaded.commandsHash, trustOptions(options)).catch(() => null);
  if (!trust?.trusted) return not('a person must run "foker trust" in a terminal: `delivery` holds commands');
  // Only the commands of the delivery: the other checks resolve through installed packages, which a clone does not have.
  const commands = { delivery };
  const binding = await resolveCommandBinding(root, commands);
  const key = { commit, commands: loaded.commandsHash, binding: binding.digest };
  const previous = await readFile(join(root, RECORD), 'utf8').then(
    (t) => JSON.parse(t) as { key?: typeof key; result?: DeliveryResult },
    () => null,
  );
  if (previous?.result?.state === 'VERIFIED' && JSON.stringify(previous.key) === JSON.stringify(key))
    return { ...previous.result, reused: true };

  const home = await mkdtemp(join(await realpath(tmpdir()), 'foker-delivery-'));
  const place = join(home, 'product');
  const result: DeliveryResult = { state: 'VERIFIED', commit, steps: [] };
  const failed = async (step: string, detail: string): Promise<DeliveryResult> => {
    const text = redactFreeText(detail.replaceAll(home, '')).trim();
    // The line that names the fault is often above a long stack.
    const cause = /^.*(?:error|cannot|not found|no module|denied).*$/im.exec(text)?.[0].trim().slice(0, 300) ?? '';
    const said = text.length > 600 ? `${cause}\n…${text.slice(-300)}` : text;
    const failure: DeliveryResult = {
      ...result,
      state: 'FAILED',
      steps: [...result.steps, { step, ok: false, detail: said }],
    };
    await atomicJson(join(root, RECORD), { key, result: failure });
    return failure;
  };
  try {
    // Only what is committed: no installed packages, no ignored files, no hooks and no way to the other repository.
    const source = await realpath(root);
    const top = (await gitRead(root, ['rev-parse', '--show-toplevel']))?.trim();
    if (!top || (await realpath(top)) !== source) return not('the project is not the root of its repository');
    if (
      (await git(home, 'clone', '--quiet', '--no-local', '--no-checkout', '--template=', '--', source, place)) ===
        null ||
      (await git(place, 'checkout', '--quiet', '--detach', commit)) === null
    )
      return not('the commit could not be copied to an empty folder');
    // The commands resolve through files such as package.json: the ones of the copy have to be those that were trusted.
    if ((await resolveCommandBinding(place, commands)).digest !== binding.digest)
      return not('the commands of the commit are not the ones that a person trusted');
    const port = String(await freePort());
    const filled = (value: string) => value.replaceAll('{port}', port);
    const own = Object.fromEntries(Object.entries(delivery.env ?? {}).map(([k, v]) => [k, filled(v ?? '')]));
    const common = {
      root: place,
      env: { ...(options.env ?? process.env), ...own },
      envAllowlist: [...(loaded.policy.env_allowlist ?? DEFAULT_POLICY.env_allowlist), ...Object.keys(own)],
    };
    for (const step of ['install', 'build'] as const) {
      const argv = delivery[step];
      if (!argv) continue;
      const done = await runCheck({ name: step, run: argv.map(filled), timeout_s: delivery.timeout_s }, common);
      if (done.status !== 'pass') return failed(step, done.output_tail || `exit ${done.exit_code}`);
      result.steps.push({ step, ok: true });
    }
    const stop = new AbortController();
    let ended: Awaited<ReturnType<typeof runCheck>> | null = null;
    const running = runCheck(
      { name: 'start', run: delivery.start.map(filled), timeout_s: delivery.timeout_s },
      { ...common, signal: stop.signal },
    ).then((r) => {
      ended = r;
      return r;
    });
    const path = delivery.url ?? '/';
    const answers = async () => {
      // `localhost` can be only the IPv6 address of this computer.
      for (const host of ['127.0.0.1', '[::1]']) {
        const status = await fetch(`http://${host}:${port}${path}`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        }).then(
          async (r) => {
            await r.body?.cancel();
            return r.status;
          },
          () => 0,
        );
        if (status) return status;
      }
      return 0;
    };
    let status = 0;
    const until = Date.now() + delivery.timeout_s * 1000;
    while (!ended && Date.now() < until) {
      status = await answers();
      if (status) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    stop.abort();
    const end = await running;
    if (await answers())
      return failed(
        'start',
        `it leaves a process on port ${port} that goes on after the command is stopped, and Foker cannot stop it: stop it, and start the product in the foreground`,
      );
    if (!status || status >= 400)
      return failed('start', `${status ? `GET ${path}: ${status}` : 'it does not answer'}\n${end.output_tail ?? ''}`);
    result.steps.push({ step: 'start', ok: true, detail: `GET ${path}: ${status}` });
    await atomicJson(join(root, RECORD), { key, result });
    return result;
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
