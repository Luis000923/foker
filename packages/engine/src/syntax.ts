/**
 * `builtin: syntax` (ADR-065): asks the own parser of a language whether a file can be parsed. No code of the
 * project runs: `php -n -l` ignores php.ini and its extensions, Python only builds the syntax tree in isolated
 * mode, `ruby -c`, `gofmt -e` and `cobc -fsyntax-only` parse, and Java and JavaScript go through the parser API of their platform. The
 * parsers of the project map do not decide here: they are tolerant, and reject some TypeScript that is right.
 */
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import type { Finding } from '@foker/schemas';
import { isInside } from './security.js';
import { JAVA_PROGRAM, NODE_PROGRAM } from './syntax-programs.js';

export interface SyntaxChecker {
  language: string;
  name: string;
  binaries: readonly string[];
  args: readonly string[];
  extensions: readonly string[];
  /** The checker is a program of Foker that parses every file in one process, instead of `args` for each file. */
  batch?: 'node' | 'java';
  /** Other ways to read the same file, tried in order while the one before finds errors. */
  retry?: readonly (readonly string[])[];
  /** Content that needs a preprocessor or a file that Foker does not have: the file stays without a check. */
  needsMore?: { source?: RegExp; output?: RegExp };
  /** Option that adds a folder with files to include, given once for each folder that has some. */
  includes?: { option: string; extensions: readonly string[] };
}

export const SYNTAX_CHECKERS: readonly SyntaxChecker[] = [
  {
    language: 'php',
    name: 'PHP',
    binaries: ['php'],
    args: ['-n', '-d', 'display_errors=1', '-l'],
    extensions: ['.php', '.phtml', '.inc', '.php3', '.php4', '.php5'],
  },
  {
    language: 'python',
    name: 'Python',
    binaries: ['python3', 'python'],
    args: ['-I', '-c', 'import ast,sys; ast.parse(open(sys.argv[1],"rb").read(), sys.argv[1])'],
    extensions: ['.py', '.pyw'],
  },
  { language: 'ruby', name: 'Ruby', binaries: ['ruby'], args: ['-c'], extensions: ['.rb', '.rake'] },
  { language: 'go', name: 'Go', binaries: ['gofmt'], args: ['-e', '-l'], extensions: ['.go'] },
  // `javac` tells a JDK, which has the parser, from a runtime. JDK 11 or later.
  { language: 'java', name: 'Java', binaries: ['javac'], args: [], extensions: ['.java'], batch: 'java' },
  {
    language: 'javascript',
    name: 'JavaScript',
    binaries: ['node'],
    args: [],
    extensions: ['.js', '.mjs', '.cjs'],
    batch: 'node',
  },
  {
    language: 'typescript',
    name: 'TypeScript',
    binaries: ['node'],
    args: [],
    extensions: ['.ts', '.mts', '.cts'],
    batch: 'node',
  },
  // GnuCOBOL. The format of the source is not written in the file: fixed columns first, then free. A copybook is a
  // fragment, so it is read through the programs that copy it.
  {
    language: 'cobol',
    name: 'COBOL',
    binaries: ['cobc'],
    args: ['-fsyntax-only'],
    retry: [['-fsyntax-only', '-free']],
    extensions: ['.cbl', '.cob'],
    needsMore: { source: /\bEXEC\s+(SQL|CICS|DLI)\b/i, output: /\.?\w*: No such file or directory/i },
    includes: { option: '-I', extensions: ['.cpy', '.cbl', '.cob'] },
  },
];

const SKIP_DIRS = new Set([
  'node_modules',
  'vendor',
  '.git',
  '.foker',
  '.venv',
  'venv',
  'dist',
  'build',
  'coverage',
  'target',
]);
const MAX_FILES = 5000;
const FILE_TIMEOUT_MS = 20_000;
const BATCH_TIMEOUT_MS = 120_000;

