/**
 * What the validation of a project says about each language in it. A check that passes says nothing about the files it
 * did not read, so those are listed with the reason. Only `PASSED` means that something accepted the files.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { CheckResult } from '@foker/schemas';
import { findInterpreter, SYNTAX_CHECKERS, type SyntaxReport, sourceFiles } from './syntax.js';

export const VALIDATION_STATES = ['PASSED', 'FAILED', 'UNSUPPORTED', 'TOOLCHAIN_MISSING', 'NOT_EXECUTED'] as const;
export type ValidationState = (typeof VALIDATION_STATES)[number];

export interface LanguageCoverage {
  language: string;
  files: number;
  state: ValidationState;
  /** Checks that decided the state. */
  by: string[];
  /** What to install or configure. */
  needs?: string;
  examples?: string[];
}

interface CheckDefinition {
  run?: readonly string[];
  builtin?: string;
}

/** Extensions of the languages that Foker names. Those of a syntax checker are not repeated here. */
const OTHER: Record<string, readonly string[]> = {
  rust: ['.rs'],
  csharp: ['.cs'],
  kotlin: ['.kt', '.kts'],
  swift: ['.swift'],
  dart: ['.dart'],
  c: ['.c', '.h'],
  cpp: ['.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx'],
  vue: ['.vue'],
  svelte: ['.svelte'],
  astro: ['.astro'],
  javascript: ['.jsx'],
  typescript: ['.tsx'],
  scala: ['.scala'],
  elixir: ['.ex', '.exs'],
  perl: ['.pl', '.pm'],
  'visual-basic': ['.vb', '.vbs', '.bas', '.frm'],
  delphi: ['.pas', '.dpr'],
  lua: ['.lua'],
  r: ['.r'],
  haskell: ['.hs'],
  coldfusion: ['.cfm', '.cfc'],
  cobol: ['.cpy'],
  shell: ['.sh', '.bash', '.zsh'],
  powershell: ['.ps1', '.psm1'],
  sql: ['.sql'],
};
const LANGUAGE_OF = new Map<string, string>([
  ...Object.entries(OTHER).flatMap(([id, extensions]) => extensions.map((e) => [e, id] as const)),
  ...SYNTAX_CHECKERS.flatMap((c) => c.extensions.map((e) => [e, c.language] as const)),
]);

const SCRIPTS = ['javascript', 'typescript', 'vue', 'svelte', 'astro'];
const JVM = ['java', 'kotlin', 'scala'];
/** Languages that a program can judge. A program that is not here was chosen by a person: it counts for all of them. */
const JUDGES: Record<string, readonly string[]> = {
  cargo: ['rust'],
  dotnet: ['csharp', 'visual-basic'],
  go: ['go'],
  gofmt: ['go'],
  mvn: JVM,
  mvnw: JVM,
  gradle: JVM,
  gradlew: JVM,
  sbt: JVM,
  php: ['php'],
  composer: ['php'],
  phpunit: ['php'],
  phpstan: ['php'],
  pest: ['php'],
  python: ['python'],
  python3: ['python'],
  pytest: ['python'],
  ruff: ['python'],
  mypy: ['python'],
  uv: ['python'],
  poetry: ['python'],
  ruby: ['ruby'],
  bundle: ['ruby'],
  rake: ['ruby'],
  swift: ['swift'],
  dart: ['dart'],
  flutter: ['dart'],
  mix: ['elixir'],
  cobc: ['cobol'],
  node: SCRIPTS,
  npm: SCRIPTS,
  npx: SCRIPTS,
  pnpm: SCRIPTS,
  yarn: SCRIPTS,
  bun: SCRIPTS,
  tsc: SCRIPTS,
  eslint: SCRIPTS,
  biome: SCRIPTS,
};
/** Compilers of the web languages that a script can name. Any other script says nothing about which files it reads. */
const COMPILERS: readonly [RegExp, readonly string[]][] = [
  [/(^|[\s/;&|])vue-tsc(\s|$)/, ['typescript', 'vue']],
  [/(^|[\s/;&|])tsc(\s|$)/, ['typescript']],
  [/(^|[\s/;&|])svelte-check(\s|$)/, ['typescript', 'svelte']],
  [/(^|[\s/;&|])astro\s+check(\s|$)/, ['typescript', 'astro']],
];

