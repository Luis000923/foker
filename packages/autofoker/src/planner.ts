import { buildBacklog, escapeMarkdown } from '@foker/engine';
import type { ModelTier } from '@foker/integrations';
import type { AutofokerItem } from '@foker/schemas';
import type { ProjectSectionId, ResolvedProject } from './project.js';
import { classifyTask, requiredTier } from './router.js';

/**
 * Planner determinista (ADR-043 §3): del proyecto resuelto al backlog con agente, dependencias,
 * nivel de modelo, secciones de contexto, skills y pruebas. El backlog de desarrollo reutiliza
 * `buildBacklog` del asistente de requisitos (ADR-042) para no divergir de `foker spec`.
 */

export type AgentFloors = Readonly<Record<string, ModelTier>>;

/** Suelo por defecto si un rol no declara `tier` (mismo valor que `roles/*.md`). */
export const DEFAULT_FLOORS: AgentFloors = {
  'foker-orchestrator': 'frontier',
  'foker-product-manager': 'standard',
  'foker-ux-designer': 'standard',
  'foker-architect': 'advanced',
  'foker-frontend': 'standard',
  'foker-backend': 'standard',
  'foker-database': 'standard',
  'foker-qa': 'standard',
  'foker-security': 'advanced',
  'foker-lifecycle': 'standard',
};

type Draft = Omit<
  AutofokerItem,
  'tier' | 'status' | 'task_id' | 'attempts' | 'escalations' | 'evidence_hash' | 'origin'
> & {
  origin?: AutofokerItem['origin'];
};

const join = (...parts: string[]) => parts.filter((p) => p && p !== '.').join('/');

/** Elemento completo: el nivel sale del router con el suelo del rol. */
export function finalize(draft: Draft, floors: AgentFloors = DEFAULT_FLOORS): AutofokerItem {
  const item: AutofokerItem = {
    ...draft,
    tier: 'economy',
    status: 'pending',
    task_id: null,
    attempts: 0,
    escalations: 0,
    evidence_hash: null,
    model: null,
    blocked_reason: null,
    origin: draft.origin ?? 'plan',
  };
  item.tier = requiredTier(classifyTask(item, floors[item.agent] ?? 'economy')).tier;
  return item;
}

