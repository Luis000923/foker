import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  assertChecksExist,
  assertProfileExists,
  assertUnprotectedScope,
  type ContextRequest,
  checkDependenciesInRepo,
  deriveScopePaths,
  diagnoseTask,
  drainGitWarnings,
  type Engine,
  FokerError,
  gatherContextInputs,
  hasRunChecks,
  isDependencyBlocking,
  isPositiveTrust,
  loadConfig,
  loadSkill,
  nonexistentScopePaths,
  normalizePath,
  openEngine,
  originReason,
  projectBaseline,
  readProjectDocument,
  requiredChecks,
  resolveTask,
  shrinkPayload,
  submitTask,
  TaskStore,
  trustDenialMessage,
  trustOptions,
  trustState,
  trustStatus,
  validateProfile,
} from '@foker/engine';
import {
  ajv,
  type ContextPack,
  type FokerCheckDepsInput,
  type FokerCheckInput,
  type FokerContextInput,
  type FokerImpactInput,
  type FokerSearchInput,
  type FokerTaskBeginInput,
  mcpApiVersion,
  mcpTools,
  mcpWireTools,
  type ProjectMap,
  type TaskRecord,
  validator,
} from '@foker/schemas';
import {
  type CallToolResult,
  CLIENT_INFO_META_KEY,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
  type Tool,
} from '@modelcontextprotocol/server';
import { type ServeStdioOptions, serveStdio } from '@modelcontextprotocol/server/stdio';
import { responseBudget } from './budget.js';
import { type ExecutionBinding, executionTool } from './execution.js';
import { Audit, limitOutput, sanitize, TokenBucket } from './safety.js';
import { scopeSuggestions } from './scope.js';

