import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { collectFindings, type Finding, readInside } from '@foker/autofoker';
import type { Engine, ImpactReport } from '@foker/core';
import { redactSecrets, validateProfile } from '@foker/engine';
import type { DevCommand } from '@foker/schemas';

const run = promisify(execFile);

/** Hechos deterministas que Foker entrega al agente antes de que razone (ADR-044 §3). */
export interface CollectorResult {
  name: NonNullable<DevCommand['collectors']>[number];
  summary: string;
  findings: { severity: 'critical' | 'high' | 'medium' | 'low' | 'info'; message: string; file?: string }[];
  data: Record<string, unknown>;
  /** Motivo si el colector no pudo ejecutarse (sin mapa, sin git, sin confianza…). */
  skipped?: string;
}

interface MapFile {
  id: string;
  kind: string;
  lines: number;
  rank: number;
  exports: string[];
  package?: string;
}
interface MapEdge {
  from: string;
  to: string;
  kind: string;
}
export interface ProjectMapJson {
  content_hash: string;
  files: MapFile[];
  edges: MapEdge[];
  external_modules: string[];
}

export interface CollectorInput {
  root: string;
  targets: string[];
  objective: string;
  flags: { staged?: boolean; base?: string; to?: string; log?: string; trustBaseDir?: string };
  engine: () => Promise<Engine>;
  map: () => Promise<ProjectMapJson>;
  /** Archivos cambiados que dejó el colector `diff`, si se ejecutó antes. */
  changed?: string[];
}

const LIMIT = 15;
const IMPORTS = new Set(['imports', 'imports_type', 'reexports']);

async function git(root: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: root,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 20_000,
    });
    return stdout;
  } catch {
    return null;
  }
}

/** Prefijo literal de un glob o ruta (`src/a/**` → `src/a/`). */
const prefix = (target: string) => {
  const cut = [target.indexOf('#'), target.indexOf('*')].filter((i) => i !== -1);
  return cut.length ? target.slice(0, Math.min(...cut)) : target;
};
const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
const inTargets = (id: string, targets: string[]) =>
  targets.length === 0 || targets.some((t) => id === prefix(t) || id.startsWith(prefix(t).replace(/\/?$/, '/')));
const isFileTarget = (t: string) => !t.includes('#') && !t.includes('*');

/** Componentes fuertemente conexos (Tarjan iterativo): ciclos de imports. */
function cycles(nodes: string[], edges: Map<string, string[]>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const out: string[][] = [];
  for (const start of nodes) {
    if (idx.has(start)) continue;
    const work: [string, number][] = [[start, 0]];
    while (work.length) {
      const frame = work[work.length - 1] as [string, number];
      const [v, i] = frame;
      if (i === 0) {
        idx.set(v, index);
        low.set(v, index++);
        stack.push(v);
        on.add(v);
      }
      const next = edges.get(v) ?? [];
      if (i < next.length) {
        frame[1] = i + 1;
        const w = next[i] as string;
        if (!idx.has(w)) work.push([w, 0]);
        else if (on.has(w)) low.set(v, Math.min(low.get(v) as number, idx.get(w) as number));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent[0], Math.min(low.get(parent[0]) as number, low.get(v) as number));
      if (low.get(v) === idx.get(v)) {
        const scc: string[] = [];
        let w: string | undefined;
        do {
          w = stack.pop() as string;
          on.delete(w);
          scc.push(w);
        } while (w !== v);
        if (scc.length > 1) out.push(scc.sort());
      }
    }
  }
  return out;
}

const ENTRY =
  /(^|\/)(index|main|bin|cli|server|app|page|layout|route|middleware|instrumentation)\.[cm]?[jt]sx?$|\.config\.|\.d\.ts$/;

