/**
 * Deterministic comparison of `execution.simplicity` (ADR-078). Runs no model and spends nothing.
 *
 *   node scripts/bench-simplicity.ts [--json]
 *
 * MEASURED: units, dependencies and criteria that the real planner and prompt engine return, and characters of the
 * rule. What an agent writes, spends or gets wrong needs paid sessions and is not here.
 * Variants: A off, B balanced. C and D are A and B with the Caveman integration, whose branch is separate: they are
 * `pending`, not estimated.
 */
import { loadBuilt } from './lib/built.mjs';

const { mergeSiblings, optimizePrompt, planItems, resolveProject, simplicitySteps } =
  await loadBuilt<typeof import('../packages/autofoker/src/index.js')>('autofoker');
type Answers = Parameters<typeof resolveProject>[0];

const REQUESTS: [string, string][] = [
  ['style fix', 'Corrige el color del botón de guardar'],
  ['bug fix', 'Fix the total of the cart when the quantity is zero and add tests'],
  ['form', 'Añade un formulario de contacto con validación y pruebas'],
  ['reuse of a component', 'Agrega un selector de fecha al formulario de reservas'],
  ['CRUD API', 'Crea una API CRUD de pedidos con validación, base de datos y pruebas'],
  ['authentication', 'Add user login with password reset and write tests'],
  ['refactor', 'Refactor the invoice service to remove duplicated code'],
  ['data migration', 'Migrate the orders table to the new status column and write tests'],
  ['existing project', 'Add a search box to the customers table and update the README'],
  ['risky cross-cutting', 'Change the authorization of every endpoint to roles and add e2e tests'],
];
const app = (name: string, entities: string[], routes: [string, boolean?][]): [string, Answers] => [
  name,
  {
    schema_version: 1,
    name: 'App',
    app_kind: 'saas',
    problem: 'Benchmark',
    requirements: {
      schema_version: 1,
      idea: name,
      product: { type: 'saas' },
      architecture: {
        entities: entities.map((n) => ({ name: n })),
        routes: routes.map(([path, auth]) => ({ path, ...(auth ? { auth } : {}) })),
      },
    },
  } as Answers,
];
const APPS = [
  app('orders app', ['Product', 'Customer', 'Order'], [['/'], ['/products'], ['/orders'], ['/admin', true]]),
  app(
    'complete app',
    ['Product', 'Customer', 'Order', 'Supplier', 'Warehouse', 'Payment'],
    [['/'], ['/products'], ['/about'], ['/contact'], ['/orders', true], ['/stock', true], ['/reports', true]],
  ),
];

const criteriaKept = (before: string[], after: string[]) => before.every((c) => after.some((a) => a.includes(c)));
const rows = [
  ...REQUESTS.map(([scenario, text]) => {
    const run = (balanced: boolean) =>
      optimizePrompt({
        recognition: null,
        skills: [],
        text,
        language: 'en',
        ...(balanced ? { balanced: { existing: new Map() } } : {}),
      }).tasks;
    const [a, b] = [run(false), run(true)];
    const said = b.flatMap((t) => [t.title, ...t.criteria.map((c) => c.text)]);
    return {
      scenario,
      A: a.length,
      B: b.length,
      kept: criteriaKept(
        a.map((t) => t.title),
        said,
      ),
    };
  }),
  ...APPS.map(([scenario, answers]) => {
    const a = planItems(resolveProject(answers, { appDir: '.', cssPath: 'app/tokens.css' }));
    const b = mergeSiblings(a);
    const all = (list: typeof a) => list.flatMap((i) => [...i.tests, ...i.scope]);
    return { scenario, A: a.length, B: b.length, kept: criteriaKept(all(a), all(b)) };
  }),
];
const [rule = ''] = simplicitySteps({ schema_version: 1, execution: { simplicity: 'balanced' } }, { kind: 'feature' });
const sum = (key: 'A' | 'B') => rows.reduce((n, r) => n + r[key], 0);
const result = {
  schema: 'foker.bench-simplicity/1',
  measured: {
    rows,
    units: { A: sum('A'), B: sum('B') },
    rule_characters_per_code_brief: rule.length,
    start_characters: 0,
  },
  pending: { C: 'needs the Caveman integration', D: 'needs the Caveman integration', model_runs: 'not authorized' },
};
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
else {
  console.log('| Scenario | A: off | B: balanced | Nothing lost |\n| --- | --- | --- | --- |');
  for (const r of rows) console.log(`| ${r.scenario} | ${r.A} | ${r.B} | ${r.kept ? 'yes' : 'NO'} |`);
  console.log(`| **Total** | ${sum('A')} | ${sum('B')} | |\n\nRule: ${rule.length} characters in each brief of code.`);
}
if (rows.some((r) => !r.kept)) process.exitCode = 1;
