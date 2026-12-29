import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FokerError, hashCanonicalJson, matchGlobs, PACKAGE_VERSION } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type {
  CheckConfig,
  SealedEvidence,
  SealedTelemetry,
  TaskChange,
  TaskEvidence,
  TaskRecord,
  VerifyRecord,
} from '@foker/schemas';
import { validate } from '@foker/schemas';
import { loadConfig } from '../config.js';
import { type FindingParser, runProfileCheck } from '../findings/index.js';
import { canonicalDigest, canonicalJson, compareBytes, sha256 } from '../integrity/canonical.js';
import {
  materializeSnapshot,
  removeSnapshot,
  type SnapshotDrift,
  type SnapshotEnvironment,
  verifySnapshot,
} from '../integrity/environment.js';
import {
  EVIDENCE_SCHEMA,
  type LoadedSealed,
  loadSealed,
  reserveRevision,
  sealEvidence,
  stableChecks,
  stableGates,
  storeSealed,
  telemetryFrom,
  writeDurable,
} from '../integrity/evidence.js';
import { gitOptional, gitRaw } from '../integrity/git-io.js';
import { compareManifests, loadManifest, storeManifest } from '../integrity/manifest.js';
import { classifyProtected } from '../integrity/protected.js';
import { type CandidateSnapshot, type CaptureOptions, captureCandidate } from '../integrity/snapshot.js';
import { BaselineTamperedError, diffSinceBaseline } from './baseline.js';
import {
  assertChecksExist,
  type EvalContext,
  evaluate,
  type Loaded,
  locked,
  type Options,
  profileChecks,
  skillFor,
  withFloor,
} from './gates.js';
import { TaskStore } from './index.js';
import { rememberRefusal, standsRefused, submittedState } from './repeat.js';

/**
 * Validation Transaction Engine (FTIE-2).
 *
 * Vincula en una evidencia sellada: tarea e intento, repositorio y worktree, HEAD y baseline, árbol
 * candidato y manifiesto, policy y configuración efectivas, perfil, checks autorizados y resultados.
 *
 * 1. Captura previa (FTIE-1) dentro del lock del worktree. Si no se puede establecer la identidad del
 *    contenido, la validación sale BLOCKED (falla cerrada).
 * 2. Modo `snapshot`: materializa el árbol candidato fuera del repositorio, comprueba que contiene
 *    exactamente esos bytes y ejecuta allí `prepare`, gates y checks. Modo `in_place`: el working tree.
 * 3. Tras validar: comprueba que el snapshot no cambió durante los checks y vuelve a capturar el working
 *    tree. Cualquier diferencia invalida la evidencia (`INVALIDATED`): la tarea vuelve a RUNNING.
 * 4. Sella la evidencia v2 (estable + telemetría) en una revisión nueva y la referencia desde la v1.
 */

export type IsolationMode = 'in_place' | 'snapshot';
export interface TransactionOptions extends Options {
  mode?: IsolationMode;
  /** Base del directorio temporal del snapshot (por defecto `os.tmpdir()`). */
  snapshotBase?: string;
  /** Pruebas: se llama tras ejecutar gates y checks, antes de la captura posterior. */
  hooks?: { afterChecks?: (ctx: { root: string; evalRoot: string }) => Promise<void> | void };
}

interface TransactionOutcome {
  v1: TaskEvidence;
  sealed: SealedEvidence;
  ref: string;
  dir: string;
}

const legacyHash = (value: unknown) => hashCanonicalJson(JSON.stringify(value));

let buildDigest: string | null | undefined;
/** Identidad del verificador: SHA-256 de los módulos de integridad y tareas que se están ejecutando. */
async function verifierBuild(): Promise<string | null> {
  if (buildDigest !== undefined) return buildDigest;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parts: string[] = [];
    for (const dir of [here, join(here, '../integrity')])
      for (const name of (await readdir(dir)).filter((n) => /\.(js|ts)$/.test(n)).sort(compareBytes))
        parts.push(`${name} ${sha256(await readFile(join(dir, name)))}\n`);
    buildDigest = sha256(parts.join(''));
  } catch {
    buildDigest = null;
  }
  return buildDigest;
}

function commandDigest(check: CheckConfig, allowlist: string[]): string {
  return canonicalDigest(
    'run' in check
      ? {
          run: check.run,
          cwd: check.cwd ?? '.',
          parser: check.parser ?? 'generic',
          timeout_s: check.timeout_s ?? 300,
          network: check.network ?? false,
          env: [...allowlist].sort(compareBytes),
        }
      : { builtin: check.builtin },
  );
}