async function structure(input: CollectorInput): Promise<CollectorResult> {
  const map = await input.map();
  const files = map.files.filter((f) => inTargets(f.id, input.targets));
  const source = files.filter((f) => f.kind === 'source');
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const e of map.edges) {
    if (!IMPORTS.has(e.kind)) continue;
    incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
    outgoing.set(e.from, [...(outgoing.get(e.from) ?? []), e.to]);
  }
  const ids = new Set(source.map((f) => f.id));
  const loops = cycles(
    [...ids],
    new Map([...outgoing].filter(([k]) => ids.has(k)).map(([k, v]) => [k, v.filter((t) => ids.has(t))])),
  );
  const large = source
    .filter((f) => f.lines > 400)
    .sort((a, b) => b.lines - a.lines)
    .slice(0, LIMIT);
  const orphans = source
    .filter((f) => !incoming.get(f.id) && !ENTRY.test(f.id))
    .map((f) => f.id)
    .slice(0, LIMIT);
  const hubs = source
    .map((f) => ({ file: f.id, imported_by: incoming.get(f.id) ?? 0, rank: f.rank }))
    .sort((a, b) => b.imported_by - a.imported_by || b.rank - a.rank)
    .slice(0, 10);
  const external = [
    ...new Set(
      map.external_modules
        .filter((m) => !m.startsWith('node:'))
        .map((m) => (m.startsWith('@') ? m.split('/').slice(0, 2).join('/') : (m.split('/')[0] as string))),
    ),
  ].sort();
  const byKind = files.reduce<Record<string, number>>((acc, f) => {
    acc[f.kind] = (acc[f.kind] ?? 0) + 1;
    return acc;
  }, {});
  const findings: CollectorResult['findings'] = [
    ...loops.slice(0, LIMIT).map((c) => ({
      severity: 'medium' as const,
      message: `Ciclo de imports: ${c.join(' → ')}`,
      file: c[0] as string,
    })),
    ...large.map((f) => ({ severity: 'low' as const, message: `Archivo grande (${f.lines} líneas)`, file: f.id })),
    ...orphans.map((file) => ({ severity: 'info' as const, message: 'Sin importadores ni forma de entrada', file })),
  ];
  return {
    name: 'structure',
    summary: `${files.length} archivos (${Object.entries(byKind)
      .map(([k, n]) => `${n} ${k}`)
      .join(', ')}), ${loops.length} ciclos, ${large.length} grandes, ${orphans.length} huérfanos`,
    findings,
    data: { by_kind: byKind, cycles: loops.slice(0, LIMIT), large, orphans, hubs, external_modules: external },
  };
}

async function impact(input: CollectorInput): Promise<CollectorResult> {
  // Sin objetivos explícitos, el impacto se calcula sobre los archivos del diff (review, diff, regression).
  const fromDiff = input.targets.length ? [] : (input.changed ?? []);
  const files = [...input.targets.filter(isFileTarget), ...fromDiff].slice(0, 20);
  const symbols = input.targets.filter((t) => t.includes('#')).slice(0, 20);
  if (!files.length && !symbols.length)
    return {
      name: 'impact',
      summary: 'sin objetivos concretos',
      findings: [],
      data: {},
      skipped: 'sin rutas ni símbolos',
    };
  const engine = await input.engine();
  let report: ImpactReport;
  try {
    report = engine.impact({ files, symbols, direction: 'dependents', depth: 2 });
  } catch (error) {
    return { name: 'impact', summary: 'no calculable', findings: [], data: {}, skipped: (error as Error).message };
  }
  const nodes = report.nodes.filter((n) => n.distance > 0);
  return {
    name: 'impact',
    summary: `${nodes.length} dependientes, ${report.tests.length} tests, ${report.packages.length} paquetes`,
    findings: report.diagnostics.map((d) => ({ severity: 'info' as const, message: d.message })),
    data: {
      dependents: nodes.slice(0, 40).map((n) => ({ id: n.id, distance: n.distance, via: n.via ?? null })),
      tests: report.tests.slice(0, 40),
      packages: report.packages,
    },
  };
}