export const PACKAGE_NAME = '@foker/mcp';
const version = (createRequire(import.meta.url)('../package.json') as { version: string }).version;
export interface FokerServerOptions {
  execution?: ExecutionBinding;
  root: string;
  clock?: () => number;
  trustBaseDir?: string;
  /** Directory of the session relative to the root, when the server was started below it. */
  startedIn?: string;
  /** `startedIn` is in a git repository nested in the project, without a configuration of its own. */
  otherRepository?: boolean;
  /** Recibe únicamente JSON Lines, por defecto stderr. */
  stderr?: (line: string) => void;
}
type Compiled = {
  tool: ReturnType<typeof mcpTools>[number];
  input: ReturnType<typeof validator>;
  output: ReturnType<typeof validator>;
};
const compiled = new Map<string, Compiled>();
/** Compila los validadores de una herramienta al primer uso (el arranque no paga Ajv). */
function validatorsFor(name: string, definitions: ReturnType<typeof mcpTools>): Compiled | undefined {
  const tool = definitions.find((t) => t.name === name);
  if (!tool) return undefined;
  let entry = compiled.get(name);
  if (!entry) {
    entry = { tool, input: ajv().compile(tool.inputSchema), output: ajv().compile(tool.outputSchema) };
    compiled.set(name, entry);
  }
  return entry;
}
const validatePack = (data: unknown) => validator('context-pack')(data);
const validateToolError = (data: unknown) => validator('mcp-tools#/$defs/mcpToolError')(data);
/** Nombres exportados por archivo en `foker://map/outline`. */
const OUTLINE_NAMES = 12;
const cache = (ttlMs: number) => ({ ttlMs, cacheScope: 'private' as const });
const resources = [
  { name: 'rules', uri: 'foker://rules', mimeType: 'text/markdown', ...cache(60000) },
  { name: 'outline', uri: 'foker://map/outline', mimeType: 'text/markdown', ...cache(60000) },
  { name: 'skills', uri: 'foker://skills/{name}', mimeType: 'text/markdown', ...cache(60000) },
  { name: 'tasks', uri: 'foker://tasks/{task_id}', mimeType: 'application/json', ...cache(0) },
];
/** Códigos cuyo mensaje es diagnóstico para el cliente y no filtra detalles internos. El resto se oculta. */
export const CLIENT_SAFE_CODES: ReadonlySet<string> = new Set(['FKR-CFG-002', 'FKR-POL-001']);
const PROTOCOL_CODES: Readonly<Record<string, ProtocolErrorCode>> = {
  'FKR-CFG-002': ProtocolErrorCode.InvalidParams,
  'FKR-POL-001': ProtocolErrorCode.InvalidRequest,
};
export function protocolFailure(error: FokerError) {
  const exposed = CLIENT_SAFE_CODES.has(error.code);
  return new ProtocolError(PROTOCOL_CODES[error.code] ?? ProtocolErrorCode.InternalError, error.code, {
    code: error.code,
    message: exposed ? sanitize(error.message) : 'Error interno de Foker.',
    recoverable: false,
  });
}
async function checkedRoot(root: string) {
  try {
    const path = await realpath(resolve(root));
    if (!(await stat(path)).isDirectory()) throw new Error();
    return path;
  } catch {
    throw protocolFailure(new FokerError('FKR-CFG-002', 'Root inexistente o no es directorio.'));
  }
}
/** No permite que el estado apunte a código fuente ni a destinos externos mediante symlinks. */
async function assertPrivateState(root: string, relative = '.foker'): Promise<void> {
  const path = join(root, relative);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink()) throw new FokerError('FKR-POL-001', 'El estado .foker no admite symlinks.');
  if (info.isDirectory())
    for (const entry of await readdir(path)) await assertPrivateState(root, `${relative}/${entry}`);
}
/** Proyección de transporte: conserva íntegros los resultados del motor y su evidencia. */
function compactCheck<T extends { status: string; output_tail?: string }>(check: T) {
  const { output_tail, ...rest } = check;
  return {
    ...rest,
    ...(check.status !== 'pass' && output_tail !== undefined
      ? { output_tail: shrinkPayload(stripVTControlCharacters(output_tail), { format: 'log' }).text }
      : {}),
  };
}
/** Una instancia por conexión; no conserva contexto de tarea implícito entre llamadas. */
export async function createFokerServer(options: FokerServerOptions): Promise<McpServer> {
  const root = await checkedRoot(options.root);
  const server = serverFactory({ ...options, root })();
  const close = server.close.bind(server);
  let handle: ReturnType<typeof serveStdio> | undefined;
  server.connect = async (transport) => {
    if (handle) throw new Error('Servidor ya conectado');
    handle = serveStdio(() => server.server, { transport, legacy: 'serve' });
  };
  server.close = async () => {
    if (handle) await handle.close();
    else await close();
  };
  return server;
}
export function nestedStartNotice(startedIn: string, otherRepository = false): string {
  const dir = JSON.stringify(startedIn.slice(0, 120));
  return `Foker: this session was started in the subdirectory ${dir} of the project. Paths of the Foker tools are relative to the project root. Claude Code does not load the root's hooks and permission rules from a subdirectory: tell the developer to open the agent at the project root.${otherRepository ? ' That directory is in another git repository with no Foker configuration: the tools read and write the parent project, not that repository. Tell the developer before changing anything.' : ''}`;
}
function serverFactory(options: FokerServerOptions) {
  const { root } = options;
  if (options.execution) responseBudget(options.execution.budgetTokens);
  const profile = options.execution ? 'execution' : 'default';
  const definitions = mcpTools(profile);
  const wireDefinitions = mcpWireTools(profile).sort((a, b) => a.name.localeCompare(b.name));
  const clock = options.clock ?? Date.now;
  const bucket = new TokenBucket(clock);
  const audit = new Audit(root, clock);
  const log = (tool: string | null, duration_ms: number, code: string | null, event = 'tool_call') =>
    (options.stderr ?? ((line) => process.stderr.write(line)))(
      `${JSON.stringify({ ts: new Date(clock()).toISOString(), level: code ? 'error' : 'info', event, tool, duration_ms, code })}\n`,
    );
  return () => {
    const issued = new Map<string, string>();
    const info = { name: 'foker', version, foker_mcp_api: mcpApiVersion() };
    const server = new McpServer(info, {
      capabilities: options.execution ? { tools: {} } : { tools: {}, resources: {} },
      // Only for a session opened below the root (#47): no tokens otherwise. Some hosts read the settings, hooks and
      // permission rules of the root only when they start there, and this is the channel that still reaches them.
      ...(options.startedIn ? { instructions: nestedStartNotice(options.startedIn, options.otherRepository) } : {}),
      ...(options.execution
        ? {}
        : { cacheHints: { 'resources/list': cache(0), 'resources/templates/list': cache(0) } }),
    });
    const actor = (ctx: ServerContext) =>
      `mcp:${(ctx.mcpReq.envelope as Record<string, { name?: string }> | undefined)?.[CLIENT_INFO_META_KEY]?.name || server.server.getClientVersion()?.name || 'unknown'}`;
    const store = (ctx: ServerContext) => new TaskStore(root, { actor: actor(ctx), clock });
    const executionOptions = options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {};
    // Un motor por configuración efectiva durante la conexión: el refresco sin cambios es la ruta
    // rápida (huella del descubrimiento) y no relee ni reparsea el árbol en cada llamada.
    let cachedEngine: { key: string; engine: Promise<Engine> } | undefined;
    async function map(): Promise<{ engine: Engine; loaded: Awaited<ReturnType<typeof loadConfig>> }> {
      const loaded = await loadConfig(root);
      const key = JSON.stringify(loaded.mapConfig);
      if (cachedEngine?.key !== key)
        cachedEngine = { key, engine: openEngine(root, { ...loaded.mapConfig, readOnly: true }) };
      const pending = cachedEngine;
      try {
        const engine = await pending.engine;
        await engine.refresh();
        return { engine, loaded };
      } catch (error) {
        if (cachedEngine === pending) cachedEngine = undefined;
        throw error;
      }
    }
    /** Contexto diferencial: por task_id, huella de cada entrada ya entregada en esta conexión. */
    const delivered = new Map<string, Record<string, string>>();
    function remember(taskId: string, pack: ContextPack) {
      const known = delivered.get(taskId) ?? {};
      for (const file of pack.files) if (file.hash) known[file.id] = file.hash;
      delivered.set(taskId, known);
    }
    async function buildPack(
      engine: Engine,
      loaded: Awaited<ReturnType<typeof loadConfig>>,
      input: FokerContextInput,
      task?: TaskRecord,
    ): Promise<ContextPack & { rendered: string }> {
      normalizePath(root, 'foker/rules.md');
      if (input.skill) normalizePath(root, `foker/skills/${input.skill}`);
      const gathered = await gatherContextInputs(root, {
        task: input.task,
        ...(input.skill ? { skill: input.skill } : {}),
      });
      const pack = await engine.buildContext({
        task: input.task,
        ...gathered,
        ...(input.dirty_files === false ? { dirtyFiles: [] } : {}),
        ...(input.anchors ? { anchors: input.anchors } : {}),
        ...(input.intent ? { intent: input.intent as NonNullable<ContextRequest['intent']> } : {}),
        ...(task
          ? {
              taskId: task.task_id,
              taskScope: {
                taskId: task.task_id,
                description: task.description,
                paths: task.scope.paths,
                checks: loaded.config.validation.profiles[task.profile]?.checks ?? [],
              },
            }
          : {}),
        ...(task && input.full !== true && delivered.has(task.task_id)
          ? { delivered: delivered.get(task.task_id) ?? {} }
          : {}),
        coreFiles: loaded.config.context.core_files,
        budgetTokens:
          input.budget_tokens ?? Math.min(20000, Math.max(1000, loaded.config.context.default_budget_tokens)),
        explain: input.explain ?? false,
      });
      const data = { ...JSON.parse(pack.json), rendered: pack.rendered };
      if (!validatePack(data)) throw new FokerError('FKR-INT-001', 'ContextPack inválido del motor.');
      if (task) remember(task.task_id, data as ContextPack);
      return data as ContextPack & { rendered: string };
    }
    function taskContext(pack: ContextPack & { rendered: string }) {
      const unchanged = pack.files.filter((f) => f.unchanged).length;
      return {
        pack_hash: pack.pack_hash,
        budget: { used: pack.budget.used, limit: pack.budget.limit },
        rendered: pack.rendered,
        ...(unchanged ? { unchanged_files: unchanged } : {}),
      };
    }
    async function dispatch(
      name: string,
      args: Record<string, unknown>,
      ctx: ServerContext,
    ): Promise<{ data: Record<string, unknown>; text?: string }> {
      if (options.execution)
        return executionTool(root, options.execution, issued, name, args, ctx.mcpReq.signal, options.trustBaseDir);
      const tasks = store(ctx);
      if (typeof args['task_id'] === 'string') await tasks.touch(args['task_id']);
      if (name === 'foker_task_get')
        return { data: (await tasks.get(String(args['task_id']))) as unknown as Record<string, unknown> };
      // Issue #24 (ADR-051): diagnóstico y resolución deterministas; MCP aplica preautorizaciones humanas
      // existentes, nunca las crea (no hay herramienta para ello).
      const resolveOptions = options.trustBaseDir
        ? { grantsBaseDir: options.trustBaseDir, authzBaseDir: options.trustBaseDir }
        : {};
      if (name === 'foker_task_resolve') {
        const id = String(args['task_id']);
        if (args['apply'] !== true)
          return { data: (await diagnoseTask(root, id, resolveOptions)) as unknown as Record<string, unknown> };
        const r = await resolveTask(root, id, resolveOptions);
        return { data: { state: r.task.state, record: r.record, diagnosis: r.diagnosis } };
      }
      if (name === 'foker_task_cancel') {
        // An MCP client is an agent: the ledger records it as the origin of the cancellation.
        const host =
          actor(ctx)
            .slice(4)
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '-')
            .replace(/^[-.]+|[-.]+$/g, '')
            .slice(0, 64) || 'mcp';
        const reason = originReason('cancel', { kind: 'agent', host });
        return { data: (await tasks.cancel(String(args['task_id']), reason)) as unknown as Record<string, unknown> };
      }
      if (name === 'foker_check') {
        const input = args as FokerCheckInput;
        const result = await validateProfile(root, {
          ...executionOptions,
          ...input,
          profile: input.profile ?? 'quick',
        });
        return { data: { ok: result.status === 'pass', results: (result.checks ?? []).map(compactCheck) } };
      }
      if (name === 'foker_task_submit') {
        const loaded = await loadConfig(root);
        const trust = await trustState(root, loaded.commandsHash, trustOptions(options));
        if (!trust.trusted) throw new FokerError('FKR-POL-010', trustDenialMessage(trust));
        const result = await submitTask(root, String(args['task_id']), {
          ...executionOptions,
          ...(typeof args['summary'] === 'string' ? { summary: args['summary'] } : {}),
        });
        return {
          data: {
            ...result,
            gates: result.gates.map((gate) => ({
              ...gate,
              ...(gate.checks ? { checks: gate.checks.map(compactCheck) } : {}),
            })),
          },
        };
      }
      if (name === 'foker_check_deps') {
        // Solo lectura y siempre offline: no ejecuta comandos ni usa red, por eso no exige trust.
        const input = args as FokerCheckDepsInput;
        const policy = (await loadConfig(root)).policy.dependency_security;
        const { report } = await checkDependenciesInRepo(root, {
          ...(policy ? { policy } : {}),
          mode: 'offline',
          ...(input.strict ? { failOn: 'medium' as const } : {}),
          ...(input.diff_base ? { diffBase: input.diff_base } : {}),
        });
        const max = input.max_findings ?? 50;
        const { findings: _, by_severity: __, ...summary } = report.summary;
        return {
          data: {
            status: report.status,
            summary,
            findings: report.findings.slice(0, max).map((f) => ({
              rule: f.ruleId,
              severity: f.severity,
              ...(isDependencyBlocking(f, report.fail_on ?? 'high') ? { blocking: true } : {}),
              ...(f.file ? { file: f.file } : {}),
              ...(f.packageName ? { package: f.version ? `${f.packageName}@${f.version}` : f.packageName } : {}),
              message: `${f.message}${f.waived ? ` (waiver ${f.waiverId})` : ''} ${f.remediation}`.trim(),
            })),
            ...(report.findings.length > max ? { truncated: true } : {}),
          },
        };
      }
      const { engine, loaded } = await map();
      if (name === 'foker_task_begin') {
        const input = args as unknown as FokerTaskBeginInput;
        const profile = loaded.config.validation.profiles[input.profile ?? 'default'];
        if (!profile) throw new FokerError('FKR-VAL-001', 'Perfil inexistente');
        if (input.skill) await gatherContextInputs(root, { skill: input.skill });
        assertChecksExist(
          loaded.config.validation.checks,
          profile.checks.map((name) => ({ name, origin: `perfil «${input.profile ?? 'default'}»` })),
        );
        // What the skill wants and the project does not have is told now: at submit it waits for a person.
        const skillChecks = input.skill ? (await loadSkill(root, input.skill)).manifest.validation.checks : [];
        const { run: skillRun, absent } = await requiredChecks(root, loaded.config.validation, skillChecks);
        const project = JSON.parse(await engine.exportMapJson()) as ProjectMap;
        const { context, ...taskInput } = input;
        // `files` es un array de MapFile: sus ids, no los índices.
        const files = project.files.map((f) => f.id);
        const contextInput: FokerContextInput = {
          task: input.description,
          ...(input.skill ? { skill: input.skill } : {}),
          ...(context === true ? {} : context),
        };
        async function invalidScope(message: string, pack?: ContextPack | null): Promise<never> {
          // Las sugerencias no deben convertir un error de alcance en fallo del pack.
          if (pack === undefined) {
            try {
              pack = await buildPack(engine, loaded, contextInput);
            } catch {
              // Si el presupuesto/reglas impiden el pack, quedan las raíces de paquetes.
            }
          }
          const suggestions = scopeSuggestions(project, loaded.policy.protected_paths, pack ?? undefined);
          throw new FokerError(
            'FKR-INP-001',
            `${message} Alcances sugeridos: ${JSON.stringify(suggestions)}. Usa un alcance existente u omite scope con context y anchors.`,
          );
        }
        // También se comprueba la política en reintentos; begin conserva la identidad
        // y ejecuta la derivación/validación únicamente al crear una tarea nueva.
        if (input.scope) assertUnprotectedScope(input.scope.paths, loaded.policy.protected_paths, files);
        assertProfileExists(loaded.config, taskInput.profile ?? 'default');
        const task = await tasks.begin(taskInput, async () => {
          let scope = input.scope;
          if (!scope) {
            if (!context) return invalidScope('Falta scope o context.');
            let preliminary: ContextPack;
            try {
              preliminary = await buildPack(engine, loaded, contextInput);
            } catch {
              return invalidScope('No se pudo construir el pack para derivar el alcance.', null);
            }
            const paths = deriveScopePaths(preliminary, input.description, project.project.packages);
            const [first, ...rest] = paths;
            if (first === undefined)
              return invalidScope('El pack no contiene objetivos L3 ni archivos L2.', preliminary);
            scope = { paths: [first, ...rest] };
          }
          assertUnprotectedScope(scope.paths, loaded.policy.protected_paths, files);
          const missing = await nonexistentScopePaths(root, scope.paths, files);
          if (missing.length)
            return invalidScope(`Alcance sin archivos ni directorios existentes: ${JSON.stringify(missing)}.`);
          return scope;
        });
        assertUnprotectedScope(task.scope.paths, loaded.policy.protected_paths, files);
        let contextResult: Record<string, unknown> = {};
        if (context) {
          try {
            const pack = await buildPack(
              engine,
              loaded,
              {
                task: task.description,
                ...(task.skill ? { skill: task.skill } : {}),
                ...(context === true ? {} : context),
              },
              task,
            );
            contextResult = { context: taskContext(pack) };
          } catch (error) {
            const failure = FokerError.fromNative(error);
            contextResult = {
              context_error: { code: failure.code, message: failure.message, recoverable: failure.recoverable },
            };
          }
        }
        return {
          data: {
            ...contextResult,
            task_id: task.task_id,
            state: 'RUNNING',
            attempt: 1,
            baseline: projectBaseline(task.baseline),
            allowed_paths: task.scope.paths,
            ...(!input.scope ? { scope_derived: true } : {}),
            protected_paths_in_scope: [],
            checks: [...new Set([...profile.checks, ...skillRun])],
            ...(absent.length ? { absent_checks: absent.map(({ check, state }) => `${check}: ${state}`) } : {}),
          },
        };
      }
      if (name === 'foker_status') {
        const status = engine.status();
        return {
          data: {
            foker_version: version,
            foker_mcp_api: mcpApiVersion(),
            protocol: server.server.getNegotiatedProtocolVersion() ?? '2026-07-28',
            root_name: basename(root),
            map: {
              content_hash: status.contentHash,
              files: status.files,
              symbols: status.symbols,
              stale_files: status.staleFiles,
              schema_version: status.schemaVersion,
            },
            profiles: Object.keys(loaded.config.validation.profiles).sort(),
            active_tasks: (await tasks.list())
              .filter((t) => !['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.state))
              .map(({ task_id, state }) => ({ task_id, state })),
            ...(await (async () => {
              const state = await trustState(root, loaded.commandsHash, trustOptions(options)).catch(() => null);
              const status = trustStatus(state, hasRunChecks(loaded.config.validation));
              // Both fields come from the same effective status: no commands to authorize reads as trusted.
              return { trust: isPositiveTrust(status) ? 'trusted' : 'untrusted', trust_status: status };
            })()),
            diagnostics: engine.loadDiagnostics(),
          },
        };
      }
      if (name === 'foker_search') return { data: { hits: engine.search(args as unknown as FokerSearchInput) } };
      if (name === 'foker_impact') {
        const impact = engine.impact(args as FokerImpactInput);
        return { data: { ...impact, nodes: impact.nodes.map((node) => ({ ...node, via: node.via ?? null })) } };
      }
      const input = args as unknown as FokerContextInput;
      const task = input.task_id ? await tasks.get(input.task_id) : undefined;
      const pack = await buildPack(engine, loaded, input, task);
      return {
        data: input.explain
          ? { ...pack }
          : { pack_version: pack.pack_version, ...taskContext(pack), diagnostics: pack.diagnostics },
        text: pack.rendered,
      };
    }

    server.server.setRequestHandler('tools/list', async () => ({
      tools: wireDefinitions as Tool[],
    }));
    // Un fallo de auditoría (p. ej. FKR-POL-001 por symlink) llega al cliente con su diagnóstico, no como error opaco.
    const auditOrFail = async (...entry: Parameters<Audit['append']>) => {
      try {
        await audit.append(...entry);
      } catch (error) {
        throw protocolFailure(FokerError.fromNative(error));
      }
    };
    server.server.setRequestHandler('tools/call', async (request, ctx): Promise<CallToolResult> => {
      const started = clock();
      const definition = validatorsFor(request.params.name, definitions);
      if (!definition) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Herramienta desconocida');
      const args = request.params.arguments ?? {};
      let code: string | null = null;
      let result: CallToolResult;
      try {
        const retry = bucket.take();
        if (retry) {
          code = 'FKR-MCP-002';
          const data = { code, message: 'Límite de llamadas excedido.', recoverable: true, retry_after_ms: retry };
          if (!validateToolError(data)) throw new FokerError('FKR-INT-001', 'Error MCP inválido.');
          result = {
            isError: true,
            structuredContent: data,
            content: [
              {
                type: 'text',
                text: JSON.stringify(data),
              },
            ],
          };
        } else {
          if (!definition.input(args))
            throw new FokerError(
              'FKR-INP-001',
              `Argumentos no válidos para ${definition.tool.name}: ${(definition.input.errors ?? [])
                .slice(0, 5)
                .map((e) => `${e.instancePath || '(raíz)'} ${e.message ?? 'inválido'}`)
                .join('; ')}`,
            );
          await assertPrivateState(root);
          drainGitWarnings(); // descarta avisos de solicitudes anteriores
          const output = await dispatch(request.params.name, args, ctx);
          if (!definition.output(output.data)) throw new FokerError('FKR-INT-001', 'Salida inválida del motor.');
          const limited = limitOutput(output.data, output.text);
          // Modo degradado: `git` ausente no es un error, pero el cliente debe poder verlo.
          const diagnostics = [
            ...(limited.diagnostics ?? []),
            ...drainGitWarnings().map((message) => ({ code: 'FKR-MAP-001', message })),
          ];
          if (!definition.output(limited.structured))
            throw new FokerError('FKR-INT-001', 'Salida inválida después de redacción/truncado.');
          result = {
            isError: false,
            structuredContent: limited.structured,
            content: [{ type: 'text', text: limited.rendered ?? JSON.stringify(limited.structured) }],
            ...(diagnostics.length ? { _meta: { diagnostics } } : {}),
          };
        }
      } catch (error) {
        const failure = FokerError.fromNative(error);
        code = failure.code;
        if (code.startsWith('FKR-INT-') || code === 'FKR-CFG-002') {
          log(request.params.name, clock() - started, code);
          await auditOrFail(actor(ctx), request.params.name, args, code);
          throw protocolFailure(failure);
        }
        const message = sanitize(failure.message);
        const data = {
          code,
          message: message.slice(0, 20000),
          recoverable: failure.recoverable,
        };
        if (!validateToolError(data)) throw protocolFailure(new FokerError('FKR-INT-001', 'Error MCP inválido.'));
        result = {
          isError: true,
          structuredContent: data,
          content: [{ type: 'text', text: JSON.stringify(data) }],
          ...(message.length > 20000
            ? { _meta: { diagnostics: [{ code: 'FKR-MCP-101', message: 'Mensaje de error truncado.' }] } }
            : {}),
        };
      }
      if (
        options.execution &&
        result.isError &&
        Buffer.byteLength(JSON.stringify(result)) > Math.floor(responseBudget(options.execution.budgetTokens) * 3.2)
      ) {
        const data = { ...(result.structuredContent as Record<string, unknown>), message: 'Solicitud rechazada.' };
        result = { isError: true, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
      }
      await auditOrFail(
        actor(ctx),
        request.params.name,
        args,
        code ?? 'ok',
        typeof args['task_id'] === 'string'
          ? args['task_id']
          : typeof (result.structuredContent as Record<string, unknown> | undefined)?.['task_id'] === 'string'
            ? (result.structuredContent as Record<string, string>)['task_id']
            : undefined,
      );
      log(request.params.name, clock() - started, code);
      return result;
    });
    if (options.execution) return server;
    server.server.setRequestHandler('resources/list', async () => ({ resources, ...cache(0) }));
    server.server.setRequestHandler('resources/templates/list', async () => ({
      resourceTemplates: resources
        .filter((r) => r.uri.includes('{'))
        .map(({ uri, ...r }) => ({ ...r, uriTemplate: uri })),
      ...cache(0),
    }));
    server.server.setRequestHandler('resources/read', async (request, ctx) => {
      const uri = request.params.uri;
      let text: string;
      let mimeType = 'text/markdown';
      let ttlMs = 60000;
      try {
        if (uri === 'foker://rules') text = await readProjectDocument(root, 'foker/rules.md');
        else if (uri === 'foker://map/outline') {
          const { engine } = await map();
          const project = JSON.parse(await engine.exportMapJson()) as ProjectMap;
          text = [...project.files]
            .sort((x, y) => y.rank.global - x.rank.global || x.id.localeCompare(y.id))
            .slice(0, 50)
            .map(({ id }) => {
              // Nivel 0 ultra-compacto: nombres (no ids), sin repetir, como mucho OUTLINE_NAMES.
              const names = [...new Set((engine.fileInfo(id)?.exports ?? []).map((e) => e.split('#').pop() ?? e))];
              const extra = names.length > OUTLINE_NAMES ? ` +${names.length - OUTLINE_NAMES}` : '';
              return `${id}: ${names.slice(0, OUTLINE_NAMES).join(', ')}${extra}`;
            })
            .join('\n');
        } else if (/^foker:\/\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(uri))
          text = (await loadSkill(root, uri.slice('foker://skills/'.length))).markdown;
        else if (/^foker:\/\/tasks\/tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(uri)) {
          await assertPrivateState(root);
          text = JSON.stringify(sanitize(await store(ctx).touch(uri.slice('foker://tasks/'.length))));
          mimeType = 'application/json';
          ttlMs = 0;
        } else throw new FokerError('FKR-INP-001', 'Recurso desconocido');
        return { contents: [{ uri, mimeType, text: sanitize(text), ...cache(ttlMs) }], ...cache(ttlMs) };
      } catch (error) {
        const failure = FokerError.fromNative(error);
        if (
          CLIENT_SAFE_CODES.has(failure.code) ||
          (failure.code.startsWith('FKR-INT-') && (error as NodeJS.ErrnoException).code !== 'ENOENT')
        )
          throw protocolFailure(failure);
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Recurso no disponible', { code: failure.code });
      }
    });
    return server;
  };
}
/** serveStdio selecciona la revisión con server/discover o initialize y posee el transporte. */
export async function runStdio(options: FokerServerOptions, transportOptions: ServeStdioOptions = {}) {
  const root = await checkedRoot(options.root);
  return serveStdio(serverFactory({ ...options, root }), { ...transportOptions, legacy: 'serve' });
}
