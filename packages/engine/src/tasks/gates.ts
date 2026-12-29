import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type Engine,
  FokerError,
  hashCanonicalJson,
  matchGlobs,
  normalizePath,
  openEngine,
  PACKAGE_VERSION,
} from '@foker/core';
import { DEFAULT_POLICY, scanAddedLines } from '@foker/policy';
import type {
  CheckResult,
  Finding,
  FokerSkill,
  GateResult,
  ProjectMap,
  TaskChange,
  TaskEvidence,
  TaskRecord,
} from '@foker/schemas';
import { trustDenialMessage, trustOptions, trustState } from '../authz/trust.js';
import { requiredChecks } from '../capabilities.js';
import { loadConfig } from '../config.js';
import { type LanguageCoverage, languageCoverage, summarizeCoverage, toolchainMissing } from '../coverage.js';
import { dependencyGateFindings, runDependencyCheck } from '../dependencies.js';
import { type FindingParser, runProfileCheck } from '../findings/index.js';
import { gitDirtyFiles, gitRead } from '../git.js';
import { type PreexistingChange, preexistingChanges, probePath } from '../integrity/baseline-gate.js';
import { pathInScope } from '../scope.js';
import { checkSecurity } from '../security.js';
import { effectiveWritePaths, loadSkill } from '../skills/index.js';
import { checkSyntax, type SyntaxReport, summarizeSyntax } from '../syntax.js';
import {
  BaselineTamperedError,
  diffSinceBaseline,
  heldSinceBegin,
  hiddenVersions,
  lostWork,
  treeSnapshot,
  untouchedSinceBegin,
} from './baseline.js';
import { acquireLock } from './storage.js';

export type Options = { trustBaseDir?: string; configPath?: string };
export type Loaded = Awaited<ReturnType<typeof loadConfig>>;
/**
 * Contexto de una transacción de validación (FTIE-2). Sin él, `evaluate` se comporta como antes.
 * - `trustRoot`: raíz cuya confianza se consulta cuando los gates leen un snapshot.
 * - `extraEnv`: variables `pass_env` que reciben los checks (registradas en la evidencia).
 * - `policyFloor`: policy del baseline; la del candidato no puede retirar rutas protegidas ni de aprobación.
 * - `pendingBeforeBegin`: rutas protegidas o de aprobación ya modificadas antes de `begin` (R8).
 * - `dropChanges`: rutas ausentes del snapshot que no forman parte del candidato (ignoradas).
 * - `out`: configuración efectiva usada, para sellarla en la evidencia.
 */
export interface EvalContext {
  trustRoot?: string;
  extraEnv?: Record<string, string>;
  policyFloor?: Loaded['policy'];
  pendingBeforeBegin?: { path: string; deleted: boolean }[];
  dropChanges?: Set<string>;
  /** Files of the task: a check that reads one file at a time needs no other. */
  changed?: string[];
  /** An absent check is an error of the call (`foker validate`), not the result of a task. */
  strict?: boolean;
  out?: { loaded?: Loaded; packages?: string[]; preexisting?: PreexistingChange[] };
}
const hash = (value: unknown) => hashCanonicalJson(JSON.stringify(value));
/**
 * Lock de validación del worktree (FTIE-5: Lock Manager de `storage.ts`). Un lock huérfano del mismo host
 * (proceso inexistente, PID reutilizado o reinicio) se recupera con `recovered: true`; nunca se rompe uno
 * vivo, de otro host o de propietario desconocido. Sin espera: la segunda validación falla con FKR-VAL-003.
 */
