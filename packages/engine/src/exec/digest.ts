/**
 * Resumen determinista y en streaming de la salida de un comando (FSDE incremento 3, `foker exec`).
 *
 * Consume líneas una a una con memoria acotada: no guarda la salida completa (eso es del almacén de
 * logs). Reconoce diagnósticos de tsc, Biome, Vitest, rustc/cargo/clippy y avisos críticos con
 * expresiones ancladas y lineales sobre líneas truncadas a {@link MAX_ANALYZED}; lo no reconocido
 * con señal de error entra en una ventana acotada que se comprime con `shrinkPayload`.
 */
import { estimateTokens } from '@foker/core';
import { CRITICAL_MARKERS, shrinkPayload } from '../compressor/shrink.js';

export { CRITICAL_MARKERS };

export type DiagnosticKind = 'critical' | 'fail' | 'error' | 'warning';
export type OutputStream = 'stdout' | 'stderr';

export interface DiagnosticLocation {
  file?: string | undefined;
  line?: number | undefined;
  col?: number | undefined;
  /** Línea del log guardado (1-based) donde aparece el diagnóstico. */
  log_line: number;
}
export interface DiagnosticGroup {
  kind: DiagnosticKind;
  /** Código o regla: `TS2345`, `E0308`, `clippy::needless_return`, `lint/style/useConst`, `vitest/fail`… */
  code: string;
  message: string;
  count: number;
  /** Hasta {@link MAX_LOCATIONS} ubicaciones; el resto se cuenta en `count`. */
  locations: DiagnosticLocation[];
}
export interface DigestSnapshot {
  /** Solo si cabe completa y no contiene controles de terminal. */
  small_output?: string;
  lines: number;
  bytes: number;
  lines_by_stream: Record<OutputStream, number>;
  groups: DiagnosticGroup[];
  /** Grupos descartados por el tope de grupos; sus diagnósticos siguen contados aquí. */
  overflow: { groups: number; diagnostics: number };
  summary_lines: { text: string; log_line: number }[];
  signal_lines: { text: string; log_line: number }[];
  signal_lines_dropped: number;
  tail: { text: string; log_line: number }[];
}

/** Las líneas más largas se analizan truncadas: acota el coste de cada expresión (sin ReDoS). */
export const MAX_ANALYZED = 2000;
const MAX_LOCATIONS = 5;
const MAX_GROUPS = 1000;
const MAX_SIGNAL_LINES = 300;
const MAX_SUMMARY_LINES = 12;
const TAIL_LINES = 15;
/** For a digest that has to show where every diagnostic is. */
export const ALL_LOCATIONS = 500;
const MESSAGE_CHARS = 160;

