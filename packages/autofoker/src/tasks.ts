import { FokerError, TaskStore } from '@foker/engine';
import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { parse } from 'yaml';
import { msg } from './messages.js';
import { topoOrder } from './planner.js';
import { sanitizeText } from './protect.js';
import { StateStore } from './store.js';

export { sanitizeText };

/**
 * User task lists for `foker autofoker --tasks` (issue #19, ADR-054). Pure parsing and validation plus
 * the state mutations that add, pause, resume and cancel user items. The task ledger stays the only
 * source of truth for "done": nothing here marks an item as done.
 */

/** One task as the user wrote it, before it becomes a backlog item. */
export interface TaskInput {
  title: string;
  description?: string;
  priority?: number;
  /** Ids (`U01`) or titles of other tasks in the same list or in the backlog. */
  deps?: string[];
  scope?: string[];
  acceptance?: string[];
  files?: string[];
  agent?: string;
  kind?: AutofokerItem['kind'];
}

export const MAX_TASK_INPUT_BYTES = 16 * 1024;
export const MAX_TASKS_PER_CALL = 50;

/** Key used to detect duplicates: case, accents, punctuation and filler words do not matter. */
export function taskKey(title: string): string {
  return title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !FILLER.has(w))
    .join(' ');
}

const FILLER = new Set([
  'a',
  'an',
  'the',
  'of',
  'for',
  'and',
  'el',
  'la',
  'los',
  'las',
  'un',
  'una',
  'de',
  'del',
  'para',
  'y',
  'e',
]);

/**
 * Splits a natural-language list into tasks. Accepts lines, bullets, numbered lists, `;`, `,` and a final
 * "y"/"and". When the first task starts with a verb phrase ("Crear autenticación") and a later entry is a
 * bare noun phrase ("dashboard"), the verb is carried over ("Crear dashboard"). Deterministic: no model.
 */
export function parseTaskText(text: string): TaskInput[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_TASK_INPUT_BYTES)
    throw new FokerError('FKR-INP-001', msg('tasks.inputTooLarge', { max: MAX_TASK_INPUT_BYTES }));
  const lines = text
    .split(/\r?\n/)
    .map((l) =>
      l
        .trim()
        .replace(/^(?:[-*•]|\d+[.)])[ \t]+/, '')
        .trim(),
    )
    .filter(Boolean);
  const parts: string[] = [];
  for (const line of lines) {
    // Linear-time splitting: whitespace is collapsed first, so no pattern backtracks over runs of spaces.
    const pieces = line
      .replace(/\s+/g, ' ')
      .split(/[;,]/)
      .map((p) => p.trim())
      .flatMap((p, i, all) => (i === all.length - 1 ? p.split(/ (?:y|e|and) /i) : [p]));
    parts.push(...pieces.map((p) => sanitizeText(p, 200)).filter(Boolean));
  }
  const first = parts[0]?.split(' ') ?? [];
  const isVerb = (word: string | undefined) =>
    /^\p{Ll}+(?:ar|er|ir)$|^(?:add|create|build|fix|write|implement)$/u.test((word ?? '').toLowerCase());
  const verb = first.length >= 2 && isVerb(first[0]);
  return parts.map((title, index) => {
    const words = title.split(' ');
    const carry = verb && index > 0 && words.length <= 3 && !isVerb(words[0]);
    return { title: carry ? `${first[0]} ${title}` : title };
  });
}

/** Structured task list (YAML or JSON): an array of tasks or `{ tasks: [...] }`. */
export function parseTaskFile(text: string): TaskInput[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_TASK_INPUT_BYTES * 8)
    throw new FokerError('FKR-INP-001', msg('tasks.fileTooLarge'));
  let data: unknown;
  try {
    data = parse(text, { maxAliasCount: 0, customTags: [] });
  } catch (error) {
    throw new FokerError('FKR-INP-001', msg('tasks.fileError', { detail: (error as Error).message }));
  }
  const list = Array.isArray(data) ? data : (data as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(list)) throw new FokerError('FKR-INP-001', msg('tasks.fileNotList'));
  return list.map((raw, i) => {
    if (typeof raw === 'string') return { title: raw };
    if (!raw || typeof raw !== 'object') throw new FokerError('FKR-INP-001', msg('tasks.entryNotObject', { n: i + 1 }));
    const r = raw as Record<string, unknown>;
    const strings = (key: string): string[] | undefined => {
      const v = r[key];
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
        throw new FokerError('FKR-INP-001', msg('tasks.fieldNotStrings', { n: i + 1, key }));
      return v as string[];
    };
    if (typeof r['title'] !== 'string') throw new FokerError('FKR-INP-001', msg('tasks.titleRequired', { n: i + 1 }));
    const out: TaskInput = { title: r['title'] };
    if (typeof r['description'] === 'string') out.description = r['description'];
    if (r['priority'] !== undefined) {
      if (!Number.isInteger(r['priority']))
        throw new FokerError('FKR-INP-001', msg('tasks.priorityRange', { n: i + 1 }));
      out.priority = r['priority'] as number;
    }
    for (const key of ['deps', 'scope', 'acceptance', 'files'] as const) {
      const v = strings(key);
      if (v) out[key] = v;
    }
    if (typeof r['agent'] === 'string') out.agent = r['agent'];
    if (typeof r['kind'] === 'string') out.kind = r['kind'] as AutofokerItem['kind'];
    return out;
  });
}