async function trace(input: CollectorInput): Promise<CollectorResult> {
  const map = await input.map();
  const start = input.targets[0] ?? input.objective;
  let origin = map.files.find((f) => f.id === prefix(start))?.id;
  if (!origin) {
    const engine = await input.engine();
    const hit = engine.search({ query: start.slice(0, 200), limit: 1 })[0];
    origin = hit?.file;
  }
  if (!origin)
    return {
      name: 'trace',
      summary: 'origen no encontrado',
      findings: [],
      data: {},
      skipped: `sin coincidencias para ${start}`,
    };
  const next = new Map<string, string[]>();
  for (const e of map.edges)
    if (IMPORTS.has(e.kind) || e.kind === 'imports_external') next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const parent = new Map<string, string | null>([[origin, null]]);
  const queue = [origin];
  let found: string | undefined;
  const goal = input.flags.to;
  while (queue.length && parent.size < 2000) {
    const node = queue.shift() as string;
    if (goal && node !== origin && node.includes(goal)) {
      found = node;
      break;
    }
    for (const to of next.get(node) ?? [])
      if (!parent.has(to)) {
        parent.set(to, node);
        queue.push(to);
      }
  }
  if (goal) {
    if (!found)
      return {
        name: 'trace',
        summary: `sin cadena estática de ${origin} a ${goal}`,
        findings: [{ severity: 'info', message: 'Puede haber saltos dinámicos (DI, eventos, HTTP)' }],
        data: { origin, to: goal, path: [] },
      };
    const path: string[] = [];
    for (let n: string | null | undefined = found; n; n = parent.get(n)) path.unshift(n);
    return { name: 'trace', summary: path.join(' → '), findings: [], data: { origin, to: goal, path } };
  }
  const reached = [...parent.keys()].slice(1, 41);
  return {
    name: 'trace',
    summary: `${parent.size - 1} nodos alcanzables desde ${origin}`,
    findings: [],
    data: { origin, reached: reached.map((id) => ({ id, from: parent.get(id) })) },
  };
}

/** Un solo barrido de secretos, reglas estáticas y dependencias, compartido por tres colectores. */
function audit(): (input: CollectorInput) => Promise<Finding[]> {
  let cached: Promise<Finding[]> | undefined;
  return (input) => {
    cached ??= collectFindings(input.root).then((r) => r.findings);
    return cached;
  };
}

const fromAudit =
  (name: 'secrets' | 'security' | 'deps', source: Finding['source'], shared: ReturnType<typeof audit>) =>
  async (input: CollectorInput): Promise<CollectorResult> => {
    const all = (await shared(input)).filter((f) => f.source === source && inTargets(f.file ?? '', input.targets));
    return {
      name,
      summary: `${all.length} hallazgos`,
      // Los mensajes vienen redactados por el escáner; se vuelven a redactar por defensa en profundidad.
      findings: all.slice(0, 50).map((f) => ({
        severity: f.severity,
        message: redactSecrets(`${f.rule}: ${f.message}`),
        ...(f.file ? { file: f.file } : {}),
      })),
      data: { total: all.length },
    };
  };

async function validateChecks(input: CollectorInput): Promise<CollectorResult> {
  try {
    const result = (await validateProfile(input.root, {
      profile: 'default',
      ...(input.flags.trustBaseDir ? { trustBaseDir: input.flags.trustBaseDir } : {}),
    })) as { checks?: { check: string; status: string; duration_ms?: number }[] };
    const checks = result.checks ?? [];
    return {
      name: 'validate',
      summary: checks.map((c) => `${c.check}: ${c.status}`).join(', ') || 'sin checks',
      findings: checks
        .filter((c) => c.status !== 'pass' && c.status !== 'passed')
        .map((c) => ({ severity: 'high' as const, message: `${c.check}: ${c.status}` })),
      data: { checks },
    };
  } catch (error) {
    return { name: 'validate', summary: 'no ejecutado', findings: [], data: {}, skipped: (error as Error).message };
  }
}

function diffRange(flags: CollectorInput['flags']): string[] {
  if (flags.staged) return ['--cached'];
  if (flags.base) return [`${flags.base}...HEAD`];
  return ['HEAD'];
}

async function diff(input: CollectorInput): Promise<CollectorResult> {
  if (input.flags.base && !/^[\w./@^~-]{1,100}$/.test(input.flags.base))
    return { name: 'diff', summary: 'referencia inválida', findings: [], data: {}, skipped: 'base inválida' };
  const range = diffRange(input.flags);
  const numstat = await git(input.root, ['diff', '--numstat', '--no-renames', ...range, '--']);
  if (numstat === null)
    return { name: 'diff', summary: 'sin git', findings: [], data: {}, skipped: 'git no disponible' };
  const files = numstat
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [added, removed, file] = line.split('\t');
      return { file: file as string, added: Number(added) || 0, removed: Number(removed) || 0 };
    })
    .filter((f) => inTargets(f.file, input.targets));
  const untracked =
    input.flags.staged || input.flags.base
      ? []
      : ((await git(input.root, ['ls-files', '--others', '--exclude-standard'])) ?? '')
          .trim()
          .split('\n')
          .filter((f) => f && !f.startsWith('.foker/'))
          .slice(0, 100);
  return {
    name: 'diff',
    summary: `${files.length} archivos cambiados (+${files.reduce((s, f) => s + f.added, 0)} −${files.reduce((s, f) => s + f.removed, 0)}), ${untracked.length} sin seguimiento`,
    findings: [],
    data: { range: range.join(' '), files: files.slice(0, 200), untracked },
  };
}

