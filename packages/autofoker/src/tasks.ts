import { type ActionOrigin, FokerError, loadConfig, originReason, splitScope, TaskStore } from '@foker/engine';
import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { parse } from 'yaml';
import type { ExecutionMode } from './execution-policy.js';
import { msg } from './messages.js';
import { PERFORMANCE_ITEM } from './performance-item.js';
import { topoOrder } from './planner.js';
import { sanitizeText } from './protect.js';
import { titlesOf } from './replan.js';
import { pausedByPerson, requirePerson } from './resume.js';
import { unitDone } from './reviews.js';
import { actorOf, cancellationStop, causeOf, type ItemStop } from './stop.js';
import { PATHS, StateStore } from './store.js';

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
  /** Skill names. When absent, the prompt engine selects them (#21). */
  skills?: string[];
  /** Verifiable checks of the task, added by the prompt engine (#21); not read from task files. */
  tests?: string[];
  /** How much process the plan gave this work (ADR-073); not read from task files. */
  execution?: ExecutionMode;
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

/** One task found in natural-language text. `ambiguous` marks a piece kept whole although it holds a conjunction. */
export interface AnalyzedTask {
  title: string;
  ambiguous?: 'conjunction';
}

interface Word {
  text: string;
  /** True when the word holds no quoted span, so it may act as a conjunction. */
  plain: boolean;
}

type Token = Word | ',' | ';' | '\n';

const CONJUNCTIONS = new Set(['y', 'e', 'and']);
const ENGLISH_VERBS = new Set([
  'add',
  'create',
  'build',
  'fix',
  'write',
  'implement',
  'update',
  'remove',
  'refactor',
  'test',
  'document',
  'deploy',
  'migrate',
  'improve',
  'support',
  'design',
  'configure',
  'delete',
  'rename',
]);
const QUOTE_CLOSERS: Record<string, string> = { '"': '"', "'": "'", '«': '»', '“': '”' };

function isVerb(word: string | undefined): boolean {
  const w = (word ?? '').toLowerCase();
  return ENGLISH_VERBS.has(w) || /^\p{Ll}+(?:ar|er|ir)$/u.test(w);
}

const isSpace = (c: string) => /\s/u.test(c);
const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/**
 * Single pass over the whole input. Quoted spans stay inside their word, newlines included; `,` and `;` outside
 * quotes become separator tokens, and a newline outside quotes ends the line. List markers are dropped at the
 * start of a line. A failed search for a closing quote is remembered per quote character and the quote falls
 * back to a literal character, so an unmatched quote cannot swallow the input and the pass stays linear.
 */
function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  const noCloser = new Set<string>();
  let current = '';
  let plain = true;
  let lineStart = true;
  const flush = () => {
    if (current) tokens.push({ text: current, plain });
    current = '';
    plain = true;
  };
  for (let i = 0; i < input.length; i++) {
    const c = input[i] as string;
    if (c === '\n') {
      flush();
      tokens.push('\n');
      lineStart = true;
      continue;
    }
    if (lineStart) {
      if (isSpace(c)) continue;
      lineStart = false;
      // One list marker (`-`, `*`, `•`, `1.`, `2)`) followed by whitespace.
      if ('-*•'.includes(c) && isSpace(input[i + 1] ?? '')) continue;
      if (c >= '0' && c <= '9') {
        let j = i + 1;
        while (input[j] !== undefined && (input[j] as string) >= '0' && (input[j] as string) <= '9') j++;
        if ((input[j] === '.' || input[j] === ')') && isSpace(input[j + 1] ?? '')) {
          i = j;
          continue;
        }
      }
    }
    const closer = QUOTE_CLOSERS[c];
    if (closer && !noCloser.has(c)) {
      // An apostrophe is a quote only at the start of a word: "don't" and "user's" stay plain text.
      const opens = c !== "'" || i === 0 || isSpace(input[i - 1] as string) || '(,;'.includes(input[i - 1] as string);
      if (opens) {
        let end = -1;
        for (let j = i + 1; j < input.length; j++) {
          if (input[j] === closer && (c !== "'" || !isWordChar(input[j + 1]))) {
            end = j;
            break;
          }
        }
        if (end >= 0) {
          current += input.slice(i, end + 1);
          plain = false;
          i = end;
          continue;
        }
        noCloser.add(c);
      }
    }
    if (c === ',' || c === ';') {
      flush();
      tokens.push(c);
    } else if (isSpace(c)) flush();
    else current += c;
  }
  flush();
  return tokens;
}