/** Policy del baseline (configuración en el commit de begin) unida a la por defecto. */
async function policyFloor(root: string, baseline: string | null, configPath?: string): Promise<Loaded['policy']> {
  const path = configPath ?? 'foker.config.yaml';
  const text = baseline ? await gitOptional(root, ['show', `${baseline}:${path}`]) : null;
  if (text === null) return loadConfig(join(tmpdir(), 'foker-no-config-dir')).then((l) => l.policy);
  const dir = await mkdtemp(join(tmpdir(), 'foker-floor-'));
  try {
    await writeFile(join(dir, 'foker.config.yaml'), text);
    return (await loadConfig(dir)).policy;
  } catch {
    return { ...DEFAULT_POLICY, approval_required: { ...DEFAULT_POLICY.approval_required } } as Loaded['policy'];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function environmentRecord(allowlist: string[], extra: Record<string, string>) {
  const names = [...new Set([...allowlist, ...Object.keys(extra)])].sort(compareBytes);
  const env = names.map((name) => {
    const value = extra[name] ?? process.env[name];
    return { name, sha256: value === undefined ? null : sha256(value) };
  });
  const git = (await gitRaw(tmpdir(), ['--version']).catch(() => null))?.stdout.toString('utf8').trim() ?? null;
  const body = { env, node: process.version, git, platform: `${process.platform}-${process.arch}` };
  return { digest: canonicalDigest(body), ...body };
}

function blockedV1(task: TaskRecord, code: string, message: string): TaskEvidence {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    task_id: task.task_id,
    attempt: task.attempt,
    foker_version: PACKAGE_VERSION,
    started_at: now,
    finished_at: now,
    map_hash: legacyHash({}),
    changes: [],
    gates: (['scope', 'policy', 'map', 'checks', 'skill'] as const).map((gate) => ({
      gate,
      status: gate === 'checks' ? 'blocked' : 'skipped',
      findings: gate === 'checks' ? [{ code, message }] : [],
    })),
    result: 'BLOCKED',
  };
}

/** Rutas que faltan en el snapshot porque están ignoradas en el working tree: no son del candidato. */
async function ignoredInWorktree(root: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const out = await gitRaw(root, ['check-ignore', '-z', '--no-index', '--stdin'], {
    input: `${paths.join('\0')}\0`,
    allow: [1],
  }).catch(() => null);
  return new Set(out ? out.stdout.toString('utf8').split('\0').filter(Boolean) : []);
}

async function runPrepare(
  evalRoot: string,
  root: string,
  loaded: Loaded,
  extraEnv: Record<string, string>,
  telemetry: { check: string; duration_ms: number; output_tail: string }[],
) {
  const steps: NonNullable<SealedEvidence['snapshot']>['prepare'] = [];
  const names = loaded.config.validation.isolation?.prepare ?? [];
  assertChecksExist(
    loaded.config.validation.checks,
    names.map((name) => ({ name, origin: 'validation.isolation.prepare' })),
  );
  const allowlist = [...loaded.policy.env_allowlist, ...Object.keys(extraEnv)];
  for (const name of names) {
    const check = loaded.config.validation.checks[name] as CheckConfig;
    if (!('run' in check)) throw new FokerError('FKR-VAL-001', `prepare solo admite checks con run: ${name}`);
    const result = await runProfileCheck(
      { ...check, name, parser: (check.parser ?? 'generic') as FindingParser },
      { root: evalRoot, envAllowlist: allowlist, env: { ...process.env, ...extraEnv } },
    );
    steps.push({
      check: name,
      command_digest: commandDigest(check, allowlist),
      status: result.status,
      exit_code: result.exit_code,
    });
    telemetry.push({ check: name, duration_ms: result.duration_ms, output_tail: result.output_tail });
    if (result.status !== 'pass') return { steps, failed: name, root };
  }
  return { steps, failed: null, root };
}

/**
 * Ejecuta una transacción de validación y sella su evidencia. `tree` fuerza el árbol a validar (re-ejecución
 * de `task verify` sobre el árbol sellado, solo en modo snapshot).
 */
export async function runTransaction(
  root: string,
  task: TaskRecord,
  options: TransactionOptions & { purpose: 'submit' | 'verify'; tree?: string },
): Promise<TransactionOutcome> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const ms: Record<string, number> = {};
  const lap = (key: string, since: number) => {
    ms[key] = Math.max(0, Math.round(performance.now() - since));
  };
  const reasons: string[] = [];
  let loaded0: Loaded | null = null;
  try {
    loaded0 = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  } catch {
    loaded0 = null;
  }
  const secretGlobs = loaded0?.policy.secret_globs ?? DEFAULT_POLICY.secret_globs;
  const allowlist = loaded0?.policy.env_allowlist ?? DEFAULT_POLICY.env_allowlist;
  const passEnvNames = loaded0?.config.validation.isolation?.pass_env ?? [];
  const extraEnv = Object.fromEntries(
    passEnvNames.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name] as string]])),
  );
  const captureOptions: CaptureOptions = {
    ...(task.baseline.git_head ? { baseline: task.baseline.git_head } : {}),
    secretGlobs,
    envAllowlist: [...allowlist, ...passEnvNames],
  };
  const mode: IsolationMode = options.mode ?? loaded0?.config.validation.isolation?.mode ?? 'in_place';
  const environment = await environmentRecord(allowlist, extraEnv);
  const verifier = { name: 'foker' as const, version: PACKAGE_VERSION, build_digest: await verifierBuild() };
  const scope_digest = canonicalDigest({ paths: task.scope.paths, skill: task.skill ?? null });

  // 1. Identidad del candidato.
  let pre: CandidateSnapshot | null = null;
  let t = performance.now();
  try {
    pre = await captureCandidate(root, captureOptions);
    await storeManifest(root, pre.manifest);
  } catch (error) {
    reasons.push(`identity_unavailable: ${(error as Error).message}`);
  }
  lap('capture_pre', t);

  let v1: TaskEvidence = blockedV1(task, 'FKR-VAL-004', 'Validación no ejecutada');
  let env: SnapshotEnvironment | null = null;
  let drift: SnapshotDrift | null = null;
  let prepare: NonNullable<SealedEvidence['snapshot']>['prepare'] = [];
  const prepareTelemetry: { check: string; duration_ms: number; output_tail: string }[] = [];
  const out: NonNullable<EvalContext['out']> = {};
  let protectedRows: SealedEvidence['protected'] = [];
  let configSource: string | null = null;
  let post: CandidateSnapshot | null = null;
  let floorDigest: string | null = null;
  let derivedCount = 0;
  try {
    if (!pre) {
      v1 = blockedV1(task, 'FKR-VAL-006', 'No se pudo establecer la identidad del contenido candidato');
    } else {
      const tree = options.tree ?? pre.manifest.header.candidate_tree;
      if (options.tree && mode !== 'snapshot')
        throw new FokerError('FKR-INP-001', 'Validar un árbol distinto del working tree exige modo snapshot');
      let evalRoot = root;
      const ctx: EvalContext = { out, extraEnv };
      if (mode === 'snapshot' && pre.stats.object_store === 'overlay')
        throw new FokerError(
          'FKR-VAL-004',
          'The repository object store is read-only here (host sandbox): snapshot isolation needs it. Submit again where .git is writable',
        );
      if (mode === 'snapshot') {
        t = performance.now();
        env = await materializeSnapshot(root, tree, {
          baseline: task.baseline.git_head,
          ...(options.snapshotBase ? { base: options.snapshotBase } : {}),
        });
        lap('materialize', t);
        evalRoot = env.dir;
        ctx.trustRoot = root;
        // El baseline de la tarea viaja con el snapshot para que el delta se calcule igual.
        await mkdir(join(evalRoot, '.foker/tasks'), { recursive: true });
        await writeFile(
          join(evalRoot, '.foker/tasks', `${task.task_id}.baseline.json`),
          await readFile(join(root, '.foker/tasks', `${task.task_id}.baseline.json`)),
        ).catch(() => {});
        // Ausentes del snapshot por estar ignorados en el working tree: no forman parte del candidato.
        const absent = (
          await diffSinceBaseline(evalRoot, task, options.configPath, { gitRoot: root, held: false }).catch(
            () => [] as TaskChange[],
          )
        )
          .filter((c) => c.change === 'deleted' && !env?.entries.has(c.path))
          .map((c) => c.path);
        ctx.dropChanges = await ignoredInWorktree(root, absent);
      }
      // Configuración efectiva: la del contenido evaluado; la policy no puede quedar por debajo de la del baseline.
      const configPath = join(evalRoot, options.configPath ?? 'foker.config.yaml');
      configSource = await readFile(configPath).then(
        (b) => sha256(b),
        () => null,
      );
      const floor = await policyFloor(root, task.baseline.git_head, options.configPath);
      floorDigest = canonicalDigest(floor);
      ctx.policyFloor = floor;
      const loadedEval = await loadConfig(evalRoot, options.configPath ? { configPath: options.configPath } : {}).catch(
        () => null,
      );
      // R8: contenido protegido o de aprobación ya distinto del commit de begin y sucio antes de begin.
      const globs = [
        ...new Set([
          ...floor.protected_paths,
          ...floor.approval_required.paths,
          ...(loadedEval?.policy.protected_paths ?? []),
          ...(loadedEval?.policy.approval_required.paths ?? []),
        ]),
      ];
      const classes = await classifyProtected(root, pre.manifest, {
        globs,
        trusted: task.baseline.git_head,
        dirtyAtBegin: task.baseline.dirty_files,
      });
      protectedRows = classes.map((c) => ({ path: c.path, class: c.class }));
      ctx.pendingBeforeBegin = classes
        .filter(
          (c) =>
            c.class === 'pending_before_begin' ||
            (c.class === 'deleted_pending' && task.baseline.dirty_files.includes(c.path)),
        )
        .map((c) => ({ path: c.path, deleted: c.class === 'deleted_pending' }));
      let prepared: TaskEvidence | null = null;
      if (mode === 'snapshot' && loadedEval) {
        t = performance.now();
        const steps = await runPrepare(evalRoot, root, loadedEval, extraEnv, prepareTelemetry);
        prepare = steps.steps;
        lap('prepare', t);
        if (steps.failed)
          prepared = blockedV1(task, 'FKR-VAL-007', `Preparación del snapshot fallida: ${steps.failed}`);
        // Lo que `prepare` crea o modifica fuera del árbol candidato (dist/, plantillas copiadas, ...) es
        // derivado del candidato, no contenido suyo: no entra en el delta de la tarea. Los checks posteriores
        // no pueden aprovechar esta exclusión porque el delta se calcula antes de ejecutarlos.
        // The copy alone is looked at: a repository inside the project is not in it, and nothing derives it.
        const derived = (
          await diffSinceBaseline(evalRoot, task, options.configPath, { held: false }).catch(() => [] as TaskChange[])
        )
          .filter((c) => c.change !== 'deleted' && !env?.entries.has(c.path))
          .map((c) => c.path);
        for (const path of derived) ctx.dropChanges?.add(path);
        derivedCount = derived.length;
      }
      if (!prepared) {
        t = performance.now();
        v1 = await evaluate(evalRoot, task, options, ctx);
        lap('gates', t);
      } else v1 = prepared;
      await options.hooks?.afterChecks?.({ root, evalRoot });
      if (env) {
        t = performance.now();
        drift = await verifySnapshot(env);
        lap('verify_snapshot', t);
        if (drift.modified.length || drift.missing.length || drift.type_changed.length)
          reasons.push(
            `snapshot_modified: ${[...drift.modified, ...drift.missing, ...drift.type_changed].slice(0, 20).join(', ')}`,
          );
      }
      if (options.purpose === 'submit' || !options.tree) {
        t = performance.now();
        try {
          post = await captureCandidate(root, captureOptions);
          if (post.manifest_digest !== pre.manifest_digest) {
            await storeManifest(root, post.manifest);
            const diff = compareManifests(pre.manifest, post.manifest);
            const paths = [...diff.added, ...diff.removed, ...diff.changed.map((c) => c.path)].sort(compareBytes);
            reasons.push(`worktree_changed: ${paths.slice(0, 20).join(', ') || diff.header.join(', ')}`);
          }
        } catch (error) {
          reasons.push(`post_capture_failed: ${(error as Error).message}`);
        }
        lap('capture_post', t);
      }
    }
  } catch (error) {
    v1 = blockedV1(task, 'FKR-VAL-004', (error as Error).message);
  } finally {
    if (env) await removeSnapshot(env);
  }
  const loaded = out.loaded;
  const commandDigests = loaded
    ? Object.fromEntries(
        Object.entries(loaded.config.validation.checks).map(([name, check]) => [
          name,
          commandDigest(check as CheckConfig, [...loaded.policy.env_allowlist, ...Object.keys(extraEnv)]),
        ]),
      )
    : {};
  const invalidated = pre !== null && reasons.length > 0;
  const result: SealedEvidence['result'] = invalidated ? 'INVALIDATED' : (v1.result as SealedEvidence['result']);
  const header = pre?.manifest.header;
  const sealed = sealEvidence({
    schema: EVIDENCE_SCHEMA,
    task_id: task.task_id,
    attempt: task.attempt,
    revision: 1, // se fija al reservar la revisión
    purpose: options.purpose,
    mode,
    repo_id: header?.repo_id ?? null,
    worktree_id: header?.worktree_id ?? null,
    head: header ? { commit: header.head.commit, ref: header.head.ref } : null,
    baseline: { git_head: task.baseline.git_head, snapshot_hash: task.baseline.snapshot_hash },
    candidate:
      pre && header
        ? {
            tree: options.tree ?? header.candidate_tree,
            manifest_digest: pre.manifest_digest,
            inputs_digest: pre.inputs.digest,
            issues_digest: header.issues_digest,
            issues: [...new Set(pre.manifest.issues.map((i) => i.code))].sort(compareBytes),
          }
        : null,
    post: post ? { tree: post.manifest.header.candidate_tree, manifest_digest: post.manifest_digest } : null,
    snapshot:
      mode === 'snapshot' && pre
        ? {
            tree: options.tree ?? pre.manifest.header.candidate_tree,
            verified_before: env !== null,
            drift_after: drift ?? { modified: [], missing: [], type_changed: [], extra: 0 },
            prepare,
          }
        : null,
    scope_digest,
    policy: loaded && floorDigest ? { digest: canonicalDigest(loaded.policy), floor_digest: floorDigest } : null,
    config: loaded
      ? {
          digest: canonicalDigest(loaded.config.validation),
          commands_hash: loaded.commandsHash,
          source_sha256: configSource,
        }
      : null,
    profile: task.profile,
    skill: task.skill ?? null,
    environment,
    protected: protectedRows,
    ...(out.preexisting ? { preexisting: { trusted_base: task.baseline.git_head, changes: out.preexisting } } : {}),
    gates: stableGates(v1.gates),
    checks: stableChecks(v1.gates, commandDigests),
    integrity: {
      status: pre === null ? 'identity_unavailable' : invalidated ? 'invalidated' : 'sealed',
      reasons,
    },
    verifier,
    result,
  });
  // La revisión forma parte del contenido sellado: se reserva y se vuelve a sellar con su número.
  const { dir, revision } = await reserveRevision(root, task.task_id, task.attempt);
  const { evidence_digest: _, ...body } = sealed;
  const final = sealEvidence({ ...body, revision });
  const telemetry: SealedTelemetry = telemetryFrom(final.evidence_digest, v1.gates, {
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    durations_ms: { ...ms, total: Math.round(performance.now() - t0) },
    ...(env ? { snapshot_dir: env.dir } : {}),
    ...(pre ? { stats: { files: pre.stats.files, bytes_hashed: pre.stats.bytes_hashed } } : {}),
  });
  if (prepareTelemetry.length) telemetry.checks.unshift(...prepareTelemetry.map((p) => ({ gate: 'prepare', ...p })));
  if (derivedCount)
    telemetry.messages.push({
      gate: 'prepare',
      rule: 'snapshot/derived-outputs',
      code: null,
      file: null,
      line: null,
      severity: 'info',
      message: `${derivedCount} rutas generadas por prepare fuera del árbol candidato excluidas del delta`,
    });
  await storeSealed(dir, final, telemetry);
  const ref = relative(root, join(dir, 'evidence.json'));
  return {
    v1: {
      ...v1,
      ...(invalidated ? { result: 'RUNNING' as const } : {}),
      sealed: { schema: EVIDENCE_SCHEMA, ref, evidence_digest: final.evidence_digest, result },
    },
    sealed: final,
    ref,
    dir,
  };
}

