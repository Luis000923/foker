/**
 * `foker exec`: ejecuta un check autorizado (validation.checks + `foker trust`) y devuelve un
 * resumen determinista acotado por presupuesto, con la salida completa redactada en
 * `.foker/logs/LOG-NNNN.log`. Ver docs/fsde/exec.md.
 *
 * Fallos del comando y fallos del optimizador se distinguen: el primero se refleja en
 * `command.exit_code`/`status`; el segundo en `optimizer_error` (el comando sí se ejecutó).
 */
import { StringDecoder } from 'node:string_decoder';
import { FokerError } from '@foker/core';
import { DEFAULT_POLICY, lineRedactor, redact, redactOutputLine, runCheck } from '@foker/policy';
import { trustDenialMessage, trustOptions, trustState } from '../authz/trust.js';
import { loadConfig } from '../config.js';
import { runDependencyCheck } from '../dependencies.js';
import { checkSecurity } from '../security.js';
import { checkSyntax, summarizeSyntax } from '../syntax.js';
import { assertChecksExist } from '../tasks/gates.js';
import {
  classifyOperation,
  type DigestSnapshot,
  EXEC_BUDGETS,
  type ExecMode,
  type ExecOperation,
  OutputDigest,
  type OutputStream,
  type Rendered,
  renderDigest,
} from './digest.js';
import { LOG_LIMITS, type LogLimits, LogWriter, pruneLogs } from './store.js';

export * from './caveman.js';
export * from './compact.js';
export * from './compact-usage.js';
export * from './digest.js';
export * from './store.js';

/** Línea más larga que se acumula antes de partirla (protege la RAM ante salidas sin saltos). */
const MAX_PENDING_LINE = 1024 * 1024;
const CUT_WINDOW = 32 * 1024;
const CUT_MARGIN = 4 * 1024;

export interface ExecOptions {
  /** Un adaptador puede restringir (nunca ampliar) la autorización al hash revisado. */
  expectedCommandsHash?: string;
  configPath?: string;
  trustBaseDir?: string;
  mode?: ExecMode;
  /** Presupuesto en tokens estimados; por defecto el de {@link EXEC_BUDGETS} según operación y resultado. */
  budgetTokens?: number;
  /**
   * Upper bound for the summary budget when `budgetTokens` is not given (Token Budget adaptive cap). It only
   * lowers the default budget; it never raises it and never applies over an explicit `budgetTokens`.
   * It is also skipped (`cap_skipped`) when the command did not pass or the log dropped bytes: failure
   * information must stay as recoverable as without the cap.
   */
  maxBudgetTokens?: number;
  affectedPackages?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  limits?: LogLimits;
  /** Salida cruda (ya redactada) en vivo, para `--tee`. */
  onLine?: (stream: OutputStream, line: string) => void;
}

export interface ExecResult {
  ref: string;
  check: string;
  operation: ExecOperation;
  argv: string[] | null;
  command: {
    status: 'pass' | 'fail' | 'timeout' | 'killed' | 'skipped';
    exit_code: number | null;
    signal: string | null;
    duration_ms: number;
  };
  summary: Rendered & {
    budget_tokens: number;
    /** Budget before `maxBudgetTokens` was applied; present only when a cap was requested. */
    budget_uncapped_tokens?: number;
    /** Estimated tokens of the summary rendered with the uncapped budget (measured, only when a cap applied). */
    uncapped_summary_tokens?: number;
    /** Why a requested cap was not applied. */
    cap_skipped?: 'command_not_passed' | 'log_truncated';
    mode: ExecMode;
    estimator: 'bytes-lf/3.2@1';
  };
  digest: DigestSnapshot;
  log: { bytes: number; dropped_bytes: number; pruned: string[]; revision?: string };
  /** Overhead del optimizador (resumen + escritura), medido. */
  optimizer: { overhead_ms: number };
  optimizer_error?: { code: string; message: string };
}

/** Partidor de líneas por stream con decodificación UTF-8 segura entre fragmentos. */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';
  constructor(
    private readonly emit: (line: string) => void,
    private readonly redactLine: (text: string) => string,
  ) {}
  write(chunk: Buffer) {
    this.pending += this.decoder.write(chunk);
    let start = 0;
    for (let i = this.pending.indexOf('\n'); i >= 0; i = this.pending.indexOf('\n', start)) {
      this.emit(this.pending.slice(start, i));
      start = i + 1;
    }
    this.pending = this.pending.slice(start);
    if (this.pending.length > MAX_PENDING_LINE) {
      let at = this.cut();
      // Not between the two halves of a character.
      if (/[\uD800-\uDBFF]/.test(this.pending[at - 1] ?? '')) at--;
      this.emit(this.pending.slice(0, at));
      this.pending = this.pending.slice(at);
    }
  }
  /**
   * Where a line without an end can be parted: the halves have to be redacted as the whole is. The last characters stay for
   * the next piece, because the value of a name that ends the text may not have come yet.
   */
  private cut(): number {
    const window = this.pending.slice(-CUT_WINDOW);
    const start = this.pending.length - window.length;
    const whole = this.redactLine(window);
    for (let at = window.length - CUT_MARGIN; at > CUT_MARGIN; at -= 397)
      if (this.redactLine(window.slice(0, at)) + this.redactLine(window.slice(at)) === whole) return start + at;
    return start;
  }
  end() {
    this.pending += this.decoder.end();
    if (this.pending) this.emit(this.pending);
    this.pending = '';
  }
}