/** Splits a piece (words) at interior conjunctions. Returns the sub-pieces and whether any conjunction was seen. */
function splitAtConjunctions(words: Word[]): { parts: Word[][]; found: boolean } {
  const parts: Word[][] = [[]];
  let found = false;
  words.forEach((word, i) => {
    const current = parts[parts.length - 1] as Word[];
    if (word.plain && CONJUNCTIONS.has(word.text.toLowerCase()) && current.length > 0 && i < words.length - 1) {
      found = true;
      parts.push([]);
    } else current.push(word);
  });
  return { parts, found };
}

/** Analyzes one `;`-free group of comma-separated pieces. */
function analyzeGroup(pieces: Word[][]): { words: Word[]; ambiguous: boolean }[] {
  const out: { words: Word[]; ambiguous: boolean }[] = [];
  pieces.forEach((piece, index) => {
    const { parts, found } = splitAtConjunctions(piece);
    if (!found) {
      out.push({ words: piece, ambiguous: false });
      return;
    }
    const isLast = index === pieces.length - 1;
    // (a) every side starts with a verb and has at least two words: separate actions.
    const actions = parts.every((p) => p.length >= 2 && isVerb(p[0]?.text));
    // (b) the conjunction closes a comma enumeration whose items after the first are not verb phrases.
    const enumeration =
      isLast &&
      index > 0 &&
      pieces.slice(1).every((q) => !isVerb(q[0]?.text)) &&
      parts.every((p) => !isVerb(p[0]?.text));
    // (c) the last piece of an enumeration ends in a verb phrase: the left side stays an ordinary item.
    const tail =
      parts.length === 2 && index > 0 && isLast && (parts[1]?.length ?? 0) >= 2 && isVerb(parts[1]?.[0]?.text);
    if (actions || enumeration || tail) for (const p of parts) out.push({ words: p, ambiguous: false });
    else out.push({ words: piece, ambiguous: true });
  });
  return out;
}

/**
 * Splits a natural-language list into tasks, deterministically and in linear time. Newlines, list markers,
 * `;` and `,` separate tasks; quoted spans are atomic. A conjunction (y, e, and) separates tasks only with
 * evidence (see `analyzeGroup`); otherwise the piece stays whole and is marked `ambiguous`. A verb in the first
 * task is carried over to later short noun phrases ("Crear autenticación, dashboard" → "Crear dashboard").
 */
export function analyzeTaskText(text: string): AnalyzedTask[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_TASK_INPUT_BYTES)
    throw new FokerError('FKR-INP-001', msg('tasks.inputTooLarge', { max: MAX_TASK_INPUT_BYTES }));
  const entries: { words: Word[]; ambiguous: boolean }[] = [];
  // Each `;` or newline starts a new group; commas inside a group form an enumeration.
  let pieces: Word[][] = [[]];
  const closeGroup = () => {
    entries.push(...analyzeGroup(pieces.filter((p) => p.length > 0)));
    pieces = [[]];
  };
  for (const token of tokenize(text)) {
    if (token === ';' || token === '\n') closeGroup();
    else if (token === ',') pieces.push([]);
    else (pieces[pieces.length - 1] as Word[]).push(token);
  }
  closeGroup();
  const items = entries
    .map((e) => ({
      title: sanitizeText(e.words.map((w) => w.text).join(' '), 200)
        .replace(/\.$/, '')
        .trim(),
      ambiguous: e.ambiguous,
    }))
    .filter((e) => e.title);
  const first = items[0]?.title.split(' ') ?? [];
  const verb = first.length >= 2 && isVerb(first[0]);
  return items.map((item, index) => {
    const words = item.title.split(' ');
    const carry = verb && index > 0 && !item.ambiguous && words.length <= 3 && !isVerb(words[0]);
    const title = carry ? `${first[0]} ${item.title}` : item.title;
    return item.ambiguous ? { title, ambiguous: 'conjunction' as const } : { title };
  });
}

