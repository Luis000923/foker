/**
 * Issue #19 (ADR-054) · user task lists: parsing, validation, dependencies, parallelism and lifecycle.
 * Real git repos in temp dirs; synthetic data only.
 */

import type { AutofokerItem } from '@foker/schemas';
import { beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import {
  addPerformanceTasks,
  addTasks,
  analyzeTaskText,
  cancelItem,
  claimItem,
  classifyTitle,
  computePhase,
  nextItems,
  parseTaskFile,
  parseTaskText,
  pauseItem,
  requestOf,
  StateStore,
  taskKey,
} from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';
import { personResumes } from './person.js';

// Assertions read the English catalog; the CLI default is Spanish.
beforeEach(() => setMessageLanguage('en'));

import { planned, project } from './helpers.js';

const load = (root: string) => new StateStore(root).load();
const scoped = (title: string, scope: string, extra: Record<string, unknown> = {}) => ({
  title,
  scope: [scope],
  ...extra,
});
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

describe('parseTaskText / parseTaskFile', () => {
  it('splits in linear time: long runs of whitespace do not backtrack (CodeQL polynomial regex)', () => {
    const started = performance.now();
    const items = parseTaskText(`auth${' '.repeat(10_000)}, dashboard${'\t '.repeat(3_000)}and tests`);
    expect(performance.now() - started).toBeLessThan(500);
    expect(items.map((i) => i.title)).toEqual(['auth', 'dashboard', 'tests']);
  });

  it('removes list markers followed by any whitespace, including a non-breaking space', () => {
    expect(parseTaskText('-\u00a0auth\n2)\tdashboard').map((i) => i.title)).toEqual(['auth', 'dashboard']);
  });

  it('carries the leading verb over bare noun phrases', () => {
    expect(parseTaskText('Crear autenticación, dashboard y pruebas').map((t) => t.title)).toEqual([
      'Crear autenticación',
      'Crear dashboard',
      'Crear pruebas',
    ]);
  });

  it('accepts bullets, numbered lists and semicolons', () => {
    expect(parseTaskText('- Build login page\n2) Fix cart bug; Write docs').map((t) => t.title)).toEqual([
      'Build login page',
      'Fix cart bug',
      'Write docs',
    ]);
  });

  it.each([
    ['Crear usuarios y permisos.', [['Crear usuarios y permisos', true]]],
    ['Implementar descuentos e impuestos', [['Implementar descuentos e impuestos', true]]],
    ['Crear login, dashboard y reportes', [['Crear login'], ['Crear dashboard'], ['Crear reportes']]],
    ['Crear API de ventas y compras', [['Crear API de ventas y compras', true]]],
    ['Implement authentication and authorization', [['Implement authentication and authorization', true]]],
    ['Build api, build web, write docs', [['Build api'], ['build web'], ['write docs']]],
    ['Improve alpha; improve bravo', [['Improve alpha'], ['improve bravo']]],
    ['Crear login y documentar la API', [['Crear login'], ['documentar la API']]],
    ['Crear login, dashboard y documentar la API', [['Crear login'], ['Crear dashboard'], ['documentar la API']]],
    ['Crear informe, revisar descuentos e impuestos', [['Crear informe'], ['revisar descuentos e impuestos', true]]],
    ['Build api, web and write docs', [['Build api'], ['Build web'], ['write docs']]],
    [
      'Crear login, implementar descuentos e impuestos',
      [['Crear login'], ['implementar descuentos e impuestos', true]],
    ],
    ['Add search and fix the cart bug', [['Add search'], ['fix the cart bug']]],
    [
      'función de descuento en src/discount.js, función de impuestos en src/tax.js y documentación en docs/precios.md',
      [
        ['función de descuento en src/discount.js'],
        ['función de impuestos en src/tax.js'],
        ['documentación en docs/precios.md'],
      ],
    ],
    ['Crear "login y registro", perfil', [['Crear "login y registro"'], ['Crear perfil']]],
    ['Implement "terms and conditions" page', [['Implement "terms and conditions" page']]],
    ["Fix don't and won't bugs, write docs", [["Fix don't and won't bugs", true], ['write docs']]],
  ] as [string, [string, boolean?][]][])('analyzes %s', (text, expected) => {
    expect(analyzeTaskText(text)).toEqual(
      expected.map(([title, amb]) => (amb ? { title, ambiguous: 'conjunction' } : { title })),
    );
  });

  it('keeps quoted spans atomic, including separators and unmatched quotes', () => {
    expect(parseTaskText('Add "a; b, c y d" and write docs').map((t) => t.title)).toEqual([
      'Add "a; b, c y d"',
      'write docs',
    ]);
    expect(parseTaskText('Add «x, y» ; Fix “p y q”').map((t) => t.title)).toEqual(['Add «x, y»', 'Fix “p y q”']);
    expect(parseTaskText('Add "open, quote').map((t) => t.title)).toEqual(['Add "open', 'Add quote']);
  });

  it('keeps a quoted span with a newline whole; an unmatched quote does not swallow the input', () => {
    expect(parseTaskText('"login\ny registro", perfil').map((t) => t.title)).toEqual(['"login y registro"', 'perfil']);
    expect(parseTaskText('"login\nperfil').map((t) => t.title)).toEqual(['"login', 'perfil']);
  });

  it('stays linear with many newlines and unmatched quotes', () => {
    const started = performance.now();
    const text = `${'"a\n'.repeat(1_000)}${"'b\n".repeat(1_000)}${'12. c\n'.repeat(800)}`;
    expect(parseTaskText(text).length).toBeGreaterThan(500);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('strips one trailing period and drops empty pieces', () => {
    expect(parseTaskText('Build api..;; ,').map((t) => t.title)).toEqual(['Build api.']);
  });

  it('stays linear with long quoted spans, many conjunctions and unmatched quotes', () => {
    const started = performance.now();
    const quoted = `Add "${'a y b, '.repeat(1_000)}" and write docs`;
    const many = `Build ${'x y '.repeat(3_000)}z`;
    const unmatched = `${'" '.repeat(3_000)}${"' ".repeat(3_000)}end`;
    expect(parseTaskText(quoted)).toHaveLength(2);
    expect(parseTaskText(many)).toHaveLength(1);
    expect(parseTaskText(unmatched).length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('round-trips the preview YAML through parseTaskFile', () => {
    const titles = analyzeTaskText('Crear "login y registro", perfil; Implementar descuentos e impuestos').map(
      (t) => t.title,
    );
    const yaml = stringify({ tasks: titles.map((title) => ({ title })) });
    expect(parseTaskFile(yaml).map((t) => t.title)).toEqual(titles);
  });

  it('rejects oversized input', () => {
    expect(() => parseTaskText('x'.repeat(20 * 1024))).toThrow(/exceeds/);
  });

  it('parses YAML task files with deps and validates shapes', () => {
    const tasks = parseTaskFile('tasks:\n  - title: A\n    deps: [B]\n    priority: 2\n  - B\n');
    expect(tasks).toEqual([{ title: 'A', deps: ['B'], priority: 2 }, { title: 'B' }]);
    expect(() => parseTaskFile('tasks: 5')).toThrow(/list of tasks/);
    expect(() => parseTaskFile('- title: A\n  deps: nope')).toThrow(/deps/);
    expect(() => parseTaskFile('- {priority: 1}')).toThrow(/title is required/);
  });

  it('classifies titles deterministically and keys ignore case, accents and filler', () => {
    expect(classifyTitle('Añadir pruebas e2e').kind).toBe('test');
    expect(classifyTitle('Escribir documentación').kind).toBe('docs');
    expect(classifyTitle('Corregir bug de login').kind).toBe('fix');
    expect(classifyTitle('Crear dashboard').agent).toBe('foker-frontend');
    expect(taskKey('Crear  la Autenticación!')).toBe(taskKey('crear autenticacion'));
  });
});

describe('addTasks', () => {
  it('S01 new project without state: creates the run and the backlog from tasks only', async () => {
    const { root } = await project();
    expect(await new StateStore(root).exists()).toBe(false);
    const result = await addTasks(root, parseTaskText('Crear autenticación, dashboard y pruebas'), {
      defaultScope: ['src/**'],
      objective: 'Ship MVP',
    });
    expect(result.added.map((a) => a.id)).toEqual(['U01', 'U02', 'U03']);
    const state = await load(root);
    expect(state.objective).toBe('Ship MVP');
    expect(state.items.every((i) => i.origin === 'user')).toBe(true);
    expect(computePhase(state.items)).toBe('development');
  });

  it('S02 existing project: user tasks coexist with the plan and phase logic still applies', async () => {
    const { root } = await project();
    await planned(root);
    const before = await load(root);
    expect(computePhase(before.items)).toBe('planning');
    const result = await addTasks(root, [scoped('Add billing', 'billing/**')], { defaultScope: ['src/**'] });
    const state = await load(root);
    expect(result.added[0]?.id).toBe('U01');
    expect(state.items.length).toBe(before.items.length + 1);
    expect(state.items.find((i) => i.id === 'P01')?.origin).not.toBe('user');
    // The plan gates the phase: an open user task does not skip planning.
    expect(computePhase(state.items)).toBe('planning');
    // A second call continues numbering.
    const again = await addTasks(root, [scoped('Add invoices', 'invoices/**')], { defaultScope: ['src/**'] });
    expect(again.added[0]?.id).toBe('U02');
  }, 60_000);

  it('skips duplicates of open items and empty titles', async () => {
    const { root } = await project();
    await addTasks(root, [scoped('Crear Autenticación', 'a/**')], { defaultScope: ['src/**'] });
    const r = await addTasks(root, [scoped('crear autenticacion!', 'b/**'), scoped('Other', 'c/**')], {
      defaultScope: ['src/**'],
    });
    expect(r.skipped).toEqual([{ title: 'crear autenticacion!', reason: 'duplicate', duplicate_of: 'U01' }]);
    expect(r.added.map((a) => a.id)).toEqual(['U02']);
  });

  it('S07 independent tasks with disjoint scopes are both ready; overlapping ones are held', async () => {
    const { root } = await project();
    await addTasks(
      root,
      [scoped('Build api', 'api/**'), scoped('Build web', 'web/**'), scoped('Build api v2', 'api/v2/**')],
      {
        defaultScope: ['src/**'],
      },
    );
    const next = nextItems(await load(root), 4);
    expect(next.ready.map((i) => i.id)).toEqual(['U01', 'U02']);
    expect(next.held).toEqual([{ id: 'U03', conflicts_with: 'U01' }]);
  });

  it('S08 tests and docs wait for features; explicit deps by id and by title are resolved', async () => {
    const { root } = await project();
    const r = await addTasks(root, parseTaskText('Crear autenticación, dashboard y pruebas'), {
      defaultScope: ['src/**'],
    });
    const tests = r.added.find((a) => a.kind === 'test');
    expect(tests?.deps).toEqual(['U01', 'U02']);
    expect(r.inferred_deps[0]?.id).toBe(tests?.id);
    expect(r.order.indexOf('U03')).toBeGreaterThan(r.order.indexOf('U01'));
    // Explicit deps (id and title) win over the inferred rule.
    const e = await addTasks(
      root,
      [scoped('Build reports', 'rep/**'), scoped('Write reports tests', 'rep/**', { deps: ['U01', 'Build reports'] })],
      { defaultScope: ['src/**'] },
    );
    expect(e.added[1]?.deps).toEqual(['U01', 'U04']);
    expect(e.inferred_deps).toEqual([]);
    const state = await load(root);
    expect(nextItems(state, 10).ready.map((i) => i.id)).not.toContain('U05');
  });

  it('S09 dependency cycle and unknown deps are rejected and nothing is written', async () => {
    const { root } = await project();
    await addTasks(root, [scoped('Base', 'base/**')], { defaultScope: ['src/**'] });
    const snapshot = JSON.stringify((await load(root)).items);
    const cycle = addTasks(
      root,
      [scoped('Alpha', 'a/**', { deps: ['Beta'] }), scoped('Beta', 'b/**', { deps: ['Alpha'] })],
      { defaultScope: ['src/**'] },
    );
    await expect(cycle).rejects.toThrow(/cycle/i);
    await expect(
      addTasks(root, [scoped('Gamma', 'g/**', { deps: ['Nope'] })], { defaultScope: ['src/**'] }),
    ).rejects.toThrow(/unknown dependency/);
    await expect(
      addTasks(root, [scoped('Self', 's/**', { deps: ['U02'] })], { defaultScope: ['src/**'] }),
    ).rejects.toThrow(/itself/);
    expect(JSON.stringify((await load(root)).items)).toBe(snapshot);
  });

  it('S09 a rejected list on a project without a run leaves no state behind; long objectives are truncated', async () => {
    const { root } = await project();
    await expect(
      addTasks(root, [scoped('A', 'a/**', { deps: ['B'] }), scoped('B', 'b/**', { deps: ['A'] })], {
        defaultScope: ['src/**'],
      }),
    ).rejects.toThrow(/cycle/i);
    expect(await new StateStore(root).exists()).toBe(false);
    await addTasks(root, [scoped('Ok', 'ok/**')], { defaultScope: ['src/**'], objective: 'x'.repeat(900) });
    expect((await load(root)).objective).toHaveLength(500);
  });

  it('rejects absolute and traversal scopes and invalid agents', async () => {
    const { root } = await project();
    for (const scope of ['/etc/**', '../x/**'])
      await expect(addTasks(root, [scoped('Bad', scope)], { defaultScope: ['src/**'] })).rejects.toThrow(
        /Invalid scope/,
      );
    await expect(addTasks(root, [{ title: 'X', agent: 'evil agent' }], { defaultScope: ['src/**'] })).rejects.toThrow(
      /invalid agent/,
    );
  });
});

describe('item lifecycle', () => {
  it('S10 a blocked task does not stop independent ones', async () => {
    const { root } = await project();
    await addTasks(root, [scoped('Build api', 'api/**'), scoped('Build web', 'web/**')], { defaultScope: ['src/**'] });
    await new StateStore(root).update((s) => {
      const item = s.items.find((i) => i.id === 'U01');
      if (item) {
        item.status = 'blocked';
        item.blocked_reason = 'needs a person';
      }
    });
    const next = nextItems(await load(root), 4);
    expect(next.ready.map((i) => i.id)).toEqual(['U02']);
    expect(next.blocked).toEqual([{ id: 'U01', reason: 'needs a person' }]);
  });

  it('S11 pause removes the item from next; unpause restores the previous status', async () => {
    const { root } = await project();
    await addTasks(root, [scoped('Build api', 'api/**'), scoped('Build web', 'web/**')], { defaultScope: ['src/**'] });
    expect(await pauseItem(root, 'U01')).toMatchObject({ status: 'paused', changed: true });
    expect(await pauseItem(root, 'U01')).toMatchObject({ changed: false });
    expect(nextItems(await load(root), 4).ready.map((i) => i.id)).toEqual(['U02']);
    expect(await personResumes(root, 'U01')).toMatchObject({ status: 'pending', changed: true });
    expect(nextItems(await load(root), 4).ready.map((i) => i.id)).toEqual(['U01', 'U02']);
    expect(await codeOf(pauseItem(root, 'NOPE'))).toBe('FKR-INP-001');
  });

  it('S20 a second agent cannot claim an item that is already claimed', async () => {
    const { root } = await project();
    await addTasks(root, [scoped('Build api', 'api/**')], { defaultScope: ['src/**'] });
    const first = await claimItem(root, 'U01', { host: 'claude-code' });
    expect(first.task_id).toBeTruthy();
    expect(await codeOf(claimItem(root, 'U01', { host: 'codex' }))).toBe('FKR-TSK-002');
    const item = (await load(root)).items[0];
    expect(item?.status).toBe('claimed');
    expect(item?.task_id).toBe(first.task_id);
    // A claimed item cannot be paused either.
    expect(await codeOf(pauseItem(root, 'U01'))).toBe('FKR-TSK-002');
  }, 60_000);

  it('cancel of a claimed item cancels its Foker task', async () => {
    const { root } = await project();
    await addTasks(root, [scoped('Build api', 'api/**')], { defaultScope: ['src/**'] });
    await claimItem(root, 'U01');
    expect(await cancelItem(root, 'U01')).toMatchObject({ status: 'cancelled', task_cancelled: true });
  }, 60_000);

  it('a task that a person cancelled waits for a person when somebody asks for it again', async () => {
    const { root } = await project();
    const task = scoped('Build api', 'api/**');
    const add = () => addTasks(root, [task], { defaultScope: ['src/**'] });
    await add();
    await cancelItem(root, 'U01', { actor: 'cli:ana', origin: { kind: 'terminal' } });
    expect((await add()).to_confirm).toEqual(['U02']);
    expect((await load(root)).items[1]).toMatchObject({ status: 'paused', stop: { cause: 'person_request' } });
    await expect(claimItem(root, 'U02')).rejects.toThrow();
    await personResumes(root, 'U02');
    expect((await load(root)).items[1]?.status).toBe('pending');
  }, 60_000);

  it.each(['cancelled', 'paused'] as const)(
    'a %s fix does not come back with one finding more',
    async (status) => {
      const { root } = await project();
      const report = (...ids: string[]) =>
        ({
          areas: ['frontend'],
          findings: ids.map((id) => ({ id, area: 'frontend', severity: 'warning', path: 'public/a.png' })),
          thresholds: { pass: true, failures: [] },
        }) as never;
      await addPerformanceTasks(root, report('PERF-FE-001'));
      const stop = status === 'paused' ? pauseItem : cancelItem;
      await stop(root, 'U01', { actor: 'cli:ana', origin: { kind: 'terminal' } });
      const again = await addPerformanceTasks(root, report('PERF-FE-001', 'PERF-FE-002'));
      expect(again).toMatchObject({ added: [{ id: 'U02' }], to_confirm: ['U02'] });
      expect((await load(root)).items[1]?.status).toBe('paused');
    },
    60_000,
  );

  it.each(['pending', 'done'] as const)(
    'a later fix that is %s does not hide the cancelled one',
    async (status) => {
      const { root } = await project();
      const report = (...ids: string[]) =>
        ({
          areas: ['frontend'],
          findings: ids.map((id) => ({ id, area: 'frontend', severity: 'warning', path: 'public/a.png' })),
          thresholds: { pass: true, failures: [] },
        }) as never;
      await addPerformanceTasks(root, report('PERF-FE-001'));
      await addPerformanceTasks(root, report('PERF-FE-001', 'PERF-FE-002'));
      await cancelItem(root, 'U01', { actor: 'cli:ana', origin: { kind: 'terminal' } });
      await new StateStore(root).update(async (state) => {
        Object.assign(state.items[1] as AutofokerItem, { status });
      });
      expect(await addPerformanceTasks(root, report('PERF-FE-001'))).toMatchObject({ to_confirm: ['U03'] });
    },
    60_000,
  );

  it.each([
    ['MIG-0001 fix the login page', 'MIG-0001 fix the logout page'],
    ['Performance (frontend) of charts', 'Performance (frontend): PERF-FE-001'],
  ])('%s and %s are two requests', (one, other) => {
    expect(requestOf(one)).not.toBe(requestOf(other));
  });

  it.each([
    ['MIG-0001 redo M02 after CP-003: Move orders', 'MIG-0001 redo M02 after CP-005: Move orders'],
    ['MIG-0001 fix C01 (1): orders', 'MIG-0001 fix C01 (2): orders'],
    ['Performance thresholds: max_js', 'Performance thresholds: max_js, max_css'],
  ])('%s and %s are one request', (one, other) => {
    expect(requestOf(one)).toBe(requestOf(other));
  });

  it('the step of a person that is separated from cancelled work has no trace of the cancellation', async () => {
    const { root } = await project();
    const options = { defaultScope: ['src/**'], protectedPaths: ['infra/**'] };
    const add = () => addTasks(root, [{ title: 'Ship CI', scope: ['api/**', 'infra/**'] }], options);
    await add();
    await cancelItem(root, 'U01', { actor: 'cli:ana', origin: { kind: 'terminal' } });
    await cancelItem(root, 'U02', { actor: 'cli:ana', origin: { kind: 'terminal' } });
    const { added, person } = await add();
    const items = (await load(root)).items;
    expect(items.find((i) => i.id === added[0]?.id)?.status).toBe('paused');
    const step = items.find((i) => i.id === person[0]?.id);
    expect(step?.status).toBe('blocked');
    expect(step?.stop).toBeUndefined();
    expect(step?.paused_from).toBeUndefined();
  }, 60_000);

  it('a task that an agent cancelled can be asked for again', async () => {
    const { root } = await project();
    const add = () => addTasks(root, [scoped('Build api', 'api/**')], { defaultScope: ['src/**'] });
    await add();
    await cancelItem(root, 'U01', { origin: { kind: 'agent', host: 'claude-code' } });
    expect(await add()).toMatchObject({ added: [{ id: 'U02' }], to_confirm: [] });
    expect((await load(root)).items[1]?.status).toBe('pending');
  }, 60_000);

  it('S29 done items are never claimed, paused or cancelled again', async () => {
    const { root } = await project();
    await addTasks(root, [scoped('Build api', 'api/**')], { defaultScope: ['src/**'] });
    await new StateStore(root).update((s) => {
      const item = s.items[0];
      if (item) {
        item.status = 'done';
        item.task_id = 'tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ';
        item.evidence_hash = 'a'.repeat(64);
      }
    });
    expect(await codeOf(claimItem(root, 'U01'))).toBe('FKR-TSK-002');
    expect(await codeOf(pauseItem(root, 'U01'))).toBe('FKR-TSK-002');
    expect(await codeOf(cancelItem(root, 'U01'))).toBe('FKR-TSK-002');
    expect((await load(root)).items[0]?.status).toBe('done');
    expect(computePhase((await load(root)).items)).toBe('done');
  }, 60_000);
});