/** The words of a command, with the script of `package.json` that it runs. */
async function wordsOf(root: string, run: readonly string[]): Promise<string> {
  const words = run.join(' ');
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(programOf(run))) return words;
  try {
    const { scripts } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    const name = run.slice(1).find((w) => !w.startsWith('-') && w !== 'run');
    const script = name ? scripts?.[name] : undefined;
    return typeof script === 'string' ? `${words} ; ${script}` : words;
  } catch {
    return words;
  }
}

const TOOLCHAIN: Record<string, string> = {
  csharp: 'SDK de .NET',
  rust: 'cargo',
  java: 'JDK 11 o posterior',
  cobol: 'GnuCOBOL (cobc)',
  go: 'Go (gofmt)',
};

const programOf = (run: readonly string[]) =>
  (run[0] ?? '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.(exe|cmd|bat|sh)$/i, '')
    .toLowerCase();

/** The command could not do its work because something is not installed: no statement about the code. */
export function toolchainMissing(run: readonly string[], result: Pick<CheckResult, 'exit_code' | 'output_tail'>) {
  if (programOf(run) === 'dotnet' && /No \.NET SDKs were found/i.test(result.output_tail)) return 'SDK de .NET';
  // Exit 127 is what a shell answers for a program that it cannot find, also inside `npm run`.
  if (result.exit_code === 127) return `lo que pide «${run.join(' ')}» (código 127: programa no encontrado)`;
  return undefined;
}

export function checkState(
  definition: CheckDefinition | undefined,
  result: CheckResult & { notExecuted?: boolean },
): ValidationState {
  if (result.status === 'pass') return 'PASSED';
  if (definition?.run && toolchainMissing(definition.run, result)) return 'TOOLCHAIN_MISSING';
  if (result.status === 'skipped' || result.findings.some((f) => f.code === 'FKR-VAL-004'))
    return result.findings.some((f) => f.severity === 'error' && f.file) ? 'FAILED' : 'TOOLCHAIN_MISSING';
  return 'FAILED';
}

/**
 * One row for each language and state. `files` narrows it to a change; without it the whole project counts.
 */
export async function languageCoverage(
  root: string,
  definitions: Record<string, CheckDefinition | undefined>,
  results: readonly CheckResult[],
  options: { files?: readonly string[]; syntax?: SyntaxReport | undefined; env?: NodeJS.ProcessEnv } = {},
): Promise<LanguageCoverage[]> {
  // A deleted file needs no validation.
  const all = options.files ? options.files.filter((f) => existsSync(join(root, f))) : (await sourceFiles(root)).files;
  const groups = new Map<string, string[]>();
  for (const path of all) {
    const language = /\.blade\.php$/i.test(path) ? undefined : LANGUAGE_OF.get(extname(path).toLowerCase());
    if (language) groups.set(language, [...(groups.get(language) ?? []), path]);
  }
  // A test command that passes in a project with several languages of its kind does not say which ones it read.
  const present = options.files
    ? new Set((await sourceFiles(root)).files.flatMap((f) => LANGUAGE_OF.get(extname(f).toLowerCase()) ?? []))
    : new Set(groups.keys());
  const words = new Map<string, string>();
  for (const { check } of results) {
    const run = definitions[check]?.run;
    if (run) words.set(check, await wordsOf(root, run));
  }
  const says = (check: string, run: readonly string[], language: string): boolean => {
    const judges = JUDGES[programOf(run)];
    if (judges && judges !== SCRIPTS) return true;
    if (COMPILERS.some(([name, langs]) => langs.includes(language) && name.test(words.get(check) ?? ''))) return true;
    return [...present].every((l) => l === language || (judges && !judges.includes(l)));
  };
  const rows: LanguageCoverage[] = [];
  const add = (language: string, files: string[], state: ValidationState, by: string[], needs?: string) => {
    if (files.length)
      rows.push({
        language,
        files: files.length,
        state,
        by,
        ...(needs ? { needs } : {}),
        ...(state === 'PASSED' ? {} : { examples: files.slice(0, 3) }),
      });
  };
  const report = options.syntax;
  for (const [language, files] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const judged = results.flatMap((result) => {
      const run = definitions[result.check]?.run;
      if (!run) return [];
      const judges = JUDGES[programOf(run)];
      return !judges || judges.includes(language)
        ? [{ name: result.check, state: checkState({ run }, result), run, result }]
        : [];
    });
    const checker = SYNTAX_CHECKERS.find((c) => c.language === language);
    const own = report && checker ? checker : undefined;
    const syntaxName = Object.keys(definitions).find((k) => definitions[k]?.builtin === 'syntax') ?? 'syntax';
    const failed = new Set(report?.findings.filter((f) => f.rule === `syntax/${language}`).map((f) => f.file));
    const broken = files.filter((f) => failed.has(f));
    const wrong = judged.filter((j) => j.state === 'FAILED').map((j) => j.name);
    const passed = judged.filter((j) => j.state === 'PASSED');
    const right = passed.filter((j) => says(j.name, j.run, language)).map((j) => j.name);
    const silent = passed.filter((j) => !right.includes(j.name)).map((j) => j.name);
    if (broken.length || wrong.length) {
      add(language, broken.length && !wrong.length ? broken : files, 'FAILED', [
        ...(broken.length ? [syntaxName] : []),
        ...wrong,
      ]);
      if (broken.length && !wrong.length) {
        // The rest of the language is not left out of the report: it was read and accepted, or nobody read it.
        const unread = new Set(report?.unchecked);
        const others = files.filter((f) => !failed.has(f));
        const read = report?.truncated
          ? []
          : others.filter((f) => checker?.extensions.some((e) => e === extname(f).toLowerCase()) && !unread.has(f));
        add(language, read, 'PASSED', [syntaxName]);
        add(
          language,
          others.filter((f) => !read.includes(f)),
          'NOT_EXECUTED',
          [syntaxName],
          'una orden del proyecto que lea estos archivos',
        );
      }
      continue;
    }
    if (right.length) {
      add(language, files, 'PASSED', [...(own ? [syntaxName] : []), ...right]);
      continue;
    }
    const absent = judged.find((j) => j.state === 'TOOLCHAIN_MISSING');
    if (own && !report?.missing.some((m) => m.language === language)) {
      const extensions = new Set<string>(own.extensions);
      const unread = new Set(report?.unchecked);
      const read = files.filter((f) => extensions.has(extname(f).toLowerCase()) && !unread.has(f));
      add(language, report?.truncated ? [] : read, 'PASSED', [syntaxName]);
      const rest = report?.truncated ? files : files.filter((f) => !read.includes(f));
      add(language, rest, 'NOT_EXECUTED', [syntaxName], 'una orden del proyecto que lea estos archivos');
      continue;
    }
    if (absent) {
      add(
        language,
        files,
        'TOOLCHAIN_MISSING',
        [absent.name],
        toolchainMissing(absent.run, absent.result) ?? absent.run[0],
      );
      continue;
    }
    if (silent.length) {
      add(
        language,
        files,
        'NOT_EXECUTED',
        silent,
        `una orden que lea ${language}: la que pasó no dice qué archivos leyó`,
      );
      continue;
    }
    if (checker) {
      const installed = checker.batch === 'node' || (await findInterpreter(root, checker.binaries, options.env));
      add(
        language,
        files,
        installed ? 'NOT_EXECUTED' : 'TOOLCHAIN_MISSING',
        [],
        installed ? 'el check «builtin: syntax» en el perfil' : (TOOLCHAIN[language] ?? checker.binaries[0]),
      );
      continue;
    }
    add(
      language,
      files,
      'UNSUPPORTED',
      [],
      TOOLCHAIN[language] ? `una orden configurada (${TOOLCHAIN[language]})` : 'una orden de pruebas o de compilación',
    );
  }
  return rows;
}

/** One line for people. Empty when every language passed or failed: those are already in the result of the checks. */
export function summarizeCoverage(rows: readonly LanguageCoverage[]): string {
  const open = rows.filter((r) => r.state !== 'PASSED' && r.state !== 'FAILED');
  return open.length
    ? `Sin validar: ${open.map((r) => `${r.language} ${r.state} (${r.files}${r.needs ? `; falta ${r.needs}` : ''})`).join(', ')}`
    : '';
}