// Formatos de herramientas: todas ancladas, sin cuantificadores anidados.
const TSC = /^(.+?)(?:\((\d+),(\d+)\):|:(\d+):(\d+)\s+-)\s*(error|warning)\s+(TS\d+):\s*(.*)$/;
const TSC_GLOBAL = /^(error|warning) (TS\d+): (.*)$/;
const RUSTC = /^(error|warning)(?:\[([A-Z]\d{4})\])?: (.*)$/;
const RUST_ARROW = /^-->\s*(\S+?):(\d+):(\d+)$/;
const RUST_SUMMARY =
  /^(?:error|warning): (?:could not compile|aborting due to|build failed|test failed, to rerun|`[^`]*` \([^)]*\) generated)/;
const CARGO_TEST_FAILED = /^test (\S+) \.\.\. FAILED$/;
// Desde Rust 1.9x el panic incluye el id del hilo: `thread 'a::b' (1234) panicked at f.rs:1:2:`.
const RUST_PANIC = /^thread '([^']*)'(?: \(\d+\))? panicked at (\S+?):(\d+):(\d+):?$/;
const BIOME = /^(\S+?)(?::(\d+):(\d+))? ((?:lint|assist)\/\S+|format|parse)(?: |$)/;
const VITEST_FAIL = /^(?:FAIL|×) +(\S+) > (.+)$/;
const VITEST_FRAME = /^❯ (\S+?):(\d+):(\d+)$/;
/** `node --test`: TAP (`not ok 2 - name`) and the list of failures of the spec reporter. */
const TAP_FAIL = /^not ok \d+ - (?!.*# (?:TODO|SKIP)\b)(.+)$/;
const TAP_FIELD = /^(location|error|expected|actual): (.+)$/;
const NODE_AT = /^test at (.+?):(\d+):(\d+)$/;
/**
 * What `node --test` prints around a failure and says nothing about it: only these exact shapes are left out. An unusual
 * code, kind of failure or frame of the project is not among them.
 */
const NODE_ROUTINE =
  /^(?:---|[{}]|duration_ms: [\d.]+|type: '(?:test|suite)'|failureType: '(?:testCodeFailure|subtestsFailed)'|(?:error|stack): \|-|generatedMessage: (?:true|false),?|code: '(?:ERR_ASSERTION|ERR_TEST_FAILURE)',?|name: 'AssertionError'|operator: '\w+',?|diff: '(?:simple|full)',?|at [^()]{0,200}\((?:node:|[^()]{0,400}\/node_modules\/)[^()]{1,400}:\d+:\d+\)(?: \{)?|at node:\S{1,400}:\d+:\d+(?: \{)?)$/;
/** TAP prints the frames of its `stack` without `at`. Out of there, the same shape may end a message. */
const TAP_FRAME =
  /^(?:async |new )?[\w$.<>#]{1,200}(?: \[as \w+\])? \((?:node:|[^()]{0,400}\/node_modules\/)[^()]{1,400}:\d+:\d+\)$/;
const NODE_FAIL = /^✖ (.+) \(\d[\d.]*ms\)$/;
/** Hallazgo de un check integrado de Foker: `error regla archivo:línea mensaje`. */
const FOKER_FINDING = /^(error|warning) ([a-z][\w./-]*) (\S+?):(\d+) (.+)$/;
const RUNNER_SUMMARY =
  /^(?:Test Files |Tests |Duration |test result: |Found \d+ (?:error|warning)|Checked \d+ file|Finished |Summary|\d+ vulnerabilit|Static Automatable)/;
const GENERIC_ERROR = /^(?:error|Error|ERROR|fatal|FATAL|panic|FAIL|failed|Failed|ERR!)(?:\b|:|\[)/;
const GENERIC_WARNING = /^(?:warning|Warning|WARN|WARNING)(?:\b|:|\[)/;
const PASS_OR_NAME = /^(?:[✓✔]\s|PASS\s|ok \d+\s+-|test .+ \.\.\. (?:ok|ignored)$)/;
const INFO = /^(?:INFO|DEBUG|TRACE)(?:\s*:|\s+\[)|^\[(?:info|debug|trace)\]/i;
const EXPLICIT = /^(?:(?:npm|pnpm)\s+)?(ERR!|ERROR|FATAL|WARN(?:ING)?|[A-Za-z]*Error)(?:\s*:\s*|\s+-\s+)(.+)$/i;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** Línea de un code frame (`12 │ código`, `  |`, `   ^^^`): es código citado, no un aviso. */
export function isCodeFrame(line: string): boolean {
  let i = 0;
  // Prefijo de números de línea (uno o dos, como en los diffs de Biome) y espacios.
  while (i < line.length && (line[i] === ' ' || ((line[i] ?? '') >= '0' && (line[i] ?? '') <= '9'))) i++;
  const c = line[i];
  return c === '│' || c === '|' || c === '^' || (i === 0 && c === '>');
}
// biome-ignore lint/suspicious/noControlCharactersInRegex: secuencias ANSI de los reporters.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: controles que no son tabulador.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Quita ANSI, `\r` de barras de progreso y caracteres de control. */
export function cleanLine(raw: string): string {
  const cr = raw.lastIndexOf('\r', raw.length - 2);
  const line = cr >= 0 ? raw.slice(cr + 1) : raw;
  return line.replace(ANSI, '').replace(/\r$/, '').replace(CONTROL, '').trimEnd();
}
function normalizeKey(message: string): string {
  // Números, hashes y comillas variables fuera: agrupa repeticiones que solo cambian en eso.
  return message
    .slice(0, 200)
    .replace(/\d+/g, '#')
    .replace(/0x[0-9a-f]+/gi, '#')
    .toLowerCase();
}
function clip(text: string, max = MESSAGE_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

interface Pending {
  group: DiagnosticGroup;
  location: DiagnosticLocation;
  /** Líneas restantes en las que aún puede llegar la ubicación o el código (rustc, Biome, Vitest). */
  window: number;
  /** Inside the lines of a message that takes several. */
  block?: boolean;
  /** Its block of details has begun. */
  open?: boolean;
  /** Inside the `stack` of that block. */
  stack?: boolean;
  told?: boolean;
  awaiting: 'rust' | 'biome' | 'vitest' | 'panic' | 'tap' | 'node';
}

export class OutputDigest {
  private lineCount = 0;
  private byteCount = 0;
  private small: string | undefined = '';
  private readonly byStream: Record<OutputStream, number> = { stdout: 0, stderr: 0 };
  private readonly groups = new Map<string, DiagnosticGroup>();
  private readonly overflow = { groups: 0, diagnostics: 0 };
  private readonly overflowKeys = new Set<string>();
  private readonly summary: { text: string; log_line: number }[] = [];
  private readonly signal: { text: string; log_line: number }[] = [];
  private signalDropped = 0;
  private readonly tail: { text: string; log_line: number }[] = [];
  private pending: Pending | undefined;
  /** `test at file:line:col`, which the spec reporter of Node prints before the name of the test. */
  private nodeAt: DiagnosticLocation | undefined;
  private readonly failedTests = new Map<string, DiagnosticGroup>();
  /** rustc anota `#[warn(lint)]` solo en la primera aparición: el resto hereda el lint por mensaje. */
  private readonly lintByMessage = new Map<string, string>();

  /** The last line that was given to `push` is told whole by a group or a summary line. */
  told = false;
  /** The last line has a shape of {@link NODE_ROUTINE}: no group tells it. */
  routine = false;
  constructor(
    /** `exact` joins only what is said with the same words: two messages with other numbers are two errors. */
    private readonly detail: 'groups' | 'exact' | 'occurrences' = 'groups',
    private readonly maxLocations = MAX_LOCATIONS,
  ) {}

  /** Añade una línea ya redactada. Devuelve su número de línea en el log. */
  push(stream: OutputStream, raw: string): number {
    this.told = false;
    this.routine = false;
    const logLine = ++this.lineCount;
    this.byStream[stream]++;
    this.byteCount += Buffer.byteLength(raw) + 1;
    if (this.small !== undefined)
      this.small =
        this.byteCount <= 512 && [...raw].every((c) => c >= ' ' && (c < '\x7f' || c > '\x9f'))
          ? `${this.small}${raw}\n`
          : undefined;
    const line = cleanLine(raw.length > MAX_ANALYZED ? raw.slice(0, MAX_ANALYZED) : raw);
    const trimmed = line.trim();
    if (!trimmed) return logLine;
    this.tail.push({ text: clip(line, 300), log_line: logLine });
    if (this.tail.length > TAIL_LINES) this.tail.shift();
    if (trimmed.startsWith('{') && raw.length <= 1024 * 1024 && this.structured(raw, logLine)) {
      this.told = true;
      return logLine;
    }
    if (PASS_OR_NAME.test(trimmed) || INFO.test(trimmed)) return logLine;
    if (this.attachPending(trimmed) || this.detect(trimmed, logLine)) {
      this.told = !this.routine && raw.length <= MAX_ANALYZED;
      return logLine;
    }
    if (RUNNER_SUMMARY.test(trimmed)) {
      if (this.summary.length < MAX_SUMMARY_LINES) {
        this.summary.push({ text: clip(trimmed, 200), log_line: logLine });
        this.told = trimmed.length <= 200;
      }
      return logLine;
    }
    const lower = trimmed.toLowerCase();
    const critical = isCodeFrame(trimmed) ? undefined : CRITICAL_MARKERS.find((marker) => lower.includes(marker));
    if (critical) {
      if (
        /^(?:found \d+ |(?:npm |pnpm )?(?:err!|warn|error|fatal)\b|cve-\d|ghsa-|critical:|killed\b|segmentation fault\b|permission denied:|out of memory\b|.*:\s*(?:permission denied|out of memory)$)/i.test(
          trimmed,
        )
      ) {
        this.add('critical', critical, trimmed, { log_line: logLine });
        this.told = true;
        return logLine;
      }
    }
    const explicit = trimmed.match(EXPLICIT);
    if (explicit) {
      const kind = /^warn/i.test(explicit[1] ?? '') ? 'warning' : 'error';
      this.add(kind, `generic/${kind}`, trimmed, { log_line: logLine });
      this.told = true;
    } else if (critical || GENERIC_ERROR.test(trimmed) || GENERIC_WARNING.test(trimmed) || lower.includes('error')) {
      if (this.signal.length < MAX_SIGNAL_LINES) this.signal.push({ text: clip(trimmed, 300), log_line: logLine });
      else this.signalDropped++;
    }
    return logLine;
  }

  private structured(raw: string, logLine: number): boolean {
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!record(obj)) return false;
    if (obj['reason'] === 'compiler-message' && record(obj['message'])) {
      const m = obj['message'];
      const kind = m['level'];
      if ((kind === 'error' || kind === 'warning') && typeof m['message'] === 'string') {
        const code = record(m['code']) ? m['code']['code'] : undefined;
        const span: unknown = Array.isArray(m['spans'])
          ? m['spans'].find((s: unknown) => record(s) && s['is_primary'] === true)
          : null;
        this.add(kind, typeof code === 'string' ? code : kind, m['message'], {
          log_line: logLine,
          ...(record(span) && typeof span['file_name'] === 'string'
            ? { file: span['file_name'], line: Number(span['line_start']), col: Number(span['column_start']) }
            : {}),
        });
      }
      return true;
    }
    // Un evento de instrumentación del MCP no es un diagnóstico de la herramienta ejecutada.
    if (obj['event'] === 'tool_call' && typeof obj['tool'] === 'string' && typeof obj['duration_ms'] === 'number')
      return true;
    const level = obj['severity'] ?? obj['level'];
    if ((level === 'warning' || level === 'error') && typeof obj['message'] === 'string') {
      this.add(level, typeof obj['code'] === 'string' ? obj['code'] : `generic/${level}`, obj['message'], {
        log_line: logLine,
      });
      return true;
    }
    return false;
  }

  private attachPending(line: string): boolean {
    const pending = this.pending;
    if (!pending) return false;
    if (pending.window-- <= 0) {
      this.pending = undefined;
      return false;
    }
    if (pending.awaiting === 'rust') {
      const arrow = line.match(RUST_ARROW);
      if (arrow && !pending.location.file) {
        pending.location.file = arrow[1];
        pending.location.line = Number(arrow[2]);
        pending.location.col = Number(arrow[3]);
        return true;
      }
      // clippy enlaza su lint en cada aparición: `= help: …/rust-clippy/…/index.html#needless_return`.
      const help = line.indexOf('rust-clippy/');
      const hash = help >= 0 ? line.lastIndexOf('#') : -1;
      if (hash > help && help >= 0 && (pending.group.code === 'warning' || pending.group.code === 'error')) {
        const name = line.slice(hash + 1).match(/^[a-z_]+/)?.[0];
        if (name) this.recode(pending, `clippy::${name}`);
        return true;
      }
      // Nombre del lint: `#[warn(clippy::needless_return)]`, `#[warn(dead_code)]`, `#[deny(...)]`.
      const attr = line.indexOf('#[warn(') >= 0 ? line.indexOf('#[warn(') : line.indexOf('#[deny(');
      if (attr >= 0 && (pending.group.code === 'warning' || pending.group.code === 'error')) {
        const name = line.slice(attr + 7).match(/^[a-z_:]+/)?.[0];
        if (name) this.recode(pending, name);
        return true;
      }
      if (RUSTC.test(line) || line.startsWith('test ')) {
        this.pending = undefined;
        return false;
      }
      return false;
    }
    if (pending.awaiting === 'biome') {
      if ((line.startsWith('× ') || line.startsWith('! ')) && pending.group.message === pending.group.code) {
        this.regroup(pending, pending.group.code, line.slice(2), line.startsWith('× ') ? 'error' : 'warning');
        this.pending = undefined;
        return true;
      }
      return false;
    }
    if (pending.awaiting === 'tap') {
      // Other producers of TAP give no details, and what follows is not about this test.
      if (!pending.open && line !== '---') {
        this.pending = undefined;
        return false;
      }
      pending.open = true;
      const field = line.match(TAP_FIELD);
      if (field) {
        const value = (field[2] ?? '').replace(/^'(.*)'$/, '$1');
        const at = field[1] === 'location' ? value.match(/^(.+):(\d+):(\d+)$/) : null;
        if (at) {
          pending.location.file = at[1];
          pending.location.line = Number(at[2]);
          pending.location.col = Number(at[3]);
        } else if (field[1] === 'location') return false;
        else if (field[1] === 'error' && value === '|-') {
          pending.block = true;
          this.routine = true;
        } else
          pending.group.message = this.cut(
            `${pending.group.message}${field[1] === 'error' ? ` — ${value}` : `; ${field[1]} ${value}`}`,
          );
        return true;
      }
      if (line === '...' || line.startsWith('not ok ')) {
        this.pending = undefined;
        this.routine = line === '...';
        return this.routine;
      }
      if (NODE_ROUTINE.test(line) || (pending.stack && TAP_FRAME.test(line))) {
        pending.stack ||= line === 'stack: |-';
        pending.block = false;
        this.routine = true;
        return true;
      }
      return pending.block === true && this.explain(pending, line);
    }
    if (pending.awaiting === 'node') {
      if (/^(?:✖|ℹ|test at) /.test(line)) {
        this.pending = undefined;
        return false;
      }
      if (NODE_ROUTINE.test(line)) {
        pending.block = false;
        this.routine = true;
        return true;
      }
      const value = line.match(/^(actual|expected): (.+?),?$/);
      if (value) pending.group.message = this.cut(`${pending.group.message}; ${value[1]} ${value[2]}`);
      else {
        if (/^\w*Error\b/.test(line)) pending.block = true;
        // A frame of the project ends the message, and is worth its line.
        else if (/^at /.test(line)) pending.block = false;
        return pending.block === true && this.explain(pending, line);
      }
      return true;
    }
    if (pending.awaiting === 'vitest') {
      const frame = line.match(VITEST_FRAME);
      if (frame && !pending.location.line) {
        pending.location.file = frame[1];
        pending.location.line = Number(frame[2]);
        pending.location.col = Number(frame[3]);
        this.pending = undefined;
        return true;
      }
      if (/^(?:AssertionError|Error|TypeError|ReferenceError|expected)\b/.test(line)) {
        pending.group.message = this.cut(`${pending.group.message} — ${line}`);
        return true;
      }
      return false;
    }
    return false;
  }

  private cut(text: string): string {
    return clip(text, this.detail === 'exact' ? MAX_ANALYZED * 2 : MESSAGE_CHARS);
  }
  /** Adds a line to the message. False if all of it does not fit where every word matters. */
  private explain(pending: Pending, line: string): boolean {
    if (this.detail === 'exact' && pending.group.message.length + line.length + 3 > MAX_ANALYZED * 2) return false;
    pending.group.message = this.cut(`${pending.group.message}${pending.told ? ' ' : ' — '}${line}`);
    pending.told = true;
    return true;
  }

  private detect(line: string, logLine: number): boolean {
    if (line.includes(' TS') || line.startsWith('error TS') || line.startsWith('warning TS')) {
      const tsc = line.match(TSC);
      if (tsc) {
        this.add(tsc[6] === 'error' ? 'error' : 'warning', tsc[7] ?? 'TS', tsc[8] ?? '', {
          file: tsc[1],
          line: Number(tsc[2] ?? tsc[4]),
          col: Number(tsc[3] ?? tsc[5]),
          log_line: logLine,
        });
        return true;
      }
      const global = line.match(TSC_GLOBAL);
      if (global) {
        this.add(global[1] === 'error' ? 'error' : 'warning', global[2] ?? 'TS', global[3] ?? '', {
          log_line: logLine,
        });
        return true;
      }
    }
    if (line.startsWith('error ') || line.startsWith('warning ')) {
      const finding = line.match(FOKER_FINDING);
      if (finding) {
        this.add(finding[1] === 'error' ? 'error' : 'warning', finding[2] ?? 'finding', finding[5] ?? '', {
          file: finding[3],
          line: Number(finding[4]),
          log_line: logLine,
        });
        return true;
      }
    }
    if (line.startsWith('error') || line.startsWith('warning')) {
      if (RUST_SUMMARY.test(line)) {
        if (line.startsWith('error:') && ![...this.groups.values()].some((g) => g.kind !== 'warning')) {
          this.add('error', 'cargo/build-failed', line, { log_line: logLine });
          return true;
        }
        if (this.summary.length < MAX_SUMMARY_LINES) this.summary.push({ text: clip(line, 200), log_line: logLine });
        return true;
      }
      const rust = line.match(RUSTC);
      if (rust) {
        const kind = rust[1] === 'error' ? 'error' : 'warning';
        const location: DiagnosticLocation = { log_line: logLine };
        const known = rust[2] ? undefined : this.lintByMessage.get(normalizeKey(clip(rust[3] ?? '')));
        const group = this.add(kind, rust[2] ?? known ?? rust[1] ?? 'error', rust[3] ?? '', location);
        if (group) this.pending = { group, location, window: 12, awaiting: 'rust' };
        return true;
      }
    }
    if (line.startsWith('test ')) {
      const failed = line.match(CARGO_TEST_FAILED);
      if (failed) {
        const name = failed[1] ?? '';
        const group = this.add('fail', 'cargo-test/fail', name, { log_line: logLine });
        if (group) this.failedTests.set(name, group);
        return true;
      }
    }
    if (line.startsWith('thread ')) {
      const panic = line.match(RUST_PANIC);
      if (panic) {
        const name = panic[1] ?? '';
        const group = this.failedTests.get(name);
        const location = group?.locations.find((l) => !l.file);
        if (location) {
          location.file = panic[2];
          location.line = Number(panic[3]);
          location.col = Number(panic[4]);
        } else
          this.add('fail', 'rust/panic', name, {
            file: panic[2],
            line: Number(panic[3]),
            col: Number(panic[4]),
            log_line: logLine,
          });
        return true;
      }
    }
    if (line.includes('━')) {
      const biome = line.match(BIOME);
      if (biome) {
        const code = biome[4] ?? 'biome';
        const location: DiagnosticLocation = { file: biome[1], log_line: logLine };
        if (biome[2]) location.line = Number(biome[2]);
        if (biome[3]) location.col = Number(biome[3]);
        const group = this.add(code.startsWith('lint') || code === 'parse' ? 'error' : 'warning', code, code, location);
        if (group) this.pending = { group, location, window: 12, awaiting: 'biome' };
        return true;
      }
    }
    if (line.startsWith('not ok ')) {
      const tap = line.match(TAP_FAIL);
      if (tap) {
        const location: DiagnosticLocation = { log_line: logLine };
        const group = this.add('fail', 'node-test/fail', tap[1] ?? line, location);
        if (group) this.pending = { group, location, window: 60, awaiting: 'tap' };
        return true;
      }
    }
    if (line.startsWith('test at ')) {
      const at = line.match(NODE_AT);
      if (at) {
        this.nodeAt = { file: at[1], line: Number(at[2]), col: Number(at[3]), log_line: logLine };
        return true;
      }
    }
    if (line.startsWith('✖ ')) {
      const name = line.match(NODE_FAIL)?.[1];
      if (!name) this.nodeAt = undefined;
      if (name) {
        // Each failure is listed twice: when it happens, and at the end with its place and its reason.
        const at = this.nodeAt;
        this.nodeAt = undefined;
        const seen = at ? this.failedTests.get(name) : undefined;
        const empty = seen?.locations.find((l) => !l.file);
        const location = empty ?? at ?? { log_line: logLine };
        if (empty && at) Object.assign(empty, at);
        const group = empty && seen ? seen : this.add('fail', 'node-test/fail', name, location);
        if (group) {
          this.failedTests.set(name, group);
          this.pending = { group, location, window: 60, awaiting: 'node' };
        }
        return true;
      }
    }
    if (line.startsWith('FAIL') || line.startsWith('×')) {
      const fail = line.match(VITEST_FAIL);
      if (fail) {
        const location: DiagnosticLocation = { file: fail[1], log_line: logLine };
        const group = this.add('fail', 'vitest/fail', `${fail[1]} > ${fail[2]}`, location);
        if (group) this.pending = { group, location, window: 30, awaiting: 'vitest' };
        return true;
      }
    }
    const compiler = line.match(/^(.+?):(\d+)(?::(\d+))?:\s*(fatal error|error|warning):\s+(.+)$/);
    if (compiler) {
      const kind = compiler[4] === 'warning' ? 'warning' : 'error';
      this.add(kind, `generic/${kind}`, compiler[5] ?? line, {
        file: compiler[1],
        line: Number(compiler[2]),
        col: compiler[3] ? Number(compiler[3]) : undefined,
        log_line: logLine,
      });
      return true;
    }
    return false;
  }

  private add(
    kind: DiagnosticKind,
    code: string,
    message: string,
    location: DiagnosticLocation,
  ): DiagnosticGroup | undefined {
    const text = this.cut(message.trim() || code);
    // Un test fallido es único: su nombre no se normaliza (`caso 4` y `caso 8` son dos fallos).
    const key =
      this.detail === 'occurrences'
        ? String(location.log_line)
        : `${kind}\u0000${code}\u0000${this.detail === 'exact' ? message : kind === 'fail' ? text : normalizeKey(text)}`;
    let group = this.groups.get(key);
    if (!group) {
      if (this.detail !== 'occurrences' && this.groups.size >= MAX_GROUPS) {
        this.overflow.diagnostics++;
        if (!this.overflowKeys.has(key) && this.overflowKeys.size < 100_000) {
          this.overflowKeys.add(key);
          this.overflow.groups++;
        }
        return undefined;
      }
      group = { kind, code, message: text, count: 0, locations: [] };
      this.groups.set(key, group);
    }
    group.count++;
    if (group.locations.length < this.maxLocations) group.locations.push(location);
    return group;
  }
  private recode(pending: Pending, code: string) {
    this.lintByMessage.set(normalizeKey(pending.group.message), code);
    this.regroup(pending, code, pending.group.message);
  }
  /** Mueve el último diagnóstico pendiente a su grupo definitivo (código o mensaje llegan después). */
  private regroup(pending: Pending, code: string, message: string, kind: DiagnosticKind = pending.group.kind) {
    const old = pending.group;
    old.count--;
    old.locations = old.locations.filter((l) => l !== pending.location);
    if (old.count === 0)
      for (const [key, value] of this.groups)
        if (value === old) {
          this.groups.delete(key);
          break;
        }
    const group = this.add(kind, code, message, pending.location);
    if (group) pending.group = group;
  }

  snapshot(): DigestSnapshot {
    const rank: Record<DiagnosticKind, number> = { critical: 0, fail: 1, error: 2, warning: 3 };
    return {
      lines: this.lineCount,
      bytes: this.byteCount,
      ...(this.small !== undefined ? { small_output: this.small } : {}),
      lines_by_stream: { ...this.byStream },
      groups: [...this.groups.values()].sort(
        (a, b) => rank[a.kind] - rank[b.kind] || b.count - a.count || a.code.localeCompare(b.code, 'en'),
      ),
      overflow: { ...this.overflow },
      summary_lines: [...this.summary],
      signal_lines: [...this.signal],
      signal_lines_dropped: this.signalDropped,
      tail: [...this.tail],
    };
  }
}