const KINDS = new Set<AutofokerItem['kind']>([
  'docs',
  'test',
  'fix',
  'component',
  'feature',
  'refactor',
  'architecture',
  'security',
  'design',
  'data',
]);

/** Deterministic kind and role from the title. */
export function classifyTitle(title: string): { kind: AutofokerItem['kind']; agent: string; priority: number } {
  const t = title.toLowerCase();
  if (/\b(pruebas?|tests?|testing|qa|e2e|cobertura|coverage)\b/.test(t))
    return { kind: 'test', agent: 'foker-qa', priority: 6 };
  if (/\b(docs?|documenta\w*|readme|manual|gu[ií]a)\b/.test(t))
    return { kind: 'docs', agent: 'foker-docs-writer', priority: 7 };
  if (/\b(segur\w*|security|vulnerab\w*|secret\w*|audit\w*)\b/.test(t))
    return { kind: 'security', agent: 'foker-security', priority: 2 };
  if (/\b(fix|bug|corrig\w*|arregl\w*|error)\b/.test(t)) return { kind: 'fix', agent: 'foker-debugger', priority: 3 };
  if (/\b(refactor\w*|reorganiz\w*|limpi\w*)\b/.test(t))
    return { kind: 'refactor', agent: 'foker-backend', priority: 5 };
  if (/\b(base de datos|database|db|migraci\w*|migration|schema|esquema|modelo de datos)\b/.test(t))
    return { kind: 'data', agent: 'foker-database', priority: 3 };
  if (
    /\b(dashboard|panel|p[aá]gina|page|vista|view|ui|interfaz|frontend|pantalla|screen|componente|component)\b/.test(t)
  )
    return { kind: 'feature', agent: 'foker-frontend', priority: 4 };
  return { kind: 'feature', agent: 'foker-backend', priority: 4 };
}

export interface AddTasksOptions {
  /** Scope for tasks that do not declare one. Broad scopes serialize writers through `next`. */
  defaultScope: string[];
  objective?: string;
  provider?: string;
  clock?: () => number;
}

export interface AddTasksResult {
  added: { id: string; title: string; deps: string[]; agent: string; kind: AutofokerItem['kind'] }[];
  skipped: { title: string; reason: 'duplicate' | 'empty'; duplicate_of?: string }[];
  inferred_deps: { id: string; deps: string[]; rule: string }[];
  order: string[];
}

const SCOPE_GLOB = /^(?!\/)(?![a-zA-Z]:)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]{1,300}$/;

function cleanList(values: string[] | undefined, max: number, field: string, pattern?: RegExp): string[] {
  const out: string[] = [];
  for (const raw of values ?? []) {
    const value = sanitizeText(raw, 300);
    if (!value) continue;
    if (pattern && !pattern.test(value))
      throw new FokerError('FKR-INP-001', msg('tasks.invalidField', { field, value: value.slice(0, 80) }));
    if (!out.includes(value)) out.push(value);
  }
  if (out.length > max) throw new FokerError('FKR-INP-001', msg('tasks.tooMany', { field, max }));
  return out;
}

/** Empty Autofoker state for a run that starts from tasks instead of a full plan. */
export function emptyState(now: string, objective?: string): AutofokerState {
  const clean = objective ? sanitizeText(objective, 500) : '';
  return {
    schema_version: 1,
    ...(clean ? { objective: clean } : {}),
    mode: 'guided',
    phase: 'development',
    created_at: now,
    updated_at: now,
    project_hash: 'tasks',
    design: { approved: false, approved_by: null, approved_at: null, gate: null },
    items: [],
    cooldowns: {},
  };
}