/** Backlog completo: preparación, diseño con aprobación, desarrollo, endurecimiento y entrega. */
export function planItems(p: ResolvedProject, floors: AgentFloors = DEFAULT_FLOORS): AutofokerItem[] {
  const drafts: Draft[] = [];
  const add = (d: Draft) => drafts.push(d);
  const { appDir } = p;

  add({
    id: 'P01',
    title: 'Refinar requisitos, historias de usuario y criterios del MVP',
    agent: 'foker-product-manager',
    kind: 'docs',
    scope: ['foker/project/PROJECT.md', 'foker/project/stories/**'],
    deps: [],
    spec: ['identity', 'problem', 'audience', 'functional', 'mvp', 'acceptance'],
    skills: ['requirements-analysis'],
    tests: ['PROJECT.md conserva las 16 secciones', 'Cada historia tiene criterios verificables'],
    priority: 0,
  });
  add({
    id: 'A01',
    title: 'Validar arquitectura, API y modelo de datos; registrar decisiones',
    agent: 'foker-architect',
    kind: 'architecture',
    scope: ['foker/project/ARCHITECTURE.md', 'docs/adr/**'],
    deps: ['P01'],
    spec: ['stack', 'data', 'integrations', 'nfr', 'security'],
    skills: ['architecture-design', 'api-design'],
    tests: ['Cada decisión del stack tiene motivo y alternativa'],
    priority: 0,
  });
  add({
    id: 'D01',
    title: 'Refinar sistema visual y prototipo navegable',
    agent: 'foker-ux-designer',
    kind: 'design',
    scope: ['foker/project/design/**'],
    deps: ['P01'],
    spec: ['audience', 'functional', 'design', 'tokens'],
    skills: ['ui-design', 'design-system', 'responsive-design', 'accessibility'],
    tests: ['`foker autofoker approve-design --gate` pasa (una página por ruta, contraste AA)'],
    priority: 1,
  });
  add({
    id: 'D02',
    title: 'Aprobar el prototipo antes del desarrollo visual',
    agent: 'foker-orchestrator',
    kind: 'approval',
    scope: [],
    deps: ['D01'],
    spec: ['design'],
    skills: [],
    tests: ['Gate de diseño determinista + aprobación (persona en modo guiado)'],
    priority: 1,
  });

  const backlog = buildBacklog(p.req, { appDir, cssPath: p.cssPath });
  const specMap: Record<string, ProjectSectionId[]> = {
    design: ['design', 'tokens'],
    data: ['data'],
    auth: ['roles', 'security'],
    routes: ['functional'],
    rules: ['nfr', 'security'],
  };
  const ids = { tokens: '', auth: '', entities: [] as string[], routes: [] as string[] };
  for (const task of backlog) {
    const spec = [...new Set(task.spec.flatMap((s) => specMap[s] ?? []))];
    const tests = task.criteria.map((c) => `${c.id}: ${c.text} → ${c.verify}`);
    const base = { id: task.id, title: task.title, scope: task.scope, spec, tests, priority: 2 };
    if (task.title.startsWith('Aplicar Design Tokens')) {
      ids.tokens = task.id;
      add({
        ...base,
        agent: 'foker-frontend',
        kind: 'component',
        deps: ['D02'],
        skills: ['design-system', 'frontend-development'],
      });
    } else if (task.title.startsWith('Modelo ')) {
      ids.entities.push(task.id);
      add({
        ...base,
        agent: 'foker-database',
        kind: 'data',
        deps: ['A01'],
        skills: ['database-design', 'write-tests'],
      });
    } else if (task.title.startsWith('Autenticación')) {
      ids.auth = task.id;
      add({
        ...base,
        agent: 'foker-backend',
        kind: 'feature',
        deps: ['A01', ...ids.entities.slice(0, 1)],
        skills: ['backend-development', 'secure-coding', 'secure-form'],
      });
    } else if (task.title.startsWith('Ruta ')) {
      ids.routes.push(task.id);
      const isPrivate = p.req.architecture.routes.some((r) => task.title.startsWith(`Ruta ${r.path}:`) && r.auth);
      add({
        ...base,
        agent: 'foker-frontend',
        kind: isPrivate ? 'feature' : 'component',
        deps: [ids.tokens || 'D02', ...(isPrivate && ids.auth ? [ids.auth] : [])],
        skills: ['frontend-development', 'next-route', 'accessibility'],
      });
    } else if (task.title.startsWith('Integración')) {
      add({
        ...base,
        agent: 'foker-backend',
        kind: 'feature',
        deps: ['A01'],
        skills: ['backend-development', 'secrets-management'],
      });
    } else {
      add({
        ...base,
        agent: 'foker-frontend',
        kind: 'component',
        deps: [...ids.routes],
        skills: ['frontend-development'],
      });
    }
  }
  const development = drafts.filter((d) => /^T\d+$/.test(d.id)).map((d) => d.id);
  add({
    id: 'Q01',
    title: 'Cobertura de pruebas: integración, E2E y huecos no cubiertos',
    agent: 'foker-qa',
    kind: 'test',
    scope: [join(appDir, 'e2e/**'), join(appDir, '**/*.test.ts'), join(appDir, '**/*.test.tsx')],
    deps: development,
    spec: ['functional', 'acceptance'],
    skills: ['integration-testing', 'e2e-testing', 'regression-testing'],
    tests: ['Cada criterio AC-* del backlog tiene un test que lo ejercita', '`foker validate` en verde'],
    priority: 3,
  });
  add({
    id: 'S01',
    title: 'Modelo de amenazas y revisión de seguridad (ASVS L2 subset)',
    agent: 'foker-security',
    kind: 'security',
    scope: ['docs/security/**'],
    deps: development,
    spec: ['roles', 'security', 'integrations', 'data'],
    skills: ['threat-modeling', 'asvs-l2-review', 'dependency-audit'],
    tests: ['`foker validate --profile security` en verde', '`foker autofoker --audit` sin critical/high'],
    priority: 3,
  });
  add({
    id: 'O01',
    title: 'Optimización: cumplir los umbrales de rendimiento (`foker optimize`)',
    agent: 'foker-qa',
    kind: 'test',
    scope: ['docs/PERFORMANCE.md'],
    deps: ['Q01', 'S01'],
    spec: ['mvp', 'acceptance', 'constraints'],
    skills: ['performance-optimization'],
    tests: ['`foker optimize --measure` cumple los umbrales; docs/PERFORMANCE.md registra antes y después'],
    priority: 4,
  });
  add({
    id: 'L01',
    title: 'Preparar entrega del MVP: instrucciones de ejecución y notas de versión',
    agent: 'foker-lifecycle',
    kind: 'docs',
    scope: ['docs/RUNBOOK.md', 'CHANGELOG.md'],
    deps: ['Q01', 'S01', 'O01'],
    spec: ['mvp', 'acceptance', 'constraints'],
    skills: ['release-management'],
    tests: ['RUNBOOK.md explica instalar, configurar, ejecutar y probar', 'Auditoría final limpia'],
    priority: 4,
  });
  return drafts.map((d) => finalize(d, floors));
}