export async function locked<T>(root: string, body: (info: { recovered: boolean }) => Promise<T>): Promise<T> {
  root = resolve(root);
  await mkdir(join(root, '.foker'), { recursive: true });
  const lock = await acquireLock(join(root, '.foker/validate.lock'), {
    waitMs: 0,
    busy: 'Otra validación está en curso',
  });
  try {
    return await body({ recovered: lock.recovered });
  } finally {
    await lock.release();
  }
}
async function affected(engine: Engine, paths: string[]) {
  const map = JSON.parse(await engine.exportMapJson()) as ProjectMap;
  if (map.project.workspace_kind === 'single') return [];
  const packages = new Set<string>();
  const visited = new Set<string>();
  const queue = [...paths];
  // Repetir el impacto limitado del núcleo cubre dependientes transitivos de cualquier profundidad.
  while (queue.length) {
    const batch = queue.splice(0, 20).filter((path) => !visited.has(path));
    if (!batch.length) continue;
    for (const path of batch) visited.add(path);
    const impact = engine.impact({ files: batch, direction: 'dependents', depth: 3 });
    for (const name of impact.packages) packages.add(name.replace(/^pkg:/, ''));
    queue.push(...impact.nodes.filter((node) => node.kind === 'file' && !visited.has(node.id)).map((node) => node.id));
  }
  for (const path of paths) {
    const containing = map.project.packages
      .filter((pkg) => pkg.path === '.' || path === pkg.path || path.startsWith(`${pkg.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (containing) packages.add(containing.name);
  }
  return [...packages].sort();
}
async function refreshAffected(engine: Engine, paths: string[], deleted: string[]) {
  const previousFiles = deleted.filter((path) => engine.fileInfo(path) !== null);
  const previous = previousFiles.length ? await affected(engine, previousFiles) : [];
  const previousMap = previous.length ? (JSON.parse(await engine.exportMapJson()) as ProjectMap) : undefined;
  const rootPreviouslyAffected = previousMap?.project.packages.some(
    (pkg) => pkg.path === '.' && previous.includes(pkg.name),
  );
  const report = await engine.refresh();
  const map = JSON.parse(await engine.exportMapJson()) as ProjectMap;
  const packages = new Set([...previous, ...(await affected(engine, paths))]);
  const missing = deleted.filter((path) => !previousFiles.includes(path));
  if (missing.length) {
    const queue = missing.flatMap((path) => {
      const containing = map.project.packages
        .filter((pkg) => pkg.path === '.' || path === pkg.path || path.startsWith(`${pkg.path}/`))
        .sort((a, b) => b.path.length - a.path.length)[0];
      return containing ? [containing.id] : [];
    });
    const visited = new Set<string>();
    while (queue.length) {
      const id = queue.shift() as string;
      if (visited.has(id)) continue;
      visited.add(id);
      const pkg = map.project.packages.find((pkg) => pkg.id === id);
      if (pkg) packages.add(pkg.name);
      queue.push(
        ...map.edges.filter((edge) => edge.kind === 'package_depends' && edge.to === id).map((edge) => edge.from),
      );
    }
  }
  // FKR-105: la raíz afecta al workspace completo; policy solo expande nombres, sin consultar el mapa.
  const allPackages =
    rootPreviouslyAffected || map.project.packages.some((pkg) => pkg.path === '.' && packages.has(pkg.name));
  return { report, packages: allPackages ? [] : [...packages].sort() };
}
/** Falla si algún check requerido no está definido, indicando de dónde sale el requisito. */
export function assertChecksExist(defined: Record<string, unknown>, required: { name: string; origin: string }[]) {
  const missing = required.filter(({ name }) => !defined[name]);
  if (!missing.length) return;
  const detail = missing.map(({ name, origin }) => `${name} (pedido por ${origin})`).join(', ');
  throw new FokerError(
    'FKR-VAL-001',
    `Check inexistente: ${detail}. Definidos en validation.checks: ${Object.keys(defined).join(', ') || 'ninguno'}. ` +
      'Añádelo a foker.config.yaml (ruta protegida, la edita una persona) y ejecuta «foker trust» en un terminal.',
  );
}
async function execute(
  root: string,
  loaded: Loaded,
  names: string[],
  packages: string[],
  options: Options,
  gate: GateResult['gate'],
  secrets: Finding[] = [],
  ctx: EvalContext = {},
): Promise<GateResult & { coverage?: LanguageCoverage[] }> {
  // What a skill wants is a wish about any project; the profile is the minimum of this one. An absent check of the
  // profile stops the validation, and the task waits for a person with its work instead of failing outside of it.
  const wanted = names;
  const { run, absent } =
    gate === 'skill'
      ? await requiredChecks(root, loaded.config.validation, wanted)
      : { run: [...wanted], absent: [] as Awaited<ReturnType<typeof requiredChecks>>['absent'] };
  names = run;
  try {
    assertChecksExist(
      loaded.config.validation.checks,
      names.map((name) => ({ name, origin: 'el perfil de validación' })),
    );
  } catch (error) {
    if (ctx.strict) throw error;
    return {
      gate,
      status: 'blocked',
      findings: [{ code: 'FKR-VAL-001', message: (error as Error).message }],
      checks: [],
    };
  }
  const trust = await trustState(ctx.trustRoot ?? root, loaded.commandsHash, trustOptions(options, root));
  if (!trust.trusted)
    return {
      gate,
      status: 'blocked',
      findings: [{ code: 'FKR-POL-010', message: trustDenialMessage(trust) }],
      checks: [],
    };
  const checks: CheckResult[] = [];
  let blocked = false;
  let syntax: SyntaxReport | undefined;
  for (const name of names) {
    const check = loaded.config.validation.checks[name];
    if (!check) continue;
    if ('run' in check) {
      const result = await runProfileCheck(
        { ...check, name, parser: (check.parser ?? 'generic') as FindingParser },
        {
          root,
          affectedPackages: packages,
          envAllowlist: [...loaded.policy.env_allowlist, ...Object.keys(ctx.extraEnv ?? {})],
          ...(ctx.extraEnv ? { env: { ...process.env, ...ctx.extraEnv } } : {}),
        },
      );
      if (result.notExecuted) {
        blocked = true;
        result.findings.push({ code: 'FKR-VAL-004', message: `Check no ejecutado: ${name}` });
      } else if (result.status === 'fail' && toolchainMissing(check.run, result)) {
        // The code was not judged. It stays without a pass, and the person reads what to install.
        result.findings.push({
          rule: 'check/toolchain-missing',
          message: `Check ${name}: no juzgó el código. Falta ${toolchainMissing(check.run, result)}`,
        });
      } else if (result.status !== 'pass' && !result.findings.length)
        result.findings.push({ rule: 'check/failed', message: `Check ${name}: ${result.status}` });
      const { notExecuted: _, code: __, ...checked } = result;
      checks.push(checked);
    } else if (check.builtin === 'static-security') {
      const report = await checkSecurity(root);
      const failed = report.findings.some((finding) => finding.severity === 'error');
      checks.push({
        check: name,
        status: failed ? 'fail' : 'pass',
        exit_code: failed ? 1 : 0,
        duration_ms: 0,
        findings: report.findings,
        output_tail: `Static Automatable Security Controls (OWASP ASVS L2 Subset): ${report.scanned} archivos analizados.`,
      });
    } else if (check.builtin === 'syntax') {
      const started = Date.now();
      const report = await checkSyntax(root, ctx.changed ? { files: ctx.changed } : {});
      syntax = report;
      const findings = [...report.findings];
      if (report.missing.length) {
        // Files that nobody parsed never count as correct.
        blocked = true;
        for (const m of report.missing)
          findings.push({
            code: 'FKR-VAL-004',
            message: `Check no ejecutado: ${name} (${m.files} archivos ${m.language}; instala ${m.binary})`,
          });
      }
      const failed = findings.length > 0;
      checks.push({
        check: name,
        status: failed ? 'fail' : 'pass',
        exit_code: failed ? 1 : 0,
        duration_ms: Date.now() - started,
        findings,
        output_tail: summarizeSyntax(report),
      });
    } else if (check.builtin === 'dependency-security') {
      checks.push(await runDependencyCheck(root, name, loaded.policy.dependency_security));
    } else {
      checks.push({
        check: name,
        status: secrets.length ? 'fail' : 'pass',
        exit_code: secrets.length ? 1 : 0,
        duration_ms: 0,
        findings: secrets,
        output_tail: '',
      });
    }
  }
  const coverage = await languageCoverage(root, loaded.config.validation.checks, checks, {
    ...(ctx.changed ? { files: ctx.changed } : {}),
    syntax,
  });
  const failed = !checks.every((c) => c.status === 'pass');
  const open: Finding[] = [];
  const passed = new Set(checks.filter((c) => c.status === 'pass').map((c) => c.check));
  for (const { check, state, reason, alternatives, proposal } of absent) {
    const covered = alternatives.length > 0 && alternatives.every((name) => passed.has(name));
    const told = covered
      ? `${state}: ${reason}. The policy of the project accepts instead: ${alternatives.join(', ')}`
      : `${state}: ${reason}${proposal ? ` (${proposal.run.join(' ')})` : ''}`;
    // It did not run, and the evidence says so whatever the gate decides.
    checks.push({ check, status: 'skipped', exit_code: null, duration_ms: 0, findings: [], output_tail: told });
    if (!covered && state !== 'NOT_APPLICABLE')
      open.push({ rule: 'skill/check-absent', severity: 'warning', message: `${check} ${told}` });
  }
  return {
    gate,
    status: blocked ? 'blocked' : failed ? 'fail' : open.length ? 'approval_required' : 'pass',
    checks,
    findings: [...checks.flatMap((c) => c.findings), ...open],
    coverage,
  };
}
/**
 * Falla si el perfil no está definido. Se llama en `task begin` (CLI y MCP) para que una tarea no
 * nazca con un perfil que `submit` no podrá validar; no hay perfil implícito que relaje los gates.
 */
export function assertProfileExists(config: Pick<Loaded['config'], 'validation'>, profile: string) {
  const found = config.validation.profiles[profile];
  if (found) return found;
  const defined = Object.keys(config.validation.profiles);
  throw new FokerError(
    'FKR-VAL-001',
    `Perfil inexistente: ${profile}. Definidos en validation.profiles: ${defined.join(', ') || 'ninguno'}. ` +
      (defined.length
        ? 'Elige uno con --profile.'
        : 'Falta foker.config.yaml o no define perfiles: ejecuta «foker init» o añádelos (ruta protegida, la edita una persona).'),
  );
}
export function profileChecks(loaded: Loaded, profile: string) {
  return assertProfileExists(loaded.config, profile).checks;
}
export async function skillFor(root: string, task: TaskRecord, options: Options = {}): Promise<FokerSkill | null> {
  if (!task.skill) return null;
  return (await loadSkill(root, task.skill, options)).manifest;
}
async function baselineText(root: string, task: Pick<TaskRecord, 'baseline'>, path: string) {
  // La referencia es siempre el commit de begin, también para rutas sucias en begin (FTIE-4).
  if (!task.baseline.git_head) return null;
  return gitRead(root, ['show', `${task.baseline.git_head}:${path}`]);
}
/** `null` when there is no regular file: it is only in the index, or it is a link or another repository. */
const textOf = async (path: string) => {
  // One descriptor: it is not a link and it is a regular file when it is read, not just before.
  const probe = await probePath(path, true);
  return probe.kind === 'file' ? (probe.data ?? Buffer.alloc(0)).toString('utf8') : null;
};
async function added(root: string, task: Pick<TaskRecord, 'baseline'>, change: TaskChange) {
  if (change.change === 'deleted') return [];
  // Los enlaces participan en G1/G2 por su ruta, sin leer el contenido de su destino.
  // El id viene del recorrido del árbol; en POSIX una barra invertida es parte del nombre.
  const text = await textOf(join(root, change.path));
  if (text === null) return [];
  if (change.change !== 'added' && (await baselineText(root, task, change.path)) !== null) {
    const diff = await gitRead(root, [
      'diff',
      '--no-color',
      '--text',
      '-U0',
      task.baseline.git_head as string,
      '--',
      change.path,
    ]);
    if (diff !== null) {
      let line = 0;
      let inHunk = false;
      const lines: { line: number; text: string }[] = [];
      for (const entry of diff.split('\n')) {
        const hunk = entry.match(/^@@ .* \+(\d+)/);
        if (hunk) {
          inHunk = true;
          line = Number(hunk[1]);
        } else if (inHunk && entry.startsWith('+')) lines.push({ line: line++, text: entry.slice(1) });
        else if (inHunk && entry.startsWith(' ')) line++;
      }
      if (inHunk) return lines;
    }
  }
  return text.split(/\r?\n/).map((text, i) => ({ line: i + 1, text }));
}
/** Une la policy efectiva con la del baseline: el candidato no puede retirar protecciones (FTIE-2). */
export function withFloor(loaded: Loaded, floor: Loaded['policy']): Loaded {
  const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
  return {
    ...loaded,
    policy: {
      ...loaded.policy,
      secret_globs: union(loaded.policy.secret_globs, floor.secret_globs),
      protected_paths: union(loaded.policy.protected_paths, floor.protected_paths),
      approval_required: {
        ...loaded.policy.approval_required,
        paths: union(loaded.policy.approval_required.paths, floor.approval_required.paths),
        dependency_changes:
          loaded.policy.approval_required.dependency_changes || floor.approval_required.dependency_changes,
        file_deletions_outside_scope:
          loaded.policy.approval_required.file_deletions_outside_scope ||
          floor.approval_required.file_deletions_outside_scope,
      },
    },
  };
}
export async function evaluate(
  root: string,
  task: TaskRecord,
  options: Options,
  ctx: EvalContext = {},
): Promise<TaskEvidence> {
  const started_at = new Date().toISOString();
  const gates: GateResult[] = [];
  let changes: TaskChange[] = [];
  const gone = new Set<string>();
  const untouched = new Set<string>();
  const foreign = new Set<string>();
  let map_hash = hash({});
  let secretFixOnly = false;
  try {
    const gitRoot = ctx.trustRoot ?? root;
    changes = await diffSinceBaseline(root, task, options.configPath, { gitRoot });
    if (ctx.dropChanges) changes = changes.filter((c) => !ctx.dropChanges?.has(c.path));
    // Baseline Integrity Gate (FTIE-4): lo modificado antes de begin que sigue en el candidato se evalúa
    // igual que el trabajo de la tarea. Abrir la tarea tarde no excluye nada de scope, policy ni secretos.
    // Para las rutas sucias en begin la referencia es el commit de begin, no el snapshot de begin: lo que
    // decide es si el candidato difiere de lo confiable (una ruta revertida a su contenido confiable no cuenta).
    if (task.baseline.dirty_files.length) {
      const dirty = new Set(task.baseline.dirty_files);
      changes = changes.filter((c) => !dirty.has(c.path));
      const held = await heldSinceBegin(gitRoot, task);
      const preexisting = (
        await preexistingChanges(
          gitRoot,
          root,
          task.baseline.git_head,
          task.baseline.dirty_files,
          new Set(changes.map((c) => c.path)),
          held,
        )
      ).filter((c) => !ctx.dropChanges?.has(c.path));
      if (ctx.out) ctx.out.preexisting = preexisting;
      // Still as `begin` found it: the task did not do it. With a mandatory commit the tree of the task takes it.
      if (!task.commit_required)
        for (const path of await untouchedSinceBegin(root, task, ctx.trustRoot)) untouched.add(path);
      // Work that a person had without a commit and that is not there any more. The gate cannot tell who removed it.
      const there = new Set(preexisting.map((c) => c.path));
      const lost = await lostWork(gitRoot, root, task, there, options.configPath);
      for (const path of lost.back) gone.add(path);
      changes = [...changes, ...lost.deleted, ...preexisting.map(({ path, change }) => ({ path, change }))].sort(
        (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
      );
    }
  } catch (error) {
    if (!(error instanceof BaselineTamperedError)) throw error;
    gates.push(
      { gate: 'scope', status: 'skipped', findings: [] },
      { gate: 'policy', status: 'blocked', findings: [{ rule: 'policy/baseline-tampered', message: error.message }] },
    );
  }
  if (!gates.length) {
    let loaded: Loaded;
    try {
      loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
      profileChecks(loaded, task.profile);
      if (ctx.policyFloor) loaded = withFloor(loaded, ctx.policyFloor);
      if (ctx.out) ctx.out.loaded = loaded;
    } catch (error) {
      const configChange = changes.find(
        (change) =>
          change.path === (options.configPath ?? 'foker.config.yaml') &&
          matchGlobs(change.path, DEFAULT_POLICY.protected_paths),
      );
      if (!configChange) throw error;
      return {
        schema_version: 1,
        task_id: task.task_id,
        attempt: task.attempt,
        foker_version: PACKAGE_VERSION,
        started_at,
        finished_at: new Date().toISOString(),
        map_hash,
        changes,
        gates: [
          {
            gate: 'scope',
            status: pathInScope(configChange.path, task.scope.paths) ? 'pass' : 'fail',
            findings: pathInScope(configChange.path, task.scope.paths)
              ? []
              : [{ rule: 'scope/out-of-scope', file: configChange.path, message: 'Archivo fuera de alcance' }],
          },
          {
            gate: 'policy',
            status: 'blocked',
            findings: [
              {
                rule: 'policy/protected-path',
                file: configChange.path,
                message: 'Configuración protegida modificada o borrada; no se pueden cargar los checks',
              },
            ],
          },
          ...(['map', 'checks', 'skill'] as const).map((gate) => ({ gate, status: 'skipped' as const, findings: [] })),
        ],
        result: 'BLOCKED',
      };
    }
    const skill = await skillFor(root, task, options);
    const approvedPaths = new Set(
      // Una aprobación automática (grant:) no se arrastra a intentos posteriores: caduca y se revoca con su
      // preautorización, así que cada intento vuelve a pasar por el motor (ADR-051).
      task.approvals.some((a) => a.action === 'approve' && !a.actor.startsWith('grant:'))
        ? task.last_gates.flatMap((gate) =>
            gate.findings
              .filter(
                (finding) =>
                  ['scope/out-of-scope', 'policy/approval-required'].includes(finding.rule ?? '') && finding.file,
              )
              .map((finding) => finding.file as string),
          )
        : [],
    );
    const scope: GateResult = { gate: 'scope', status: 'pass', findings: [] };
    const secretFindings: Finding[] = [];
    const policy: GateResult = { gate: 'policy', status: 'pass', findings: [] };
    for (const path of gone)
      if (!effectiveWritePaths(task.scope.paths, skill?.permissions ?? {})(path))
        scope.findings.push({
          file: path,
          rule: 'scope/preexisting-gone',
          severity: 'warning',
          message: 'It had changes without a commit when the task began, and now it is as in that commit',
        });
    const hidden = await hiddenVersions(
      root,
      ctx.trustRoot ?? root,
      task,
      changes.map((c) => c.path),
    );
    let dependencyChange = false;
    for (const change of changes) {
      const inScope = effectiveWritePaths(task.scope.paths, skill?.permissions ?? {})(change.path);
      if (!inScope && untouched.has(change.path)) {
        // It is not refused and it is not part of the task either; policy and secrets still look at it below.
        foreign.add(change.path);
        scope.findings.push({
          file: change.path,
          rule: 'scope/preexisting-untouched',
          severity: 'warning',
          message:
            'Changed before the task began and untouched since: not part of this task, a person decides about it',
        });
      } else if (!inScope && !approvedPaths.has(change.path)) {
        const approval = change.change === 'deleted' && loaded.policy.approval_required.file_deletions_outside_scope;
        if (!approval || scope.status === 'pass') scope.status = approval ? 'approval_required' : 'fail';
        scope.findings.push({ file: change.path, rule: 'scope/out-of-scope', message: 'Archivo fuera de alcance' });
      }
      if (matchGlobs(change.path, loaded.policy.protected_paths)) {
        policy.status = 'blocked';
        policy.findings.push({ file: change.path, rule: 'policy/protected-path', message: 'Cambio en ruta protegida' });
      }
      const lines = await added(root, task, change);
      const versions = hidden.get(change.path) ?? [];
      if (versions.length) {
        const known = new Set((await baselineText(root, task, change.path))?.split(/\r?\n/));
        for (const text of versions)
          text.split(/\r?\n/).forEach((t, i) => {
            if (!known.has(t)) lines.push({ line: i + 1, text: t });
          });
        if (inScope)
          scope.findings.push({
            file: change.path,
            rule: 'scope/index-differs',
            severity: 'warning',
            message: 'The index or a commit has a version that is not the one in the disk; the checks ran on the disk',
          });
      }
      const secrets = scanAddedLines([{ file: change.path, lines }]);
      secretFindings.push(...secrets);
      if (secrets.length) {
        policy.status = 'blocked';
        policy.findings.push(...secrets);
      }
      let dependencies = /(^|\/)(pnpm-lock.yaml|package-lock.json|yarn.lock)$/.test(change.path);
      if (/(^|\/)package.json$/.test(change.path)) {
        const before = await baselineText(root, task, change.path);
        const now = change.change === 'deleted' ? null : await textOf(join(root, change.path));
        const extract = (text: string) =>
          Object.fromEntries(
            Object.entries(JSON.parse(text) as Record<string, unknown>).filter(([key]) => /dependencies/i.test(key)),
          );
        try {
          dependencies =
            // A link, or a file that is only in the index: what it declares is not what the disk shows.
            (change.change !== 'deleted' && now === null) ||
            (before === null
              ? change.change !== 'added' || [now ?? '{}', ...versions].some((t) => Object.keys(extract(t)).length > 0)
              : [now ?? '{}', ...versions].some((t) => hash(extract(before)) !== hash(extract(t))));
        } catch {
          dependencies = true;
        }
      }
      if (dependencies) dependencyChange = true;
      if (
        !approvedPaths.has(change.path) &&
        (matchGlobs(change.path, loaded.policy.approval_required.paths) ||
          (loaded.policy.approval_required.dependency_changes && dependencies))
      ) {
        if (policy.status === 'pass') policy.status = 'approval_required';
        policy.findings.push({
          file: change.path,
          rule: 'policy/approval-required',
          message: 'Cambio requiere aprobación',
        });
      }
    }
    // R8 (FTIE-2): contenido protegido o de aprobación obligatoria ya modificado antes de begin. El delta
    // de la tarea no lo ve, pero entraría en el commit: no se presume autorizado.
    const seen = new Set(changes.map((c) => c.path));
    for (const pending of ctx.pendingBeforeBegin ?? []) {
      if (seen.has(pending.path) || approvedPaths.has(pending.path)) continue;
      if (matchGlobs(pending.path, loaded.policy.protected_paths)) {
        policy.status = 'blocked';
        policy.findings.push({
          file: pending.path,
          rule: 'policy/protected-path',
          message: 'Ruta protegida modificada antes de begin: no consta autorización',
        });
      } else if (matchGlobs(pending.path, loaded.policy.approval_required.paths) || pending.deleted) {
        if (policy.status === 'pass') policy.status = 'approval_required';
        policy.findings.push({
          file: pending.path,
          rule: 'policy/approval-required',
          message: 'Cambio previo a begin en ruta que requiere aprobación',
        });
      }
    }
    // T11: la aprobación de dependencias exige análisis real (FKR-DEP-*), separado de static-security.
    if (dependencyChange && loaded.policy.approval_required.dependency_changes) {
      const result = await dependencyGateFindings(root, loaded.policy.dependency_security, (path) =>
        baselineText(root, task, path),
      );
      policy.findings.push(...result.findings);
      // A blocking dependency finding the agent can fix fails the gate (it fixes and resubmits). When every one of
      // them is in a secret file (policy.secret_globs, such as .npmrc), the agent cannot read or write it by policy:
      // retrying only burns attempts, so the task waits for a person, who changes that file and unblocks it.
      const blocking = result.findings.filter((f) => f.severity === 'error' && f.code?.startsWith('FKR-DEP-'));
      const personOnly =
        blocking.length > 0 && blocking.every((f) => f.file && matchGlobs(f.file, loaded.policy.secret_globs));
      if (result.blocking && personOnly) {
        // A block already set (protected path, secret in the diff) stays a block of its own kind.
        secretFixOnly = policy.status !== 'blocked';
        policy.status = 'blocked';
        for (const file of new Set(blocking.map((f) => f.file as string)))
          policy.findings.push({
            file,
            rule: 'policy/secret-file-fix',
            message: `Only a person can change ${file}: agents may not read or write secret files. Apply the fix above, then unblock the task.`,
          });
      } else if (result.blocking && policy.status !== 'blocked') policy.status = 'fail';
    }
    gates.push(scope, policy);
    let packages: string[] = [];
    try {
      const engine = await openEngine(root, loaded.mapConfig);
      const refreshed = await refreshAffected(
        engine,
        changes.map((c) => c.path),
        changes.filter((c) => c.change === 'deleted').map((c) => c.path),
      );
      map_hash = refreshed.report.contentHash;
      const findings = changes
        .filter((c) => engine.fileInfo(c.path)?.parseStatus === 'failed')
        .map((c) => ({ file: c.path, rule: 'map/parse-failed', message: 'Parseo fallido' }));
      packages = refreshed.packages;
      if (ctx.out) ctx.out.packages = packages;
      gates.push({ gate: 'map', status: findings.length ? 'fail' : 'pass', findings });
    } catch (error) {
      gates.push({
        gate: 'map',
        status: 'fail',
        findings: [{ rule: 'map/refresh-failed', message: (error as Error).message }],
      });
    }
    const checkCtx: EvalContext = { ...ctx, changed: changes.map((c) => c.path) };
    // The coverage is a reading of the same results. The sealed evidence keeps the results, which are its source.
    const { coverage, ...judged } = await execute(
      root,
      loaded,
      profileChecks(loaded, task.profile),
      packages,
      options,
      'checks',
      secretFindings,
      checkCtx,
    );
    const last = judged.checks?.at(-1);
    const open = summarizeCoverage(coverage ?? []);
    if (last && open) last.output_tail = [last.output_tail, open].filter(Boolean).join('\n');
    gates.push(judged);
    if (skill) {
      const { coverage: _, ...own } = await execute(
        root,
        loaded,
        skill.validation.checks,
        packages,
        options,
        'skill',
        secretFindings,
        checkCtx,
      );
      gates.push(own);
    } else gates.push({ gate: 'skill', status: 'skipped', findings: [] });
  } else for (const gate of ['map', 'checks', 'skill'] as const) gates.push({ gate, status: 'skipped', findings: [] });
  // A block caused only by missing trust (no command ran) never hides a failure the agent can fix itself (scope,
  // policy, secrets): the task is REJECTED so the agent sees and fixes it first; the trust finding stays in the
  // gates and the next submit blocks again until a person trusts the commands. Nothing is approved or run.
  // The same holds for a block that only asks a person to change a secret file (policy/secret-file-fix): a failure
  // the agent can fix in the same submit (scope, map, checks) is rejected first, so a human stop never hides it.
  const trustOnly = (g: GateResult) => g.findings.length > 0 && g.findings.every((f) => f.code === 'FKR-POL-010');
  const deferrable = (g: GateResult) => trustOnly(g) || (g.gate === 'policy' && secretFixOnly);
  const blocked = gates.filter((g) => g.status === 'blocked');
  const fixable = blocked.length > 0 && blocked.every(deferrable) && gates.some((g) => g.status === 'fail');
  const result =
    blocked.length && !fixable
      ? 'BLOCKED'
      : gates.some((g) => g.status === 'fail')
        ? 'REJECTED'
        : gates.some((g) => g.status === 'approval_required')
          ? 'AWAITING_APPROVAL'
          : 'COMPLETED';
  return {
    schema_version: 1,
    task_id: task.task_id,
    attempt: task.attempt,
    foker_version: PACKAGE_VERSION,
    started_at,
    finished_at: new Date().toISOString(),
    map_hash,
    changes: changes.filter((c) => !foreign.has(c.path)),
    gates,
    result,
  };
}
export async function validateProfile(
  root: string,
  options: Options & { profile: string; checks?: string[]; packages?: string[]; changed?: boolean },
) {
  return locked(root, async () => {
    const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
    const names = profileChecks(loaded, options.profile);
    const trust = await trustState(root, loaded.commandsHash, trustOptions(options));
    if (!trust.trusted) throw new FokerError('FKR-POL-010', trustDenialMessage(trust));
    let packages = options.packages ?? [];
    if (options.changed && !options.packages) {
      const engine = await openEngine(root, loaded.mapConfig);
      const paths = await gitDirtyFiles(root, true);
      const deleted = (
        await Promise.all(
          paths.map(async (path) => {
            try {
              await readFile(join(root, normalizePath(root, path)));
              return [];
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [path];
              throw error;
            }
          }),
        )
      ).flat();
      packages = (await refreshAffected(engine, paths, deleted)).packages;
    }
    const paths =
      (await gitRead(root, ['rev-parse', '--git-dir'])) === null
        ? Object.keys(await treeSnapshot(root, undefined, options.configPath))
        : await gitDirtyFiles(root, true);
    const baseline = {
      git_head: (await gitRead(root, ['rev-parse', 'HEAD']))?.trim() ?? null,
      dirty_files: [],
      snapshot_hash: hash({}),
    };
    const secretFindings = scanAddedLines(
      await Promise.all(
        paths.map(async (path) => ({
          file: path,
          lines: await added(
            root,
            { baseline },
            { path, change: (await gitRead(root, ['ls-files', '--', path]))?.trim() ? 'modified' : 'added' },
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return [];
            throw error;
          }),
        })),
      ),
    );
    const result = await execute(root, loaded, options.checks ?? names, packages, options, 'checks', secretFindings, {
      strict: true,
    });
    await mkdir(join(root, '.foker/runs/adhoc'), { recursive: true });
    let timestamp = Date.now();
    let directory: string;
    for (;;) {
      directory = `.foker/runs/adhoc/${timestamp++}`;
      try {
        await mkdir(join(root, directory));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    await writeFile(join(root, directory, 'checks.json'), `${JSON.stringify(result)}\n`, { flag: 'wx' });
    return { ...result, log: directory };
  });
}