/** Same as `analyzeTaskText`, as task inputs. */
export function parseTaskText(text: string): TaskInput[] {
  return analyzeTaskText(text).map((t) => ({ title: t.title }));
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
    // Never fatal: `vetTaskSkills` drops what is not a skill and says so.
    if (r['skills'] !== undefined && r['skills'] !== null)
      out.skills = (Array.isArray(r['skills']) ? r['skills'] : [r['skills']]).map(String);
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
  /**
   * Globs that no agent may write. `addTasks` reads them from the policy of the project, so that no task is created
   * with a scope that `claim` would refuse.
   */
  protectedPaths?: readonly string[];
  /** Title of a new task and id of the unit whose work it corrects: if a person stopped that one, the task waits. */
  corrects?: ReadonlyMap<string, string>;
  /** Cancellations that a person took back (`stopKey`). `addTasks` reads them from the log of the run. */
  resumed?: ReadonlySet<string>;
  objective?: string;
  provider?: string;
  clock?: () => number;
}

export interface AddTasksResult {
  added: { id: string; title: string; deps: string[]; agent: string; kind: AutofokerItem['kind'] }[];
  skipped: { title: string; reason: 'duplicate' | 'empty'; duplicate_of?: string }[];
  inferred_deps: { id: string; deps: string[]; rule: string }[];
  order: string[];
  /** Steps that were separated from a task because only a person may change their paths. */
  person: { id: string; for: string; paths: string[] }[];
  /** Tasks that a person had cancelled before: they wait in a pause until a person resumes them. */
  to_confirm: string[];
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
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
  options = {
    ...options,
    protectedPaths: options.protectedPaths ?? (await loadConfig(root)).policy.protected_paths,
  };
  if (!(await store.exists())) {
    // Validate against an empty run first: a rejected list leaves no state behind, and nothing is deleted.
    const initial = emptyState(store.now(), options.objective);
    applyTasks(structuredClone(initial), inputs, options);
    await store.createIfAbsent(initial);
  }
  return store.update(async (state) => {
    const result = applyTasks(state, inputs, { ...options, resumed: await resumedCancellations(store) });
    for (const added of result.added)
      await store.event('item.added', { id: added.id, origin: 'user', deps: added.deps });
    return result;
  });
}

/**
 * What a task asks for. The titles that Foker writes for its own corrections also hold what changes from one time to the
 * next (findings, number of the attempt, checkpoint), so that part does not count.
 */
export const requestOf = (title: string): string =>
  taskKey(
    /^(?:Performance \([a-z]+\)(?=:)|Performance thresholds(?=:)|MIG-\d{4} (?:fix C|redo M)\d+(?= ))/.exec(
      title,
    )?.[0] ?? title,
  );

/**
 * One cancellation of one request. A later cancellation has another key, and so has other work that the same
 * cancellation stopped: what waited for the unit, or the other parts of a joined one.
 */
export const stopKey = (stop: Pick<ItemStop, 'actor' | 'at' | 'task_id'>, title: string): string =>
  JSON.stringify([stop.actor, stop.at, stop.task_id ?? null, requestOf(title)]);

/**
 * Requests for which a person took a cancellation back: a person resumed the work that waited because of it. Only
 * `unpauseItem` writes that record, and it refuses agents.
 */
export async function resumedCancellations(store: StateStore): Promise<Set<string>> {
  const events = await store.readLog<{ type: string; title?: string; pause?: ItemStop | null }>(PATHS.events);
  return new Set(
    events.flatMap((e) =>
      e.type === 'item.unpaused' && e.title && e.pause?.cause === 'person_request' && e.pause.action === 'cancel'
        ? [stopKey(e.pause, e.title)]
        : [],
    ),
  );
}

