/** What the journal of a session means. A pure function: the same lines give the same answer (formal/core/Observer.tla). */
import type { Line, Look } from './journal.js';

/**
 * - `agent`: a tool that names this file wrote it, and both ends of the call were seen.
 * - `uncertain`: it changed while a command was running, or an event is missing. The author is not known.
 * - `outside`: it changed and no tool that the observer knows of was running.
 * - `other_session`: a tool of another observed session names it. Only the closing of the work says it.
 */
export type Origin = 'agent' | 'uncertain' | 'outside' | 'other_session';
export type Incident = 'start_missing' | 'unreadable_line' | 'after_without_before' | 'call_without_end' | 'not_looked';
export interface Observed {
  task: string | null;
  /** How many tasks have ended: part of the token of the next one. */
  ended: number;
  /** Files that changed since the last task ended, with every origin that was seen. */
  files: Map<string, Set<Origin>>;
  incidents: Set<Incident>;
  /** The last answer about the open task was a failure, and nothing was seen to change since then. */
  stands: boolean;
  unregistered: string | null;
}

/** Milliseconds since 1970 of the last write, from what `lookAt` gives. */
const writtenAt = (look: string | null) => Number(look?.split(':')[1] ?? Number.NaN) / 1e6;

export function fold(lines: readonly (Line | null)[]): Observed {
  const out: Observed = {
    task: null,
    ended: 0,
    files: new Map(),
    incidents: new Set(),
    stands: false,
    unregistered: null,
  };
  const known = new Map<string, string | null>();
  const open = new Map<string, { tool: string; look: string | null | undefined }>();
  const done = new Set<string>();
  let started = false;
  let looked = Number.NaN;
  let background = false;
  const running = () => background || [...open.values()].some((o) => o.tool === 'command');
  const changed = (files: Look | undefined, origin: Origin) => {
    for (const [path, look] of Object.entries(files ?? {})) {
      if (known.has(path) && known.get(path) === look) continue;
      known.set(path, look);
      out.stands = false;
      out.files.set(path, (out.files.get(path) ?? new Set()).add(origin));
    }
  };
  for (const line of lines) {
    if (line === null) {
      out.incidents.add('unreadable_line');
      continue;
    }
    if (line.do !== undefined) {
      if (line.do === 'begin') out.task = line.task;
      else if (line.do === 'unregistered') out.unregistered = line.error;
      else if (line.do === 'judged') {
        if (line.task === out.task) out.stands = line.stands;
      } else if (line.do === 'end' || line.do === 'handed') {
        // The end of another task than the open one is an old line that was written twice.
        if (line.do === 'end' && line.task !== out.task) continue;
        Object.assign(out, { task: null, ended: out.ended + 1, stands: false, unregistered: null });
        out.files = new Map();
        out.incidents = new Set();
      }
      continue;
    }
    const { moment, files } = line;
    // The first look is what was there before. Without the start of the session, that is not known for sure.
    if (!started) {
      started = true;
      if (moment !== 'session' && moment !== 'prompt') out.incidents.add('start_missing');
      for (const [path, look] of Object.entries(files ?? {})) known.set(path, look);
    } else if (line.first) {
      // The memory of the last look was lost: what is not known may be older than the session.
      changed(files, 'uncertain');
    }
    if (line.tool !== 'edit' && files === undefined) {
      out.incidents.add('not_looked');
      out.stands = false;
    }
    if (line.tool !== 'edit' && files !== undefined) looked = Date.parse(line.at);
    const call = line.id ?? (line.path === undefined ? '' : `path:${line.path}`);
    if (moment === 'before') {
      // A file that was clean in the last whole look is not known. Its time says if somebody wrote it since then.
      if (line.path !== undefined && !known.has(line.path)) {
        const look = files?.[line.path] ?? null;
        if (!(writtenAt(look) > looked)) known.set(line.path, look);
      }
      changed(files, running() ? 'uncertain' : 'outside');
      if (!done.has(call))
        open.set(call, { tool: line.tool ?? 'command', look: line.path ? files?.[line.path] : undefined });
      continue;
    }
    if (moment === 'after') {
      const begun = open.get(call);
      const again = done.has(call);
      if (!begun && !again) out.incidents.add('after_without_before');
      if (line.tool === 'edit') {
        const path = line.path;
        const wrote = path !== undefined && begun?.tool === 'edit' && !line.failed && begun.look !== files?.[path];
        if (wrote && path !== undefined) {
          known.set(path, files?.[path] ?? null);
          out.stands = false;
          out.files.set(path, (out.files.get(path) ?? new Set()).add('agent'));
        } else changed(files, 'uncertain');
      } else changed(files, 'uncertain');
      if (line.background) background = true;
      open.delete(call);
      // Without an identifier the same call cannot be told from the next one.
      if (line.id) done.add(call);
      continue;
    }
    if (moment === 'stop' || moment === 'session') {
      changed(files, running() ? 'uncertain' : 'outside');
      // A turn ended, or the session was cut: what did not end by now is not going to say so.
      if (open.size) out.incidents.add('call_without_end');
      open.clear();
      continue;
    }
    changed(files, running() ? 'uncertain' : 'outside');
  }
  return out;
}

/** The weakest claim about a file is the one to tell. */
export const originOf = (origins: ReadonlySet<Origin>): Origin =>
  origins.size === 1 ? ([...origins][0] as Origin) : 'uncertain';