export type ExecMode = 'compact' | 'standard' | 'adaptive';
export interface RenderInput {
  ref: string;
  check: string;
  /** `unknown`: the text came through a pipe, which does not tell how the program ended. */
  status: 'pass' | 'fail' | 'timeout' | 'killed' | 'skipped' | 'unknown';
  exitCode: number | null;
  signal: string | null;
  budgetTokens: number;
  /** `full-locations` prints every location that the digest holds. */
  mode: ExecMode | 'full-locations';
  digest: DigestSnapshot;
  logTruncated?: boolean;
}
export interface Rendered {
  text: string;
  tokens: number;
  /**
   * Lo que no cabe en el texto y sigue en el log: grupos enteros, sus diagnósticos, y ubicaciones
   * de grupos mostrados solo como `(+N)`.
   */
  omitted: { groups: number; diagnostics: number; locations: number };
  over_budget: boolean;
}

function location(l: DiagnosticLocation): string {
  if (!l.file) return `L${l.log_line}`;
  return l.line ? `${l.file}:${l.line}` : l.file;
}
const KIND_LABEL: Record<DiagnosticKind, string> = {
  critical: 'crítico',
  fail: 'fallo',
  error: 'error',
  warning: 'aviso',
};
/** A `<` that reads as a tag of Foker: any case, spaces, slashes or characters that a reader does not see. */
const DELIMITER = new RegExp(`<(?=[\\s/\\p{Cf}]*${[...'foker'].join('\\p{Cf}*')}[\\s\\p{Cf}]*:)`, 'giu');