/**
 * Validates and appends user tasks to the backlog. Rejects cycles and unknown dependencies before writing;
 * skips duplicates of open or finished items. Creates the state when there is no run yet.
 */
export async function addTasks(root: string, inputs: TaskInput[], options: AddTasksOptions): Promise<AddTasksResult> {
  if (inputs.length === 0) throw new FokerError('FKR-INP-001', msg('tasks.none'));
  if (inputs.length > MAX_TASKS_PER_CALL)
    throw new FokerError('FKR-INP-001', msg('tasks.tooManyPerCall', { max: MAX_TASKS_PER_CALL }));
  const store = new StateStore(root, options.clock);
  if (!(await store.exists())) {
    // Validate against an empty run first: a rejected list leaves no state behind, and nothing is deleted.
    const initial = emptyState(store.now(), options.objective);
    applyTasks(structuredClone(initial), inputs, options);
    await store.createIfAbsent(initial);
  }
  return store.update(async (state) => {
    const result = applyTasks(state, inputs, options);
    for (const added of result.added)
      await store.event('item.added', { id: added.id, origin: 'user', deps: added.deps });
    return result;
  });
}

/** Validates the list against `state` and appends it in memory. Throws before any change on invalid input. */
function applyTasks(state: AutofokerState, inputs: TaskInput[], options: AddTasksOptions): AddTasksResult {
  if (options.objective && !state.objective) state.objective = sanitizeText(options.objective, 500);
  const result: AddTasksResult = { added: [], skipped: [], inferred_deps: [], order: [] };
  const keys = new Map<string, string>();
  for (const item of state.items) if (item.status !== 'cancelled') keys.set(taskKey(item.title), item.id);
  let next = Math.max(0, ...state.items.filter((i) => /^U\d+$/.test(i.id)).map((i) => Number(i.id.slice(1)))) + 1;
  const fresh: { item: AutofokerItem; rawDeps: string[]; explicit: boolean }[] = [];
  for (const input of inputs) {
    const title = sanitizeText(input.title ?? '', 200);
    if (!title) {
      result.skipped.push({ title: '', reason: 'empty' });
      continue;
    }
    const key = taskKey(title);
    const dup = keys.get(key);
    if (dup) {
      result.skipped.push({ title, reason: 'duplicate', duplicate_of: dup });
      continue;
    }
    if (next > 999) throw new FokerError('FKR-INP-001', msg('tasks.backlogFull'));
    const id = `U${String(next++).padStart(2, '0')}`;
    keys.set(key, id);
    const guess = classifyTitle(title);
    const kind = input.kind && KINDS.has(input.kind) ? input.kind : guess.kind;
    if (input.kind && !KINDS.has(input.kind))
      throw new FokerError('FKR-INP-001', msg('tasks.invalidKind', { id, kind: input.kind }));
    const agent = input.agent ?? guess.agent;
    if (!/^foker-[a-z0-9-]+$/.test(agent))
      throw new FokerError('FKR-INP-001', msg('tasks.invalidAgent', { id, agent }));
    if (input.priority !== undefined && (input.priority < 0 || input.priority > 9))
      throw new FokerError('FKR-INP-001', msg('tasks.priorityMustBe', { id }));
    const scope = cleanList(input.scope?.length ? input.scope : options.defaultScope, 32, 'scope', SCOPE_GLOB);
    if (!scope.length) throw new FokerError('FKR-INP-001', msg('tasks.noScope', { id }));
    const description = input.description ? sanitizeText(input.description, 2000) : '';
    const item: AutofokerItem = {
      id,
      title,
      agent,
      kind,
      tier: 'standard',
      scope,
      deps: [],
      spec: [],
      skills: [],
      tests: [],
      priority: input.priority ?? guess.priority,
      status: 'pending',
      task_id: null,
      attempts: 0,
      escalations: 0,
      evidence_hash: null,
      origin: 'user',
      ...(description ? { description } : {}),
      acceptance: cleanList(input.acceptance, 20, 'acceptance') as NonNullable<AutofokerItem['acceptance']>,
      files: cleanList(input.files, 50, 'files', SCOPE_GLOB),
      ...(options.provider ? { provider: sanitizeText(options.provider, 80) } : {}),
      errors: [],
      next_action: null,
    };
    fresh.push({ item, rawDeps: input.deps ?? [], explicit: input.deps !== undefined });
  }
  // Resolve dependencies: ids or titles of the backlog or of this list.
  const byKey = new Map<string, string>([...keys]);
  const known = new Set([...state.items.map((i) => i.id), ...fresh.map((f) => f.item.id)]);
  for (const f of fresh) {
    for (const raw of f.rawDeps) {
      const ref = sanitizeText(raw, 200);
      const id = known.has(ref.toUpperCase()) ? ref.toUpperCase() : byKey.get(taskKey(ref));
      if (!id)
        throw new FokerError('FKR-INP-001', msg('tasks.unknownDependency', { id: f.item.id, ref: ref.slice(0, 80) }));
      if (id === f.item.id) throw new FokerError('FKR-INP-001', msg('tasks.selfDependency', { id: f.item.id }));
      if (!f.item.deps.includes(id)) f.item.deps.push(id);
    }
  }
  // Inferred rule, only for tasks without explicit deps: tests and docs wait for the features of the same list.
  const builders = fresh.filter((f) => !['test', 'docs'].includes(f.item.kind)).map((f) => f.item.id);
  for (const f of fresh) {
    if (f.explicit || !['test', 'docs'].includes(f.item.kind) || !builders.length) continue;
    f.item.deps = [...new Set([...f.item.deps, ...builders])];
    result.inferred_deps.push({
      id: f.item.id,
      deps: builders,
      rule: `${f.item.kind} after features of the same list`,
    });
  }
  const all = [...state.items, ...fresh.map((f) => f.item)];
  try {
    result.order = topoOrder(all).filter((id) => fresh.some((f) => f.item.id === id));
  } catch (error) {
    throw new FokerError('FKR-INP-001', msg('tasks.cycle', { detail: (error as Error).message }));
  }
  state.items = all;
  for (const f of fresh) {
    result.added.push({
      id: f.item.id,
      title: f.item.title,
      deps: f.item.deps,
      agent: f.item.agent,
      kind: f.item.kind,
    });
  }
  return result;
}

