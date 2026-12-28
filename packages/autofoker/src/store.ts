import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { atomicJson, FokerError, normalizePath, retrySharing, withLock } from '@foker/engine';
import { type AutofokerModels, type AutofokerState, validate } from '@foker/schemas';
import { parse } from 'yaml';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from './fs-bounded.js';
import { protectDeep, protectState } from './protect.js';

/** Rutas de Autofoker (ADR-043 §4). Las de `foker/` son del proyecto; las de `.foker/` son estado local. */
export const PATHS = {
  answers: 'foker/project/project.answers.json',
  project: 'foker/project/PROJECT.md',
  architecture: 'foker/project/ARCHITECTURE.md',
  plan: 'foker/project/PLAN.md',
  backlog: 'foker/project/BACKLOG.md',
  design: 'foker/project/design',
  models: 'foker/config/models.yaml',
  state: '.foker/autofoker/state.json',
  events: '.foker/autofoker/events.jsonl',
  router: '.foker/autofoker/router.jsonl',
  usage: '.foker/autofoker/usage.jsonl',
  audits: '.foker/autofoker/audits',
  lock: '.foker/autofoker/state.lock',
  checkpoints: '.foker/autofoker/checkpoints',
  checkpointLock: '.foker/autofoker/checkpoint.lock',
  session: '.foker/autofoker/session.json',
  sessionLock: '.foker/autofoker/session.lock',
  projectId: '.foker/autofoker/project-id.json',
  decisions: '.foker/autofoker/decisions.jsonl',
  handoff: '.foker/autofoker/handoff.md',
} as const;

const MAX_CONFIG_BYTES = 256 * 1024;

/** Lee un archivo regular dentro de `root`; `undefined` si no existe. Rechaza enlaces simbólicos. */
export async function readInside(root: string, path: string, max = 4 * 1024 * 1024): Promise<string | undefined> {
  const absolute = join(root, normalizePath(root, path));
  const unsafe = () => new FokerError('FKR-INP-001', `Ruta insegura: ${path}`);
  try {
    // Every attempt repeats all the checks on a new descriptor.
    return await retrySharing(() => readInsideOnce(absolute, path, max, unsafe));
  } catch (error) {
    throw error instanceof ReplacedWhileReading ? unsafe() : error;
  }
}

/** Windows: the path is no longer the file that was opened. Normal when a writer replaces it atomically. */
class ReplacedWhileReading extends Error {
  readonly code = 'EBUSY';
}

async function readInsideOnce(
  absolute: string,
  path: string,
  max: number,
  unsafe: () => FokerError,
): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    // One descriptor for check and read: nothing can swap the path between them.
    handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const failed = await classifyFailedOpen(error, absolute);
    if (failed === 'missing') return undefined;
    if (failed === 'symlink' || failed === 'directory') throw unsafe();
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    if (code === 'ELOOP' || code === 'EISDIR') throw unsafe();
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw unsafe();
    // Platforms without O_NOFOLLOW (Windows) follow links on open: detect them after the fact.
    if (!(await assertOpenedPathIsRegular(handle, absolute))) {
      const now = await lstat(absolute).catch(() => null);
      throw now?.isSymbolicLink() ? unsafe() : new ReplacedWhileReading(path);
    }
    const tooLarge = () => new FokerError('FKR-INP-001', `${path} supera ${max} bytes`);
    if (info.size > max) throw tooLarge();
    const bytes = await readHandleBounded(handle, max);
    if (!bytes) throw tooLarge();
    return bytes.toString('utf8');
  } finally {
    await handle.close();
  }
}

function checked<T>(
  ref: 'autofoker-state' | 'autofoker-models' | 'autofoker-project',
  value: unknown,
  path: string,
): T {
  const result = validate(ref, value);
  if (!result.ok)
    throw new FokerError(
      'FKR-CFG-001',
      `${path}: ${result.issues
        .slice(0, 5)
        .map((i) => `${i.path || '/'} ${i.message}`)
        .join('; ')}`,
    );
  return value as T;
}

/** `foker/config/models.yaml` validado, o `null` si no existe. */
export async function loadModels(root: string): Promise<AutofokerModels | null> {
  const text = await readInside(root, PATHS.models, MAX_CONFIG_BYTES);
  if (text === undefined) return null;
  let data: unknown;
  try {
    data = parse(text, { maxAliasCount: 0, customTags: [] });
  } catch (error) {
    throw new FokerError('FKR-CFG-001', `${PATHS.models}: ${(error as Error).message}`);
  }
  const config = checked<AutofokerModels>('autofoker-models', data, PATHS.models);
  const ids = new Set<string>();
  for (const model of config.models ?? []) {
    if (ids.has(model.id)) throw new FokerError('FKR-CFG-001', `${PATHS.models}: modelo duplicado ${model.id}`);
    ids.add(model.id);
  }
  return config;
}

export function validateProject<T>(value: unknown, path: string = PATHS.answers): T {
  return checked<T>('autofoker-project', value, path);
}