/** `task submit`: transacción de validación más transición de la tarea. */
export async function submitTask(
  root: string,
  taskId: string,
  options: TransactionOptions & { summary?: string } = {},
) {
  return locked(root, async () => {
    const store = new TaskStore(root);
    let initial = await store.get(taskId);
    // Con el lock en la mano, una tarea en VALIDATING solo puede venir de una validación interrumpida.
    if (initial.state === 'VALIDATING') initial = await store.recoverInterrupted(taskId);
    if (initial.state !== 'RUNNING') throw new FokerError('FKR-TSK-002', 'Tarea no está RUNNING');
    let changes: TaskChange[] | null;
    try {
      changes = await diffSinceBaseline(root, initial, options.configPath);
    } catch (error) {
      if (!(error instanceof BaselineTamperedError)) throw error;
      changes = null;
    }
    if (changes !== null) {
      try {
        const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
        // An absent check is the result of a gate. Only what gives no result at all is refused before starting.
        await skillFor(root, initial, options);
        profileChecks(loaded, initial.profile);
      } catch (error) {
        if (
          !changes.some(
            (c) =>
              c.path === (options.configPath ?? 'foker.config.yaml') &&
              matchGlobs(c.path, DEFAULT_POLICY.protected_paths),
          )
        )
          throw error;
      }
    }
    if (await standsRefused(root, initial, options.configPath))
      throw new FokerError(
        'FKR-TSK-002',
        `Not submitted again: nothing changed since its scope was refused, so the answer is the same and no attempt was spent. The files are in the evidence of the last attempt (foker task status ${taskId}). Correct them, or leave the task as it is, tell the person and go on with other work.`,
      );
    const submitted = await submittedState(root, initial, options.configPath).catch(() => null);
    const task = await store.submit(taskId, true);
    const outcome = await runTransaction(root, task, { ...options, purpose: 'submit' });
    const evidence = outcome.v1;
    const reason =
      evidence.gates
        .filter((g) => g.status === 'blocked')
        .flatMap((g) => g.findings)
        .find((f) => f.code)?.code ??
      (evidence.gates.some((g) => g.findings.some((f) => f.rule === 'policy/baseline-tampered'))
        ? 'baseline_tampered'
        : 'validation');
    const record = await store.finishValidation(taskId, evidence, reason);
    await rememberRefusal(root, record, evidence.result === 'REJECTED', evidence.gates, submitted);
    const files = await readdir(join(root, `.foker/runs/${taskId}/${task.attempt}`));
    const refs = files
      .filter((f) => /^evidence(?:\.\d+)?\.json$/.test(f))
      .sort((a, b) => (Number(a.match(/\.(\d+)\./)?.[1]) || 1) - (Number(b.match(/\.(\d+)\./)?.[1]) || 1));
    const state =
      evidence.result === 'REJECTED' && record.state === 'FAILED'
        ? 'FAILED'
        : evidence.result === 'RUNNING'
          ? 'RUNNING'
          : record.state === 'VALIDATED'
            ? 'VALIDATED'
            : evidence.result;
    return {
      task_id: taskId,
      state,
      attempt: task.attempt,
      gates: evidence.gates,
      evidence: `.foker/runs/${taskId}/${task.attempt}/${refs.at(-1)}`,
      next_action: state === 'RUNNING' ? 'fix_and_resubmit' : record.next_action,
    };
  });
}