/** Validates the list against `state` and appends it in memory. Throws before any change on invalid input. */
export function applyTasks(state: AutofokerState, inputs: TaskInput[], options: AddTasksOptions): AddTasksResult {
  if (options.objective && !state.objective) state.objective = sanitizeText(options.objective, 500);
  const result: AddTasksResult = { added: [], skipped: [], inferred_deps: [], order: [], person: [], to_confirm: [] };
  const keys = new Map<string, string>();
  for (const item of state.items) if (item.status !== 'cancelled') keys.set(taskKey(item.title), item.id);
  // Titles of this call that were cut to 200 characters are told apart by their whole text, and only those.
  const whole = new Map<string, string>();
  const cut = new Set<string>();
  let next = Math.max(0, ...state.items.filter((i) => /^U\d+$/.test(i.id)).map((i) => Number(i.id.slice(1)))) + 1;
  const fresh: { item: AutofokerItem; rawDeps: string[]; explicit: boolean }[] = [];
  /** Task to the step of a person that was separated from it. */
  const persons = new Map<string, string>();
  for (const item of state.items)
    if (item.split_from && item.status !== 'cancelled') persons.set(item.split_from, item.id);
  for (const input of inputs) {
    const full = sanitizeText(input.title ?? '', MAX_TASK_INPUT_BYTES);
    const title = full.slice(0, 200);
    if (!title) {
      result.skipped.push({ title: '', reason: 'empty' });
      continue;
    }
    const key = taskKey(title);
    const long = full.length > title.length;
    const dup = long && cut.has(key) ? whole.get(taskKey(full)) : keys.get(key);
    if (dup) {
      result.skipped.push({ title, reason: 'duplicate', duplicate_of: dup });
      continue;
    }
    if (next > 999) throw new FokerError('FKR-INP-001', msg('tasks.backlogFull'));
    const id = `U${String(next++).padStart(2, '0')}`;
    if (long) {
      if (!keys.has(key)) cut.add(key);
      whole.set(taskKey(full), id);
    }
    if (!keys.has(key)) keys.set(key, id);
    const guess = classifyTitle(title);
    const kind = input.kind && KINDS.has(input.kind) ? input.kind : guess.kind;
    if (input.kind && !KINDS.has(input.kind))
      throw new FokerError('FKR-INP-001', msg('tasks.invalidKind', { id, kind: input.kind }));
    const agent = input.agent ?? guess.agent;
    if (!/^foker-[a-z0-9-]+$/.test(agent))
      throw new FokerError('FKR-INP-001', msg('tasks.invalidAgent', { id, agent }));
    if (input.priority !== undefined && (input.priority < 0 || input.priority > 9))
      throw new FokerError('FKR-INP-001', msg('tasks.priorityMustBe', { id }));
    const asked = cleanList(input.scope?.length ? input.scope : options.defaultScope, 32, 'scope', SCOPE_GLOB);
    if (!asked.length) throw new FokerError('FKR-INP-001', msg('tasks.noScope', { id }));
    if (asked.every((glob) => glob.startsWith('!'))) throw new FokerError('FKR-INP-001', msg('tasks.noScope', { id }));
    const { writable, person } = splitScope(asked, options.protectedPaths ?? []);
    if (writable.length > 32) throw new FokerError('FKR-INP-001', msg('tasks.tooMany', { field: 'scope', max: 32 }));
    // A task that only asks for protected paths is the step of a person from the start.
    const scope = writable.length ? writable : person;
    const description = input.description ? sanitizeText(input.description, 2000) : '';
    const item: AutofokerItem = {
      id,
      title,
      agent,
      kind,
      tier: 'standard',
      scope,
      ...(input.scope?.length ? {} : { scope_default: true }),
      ...(input.execution ? { execution: input.execution } : {}),
      deps: [],
      spec: [],
      skills: [...new Set((input.skills ?? []).filter((s) => SKILL_NAME.test(s)))].slice(0, 8),
      tests: cleanList(input.tests, 20, 'tests'),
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
    if (!writable.length) personStep(item);
    // Asking for it again, maybe from an agent or a script, does not undo what the person decided: the last word
    // of a person about this work counts, and a cancellation that a person took back does not come back.
    const last = state.items
      .filter(
        (i) =>
          i.stop?.cause === 'person_request' &&
          ['cancelled', 'paused'].includes(i.status) &&
          ([i.title, ...titlesOf(i)].some((t) => requestOf(t) === requestOf(title)) ||
            i.id === options.corrects?.get(input.title)),
      )
      .sort((a, b) => (a.stop?.at ?? '').localeCompare(b.stop?.at ?? ''))
      .at(-1);
    const refused = last?.stop && !options.resumed?.has(stopKey(last.stop, title)) ? last : undefined;
    if (refused?.stop && writable.length) {
      Object.assign(item, {
        status: 'paused',
        paused_from: 'pending',
        blocked_reason: msg('tasks.cancelledBefore', { id: refused.id }),
        next_action: `foker autofoker unpause ${id}`,
        stop: refused.stop,
      });
      result.to_confirm.push(id);
    }
    fresh.push({ item, rawDeps: input.deps ?? [], explicit: input.deps !== undefined });
    if (!person.length) continue;
    if (!writable.length) {
      result.person.push({ id, for: id, paths: person });
      continue;
    }
    if (next > 999) throw new FokerError('FKR-INP-001', msg('tasks.backlogFull'));
    const step: AutofokerItem = structuredClone(item);
    step.id = `U${String(next++).padStart(2, '0')}`;
    step.title = msg('tasks.personTitle', { id, title }).slice(0, 200);
    step.scope = person;
    step.split_from = id;
    personStep(step);
    // It waits for the same work as the task that it was separated from.
    fresh.push({ item: step, rawDeps: input.deps ?? [], explicit: input.deps !== undefined });
    persons.set(id, step.id);
    result.person.push({ id: step.id, for: id, paths: person });
  }
  // Resolve dependencies: ids or titles of the backlog or of this list.
  const byKey = new Map<string, string>([...keys]);
  const known = new Set([...state.items.map((i) => i.id), ...fresh.map((f) => f.item.id)]);
  for (const f of fresh) {
    for (const raw of f.rawDeps) {
      const long = sanitizeText(raw, MAX_TASK_INPUT_BYTES);
      const ref = long.slice(0, 200);
      const id = known.has(ref.toUpperCase())
        ? ref.toUpperCase()
        : (whole.get(taskKey(long)) ?? byKey.get(taskKey(ref)));
      if (!id)
        throw new FokerError('FKR-INP-001', msg('tasks.unknownDependency', { id: f.item.id, ref: ref.slice(0, 80) }));
      if (id === f.item.id) throw new FokerError('FKR-INP-001', msg('tasks.selfDependency', { id: f.item.id }));
      if (!f.item.deps.includes(id)) f.item.deps.push(id);
    }
  }
  // Whoever waits for the task waits for all of it, also for what was left to a person.
  for (const f of fresh) {
    f.item.deps = [...new Set(f.item.deps.flatMap((d) => [d, ...(persons.has(d) ? [persons.get(d) as string] : [])]))];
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

/** Marks an item as work that no agent can do: it waits, with its reason and the way on, from the moment it exists. */
function personStep(item: AutofokerItem): void {
  item.status = 'blocked';
  delete item.paused_from;
  delete item.stop;
  item.blocked_reason = msg('tasks.personReason', { paths: item.scope.join(', ') }).slice(0, 500);
  item.next_action = `foker autofoker confirm ${item.id}`;
}

/** True for an item whose every path is protected: Foker never gives it to an agent. */
export const isPersonStep = (item: Pick<AutofokerItem, 'scope'>, protectedPaths: readonly string[]): boolean =>
  item.scope.length > 0 && splitScope(item.scope, protectedPaths).writable.length === 0;

/**
 * A person says that their step is done. Only an interactive terminal counts. It gives no permission to anybody and
 * proves nothing about the files: the record says who confirmed it and when.
 */
export async function confirmPersonStep(
  root: string,
  id: string,
  options: { origin: ActionOrigin; actor: string; clock?: () => number },
): Promise<{ id: string; status: AutofokerItem['status']; changed: boolean }> {
  const { protected_paths } = (await loadConfig(root)).policy;
  const store = new StateStore(root, options.clock);
  return store.update(async (state) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id }));
    if (item.task_id || !isPersonStep(item, protected_paths))
      throw new FokerError('FKR-INP-001', msg('tasks.notPersonStep', { id }));
    if (item.status === 'done') return { id, status: item.status, changed: false };
    if (options.origin.kind !== 'terminal') throw new FokerError('FKR-POL-010', msg('tasks.confirmPerson', { id }));
    if (item.status !== 'blocked')
      throw new FokerError('FKR-TSK-002', msg('tasks.confirmState', { id, status: item.status }));
    const waits = item.deps.filter((d) => state.items.find((i) => i.id === d)?.status !== 'done');
    if (waits.length) throw new FokerError('FKR-TSK-002', msg('tasks.confirmWaits', { id, deps: waits.join(', ') }));
    item.status = 'done';
    item.blocked_reason = null;
    item.next_action = null;
    await store.event('item.confirmed', { id, by: options.actor, paths: item.scope });
    await unitDone(store, state, item);
    return { id, status: item.status, changed: true };
  });
}