const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?(!)?:\s/;

async function history(input: CollectorInput): Promise<CollectorResult> {
  if (input.flags.base && !/^[\w./@^~-]{1,100}$/.test(input.flags.base))
    return { name: 'history', summary: 'referencia inválida', findings: [], data: {}, skipped: 'base inválida' };
  const commitsArg = input.targets.filter((t) => /^[0-9a-f]{7,40}$/i.test(t));
  const args = commitsArg.length
    ? ['show', '--no-patch', '--format=%H%x1f%s%x1f%aI', ...commitsArg]
    : ['log', '--format=%H%x1f%s%x1f%aI', '-n', '200', ...(input.flags.base ? [`${input.flags.base}..HEAD`] : [])];
  const out = await git(input.root, args);
  if (out === null)
    return { name: 'history', summary: 'sin git', findings: [], data: {}, skipped: 'git no disponible' };
  const commits = out
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, subject, date] = line.split('\x1f');
      const m = CONVENTIONAL.exec(subject ?? '');
      const type = m ? (m[3] || /BREAKING/.test(subject ?? '') ? 'breaking' : (m[1] as string)) : 'other';
      return { hash: (hash ?? '').slice(0, 12), subject: subject ?? '', date: date ?? '', type };
    });
  const files: Record<string, string[]> = {};
  for (const c of commitsArg.slice(0, 10)) {
    const names = await git(input.root, ['show', '--name-only', '--format=', c]);
    files[c] = (names ?? '').trim().split('\n').filter(Boolean);
  }
  const groups = commits.reduce<Record<string, number>>((acc, c) => {
    acc[c.type] = (acc[c.type] ?? 0) + 1;
    return acc;
  }, {});
  return {
    name: 'history',
    summary: `${commits.length} commits (${Object.entries(groups)
      .map(([k, n]) => `${n} ${k}`)
      .join(', ')})`,
    findings: [],
    data: { commits: commits.slice(0, 200), groups, ...(commitsArg.length ? { files } : {}) },
  };
}

async function conventions(input: CollectorInput): Promise<CollectorResult> {
  const log = (await git(input.root, ['log', '--format=%s', '-n', '50'])) ?? '';
  const subjects = log.trim().split('\n').filter(Boolean);
  const conventional = subjects.filter((s) => CONVENTIONAL.test(s)).length;
  const branches = ((await git(input.root, ['branch', '--format=%(refname:short)'])) ?? '')
    .trim()
    .split('\n')
    .filter(Boolean);
  const prefixes = [...new Set(branches.map((b) => (b.includes('/') ? `${b.split('/')[0]}/` : null)).filter(Boolean))];
  let reference: string | null = null;
  let naming = 'desconocido';
  try {
    const map = await input.map();
    const source = map.files.filter((f) => f.kind === 'source');
    const dir = dirOf(prefix(input.targets[0] ?? ''));
    reference =
      source.filter((f) => dir && f.id.startsWith(dir)).sort((a, b) => b.rank - a.rank)[0]?.id ??
      source.sort((a, b) => b.rank - a.rank)[0]?.id ??
      null;
    const base = source.map((f) => f.id.split('/').pop() as string);
    const kebab = base.filter((n) => /^[a-z0-9]+(-[a-z0-9]+)+\./.test(n)).length;
    const camel = base.filter((n) => /^[a-z]+[A-Z]\w*\./.test(n)).length;
    const pascal = base.filter((n) => /^[A-Z][a-zA-Z0-9]+\./.test(n)).length;
    naming = [
      ['kebab-case', kebab],
      ['camelCase', camel],
      ['PascalCase', pascal],
    ].sort((a, b) => (b[1] as number) - (a[1] as number))[0]?.[0] as string;
  } catch {
    // Sin mapa: solo convenciones de git.
  }
  const style = subjects.length && conventional / subjects.length >= 0.6 ? 'conventional-commits' : 'libre';
  return {
    name: 'conventions',
    summary: `commits ${style}, archivos ${naming}${reference ? `, referencia ${reference}` : ''}`,
    findings: [],
    data: {
      commit_style: style,
      sample_subjects: subjects.slice(0, 5),
      branch_prefixes: prefixes,
      file_naming: naming,
      reference,
    },
  };
}

