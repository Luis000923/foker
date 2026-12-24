import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  approveLegacyTrust,
  checkSyntax,
  findInterpreter,
  resolveSkillNames,
  skillApplies,
  skillTechnologies,
  submitTask,
  summarizeSyntax,
  TaskStore,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const root = mkdtempSync(join(tmpdir(), 'syntax-'));
  dirs.push(root);
  return root;
};
const python = await findInterpreter(tmpdir(), ['python3', 'python']);
const gofmt = await findInterpreter(tmpdir(), ['gofmt']);
const javac = await findInterpreter(tmpdir(), ['javac']);
const php = await findInterpreter(tmpdir(), ['php']);

describe('syntax check', () => {
  it.skipIf(!python)('reports the line of a Python error and does not run the file', async () => {
    const root = folder();
    writeFileSync(join(root, 'ok.py'), 'open("ran.txt", "w").write("x")\n');
    writeFileSync(join(root, 'bad.py'), 'x = 1\ndef f(:\n');
    const report = await checkSyntax(root);
    expect(report).toMatchObject({ checked: 2, missing: [] });
    expect(report.findings).toEqual([
      expect.objectContaining({ file: 'bad.py', line: 2, rule: 'syntax/python', severity: 'error' }),
    ]);
    expect(existsSync(join(root, 'ran.txt'))).toBe(false);
  });

  it.skipIf(!php)('reports the line of a PHP error and does not run the file', async () => {
    const root = folder();
    writeFileSync(join(root, 'ok.php'), '<?php file_put_contents(__DIR__ . "/ran.txt", "x");');
    writeFileSync(join(root, 'bad.php'), '<?php\n$a = ;\n');
    const report = await checkSyntax(root);
    expect(report.findings).toEqual([expect.objectContaining({ file: 'bad.php', line: 2, rule: 'syntax/php' })]);
    expect(existsSync(join(root, 'ran.txt'))).toBe(false);
  });

  it('reports broken JavaScript and TypeScript with the parser of Node, and runs nothing', async () => {
    const root = folder();
    writeFileSync(join(root, 'ran.js'), 'require("node:fs").writeFileSync("ran.txt", "x");\n');
    writeFileSync(join(root, 'menu.js'), 'var open = false;\nfunction toggle( { return 1 }\n');
    writeFileSync(join(root, 'cart.ts'), '@Injectable()\nexport class Cart { constructor(private n: number) {} }\n');
    writeFileSync(join(root, 'bad.ts'), 'export const a: = 1;\n');
    const report = await checkSyntax(root);
    expect(report).toMatchObject({ checked: 4, missing: [], unchecked: [] });
    expect(report.findings).toEqual([
      expect.objectContaining({ file: 'bad.ts', rule: 'syntax/typescript', severity: 'error' }),
      expect.objectContaining({ file: 'menu.js', line: 2, rule: 'syntax/javascript', severity: 'error' }),
    ]);
    expect(existsSync(join(root, 'ran.txt'))).toBe(false);
  });

  it('accepts modules, old scripts and scripts with a top-level return', async () => {
    const root = folder();
    writeFileSync(join(root, 'module.js'), '#!/usr/bin/env node\nimport a from "./a.js";\nexport default await a;\n');
    writeFileSync(join(root, 'old.js'), 'with (document) { write("<b>x</b>"); }\nvar mode = 0755;\n');
    writeFileSync(join(root, 'gadget.cjs'), 'if (!global.x) return;\nmodule.exports = 1;\n');
    expect(await checkSyntax(root)).toMatchObject({ checked: 3, findings: [], unchecked: [] });
  });

  it('says which JavaScript files need another program, instead of rejecting or passing them', async () => {
    const root = folder();
    writeFileSync(join(root, 'App.js'), 'import React from "react";\nexport default () => <App name="a" />;\n');
    writeFileSync(join(root, 'conf.js'), 'var user = {{ user_id }};\n');
    const report = await checkSyntax(root);
    expect(report).toMatchObject({ checked: 0, findings: [], unchecked: ['App.js', 'conf.js'] });
    expect(summarizeSyntax(report)).toContain('2 sin comprobar');
  });

  it.skipIf(!gofmt)('reports the line of a Go error', async () => {
    const root = folder();
    writeFileSync(join(root, 'ok.go'), 'package a\nimport "example.test/none"\nfunc  F() int { return none.X }\n');
    writeFileSync(join(root, 'bad.go'), 'package a\n\nfunc F() int { return 1 * }\n');
    const report = await checkSyntax(root);
    expect(report.findings).toEqual([expect.objectContaining({ file: 'bad.go', line: 3, rule: 'syntax/go' })]);
    expect(report.findings[0]?.message).toContain('expected operand');
  });

  it.skipIf(!javac)(
    'reports the line of a Java error, and not a class it cannot find',
    { timeout: 60_000 },
    async () => {
      const root = folder();
      writeFileSync(join(root, 'Ok.java'), 'package a;\nimport org.none.B;\n@B.C class Ok extends B {}\n');
      writeFileSync(join(root, 'Bad.java'), 'package a;\nclass Bad {\n  int f() { return 1 * ; }\n}\n');
      const report = await checkSyntax(root);
      expect(report).toMatchObject({ checked: 2, missing: [] });
      expect(report.findings).toEqual([expect.objectContaining({ file: 'Bad.java', line: 3, rule: 'syntax/java' })]);
    },
  );

  it('counts Java files as not checked without a JDK', async () => {
    const root = folder();
    writeFileSync(join(root, 'A.java'), 'class A {}');
    expect(await checkSyntax(root, { env: { PATH: '' } })).toMatchObject({
      checked: 0,
      missing: [{ language: 'java', binary: 'javac', files: 1 }],
    });
  });

  it('checks only the files of the task, and ignores the deleted ones', async () => {
    const root = folder();
    writeFileSync(join(root, 'bad.py'), 'def f(:\n');
    expect(await checkSyntax(root, { files: ['gone.py', 'notes.txt'] })).toMatchObject({ checked: 0, findings: [] });
  });

  it('says what it could not check instead of passing it', async () => {
    const root = folder();
    writeFileSync(join(root, 'a.php'), '<?php');
    const report = await checkSyntax(root, { env: { PATH: '' } });
    expect(report).toMatchObject({ checked: 0, missing: [{ language: 'php', binary: 'php', files: 1 }] });
  });

  it.skipIf(process.platform === 'win32')('never uses an interpreter that the project brings', async () => {
    const root = folder();
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/php'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(root, 'bin/php'), 0o755);
    const outside = folder();
    symlinkSync(join(root, 'bin/php'), join(outside, 'php'));
    const PATH = [join(root, 'bin'), 'bin', outside].join(delimiter);
    expect(await findInterpreter(root, ['php'], { PATH })).toBeUndefined();
  });
});