/** Pauses an item that no agent holds. A claimed item must be submitted or cancelled first. */
export async function pauseItem(
  root: string,
  id: string,
  options: { clock?: () => number; origin?: ActionOrigin; actor?: string } = {},
) {
  const origin = options.origin ?? { kind: 'unconfirmed' };
  const store = new StateStore(root, options.clock);
  return store.update(async (state) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id }));
    // A person who pauses what an agent or a script had paused makes the pause theirs. Nobody else takes one over.
    if (item.status === 'paused' && (origin.kind !== 'terminal' || pausedByPerson(item)))
      return { id, status: item.status, changed: false };
    const { status } = item;
    if (status !== 'pending' && status !== 'blocked' && status !== 'failed' && status !== 'paused')
      throw new FokerError(
        'FKR-TSK-002',
        msg(item.status === 'claimed' ? 'tasks.pauseClaimed' : 'tasks.pauseNothing', { id, status: item.status }),
      );
    if (status !== 'paused') item.paused_from = status;
    item.status = 'paused';
    item.next_action = `foker autofoker unpause ${id}`;
    item.stop = {
      cause: causeOf(origin),
      actor: actorOf(origin, options.actor ?? 'unknown'),
      action: 'pause',
      at: store.now(),
    };
    await store.event('item.paused', { id, cause: item.stop.cause, actor: item.stop.actor });
    return { id, status: item.status, changed: true };
  });
}