async function syntaxOutcome(root: string, name: string) {
  const report = await checkSyntax(root);
  if (!report.checked && report.missing.length)
    throw new FokerError(
      'FKR-VAL-004',
      `Check no ejecutable: ${name} (falta ${report.missing.map((m) => m.binary).join(', ')})`,
    );
  return {
    failed: report.findings.length > 0 || report.missing.length > 0,
    findings: report.findings,
    tail: summarizeSyntax(report),
  };
}

export async function execCheck(root: string, name: string, options: ExecOptions = {}): Promise<ExecResult> {
  const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  if (options.expectedCommandsHash !== undefined && loaded.commandsHash !== options.expectedCommandsHash)
    throw new FokerError('FKR-POL-010', 'La configuración de ejecución cambió: revisa la integración.');
  assertChecksExist(loaded.config.validation.checks, [{ name, origin: 'foker exec' }]);
  const trust = await trustState(root, loaded.commandsHash, trustOptions(options));
  if (!trust.trusted)
    throw new FokerError(
      'FKR-POL-010',
      trust.reason === 'binding_missing' ||
        trust.reason === 'binding_changed' ||
        trust.reason === 'binding_unverifiable'
        ? trustDenialMessage(trust)
        : 'Workspace no confiado: una persona debe ejecutar «foker trust» en un terminal antes de «foker exec».',
    );
  const check = loaded.config.validation.checks[name];
  if (!check) throw new FokerError('FKR-VAL-001', `Check inexistente: ${name}`);
  if (!('run' in check) && check.builtin === 'secret-scan')
    throw new FokerError(
      'FKR-INP-001',
      'secret-scan analiza el diff de una tarea: usa «foker task verify». foker exec no lo ejecuta sin diff.',
    );
  const argv = 'run' in check ? [...check.run] : null;
  const operation = classifyOperation(name, 'run' in check ? check.run : [check.builtin]);
  const mode = options.mode ?? 'compact';
  const env = options.env ?? process.env;
  const allowlist = loaded.policy.env_allowlist ?? DEFAULT_POLICY.env_allowlist;
  const writer = await LogWriter.create(root, options.limits ?? LOG_LIMITS);
  const digest = new OutputDigest();
  let optimizerError: ExecResult['optimizer_error'];
  let overhead = 0;
  let writeChain: Promise<void> = Promise.resolve();
  // A private key takes many lines, and those of both streams may come mixed: each stream remembers its own.
  const clean = {
    stdout: lineRedactor((line) => redact(line, env, allowlist)),
    stderr: lineRedactor((line) => redact(line, env, allowlist)),
  };
  const record = (stream: OutputStream, raw: string) => {
    const t0 = performance.now();
    try {
      // Redacción antes de cualquier persistencia o resumen: variables no permitidas y patrones.
      const safe = clean[stream](raw);
      digest.push(stream, safe);
      options.onLine?.(stream, safe);
      writeChain = writeChain
        .then(() => writer.line(stream, safe))
        .catch((error: unknown) => {
          optimizerError ??= { code: 'FKR-INT-001', message: `Log incompleto: ${(error as Error).message}` };
        });
    } catch (error) {
      optimizerError ??= { code: 'FKR-INT-001', message: `Resumen incompleto: ${(error as Error).message}` };
    }
    overhead += performance.now() - t0;
  };

  let command: ExecResult['command'];
  if ('run' in check) {
    const whole = (text: string) => redactOutputLine(redact(text, env, allowlist));
    const splitters = {
      stdout: new LineSplitter((line) => record('stdout', line), whole),
      stderr: new LineSplitter((line) => record('stderr', line), whole),
    };
    let exitSignal: string | null = null;
    const result = await runCheck(
      { ...check, name },
      {
        root,
        affectedPackages: options.affectedPackages ?? [],
        envAllowlist: allowlist,
        env,
        ...(options.signal ? { signal: options.signal } : {}),
        onChunk: (stream, chunk) => splitters[stream].write(chunk),
        onExit: (_code, signal) => {
          exitSignal = signal;
        },
      },
    );
    splitters.stdout.end();
    splitters.stderr.end();
    if (result.notExecuted)
      throw new FokerError(
        'FKR-VAL-004',
        `Check no ejecutable: ${name}${result.findings[0] ? ` (${result.findings[0].message})` : ''}`,
      );
    command = {
      status: result.status === 'fail' && exitSignal ? 'killed' : (result.status as ExecResult['command']['status']),
      exit_code: result.exit_code,
      signal: exitSignal,
      duration_ms: result.duration_ms,
    };
  } else {
    const started = performance.now();
    const outcome =
      check.builtin === 'static-security'
        ? await checkSecurity(root).then((report) => ({
            failed: report.findings.some((f) => f.severity === 'error'),
            findings: report.findings,
            tail: `Static Automatable Security Controls (OWASP ASVS L2 Subset): ${report.scanned} archivos analizados.`,
          }))
        : check.builtin === 'syntax'
          ? await syntaxOutcome(root, name)
          : await runDependencyCheck(root, name, loaded.policy.dependency_security).then((r) => ({
              failed: r.status !== 'pass',
              findings: r.findings,
              tail: r.output_tail,
            }));
    // Misma forma de línea que mide el benchmark; el resumidor la reconoce (FOKER_FINDING).
    for (const f of outcome.findings)
      record(
        'stdout',
        `${f.severity === 'warning' ? 'warning' : 'error'} ${f.rule ?? f.code ?? 'finding'} ${f.file ? `${f.file}:${f.line ?? 1} ` : ''}${f.message}`,
      );
    for (const line of outcome.tail.split('\n')) record('stdout', line);
    command = {
      status: outcome.failed ? 'fail' : 'pass',
      exit_code: outcome.failed ? 1 : 0,
      signal: null,
      duration_ms: Math.round(performance.now() - started),
    };
  }
  await writeChain;

  const t0 = performance.now();
  const snapshot = digest.snapshot();
  const budgets = EXEC_BUDGETS[operation];
  const base = options.budgetTokens ?? (command.status === 'pass' ? budgets.pass : budgets.fail);
  const uncapped = mode === 'standard' && options.budgetTokens === undefined ? base * 3 : base;
  const capRequested = options.budgetTokens === undefined && options.maxBudgetTokens !== undefined;
  // Never cap a failure summary, and never when the log already dropped bytes (the omitted part would be gone).
  const capSkipped: 'command_not_passed' | 'log_truncated' | undefined = !capRequested
    ? undefined
    : command.status !== 'pass'
      ? 'command_not_passed'
      : writer.truncatedBytes > 0
        ? 'log_truncated'
        : undefined;
  const capped = capRequested && capSkipped === undefined;
  const budget = capped ? Math.min(uncapped, Math.max(1, Math.floor(options.maxBudgetTokens as number))) : uncapped;
  const rendered = renderDigest({
    ref: writer.id,
    check: name,
    status: command.status,
    exitCode: command.exit_code,
    signal: command.signal,
    budgetTokens: budget,
    mode,
    digest: snapshot,
    logTruncated: writer.truncatedBytes > 0,
  });
  // Measured comparison for the adaptive cap: the same digest rendered with the uncapped budget.
  const uncappedRendered = capped
    ? renderDigest({
        ref: writer.id,
        check: name,
        status: command.status,
        exitCode: command.exit_code,
        signal: command.signal,
        budgetTokens: uncapped,
        mode,
        digest: snapshot,
        logTruncated: writer.truncatedBytes > 0,
      })
    : null;
  overhead += performance.now() - t0;
  let pruned: string[] = [];
  try {
    await writer.close({
      schema: 'foker.exec-log/v1',
      id: writer.id,
      check: name,
      operation,
      argv,
      cwd: 'run' in check ? (check.cwd ?? '.') : '.',
      started_at: new Date(Date.now() - command.duration_ms).toISOString(),
      ...command,
      lines: snapshot.lines,
      lines_by_stream: snapshot.lines_by_stream,
      bytes: snapshot.bytes,
      summary_tokens: rendered.tokens,
      budget_tokens: budget,
      estimator: 'bytes-lf/3.2@1',
      digest_version: 1,
    });
    pruned = await pruneLogs(root, writer.id, options.limits ?? LOG_LIMITS);
  } catch (error) {
    optimizerError ??= {
      code: 'FKR-INT-001',
      message: `No se pudieron guardar los metadatos: ${(error as Error).message}`,
    };
  }
  return {
    ref: writer.id,
    check: name,
    operation,
    argv,
    command,
    summary: {
      ...rendered,
      budget_tokens: budget,
      ...(capped ? { budget_uncapped_tokens: uncapped } : {}),
      ...(uncappedRendered ? { uncapped_summary_tokens: uncappedRendered.tokens } : {}),
      ...(capSkipped ? { cap_skipped: capSkipped } : {}),
      mode,
      estimator: 'bytes-lf/3.2@1',
    },
    digest: snapshot,
    log: {
      bytes: snapshot.bytes,
      dropped_bytes: writer.truncatedBytes,
      pruned,
      ...(options.expectedCommandsHash && writer.revision ? { revision: writer.revision } : {}),
    },
    optimizer: { overhead_ms: Math.round(overhead * 100) / 100 },
    ...(optimizerError ? { optimizer_error: optimizerError } : {}),
  };
}

/** Código de salida de `foker exec`: el del comando; 128+n si lo mató una señal; 124 en timeout. */
export function execExitCode(result: ExecResult): number {
  if (result.command.status === 'timeout') return 124;
  if (result.command.signal) {
    const signals: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGSEGV: 11, SIGTERM: 15 };
    return 128 + (signals[result.command.signal] ?? 0);
  }
  if (result.optimizer_error && result.command.exit_code === 0) return 10;
  return result.command.exit_code ?? 1;
}