/** Absolute path of an installed interpreter. Never one that the project brings: that would run its code. */
export async function findInterpreter(
  root: string,
  binaries: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  /** Accepted endings on Windows. A check of this module starts the program itself, so it only takes `.exe`. */
  endings: readonly string[] = ['.exe'],
): Promise<string | undefined> {
  const path = env['PATH'] ?? Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const base = await realpath(root).catch(() => root);
  const names = binaries.flatMap((b) => (process.platform === 'win32' ? endings.map((e) => `${b}${e}`) : [b]));
  for (const name of names) {
    for (const directory of path.split(delimiter)) {
      if (!isAbsolute(directory)) continue;
      const candidate = join(directory, name);
      try {
        await access(candidate, constants.X_OK);
        if (!(await stat(candidate)).isFile()) continue;
        if (isInside(base, directory) || isInside(base, await realpath(candidate))) continue;
        return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return undefined;
}

export interface SyntaxReport {
  checked: number;
  findings: Finding[];
  /** Languages with files that could not be checked, because their interpreter is not installed. */
  missing: { language: string; binary: string; files: number }[];
  /** Files that no parser of the platform reads: JSX, Flow or a server template inside a `.js`. */
  unchecked: string[];
  truncated: boolean;
}

/** Files of the project, without dependencies or results of a build. */
export async function sourceFiles(
  projectRoot: string,
  wanted: (path: string) => boolean = () => true,
  limit = 20_000,
): Promise<{ files: string[]; truncated: boolean }> {
  const root = await realpath(projectRoot);
  const files: string[] = [];
  let truncated = false;
  async function walk(dir: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (truncated) return;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(path);
      } else if (entry.isFile()) {
        const name = relative(root, path).split(sep).join('/');
        if (!wanted(name)) continue;
        if (files.length >= limit) truncated = true;
        else files.push(name);
      }
    }
  }
  await walk(root);
  return { files, truncated };
}

/** Checks the given files, or every file of the project. Paths are relative to the root. */
export async function checkSyntax(
  projectRoot: string,
  options: { files?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): Promise<SyntaxReport> {
  const root = await realpath(projectRoot);
  const env = options.env ?? process.env;
  const checkerOf = new Map(SYNTAX_CHECKERS.flatMap((c) => c.extensions.map((e) => [e, c] as const)));
  const wanted = (path: string) => checkerOf.has(extname(path).toLowerCase()) && !/\.blade\.php$/i.test(path);
  const found = options.files
    ? { files: [...new Set(options.files)].filter(wanted).sort(), truncated: false }
    : await sourceFiles(root, wanted, MAX_FILES);
  const candidates = found.files.slice(0, MAX_FILES);
  const truncated = found.truncated || found.files.length > MAX_FILES;

  const report: SyntaxReport = { checked: 0, findings: [], missing: [], unchecked: [], truncated };
  const interpreters = new Map<string, string | undefined>();
  const lacking = (checker: SyntaxChecker, files: number) => {
    const known = report.missing.find((m) => m.language === checker.language);
    if (known) known.files += files;
    else report.missing.push({ language: checker.language, binary: checker.binaries[0] as string, files });
  };
  const queue: { path: string; checker: SyntaxChecker; binary: string }[] = [];
  for (const path of candidates) {
    const checker = checkerOf.get(extname(path).toLowerCase()) as SyntaxChecker;
    // A deleted file has no syntax, and a link is not followed.
    const info = await lstat(join(root, path)).catch(() => undefined);
    if (!info?.isFile()) continue;
    if (!interpreters.has(checker.language))
      interpreters.set(
        checker.language,
        // Foker runs on Node, so that one is always there.
        checker.batch === 'node' ? process.execPath : await findInterpreter(root, checker.binaries, env),
      );
    const binary = interpreters.get(checker.language);
    if (binary) queue.push({ path, checker, binary });
    else lacking(checker, 1);
  }
  // Only what an interpreter needs to start: no credential of the session reaches it.
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env))
    if (/^(PATH|SystemRoot|windir|TEMP|TMP|LANG|LC_ALL)$/i.test(key)) childEnv[key] = value;
  const findings: Finding[] = [];
  const batches = new Map<SyntaxChecker, string[]>();
  for (const job of queue.filter((j) => j.checker.batch))
    batches.set(job.checker, [...(batches.get(job.checker) ?? []), job.path]);
  const single = queue.filter((j) => !j.checker.batch);
  const runBatch = async (checker: SyntaxChecker, paths: string[]) => {
    // A path with a line break cannot be sent, and does not count as correct.
    const sent = paths.filter((path) => !/[\r\n]/.test(path));
    const results = await parseBatch(checker, root, sent, env, childEnv);
    if (!results) return lacking(checker, paths.length);
    report.checked += sent.length - results.filter((r) => r.unchecked).length;
    report.unchecked.push(...paths.filter((path) => !sent.includes(path)));
    for (const result of results) {
      const path = sent[result.index];
      if (path === undefined) continue;
      if (result.unchecked) report.unchecked.push(path);
      else
        findings.push({
          file: path,
          ...(result.line ? { line: result.line } : {}),
          rule: `syntax/${checker.language}`,
          severity: 'error',
          message: result.message.slice(0, 400),
        });
    }
  };
  const folders = new Map<object, Promise<string[]>>();
  const includeArguments = (includes: NonNullable<SyntaxChecker['includes']>): Promise<string[]> => {
    const known = folders.get(includes);
    if (known) return known;
    const list = sourceFiles(root, (f) => includes.extensions.includes(extname(f).toLowerCase())).then(({ files }) =>
      [...new Set(files.map((f) => dirname(join(root, f))))].slice(0, 50).flatMap((dir) => [includes.option, dir]),
    );
    folders.set(includes, list);
    return list;
  };
  let next = 0;
  const worker = async () => {
    for (let job = single[next++]; job; job = single[next++]) {
      const { path, checker, binary } = job;
      const full = join(root, path);
      if (checker.needsMore?.source?.test(await readFile(full, 'utf8').catch(() => ''))) {
        report.unchecked.push(path);
        continue;
      }
      const include = checker.includes ? await includeArguments(checker.includes) : [];
      let failure: { output: string; stopped: boolean } | undefined;
      for (const args of [checker.args, ...(checker.retry ?? [])]) {
        const attempt = await new Promise<{ output: string; stopped: boolean } | undefined>((done) => {
          execFile(
            binary,
            [...args, ...include, full],
            { env: childEnv, timeout: FILE_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true },
            (error, stdout, stderr) =>
              done(error ? { output: `${stderr}\n${stdout}`, stopped: Boolean(error.killed) } : undefined),
          );
        });
        // The first answer is the one to show: the last format may be the wrong one for this file.
        failure = attempt ? (failure ?? attempt) : undefined;
        if (!attempt) break;
      }
      if (failure && checker.needsMore?.output?.test(failure.output)) {
        report.unchecked.push(path);
        continue;
      }
      report.checked++;
      if (failure) findings.push(findingOf(path, full, checker, failure));
    }
  };
  await Promise.all([
    ...Array.from({ length: Math.min(8, Math.max(2, cpus().length)) }, worker),
    ...[...batches].map(([checker, paths]) => runBatch(checker, paths)),
  ]);
  report.unchecked.sort();
  report.findings = findings.sort((a, b) => ((a.file ?? '') < (b.file ?? '') ? -1 : 1));
  return report;
}

