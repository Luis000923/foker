import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { CheckResult } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkState,
  checkSyntax,
  findInterpreter,
  languageCoverage,
  summarizeCoverage,
  VALIDATION_STATES,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const project = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'coverage-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};
const result = (check: string, over: Partial<CheckResult> = {}): CheckResult => ({
  check,
  status: 'pass',
  exit_code: 0,
  duration_ms: 1,
  findings: [],
  output_tail: '',
  ...over,
});
/** A stand-in for GnuCOBOL that answers as it does: the real compiler is not on every machine that runs this. */
const fakeCobc = (body: string) => {
  const bin = project({ cobc: `#!/bin/sh\n${body}\n` });
  chmodSync(join(bin, 'cobc'), 0o755);
  return { PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin` };
};

describe('state of the validation of each language', () => {
  it('names the five states and never turns a missing check into a pass', async () => {
    expect(VALIDATION_STATES).toEqual(['PASSED', 'FAILED', 'UNSUPPORTED', 'TOOLCHAIN_MISSING', 'NOT_EXECUTED']);
    const root = project({ 'a.js': 'let a = 1;\n', 'b.lua': 'x = 1\n', 'c.cbl': 'x\n', 'd.cs': 'class D {}\n' });
    const rows = await languageCoverage(root, {}, [], { env: { PATH: '' } });
    expect(rows.map((r) => [r.language, r.state])).toEqual([
      ['cobol', 'TOOLCHAIN_MISSING'],
      ['csharp', 'UNSUPPORTED'],
      ['javascript', 'NOT_EXECUTED'],
      ['lua', 'UNSUPPORTED'],
    ]);
    expect(rows[0]?.needs).toContain('GnuCOBOL');
    expect(summarizeCoverage(rows)).toContain('cobol TOOLCHAIN_MISSING');
  });

  it('separates the files that a check read from those it could not read', async () => {
    const root = project({
      'a.js': 'let a = 1;\n',
      'view.js': 'export const V = () => <b>hi</b>;\n',
      'w.jsx': '<b/>\n',
    });
    const syntax = await checkSyntax(root);
    const rows = await languageCoverage(root, { syntax: { builtin: 'syntax' } }, [result('syntax')], { syntax });
    expect(rows).toEqual([
      expect.objectContaining({ state: 'PASSED', files: 1, by: ['syntax'] }),
      expect.objectContaining({ state: 'NOT_EXECUTED', files: 2, examples: ['view.js', 'w.jsx'] }),
    ]);
  });

  it('still lists the files of a language when another one of them is broken', async () => {
    const root = project({ 'bad.js': 'let = ;\n', 'good.js': 'let a = 1;\n', 'view.jsx': '<b/>\n' });
    const syntax = await checkSyntax(root);
    const rows = await languageCoverage(root, { syntax: { builtin: 'syntax' } }, [], { syntax });
    expect(rows.map((r) => [r.state, r.files])).toEqual([
      ['FAILED', 1],
      ['PASSED', 1],
      ['NOT_EXECUTED', 1],
    ]);
  });

  it('a command that passes for one language says nothing about another one', async () => {
    const root = project({ 'src/lib.rs': 'fn a() {}\n', 'tool.pl': 'print 1;\n' });
    const rows = await languageCoverage(root, { test: { run: ['cargo', 'test'] } }, [result('test')]);
    expect(rows.map((r) => [r.language, r.state])).toEqual([
      ['perl', 'UNSUPPORTED'],
      ['rust', 'PASSED'],
    ]);
  });

  it('does not take tests that pass as proof for every language of a mixed project', async () => {
    const files = { 'a.js': 'let a = 1;\n', 'b.tsx': 'export const B = () => <b/>;\n', 'c.vue': '<template/>\n' };
    const scripts = { test: 'node --test', types: 'npm run clean && vue-tsc --noEmit' };
    const root = project({ ...files, 'package.json': JSON.stringify({ scripts }) });
    const state = async (run: string[], changed?: string[]) =>
      (await languageCoverage(root, { x: { run } }, [result('x')], changed ? { files: changed } : {})).map(
        (r) => `${r.language} ${r.state}`,
      );
    expect(await state(['npm', 'test'], ['b.tsx'])).toEqual(['typescript NOT_EXECUTED']);
    expect(await state(['./check-all'])).not.toContainEqual(expect.stringContaining('PASSED'));
    expect(await state(['npm', 'run', 'types'])).toEqual([
      'javascript NOT_EXECUTED',
      'typescript PASSED',
      'vue PASSED',
    ]);
    const only = project({ 'a.ts': 'let a = 1;\n' });
    const rows = await languageCoverage(only, { x: { run: ['npm', 'test'] } }, [result('x')]);
    expect(rows.map((r) => r.state)).toEqual(['PASSED']);
  });

  it('tells a missing SDK from code that fails', async () => {
    const run = ['dotnet', 'build'];
    const noSdk = result('build', { status: 'fail', exit_code: 145, output_tail: 'No .NET SDKs were found.' });
    expect(checkState({ run }, noSdk)).toBe('TOOLCHAIN_MISSING');
    expect(checkState({ run }, result('build', { status: 'fail', exit_code: 1 }))).toBe('FAILED');
    const root = project({ 'a.cs': 'class A {}\n' });
    const rows = await languageCoverage(root, { build: { run } }, [noSdk]);
    expect(rows).toEqual([expect.objectContaining({ state: 'TOOLCHAIN_MISSING', needs: 'SDK de .NET' })]);
  });

  it('leaves out files that the change deleted', async () => {
    const root = project({ 'a.js': 'let a;\n' });
    const rows = await languageCoverage(root, {}, [], { files: ['a.js', 'gone.lua'] });
    expect(rows.map((r) => r.language)).toEqual(['javascript']);
  });
});

describe.skipIf(process.platform === 'win32')('COBOL', () => {
  const program = '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. A.\n';

  it('tries the free format before it says that a program is wrong', async () => {
    const root = project({ 'a.cbl': program });
    const env = fakeCobc('for a in "$@"; do [ "$a" = "-free" ] && exit 0; done; echo "$3:2: error: bad" >&2; exit 1');
    expect(await checkSyntax(root, { env })).toMatchObject({ checked: 1, findings: [], missing: [] });
  });

  it('reports the line and the first answer when no format is right', async () => {
    const root = project({ 'a.cbl': program });
    const env = fakeCobc('for a in "$@"; do f="$a"; done; echo "$f:2: error: syntax error" >&2; exit 1');
    expect((await checkSyntax(root, { env })).findings).toEqual([
      expect.objectContaining({ file: 'a.cbl', line: 2, rule: 'syntax/cobol' }),
    ]);
  });

  it('gives the folder of the copybooks, and does not judge what needs another program', async () => {
    const root = project({
      'a.cbl': program,
      'sql.cbl': `${program}           EXEC SQL SELECT 1 END-EXEC.\n`,
      'lost.cbl': `${program}      * lost\n`,
      'copy/c.cpy': '       01 X PIC 9.\n',
    });
    const env = fakeCobc(
      'for a in "$@"; do f="$a"; done; case "$*" in *"/copy "*) ;; *) exit 1;; esac; case "$f" in *lost.cbl) echo "$f:3: error: Z.cpy: No such file or directory" >&2; exit 1;; esac; exit 0',
    );
    const report = await checkSyntax(root, { env });
    expect(report).toMatchObject({ checked: 1, findings: [], unchecked: ['lost.cbl', 'sql.cbl'] });
    const rows = await languageCoverage(root, { syntax: { builtin: 'syntax' } }, [result('syntax')], {
      syntax: report,
      env,
    });
    expect(rows.map((r) => [r.state, r.files])).toEqual([
      ['PASSED', 1],
      ['NOT_EXECUTED', 3],
    ]);
  });
});

const cobc = await findInterpreter(tmpdir(), ['cobc']);
describe.skipIf(!cobc)('COBOL with the real GnuCOBOL', () => {
  it('accepts fixed and free source with a copybook, and rejects a broken program', async () => {
    const root = project({
      'fixed.cbl':
        '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. FIXED.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       COPY "price.cpy".\n       PROCEDURE DIVISION.\n           DISPLAY PRICE.\n           STOP RUN.\n',
      'copy/price.cpy': '       01 PRICE PIC 9(4)V99 VALUE 12.50.\n',
      'free.cob': 'IDENTIFICATION DIVISION.\nPROGRAM-ID. FREE.\nPROCEDURE DIVISION.\nDISPLAY "HI".\nSTOP RUN.\n',
      'bad.cbl':
        '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. BAD.\n       PROCEDURE DIVISION.\n           MOVE 1 TO NOWHERE.\n           STOP RUN.\n',
    });
    const report = await checkSyntax(root);
    expect(report).toMatchObject({ checked: 3, missing: [], unchecked: [] });
    expect(report.findings).toEqual([expect.objectContaining({ file: 'bad.cbl', line: 4 })]);
  });
});