/** Cancels an item. A claimed item also cancels its open Foker task, so no agent keeps working on it. */
export async function cancelItem(
  root: string,
  id: string,
  options: { clock?: () => number; actor?: string; origin?: ActionOrigin } = {},
): Promise<{ id: string; status: AutofokerItem['status']; task_cancelled: boolean }> {
  const origin = options.origin ?? { kind: 'unconfirmed' };
  const store = new StateStore(root, options.clock);
  return store.update(async (state) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id }));
    if (item.status === 'done') throw new FokerError('FKR-TSK-002', msg('tasks.cancelDone', { id }));
    if (item.kind === 'approval') throw new FokerError('FKR-INP-001', msg('tasks.cancelApproval', { id }));
    // The performance gate is the way out of a finding nobody can fix: only a person may take it.
    const gateItem = item.id === PERFORMANCE_ITEM;
    // Cancelling frees the title, and the same work could be added and claimed again.
    if (pausedByPerson(item)) await requirePerson(id);
    if (gateItem && origin.kind !== 'terminal') throw new FokerError('FKR-TSK-002', msg('optimize.cancelPerson'));
    let taskCancelled = false;
    // A task someone already cancelled keeps that decision's origin: a later cancel never re-attributes it.
    let earlier: ItemStop | null = null;
    if (item.task_id) {
      const tasks = new TaskStore(root, {
        actor: options.actor ?? 'foker',
        ...(options.clock ? { clock: options.clock } : {}),
      });
      const task = await tasks.get(item.task_id);
      // Completed work is never discarded: it must be reconciled (done), not cancelled.
      // Except the gate: its task is completed exactly when the thresholds keep it blocked.
      if (task.state === 'COMPLETED' && !gateItem)
        throw new FokerError('FKR-TSK-002', msg('tasks.cancelCompletedTask', { id }));
      if (task.state === 'CANCELLED') earlier = await cancellationStop(tasks, item.task_id, store.now());
      else if (task.state !== 'FAILED' && task.state !== 'COMPLETED') {
        await tasks.cancel(item.task_id, originReason('cancel', origin));
        taskCancelled = true;
      }
    }
    item.status = 'cancelled';
    item.paused_from = null;
    item.next_action = null;
    item.stop = earlier ?? {
      cause: causeOf(origin),
      actor: actorOf(origin, options.actor ?? 'unknown'),
      action: 'cancel',
      at: store.now(),
      task_id: item.task_id,
    };
    if (gateItem) {
      // Nothing waits for a cancelled gate, and the fixes it queued that nobody started go with it.
      for (const other of state.items) {
        if (other.status === 'pending' && other.title.startsWith('Performance') && item.deps.includes(other.id)) {
          other.status = 'cancelled';
          other.stop = { ...item.stop, task_id: other.task_id };
        }
        other.deps = other.deps.filter((d) => d !== PERFORMANCE_ITEM);
      }
    }
    await store.event('item.cancelled', {
      id,
      task_id: item.task_id,
      task_cancelled: taskCancelled,
      cause: item.stop.cause,
      actor: item.stop.actor,
    });
    return { id, status: item.status, task_cancelled: taskCancelled };
  });
}