/** Además del escáner de secretos: pares clave=valor sensibles y cabeceras de autorización de los logs. */
const SENSITIVE =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|authorization|cookie|session[_-]?id)\b(\s*[=:]\s*)(bearer\s+|basic\s+)?("[^"]*"|'[^']*'|[^\s,;&]+)/gi;
export const redactLog = (line: string) =>
  redactSecrets(line).replace(SENSITIVE, (_m, k, sep, scheme) => `${k}${sep}${scheme ?? ''}[REDACTED]`);

const LOG_LINE = /\b(error|exception|fatal|panic|traceback|unhandled|warn(ing)?|refused|timeout|denied|failed)\b/i;
const CATEGORIES: [string, RegExp][] = [
  ['conexión', /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timeout|socket hang up|connection (refused|reset)/i],
  ['autenticación', /\b(401|403)\b|unauthori[sz]ed|forbidden|jwt|token (expired|invalid)|invalid credentials/i],
  ['rendimiento', /slow|took \d+\s?ms|exceeded|out of memory|heap|deadline/i],
  ['configuración', /missing (env|variable|config)|not defined|ENOENT|undefined config|invalid config/i],
];
const signature = (line: string) =>
  line
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, '<ts>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/0x[0-9a-f]+|\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .trim()
    .slice(0, 200);

async function logs(input: CollectorInput): Promise<CollectorResult> {
  if (!input.flags.log)
    return {
      name: 'logs',
      summary: 'sin log',
      findings: [],
      data: {},
      skipped: 'indica --log <archivo> dentro del proyecto',
    };
  const text = await readInside(input.root, input.flags.log, 32 * 1024 * 1024);
  if (text === undefined)
    return {
      name: 'logs',
      summary: 'log inexistente',
      findings: [],
      data: {},
      skipped: `${input.flags.log} no existe`,
    };
  const map = await input.map().catch(() => null);
  const known = new Set(map?.files.map((f) => f.id) ?? []);
  const groups = new Map<
    string,
    { count: number; first: number; last: number; sample: string; category: string; files: Set<string> }
  >();
  const lines = text.split('\n');
  lines.forEach((raw, i) => {
    if (!LOG_LINE.test(raw)) return;
    const line = redactLog(raw).slice(0, 400);
    const key = signature(line);
    const g = groups.get(key) ?? {
      count: 0,
      first: i + 1,
      last: i + 1,
      sample: line,
      category: CATEGORIES.find(([, re]) => re.test(line))?.[0] ?? 'excepción',
      files: new Set<string>(),
    };
    g.count += 1;
    g.last = i + 1;
    for (const m of line.matchAll(/([\w./-]+\.[cm]?[jt]sx?):\d+/g)) {
      const path = (m[1] as string).replace(/^.*?(?=(src|app|packages|lib)\/)/, '');
      if (known.has(path)) g.files.add(path);
    }
    groups.set(key, g);
  });
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 30);
  return {
    name: 'logs',
    summary: `${lines.length} líneas, ${groups.size} firmas de error`,
    findings: sorted.map((g) => ({
      severity: g.count > 10 ? ('high' as const) : ('medium' as const),
      message: `[${g.category}] ×${g.count} (líneas ${g.first}–${g.last}): ${g.sample}`,
      ...(g.files.size ? { file: [...g.files][0] as string } : {}),
    })),
    data: { groups: sorted.map((g) => ({ ...g, files: [...g.files] })) },
  };
}