// ---------------------------------------------------------------- task verify

function legacyComparable(e: TaskEvidence) {
  return {
    changes: e.changes,
    map_hash: e.map_hash,
    result: e.result,
    gates: stableGates(e.gates),
    checks: stableChecks(e.gates, {}),
  };
}

function diffFields(a: unknown, b: unknown, prefix = ''): string[] {
  if (canonicalJson(a ?? null) === canonicalJson(b ?? null)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(compareBytes);
    return keys.flatMap((k) =>
      diffFields((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], prefix ? `${prefix}.${k}` : k),
    );
  }
  return [prefix || '(raíz)'];
}

function telemetryDiff(a: SealedTelemetry | null, b: SealedTelemetry | null): string[] {
  if (!a || !b) return [];
  const pick = (t: SealedTelemetry) => ({
    checks: Object.fromEntries(
      t.checks.map((c) => [`${c.gate}/${c.check}`, { duration_ms: c.duration_ms, output_tail: c.output_tail }]),
    ),
    messages: t.messages.map((m) => m.message),
  });
  return diffFields(pick(a), pick(b));
}

async function writeVerifyRecord(dir: string, record: VerifyRecord): Promise<string> {
  if (!validate('evidence-v2#/$defs/verifyRecord', record).ok)
    throw new FokerError('FKR-INT-001', 'Registro de verificación inválido');
  for (let n = 1; ; n++) {
    const path = join(dir, `verify-${n}.json`);
    try {
      await writeDurable(path, `${canonicalJson(record)}\n`);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/**
 * Read-only: digests of the current inputs, computed as `runTransaction` seals them (policy with the
 * baseline floor, validation config, commands hash, scope digest). Null parts when the config is unreadable.
 */
export async function currentEvidenceInputs(
  root: string,
  task: { baseline: { git_head: string | null }; scope: { paths: string[] }; skill?: string | null },
  options: { configPath?: string } = {},
) {
  const scope_digest = canonicalDigest({ paths: task.scope.paths, skill: task.skill ?? null });
  try {
    const cfg = options.configPath ? { configPath: options.configPath } : {};
    const loaded = withFloor(
      await loadConfig(root, cfg),
      await policyFloor(root, task.baseline.git_head, options.configPath),
    );
    return {
      scope_digest,
      policy_digest: canonicalDigest(loaded.policy),
      config_digest: canonicalDigest(loaded.config.validation),
      commands_hash: loaded.commandsHash,
    };
  } catch {
    return { scope_digest, policy_digest: null, config_digest: null, commands_hash: null };
  }
}

/**
 * `task verify` (FTIE-2, P2-07). Distingue integridad del candidato, integridad de la evidencia,
 * equivalencia de resultados (re-ejecución), entorno/configuración y diferencias de telemetría.
 * Escribe su propio registro `verify-<n>.json`; nunca toca la evidencia del submit.
 */
export async function verifyTask(root: string, id: string, options: TransactionOptions = {}) {
  return locked(root, async () => {
    const task = await new TaskStore(root).inspect(id);
    const events = (await readFile(join(root, `.foker/tasks/${id}.events.jsonl`), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { evidence_ref?: string | null; evidence_hash?: string });
    const event = [...events].reverse().find((e) => e.evidence_ref);
    const ref = event?.evidence_ref ?? null;
    const previous = ref ? (JSON.parse(await readFile(join(root, ref), 'utf8')) as TaskEvidence) : null;
    const attempt = previous?.attempt ?? task.attempt;
    const base: Omit<VerifyRecord, 'candidate' | 'evidence' | 'results' | 'environment' | 'matches'> = {
      schema: 'foker.verify/1',
      task_id: id,
      attempt,
      evidence_ref: ref,
      integrity: previous?.sealed ? 'sealed' : previous ? 'legacy' : 'missing',
      telemetry_differences: [],
    };
    if (!previous?.sealed) {
      // Evidencia legacy (v1): sin identidad de contenido. Se re-ejecuta en sitio y se comparan los
      // resultados normalizados (sin duraciones, colas de salida ni mensajes): P2-07 deja de dar
      // falsos negativos, pero la coincidencia no dice nada del contenido.
      const evidence = await evaluate(root, { ...task, attempt }, options);
      const differences = previous
        ? diffFields(legacyComparable(previous), legacyComparable(evidence))
        : ['sin evidencia'];
      const record: VerifyRecord = {
        ...base,
        candidate: { equal: null, tree: null, manifest_digest: null, changed: [] },
        evidence: {
          ok: previous && event?.evidence_hash ? legacyHash(previous) === event.evidence_hash : null,
          problems: [],
        },
        results: { equal: previous ? differences.length === 0 : null, rerun: true, differences, rerun_evidence: null },
        environment: { equal: null, differences: [] },
        matches: previous !== null && differences.length === 0,
      };
      if (record.evidence.ok === false) {
        record.evidence.problems.push('evidence.json no corresponde al hash del ledger');
        record.matches = false;
      }
      const dir = join(root, '.foker/runs', id, String(attempt));
      await mkdir(dir, { recursive: true });
      const path = await writeVerifyRecord(dir, record);
      return { ...record, record: relative(root, path), submitted: previous, rerun_v1: evidence };
    }
    // Evidencia sellada (v2).
    const sealedDir = join(root, dirname(previous.sealed.ref));
    let stored: LoadedSealed | null = null;
    const problems: string[] = [];
    try {
      stored = await loadSealed(sealedDir);
      problems.push(...stored.problems);
      if (stored.evidence.evidence_digest !== previous.sealed.evidence_digest)
        problems.push('la evidencia sellada no es la referenciada por la evidencia del intento');
    } catch (error) {
      problems.push((error as Error).message);
    }
    if (event?.evidence_hash && legacyHash(previous) !== event.evidence_hash)
      problems.push('evidence.json (v1) no corresponde al hash del ledger');
    const sealed = stored?.evidence ?? null;
    // Integridad del candidato: el working tree actual frente al manifiesto sellado.
    const candidate: VerifyRecord['candidate'] = { equal: null, tree: null, manifest_digest: null, changed: [] };
    let current: CandidateSnapshot | null = null;
    try {
      const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {}).catch(
        () => null,
      );
      current = await captureCandidate(root, {
        ...(task.baseline.git_head ? { baseline: task.baseline.git_head } : {}),
        secretGlobs: loaded?.policy.secret_globs ?? DEFAULT_POLICY.secret_globs,
      });
      candidate.tree = current.manifest.header.candidate_tree;
      candidate.manifest_digest = current.manifest_digest;
      if (sealed?.candidate) {
        candidate.equal = current.manifest_digest === sealed.candidate.manifest_digest;
        if (!candidate.equal) {
          const before = await loadManifest(root, sealed.candidate.manifest_digest).catch(() => null);
          if (before) {
            const d = compareManifests(before, current.manifest);
            candidate.changed = [...d.added, ...d.removed, ...d.changed.map((c) => c.path)].sort(compareBytes);
          } else problems.push('manifiesto sellado no disponible en .foker/objects');
        }
      }
    } catch (error) {
      problems.push(`captura actual: ${(error as Error).message}`);
    }
    // Re-ejecución: en snapshot, del árbol sellado (aunque el working tree haya cambiado); en sitio, solo
    // si el candidato coincide.
    const results: VerifyRecord['results'] = { equal: null, rerun: false, differences: [], rerun_evidence: null };
    const environment: VerifyRecord['environment'] = { equal: null, differences: [] };
    let telemetryDiffs: string[] = [];
    if (sealed?.candidate) {
      const canRerun = sealed.mode === 'snapshot' || candidate.equal === true;
      if (!canRerun) results.differences.push('candidato distinto: no se re-ejecuta en sitio');
      else {
        const rerun = await runTransaction(
          root,
          { ...task, attempt },
          {
            ...options,
            mode: sealed.mode,
            purpose: 'verify',
            ...(sealed.mode === 'snapshot' ? { tree: sealed.candidate.tree } : {}),
          },
        );
        results.rerun = true;
        results.rerun_evidence = rerun.ref;
        const stable = (e: SealedEvidence) => ({
          gates: e.gates,
          checks: e.checks.map(({ command_digest: _, ...c }) => c),
          result: e.result === 'INVALIDATED' ? 'INVALIDATED' : e.result,
        });
        results.differences = diffFields(stable(sealed), stable(rerun.sealed));
        results.equal = results.differences.length === 0;
        const env = (e: SealedEvidence) => ({
          candidate: e.candidate && { tree: e.candidate.tree, manifest_digest: e.candidate.manifest_digest },
          policy: e.policy,
          config: e.config,
          profile: e.profile,
          skill: e.skill,
          scope_digest: e.scope_digest,
          environment: e.environment.digest,
          verifier: e.verifier,
          commands: e.checks.map((c) => [c.check, c.command_digest]),
        });
        environment.differences = diffFields(env(sealed), env(rerun.sealed));
        environment.equal = environment.differences.length === 0;
        const rerunTelemetry = await loadSealed(rerun.dir).then(
          (l) => l.telemetry,
          () => null,
        );
        telemetryDiffs = telemetryDiff(stored?.telemetry ?? null, rerunTelemetry);
      }
    }
    const evidenceOk = problems.length === 0 && sealed !== null;
    const record: VerifyRecord = {
      ...base,
      candidate,
      evidence: { ok: evidenceOk, problems },
      results,
      environment,
      telemetry_differences: telemetryDiffs,
      matches:
        evidenceOk &&
        (sealed?.mode === 'snapshot' || candidate.equal === true) &&
        results.equal === true &&
        // El entorno puede variar (versión de Node, verificador): se informa, no decide la equivalencia,
        // salvo la configuración y la policy efectivas.
        !environment.differences.some((d) => /^(policy|config|commands|profile|skill|scope_digest)/.test(d)),
    };
    const path = await writeVerifyRecord(stored ? sealedDir : join(root, '.foker/runs', id, String(attempt)), record);
    return { ...record, record: relative(root, path), submitted: previous, rerun_v1: null };
  });
}