/** Orden topológico estable; lanza si hay ciclos o dependencias inexistentes. */
export function topoOrder(items: Pick<AutofokerItem, 'id' | 'deps'>[]): string[] {
  const known = new Set(items.map((i) => i.id));
  for (const item of items)
    for (const dep of item.deps) if (!known.has(dep)) throw new Error(`${item.id} depende de ${dep}, que no existe`);
  const order: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const byId = new Map(items.map((i) => [i.id, i]));
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') throw new Error(`ciclo: ${[...path, id].join(' → ')}`);
    state.set(id, 'visiting');
    for (const dep of byId.get(id)?.deps ?? []) visit(dep, [...path, id]);
    state.set(id, 'done');
    order.push(id);
  };
  for (const item of items) visit(item.id, []);
  return order;
}

const md = (v: string) => escapeMarkdown(v, 200);
const code = (v: string) => `\`${v.replaceAll('`', '')}\``;

/** BACKLOG.md: una fila por tarea; las pruebas van en una tabla aparte para no repetir. */
export function renderBacklog(items: AutofokerItem[]): string {
  const row = (i: AutofokerItem) => [
    i.id,
    md(i.title),
    code(i.agent),
    code(i.tier),
    i.deps.join(', ') || '—',
    i.scope.map(code).join(' ') || '—',
    i.spec.join(',') || '—',
    i.skills.join(', ') || '—',
  ];
  return [
    '<!-- foker:project-backlog v1 -->',
    '# Backlog',
    '',
    '> Generado por Autofoker. El estado vivo está en `.foker/autofoker/state.json` (`foker autofoker --status`); una tarea solo está hecha cuando su tarea Foker está COMPLETED con evidencia.',
    '',
    '| ID | Tarea | Agente | Nivel | Depende de | Alcance | Spec | Skills |',
    '|---|---|---|---|---|---|---|---|',
    ...items.map((i) => `| ${row(i).join(' | ')} |`),
    '',
    '## Pruebas requeridas',
    '',
    '| ID | Prueba |',
    '|---|---|',
    ...items.flatMap((i) => i.tests.map((t) => `| ${i.id} | ${md(t)} |`)),
    '',
  ].join('\n');
}