async function coverage(input: CollectorInput): Promise<CollectorResult> {
  const summary = await readInside(input.root, 'coverage/coverage-summary.json', 16 * 1024 * 1024).catch(
    () => undefined,
  );
  if (summary) {
    const data = JSON.parse(summary) as Record<string, { lines?: { pct: number }; branches?: { pct: number } }>;
    const rows = Object.entries(data)
      .filter(([k]) => k !== 'total')
      .map(([file, v]) => ({
        file: file.replace(`${input.root}/`, ''),
        lines: v.lines?.pct ?? 0,
        branches: v.branches?.pct ?? 0,
      }))
      .sort((a, b) => a.lines - b.lines);
    return {
      name: 'coverage',
      summary: `informe istanbul: total líneas ${data['total']?.lines?.pct ?? '?'}%, ramas ${data['total']?.branches?.pct ?? '?'}%`,
      findings: rows
        .filter((r) => r.lines < 60)
        .slice(0, LIMIT)
        .map((r) => ({
          severity: 'medium' as const,
          message: `líneas ${r.lines}%, ramas ${r.branches}%`,
          file: r.file,
        })),
      data: { source: 'coverage/coverage-summary.json', lowest: rows.slice(0, LIMIT) },
    };
  }
  const map = await input.map();
  const tests = map.files.filter((f) => f.kind === 'test').map((f) => f.id);
  const stems = new Set(tests.map((t) => (t.split('/').pop() as string).replace(/\.(test|spec)\.[cm]?[jt]sx?$/, '')));
  const untested = map.files
    .filter((f) => f.kind === 'source' && inTargets(f.id, input.targets) && !ENTRY.test(f.id))
    .filter((f) => !stems.has((f.id.split('/').pop() as string).replace(/\.[cm]?[jt]sx?$/, '')))
    .sort((a, b) => b.rank - a.rank)
    .slice(0, LIMIT);
  return {
    name: 'coverage',
    summary: `sin informe de cobertura: ${untested.length} archivos centrales sin prueba homónima (aproximación)`,
    findings: untested.map((f) => ({
      severity: 'low' as const,
      message: `sin prueba homónima (rank ${f.rank.toFixed(4)})`,
      file: f.id,
    })),
    data: {
      source: 'heurística por nombre; ejecuta la cobertura del proyecto para datos reales',
      untested: untested.map((f) => f.id),
    },
  };
}

const NEXT_ROUTE = /(^|\/)app\/(.*\/)?route\.[cm]?[jt]sx?$/;
const NEXT_PAGE = /(^|\/)app\/(.*\/)?page\.[cm]?[jt]sx?$/;
const PAGES_API = /(^|\/)pages\/api\/.+\.[cm]?[jt]sx?$/;
const HTTP = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const routePath = (id: string) =>
  `/${id
    .replace(/^.*?app\//, '')
    .replace(/^.*?pages\//, '')
    .replace(/\/?(route|page)\.[cm]?[jt]sx?$/, '')
    .replace(/\.[cm]?[jt]sx?$/, '')
    .replace(/\([^)]+\)\/?/g, '')}`.replace(/\/$/, '') || '/';