interface BatchResult {
  index: number;
  line?: number;
  message: string;
  unchecked: boolean;
}

/** Starts the program of the checker once for all the files. `undefined` when it could not do its work. */
async function parseBatch(
  checker: SyntaxChecker,
  root: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
  childEnv: NodeJS.ProcessEnv,
): Promise<BatchResult[] | undefined> {
  if (!paths.length) return [];
  const folder = await mkdtemp(join(tmpdir(), 'foker-syntax-'));
  try {
    const program = join(folder, checker.batch === 'java' ? 'FokerSyntax.java' : 'syntax.cjs');
    await writeFile(program, checker.batch === 'java' ? JAVA_PROGRAM : NODE_PROGRAM, { mode: 0o600 });
    const binary = checker.batch === 'java' ? await findInterpreter(root, ['java'], env) : process.execPath;
    if (!binary) return undefined;
    const args =
      checker.batch === 'java'
        ? ['-XX:+IgnoreUnrecognizedVMOptions', '-XX:-UsePerfData', program]
        : ['--no-warnings', program];
    const output = await new Promise<string>((done) => {
      const child = spawn(binary, args, {
        cwd: folder,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: BATCH_TIMEOUT_MS,
        windowsHide: true,
      });
      let text = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        text += chunk;
      });
      child.on('error', () => done(''));
      child.on('close', (code) => done(code === 0 ? text : ''));
      child.stdin.on('error', () => {});
      child.stdin.end(`${paths.map((path) => join(root, path)).join('\n')}\n`);
    });
    const lines = output.split(/\r?\n/).filter(Boolean);
    if (lines.pop() !== 'done') return undefined;
    return lines.map((text) => {
      const [index, line = '', ...message] = text.split('\t');
      return {
        index: Number(index),
        ...(Number(line) > 0 ? { line: Number(line) } : {}),
        message: message.join(' '),
        unchecked: line === '?',
      };
    });
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

function findingOf(
  path: string,
  full: string,
  checker: SyntaxChecker,
  failure: { output: string; stopped: boolean },
): Finding {
  const lines = failure.output
    .replaceAll(full, path)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // `gofmt` writes `path:line:column: message`, without the word.
  const decisive =
    lines.find((l) => /error/i.test(l)) ??
    lines.find((l) => l.startsWith(`${path}:`)) ??
    lines.at(-1) ??
    'the file cannot be parsed';
  const place = [`"${path}", line `, `${path}:`, 'on line '];
  const line = place
    .map((mark) => failure.output.replaceAll(full, path).split(mark)[1])
    .map((rest) => /^\d+/.exec(rest ?? '')?.[0])
    .find((found) => found !== undefined);
  return {
    file: path,
    ...(line ? { line: Number(line) } : {}),
    rule: `syntax/${checker.language}`,
    severity: 'error',
    message: failure.stopped ? 'The syntax check did not finish in time' : decisive.slice(0, 400),
  };
}

/** One line for the output of the check. */
export function summarizeSyntax(report: SyntaxReport): string {
  const missing = report.missing.map((m) => `${m.files} ${m.language} sin comprobar: falta ${m.binary}`);
  return [
    `Sintaxis: ${report.checked} archivos comprobados, ${report.findings.length} con errores`,
    ...missing,
    ...(report.unchecked.length
      ? [
          `${report.unchecked.length} sin comprobar (JSX, Flow, plantillas o código que necesita otro programa): ${report.unchecked.slice(0, 3).join(', ')}`,
        ]
      : []),
    ...(report.truncated ? [`solo los primeros ${MAX_FILES} archivos`] : []),
  ].join('; ');
}