export type EventType =
  | 'run.created'
  | 'run.replanned'
  | 'item.claimed'
  | 'item.confirmed'
  | 'item.scope_narrowed'
  | 'item.done'
  | 'item.committed'
  | 'item.uncommitted'
  | 'item.unchanged'
  | 'item.failed'
  | 'item.blocked'
  | 'item.reopened'
  | 'item.review_overtaken'
  | 'item.review_reopened'
  | 'item.released'
  | 'item.requeued'
  | 'item.verified'
  | 'item.auto_approved'
  | 'item.retry_refused'
  | 'item.added'
  | 'design.approved'
  | 'model.cooldown'
  | 'audit.recorded'
  | 'phase.changed'
  | 'item.paused'
  | 'item.unpaused'
  | 'item.unpause_refused'
  | 'item.cancelled'
  | 'session.started'
  | 'session.takeover'
  | 'checkpoint.written'
  | 'decision.recorded';

const eventKey = (event: Record<string, unknown>): string => JSON.stringify(protectDeep(event));

/** Estado persistente con escritura atómica, lock exclusivo y bitácora append-only. */
export class StateStore {
  readonly root: string;
  /** While an update runs: when the state was last saved and, from its first event on, what a cut left in the log. */
  private open: { saved: string; left?: string[] } | null = null;
  constructor(
    root: string,
    private readonly clock: () => number = Date.now,
  ) {
    this.root = resolve(root);
  }
  now(): string {
    return new Date(this.clock()).toISOString();
  }
  private abs(path: string) {
    return join(this.root, path);
  }
  async exists(): Promise<boolean> {
    return (await readInside(this.root, PATHS.state)) !== undefined;
  }
  async load(): Promise<AutofokerState> {
    const text = await readInside(this.root, PATHS.state);
    if (text === undefined)
      throw new FokerError('FKR-INP-001', 'No hay ejecución de Autofoker: usa `foker autofoker --plan` primero');
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new FokerError('FKR-CFG-001', `${PATHS.state}: JSON inválido`);
    }
    return checked<AutofokerState>('autofoker-state', data, PATHS.state);
  }
  async save(state: AutofokerState): Promise<void> {
    // Every state write is protected here, so text set by any module (or an older run) never persists raw.
    checked('autofoker-state', protectState(state), PATHS.state);
    await atomicJson(this.abs(PATHS.state), state);
  }
  /** Lee, modifica y guarda bajo lock: dos orquestadores no pisan el estado. */
  async update<T>(body: (state: AutofokerState) => Promise<T> | T): Promise<T> {
    return withLock(this.abs(PATHS.lock), async () => {
      const state = await this.load();
      this.open = { saved: state.updated_at };
      try {
        const result = await body(state);
        state.updated_at = this.now();
        await this.save(state);
        return result;
      } finally {
        this.open = null;
      }
    });
  }
  async create(state: AutofokerState): Promise<void> {
    await withLock(this.abs(PATHS.lock), () => this.save(state));
  }
  /** Creates the state only if no other process created it first (checked under the lock). */
  async createIfAbsent(state: AutofokerState): Promise<boolean> {
    return withLock(this.abs(PATHS.lock), async () => {
      if (await this.exists()) return false;
      await this.save(state);
      return true;
    });
  }
  async event(type: EventType, data: Record<string, unknown> = {}): Promise<void> {
    if (this.open) {
      // A log that cannot be read only loses this protection: the command goes on.
      this.open.left ??= await this.leftByCut(this.open.saved).catch(() => []);
      const at = this.open.left.indexOf(eventKey({ type, ...data }));
      if (at >= 0) {
        this.open.left.splice(at, 1);
        return;
      }
    }
    await this.append(PATHS.events, { at: this.now(), type, ...data });
  }
  /**
   * Events are written before the state that they tell about. A cut between both leaves events newer than the state, and
   * the repeated update must not tell them twice. A half-written last line is closed, so the next one can be read.
   */
  private async leftByCut(saved: string): Promise<string[]> {
    const target = this.abs(PATHS.events);
    // One descriptor to read and to close the line: nothing can swap the path between them.
    const flags = constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(target, flags).catch(() => null);
    if (!handle) return [];
    let text: string;
    try {
      const { size } = await handle.stat();
      const tail = Buffer.alloc(Math.min(size, 256 * 1024));
      const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length);
      text = tail.toString('utf8', 0, bytesRead);
      if (text && !text.endsWith('\n')) await handle.appendFile('\n');
    } finally {
      await handle.close();
    }
    // Only the last events can be left by a cut. Older ones may look newer than the state if the clock went back.
    const left: string[] = [];
    for (const line of text.split('\n').reverse()) {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const { at, ...rest } = event;
      if (typeof at !== 'string' || at <= saved) break;
      left.push(eventKey(rest));
    }
    return left;
  }
  async append(path: string, record: Record<string, unknown>): Promise<void> {
    const target = this.abs(path);
    await mkdir(dirname(target), { recursive: true });
    const line = `${JSON.stringify(protectDeep(record))}\n`;
    // Only the opening is retried: a line is never written twice.
    const handle = await retrySharing(() => open(target, 'a'));
    try {
      await handle.appendFile(line);
    } finally {
      await handle.close();
    }
  }
  async readLog<T>(path: string): Promise<T[]> {
    const text = await readInside(this.root, path, 64 * 1024 * 1024);
    if (!text) return [];
    return text
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as T];
        } catch {
          return [];
        }
      });
  }
}