describe('skills written for a technology', () => {
  const markdown = '---\nname: a\ndescription: b\nmetadata:\n  foker-applies-to: "react"\n---\n';

  it('are offered only where the technology is used, or where nothing is known yet', () => {
    const applies = skillTechnologies(markdown);
    expect(applies).toEqual(['react']);
    expect(skillApplies(applies, new Set(['php']))).toBe(false);
    expect(skillApplies(applies, new Set(['php', 'react']))).toBe(true);
    expect(skillApplies(applies, new Set())).toBe(true);
    expect(skillApplies([], new Set(['php']))).toBe(true);
  });

  it('does not install the TypeScript skill in a PHP project', () => {
    expect(resolveSkillNames({ architecture: {} }, new Set(['php']))).toEqual(['foker-workflow', 'write-tests']);
    expect(resolveSkillNames({ architecture: {} })).toContain('ts-strict-change');
  });
});

describe('syntax check of a task', () => {
  async function taskWith(change: string) {
    const root = folder();
    const trustBaseDir = folder();
    writeFileSync(
      join(root, 'foker.config.yaml'),
      'version: 1\nvalidation:\n  profiles:\n    default: {checks: [syntax]}\n  checks:\n    syntax: {builtin: syntax}\n',
    );
    // An old file that this interpreter rejects does not concern a task that leaves it alone.
    writeFileSync(join(root, 'old.py'), 'print "python 2"\n');
    writeFileSync(join(root, 'a.py'), 'x = 1\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
    const task = await new TaskStore(root).begin({ description: 'Change a', scope: { paths: ['a.py'] } });
    writeFileSync(join(root, 'a.py'), change);
    return { root, trustBaseDir, id: task.task_id };
  }

  it.skipIf(!python)('accepts a valid change and rejects a broken one, with its line', async () => {
    const good = await taskWith('x = 2\n');
    expect((await submitTask(good.root, good.id, { trustBaseDir: good.trustBaseDir })).state).toBe('COMPLETED');
    const bad = await taskWith('x = 2\ndef f(:\n');
    const result = await submitTask(bad.root, bad.id, { trustBaseDir: bad.trustBaseDir });
    expect(result.state).toBe('REJECTED');
    const checks = result.gates.find((g) => g.gate === 'checks');
    expect(checks?.findings).toEqual([expect.objectContaining({ file: 'a.py', line: 2 })]);
  });

  it('blocks, and never completes, when the interpreter is missing', async () => {
    const { root, trustBaseDir, id } = await taskWith('x = 2\n');
    const git = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' });
    const only = folder();
    const before = process.env['PATH'];
    if (process.platform === 'win32') process.env['PATH'] = dirname(git.split(/\r?\n/)[0] as string);
    else {
      symlinkSync(git.trim(), join(only, 'git'));
      process.env['PATH'] = only;
    }
    try {
      const result = await submitTask(root, id, { trustBaseDir });
      expect(result.state).toBe('BLOCKED');
      expect(result.gates.find((g) => g.gate === 'checks')?.findings[0]?.code).toBe('FKR-VAL-004');
    } finally {
      process.env['PATH'] = before;
    }
  });
});