async function routes(input: CollectorInput): Promise<CollectorResult> {
  const map = await input.map();
  const found: { method: string; path: string; file: string; framework: string }[] = [];
  for (const f of map.files) {
    if (NEXT_ROUTE.test(f.id)) {
      const methods = f.exports.map((e) => e.split('#')[1] as string).filter((n) => HTTP.includes(n));
      for (const method of methods.length ? methods : ['ANY'])
        found.push({ method, path: routePath(f.id), file: f.id, framework: 'next-app' });
    } else if (NEXT_PAGE.test(f.id))
      found.push({ method: 'PAGE', path: routePath(f.id), file: f.id, framework: 'next-app' });
    else if (PAGES_API.test(f.id))
      found.push({
        method: 'ANY',
        path: `/api${routePath(f.id).replace(/^\/api/, '')}`,
        file: f.id,
        framework: 'next-pages',
      });
  }
  const servers = new Set(
    map.edges
      .filter((e) => e.kind === 'imports_external' && /^(express|fastify|hono|koa|@nestjs\/common)$/.test(e.to))
      .map((e) => e.from),
  );
  for (const file of [...servers].slice(0, 50)) {
    const text = (await readInside(input.root, file, 1024 * 1024)) ?? '';
    for (const m of text.matchAll(/\.(get|post|put|patch|delete|all)\(\s*['"`]([^'"`]{1,200})['"`]/g))
      found.push({ method: (m[1] as string).toUpperCase(), path: m[2] as string, file, framework: 'server' });
    for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete)\(\s*['"`]?([^'"`)]{0,200})/g))
      found.push({ method: (m[1] as string).toUpperCase(), path: m[2] || '/', file, framework: 'nestjs' });
  }
  const scoped = found.filter((r) => inTargets(r.file, input.targets));
  return {
    name: 'routes',
    summary: `${scoped.length} rutas (${[...new Set(scoped.map((r) => r.framework))].join(', ') || 'ninguna detectada'})`,
    findings: [],
    data: { routes: scoped.slice(0, 200) },
  };
}

async function tests(input: CollectorInput): Promise<CollectorResult> {
  const pkg = JSON.parse((await readInside(input.root, 'package.json').catch(() => undefined)) ?? '{}') as {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const frameworks = ['vitest', 'jest', 'mocha', 'ava', '@playwright/test', 'cypress'].filter((d) => d in deps);
  if (!frameworks.length && /node --test/.test(pkg.scripts?.['test'] ?? '')) frameworks.push('node:test');
  const map = await input.map().catch(() => null);
  const testFiles = map?.files.filter((f) => f.kind === 'test').map((f) => f.id) ?? [];
  const pattern =
    testFiles.some((t) => /\.spec\./.test(t)) && !testFiles.some((t) => /\.test\./.test(t)) ? '*.spec.*' : '*.test.*';
  return {
    name: 'tests',
    summary: `${frameworks.join(', ') || 'sin framework detectado'}; ${testFiles.length} archivos de prueba (${pattern})`,
    findings: frameworks.length
      ? []
      : [{ severity: 'info', message: 'No se detectó framework de pruebas: no introduzcas uno sin acordarlo' }],
    data: {
      frameworks,
      test_script: pkg.scripts?.['test'] ?? null,
      pattern,
      sample: testFiles.filter((t) => inTargets(t, input.targets)).slice(0, 10),
    },
  };
}

async function design(input: CollectorInput): Promise<CollectorResult> {
  const candidates = [
    'foker/design-tokens.json',
    'foker/tokens.css',
    'tailwind.config.ts',
    'tailwind.config.js',
    'app/globals.css',
    'src/app/globals.css',
    'src/styles/globals.css',
  ];
  const present: string[] = [];
  let variables = 0;
  for (const path of candidates) {
    const text = await readInside(input.root, path, 2 * 1024 * 1024).catch(() => undefined);
    if (text === undefined) continue;
    present.push(path);
    variables += (text.match(/--[\w-]+\s*:/g) ?? []).length;
  }
  const map = await input.map().catch(() => null);
  const ui = (map?.files ?? [])
    .filter((f) => /\.(tsx|jsx|css|scss|vue|svelte)$/.test(f.id) && inTargets(f.id, input.targets))
    .slice(0, 200);
  const hardcoded: { file: string; count: number }[] = [];
  for (const f of ui.slice(0, 80)) {
    const text = (await readInside(input.root, f.id, 1024 * 1024).catch(() => undefined)) ?? '';
    const count = (text.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) ?? []).length;
    if (count) hardcoded.push({ file: f.id, count });
  }
  hardcoded.sort((a, b) => b.count - a.count);
  return {
    name: 'design',
    summary: `${present.length ? present.join(', ') : 'sin archivos de tokens'}; ${variables} variables CSS; ${hardcoded.length} archivos con colores literales`,
    findings: hardcoded.slice(0, LIMIT).map((h) => ({
      severity: 'low' as const,
      message: `${h.count} colores literales fuera de tokens`,
      file: h.file,
    })),
    data: { token_files: present, css_variables: variables, hardcoded: hardcoded.slice(0, LIMIT) },
  };
}

/** Colectores por nombre. Cada ejecución crea su propio barrido compartido de auditoría. */
export function collectors(): Record<CollectorResult['name'], (input: CollectorInput) => Promise<CollectorResult>> {
  const shared = audit();
  return {
    structure,
    impact,
    trace,
    secrets: fromAudit('secrets', 'secrets', shared),
    security: fromAudit('security', 'security', shared),
    deps: fromAudit('deps', 'dependencies', shared),
    validate: validateChecks,
    diff,
    history,
    logs,
    coverage,
    routes,
    tests,
    conventions,
    design,
  };
}

/** Colectores cuyo resultado solo depende del Project Map y de HEAD: se pueden cachear. */
export const MAP_ONLY: ReadonlySet<CollectorResult['name']> = new Set(['structure', 'impact', 'trace', 'routes']);