/** Pauses an item that no agent holds. A claimed item must be submitted or cancelled first. */
export async function pauseItem(root: string, id: string, options: { clock?: () => number } = {}) {
  const store = new StateStore(root, options.clock);
  return store.update(async (state) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id }));
    if (item.status === 'paused') return { id, status: item.status, changed: false };
    if (item.status !== 'pending' && item.status !== 'blocked' && item.status !== 'failed')
      throw new FokerError(
        'FKR-TSK-002',
        msg(item.status === 'claimed' ? 'tasks.pauseClaimed' : 'tasks.pauseNothing', { id, status: item.status }),
      );
    item.paused_from = item.status;
    item.status = 'paused';
    item.next_action = `foker autofoker unpause ${id}`;
    await store.event('item.paused', { id });
    return { id, status: item.status, changed: true };
  });
}

export async function unpauseItem(root: string, id: string, options: { clock?: () => number } = {}) {
  const store = new StateStore(root, options.clock);
  return store.update(async (state) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id }));
    if (item.status !== 'paused') return { id, status: item.status, changed: false };
    item.status = item.paused_from ?? 'pending';
    item.paused_from = null;
    item.next_action = null;
    await store.event('item.unpaused', { id, status: item.status });
    return { id, status: item.status, changed: true };
  });
}

/** Cancels an item. A claimed item also cancels its open Foker task, so no agent keeps working on it. */
export async function cancelItem(
  root: string,
  id: string,
  options: { clock?: () => number; actor?: string } = {},
): Promise<{ id: string; status: AutofokerItem['status']; task_cancelled: boolean }> {
  const store = new StateStore(root, options.clock);
  return store.update(async (state) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id }));
    if (item.status === 'done') throw new FokerError('FKR-TSK-002', msg('tasks.cancelDone', { id }));
    if (item.kind === 'approval') throw new FokerError('FKR-INP-001', msg('tasks.cancelApproval', { id }));
    let taskCancelled = false;
    if (item.task_id) {
      const tasks = new TaskStore(root, {
        actor: options.actor ?? 'foker',
        ...(options.clock ? { clock: options.clock } : {}),
      });
      const task = await tasks.get(item.task_id);
      if (!['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.state)) {
        await tasks.cancel(item.task_id);
        taskCancelled = true;
      }
    }
    item.status = 'cancelled';
    item.paused_from = null;
    item.next_action = null;
    await store.event('item.cancelled', { id, task_id: item.task_id, task_cancelled: taskCancelled });
    return { id, status: item.status, task_cancelled: taskCancelled };
  });
}