/** PLAN.md: fases, ruta crítica, paralelismo y política de autonomía. */
export function renderPlan(p: ResolvedProject, items: AutofokerItem[], mode: string): string {
  const order = topoOrder(items);
  const byId = new Map(items.map((i) => [i.id, i]));
  // Niveles del DAG: elementos del mismo nivel no dependen entre sí (pueden ir en paralelo si sus alcances no se solapan).
  const level = new Map<string, number>();
  for (const id of order) {
    const deps = byId.get(id)?.deps ?? [];
    level.set(id, deps.length ? Math.max(...deps.map((d) => level.get(d) ?? 0)) + 1 : 0);
  }
  const waves = [...new Set(level.values())]
    .sort((a, b) => a - b)
    .map((n) => order.filter((id) => level.get(id) === n));
  const tiers = items.reduce<Record<string, number>>((acc, i) => {
    acc[i.tier] = (acc[i.tier] ?? 0) + 1;
    return acc;
  }, {});
  const agents = [...new Set(items.map((i) => i.agent))].sort();
  return [
    '<!-- foker:project-plan v1 -->',
    `# Plan: ${md(p.name)}`,
    '',
    `Modo: ${code(mode)}. Requisitos: ${code('foker/project/PROJECT.md')}. Backlog: ${code('foker/project/BACKLOG.md')}.`,
    '',
    '## Fases',
    '',
    '| Fase | Tareas | Salida verificable |',
    '|---|---|---|',
    '| Preparación | P01, A01 | PROJECT.md y ARCHITECTURE.md revisados (tareas COMPLETED) |',
    '| Diseño | D01, D02 | Prototipo navegable aprobado (gate de diseño) |',
    `| Desarrollo | ${
      items
        .filter((i) => /^T\d+$/.test(i.id))
        .map((i) => i.id)
        .join(', ') || '—'
    } | Gates G1–G5 por tarea |`,
    '| Endurecimiento | Q01, S01, O01, F* | Auditoría sin critical/high; regresiones y umbrales de rendimiento en verde |',
    '| Entrega | L01 | RUNBOOK y auditoría final |',
    '',
    '## Oleadas (paralelismo)',
    '',
    ...waves.map((w, i) => `${i + 1}. ${w.join(', ')}`),
    '',
    'Dentro de una oleada, `foker autofoker next` entrega a la vez solo tareas con alcances que no se solapan.',
    '',
    `Ruta crítica: ${criticalPath(items).join(' → ')}.`,
    '',
    '## Agentes y niveles de modelo',
    '',
    '| Agente | Tareas |',
    '|---|---|',
    ...agents.map(
      (a) =>
        `| ${code(a)} | ${items
          .filter((i) => i.agent === a)
          .map((i) => `${i.id} (${i.tier})`)
          .join(', ')} |`,
    ),
    '',
    `Distribución de niveles: ${Object.entries(tiers)
      .map(([t, n]) => `${t} ${n}`)
      .join(
        ' · ',
      )}. El modelo concreto lo decide el Model Router al reclamar cada tarea (${code('foker/config/models.yaml')}).`,
    '',
    '## Riesgos y defaults',
    '',
    ...(p.stackDefaults.length ? [`- Stack por defecto en: ${p.stackDefaults.join(', ')}.`] : []),
    ...(p.flagged.length ? [`- Textos marcados para revisión humana: ${p.flagged.map(code).join(', ')}.`] : []),
    '- Toda acción crítica (gasto, producción, borrados, credenciales, cambios de alcance, dependencias) requiere a la persona, también en `--full`.',
    '',
  ].join('\n');
}

/** Ruta más larga del DAG (en número de tareas). */
export function criticalPath(items: Pick<AutofokerItem, 'id' | 'deps'>[]): string[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const best = new Map<string, string[]>();
  for (const id of topoOrder(items)) {
    const deps = byId.get(id)?.deps ?? [];
    const longest = deps.map((d) => best.get(d) ?? []).sort((a, b) => b.length - a.length)[0] ?? [];
    best.set(id, [...longest, id]);
  }
  return [...best.values()].sort((a, b) => b.length - a.length)[0] ?? [];
}