/** Output of a tool is data: it cannot open or close the tags that delimit it. */
export function escapeTag(text: string): string {
  return text.replace(DELIMITER, '&lt;');
}

/**
 * Texto para el agente. Nunca convierte un fallo en éxito: la cabecera sale del exit code y se
 * emite aunque supere el presupuesto. Todo lo omitido se cuenta y se señala con la referencia.
 */
export function renderDigest(input: RenderInput): Rendered {
  const { digest, ref } = input;
  const counts: Record<DiagnosticKind, number> = { critical: 0, fail: 0, error: 0, warning: 0 };
  for (const g of digest.groups) counts[g.kind] += g.count;
  const parts = (Object.keys(counts) as DiagnosticKind[])
    .filter((k) => counts[k])
    .map((k) => `${counts[k]} ${KIND_LABEL[k]}${counts[k] === 1 ? '' : k === 'error' ? 'es' : 's'}`);
  if (digest.overflow.diagnostics) parts.push(`${digest.overflow.diagnostics} más sin agrupar`);
  const exit =
    input.status === 'timeout' || input.status === 'unknown'
      ? input.status === 'unknown'
        ? 'exit=?'
        : 'timeout'
      : input.signal
        ? `signal=${input.signal}`
        : `exit=${input.exitCode ?? 'null'}`;
  const header = `${exit} ${input.status} · ${input.check} · ${parts.join(', ') || 'sin diagnósticos'} · ${digest.lines} líneas · ${ref}${input.logTruncated ? ' (log truncado)' : ''}`;
  const lines: string[] = [`<foker:output ref="${ref}" trust="tool-output">`, escapeTag(header)];
  const close = '</foker:output>';
  let used = estimateTokens(`${lines.join('\n')}\n${close}`);
  const budget = input.budgetTokens;
  const fits = (line: string) => used + estimateTokens(`${line}\n`) <= budget;
  const push = (line: string, force = false) => {
    const safe = escapeTag(line);
    if (!force && !fits(safe)) return false;
    lines.push(safe);
    used += estimateTokens(`${safe}\n`);
    return true;
  };
  const failed = input.status !== 'pass';
  const summaries = input.mode === 'compact' ? digest.summary_lines.slice(-3) : digest.summary_lines;
  for (const s of summaries) push(s.text);
  let shownGroups = 0;
  let shownDiagnostics = 0;
  let hiddenLocations = 0;
  const hiddenCodes: string[] = [];
  const maxLocations = input.mode === 'full-locations' ? ALL_LOCATIONS : input.mode === 'compact' ? 2 : 5;
  for (const g of digest.groups) {
    // En éxito los avisos solo entran si sobra presupuesto; los críticos siempre se intentan.
    const shownLocs = g.locations.slice(0, maxLocations).map(location);
    const extra = g.count - shownLocs.length;
    const label = g.code === g.message ? g.code : `${g.code} ${g.message}`;
    const line = `${KIND_LABEL[g.kind]} ${g.count > 1 ? `×${g.count} ` : ''}${label} @ ${shownLocs.join(', ')}${extra > 0 ? ` (+${extra})` : ''}`;
    if (!push(line, g.kind === 'critical' && shownGroups < 10)) break;
    shownGroups++;
    shownDiagnostics += g.count;
    if (extra > 0) {
      hiddenLocations += extra;
      if (hiddenCodes.length < 3) hiddenCodes.push(g.code);
    }
  }
  const totalDiagnostics = digest.groups.reduce((n, g) => n + g.count, 0);
  const omittedGroups = digest.groups.length - shownGroups + digest.overflow.groups;
  const omittedDiagnostics = totalDiagnostics - shownDiagnostics + digest.overflow.diagnostics;
  // Sin diagnósticos reconocidos en un fallo: la señal no estructurada y la cola son la evidencia.
  if (failed && totalDiagnostics === 0) {
    const window = [...digest.signal_lines, ...digest.tail]
      .sort((a, b) => a.log_line - b.log_line)
      .filter((l, i, all) => i === 0 || all[i - 1]?.log_line !== l.log_line)
      .map((l) => l.text)
      .join('\n');
    const shrunk = shrinkPayload(window, { format: 'log', tailLines: 10 }).text.split('\n');
    let forced = 0;
    for (const l of shrunk) if (!push(l, forced++ < 5)) break;
  } else if (input.mode === 'standard' && digest.signal_lines.length) {
    const shrunk = shrinkPayload(digest.signal_lines.map((l) => l.text).join('\n'), { format: 'log', tailLines: 5 });
    for (const l of shrunk.text.split('\n')) if (!push(l)) break;
  }
  if (!failed && shownGroups === 0 && !summaries.length) {
    const last = digest.tail.at(-1);
    if (last) push(last.text);
  }
  if (omittedDiagnostics > 0 || hiddenLocations > 0) {
    const parts2: string[] = [];
    if (hiddenLocations > 0) parts2.push(`${hiddenLocations} ubicaciones más (${hiddenCodes.join(', ')})`);
    if (omittedDiagnostics > 0) parts2.push(`${omittedDiagnostics} diagnósticos en ${omittedGroups} grupos más`);
    const grep = hiddenCodes[0] ?? digest.groups[shownGroups]?.code ?? 'error';
    push(`… ${parts2.join(' y ')}, omitidos por presupuesto: foker log ${ref} --grep ${grep}`, true);
  }
  lines.push(close);
  const text = `${lines.join('\n')}\n`;
  const tokens = estimateTokens(text);
  if (input.mode === 'adaptive' && !input.logTruncated && digest.small_output !== undefined) {
    const small = `${exit} ${input.status} ${ref}\n${
      digest.small_output
        ? `<foker:output trust="tool-output">\n${escapeTag(digest.small_output)}</foker:output>\n`
        : ''
    }`;
    const cost = estimateTokens(small);
    if (cost < tokens && cost <= budget)
      return { text: small, tokens: cost, omitted: { groups: 0, diagnostics: 0, locations: 0 }, over_budget: false };
  }
  return {
    text,
    tokens,
    omitted: { groups: omittedGroups, diagnostics: omittedDiagnostics, locations: hiddenLocations },
    over_budget: tokens > budget,
  };
}

/** Presupuestos experimentales por tipo de operación (tokens estimados, `bytes-lf/3.2@1`). */
export const EXEC_BUDGETS = {
  check: { pass: 150, fail: 800 },
  build: { pass: 200, fail: 800 },
  test: { pass: 250, fail: 1000 },
  security: { pass: 2000, fail: 2000 },
} as const;
export type ExecOperation = keyof typeof EXEC_BUDGETS;

/** Tipo de operación a partir del nombre y argv del check (heurística determinista y documentada). */
export function classifyOperation(name: string, argv: readonly string[] = []): ExecOperation {
  const words = [name, ...argv].join(' ').toLowerCase();
  if (/audit|security|secret|vuln/.test(words)) return 'security';
  if (/\btest|vitest|jest|mocha|pytest/.test(words)) return 'test';
  if (/typecheck|tsc|build|compile|cargo check|clippy|\bcheck\b/.test(words)) return 'build';
  return 'check';
}
