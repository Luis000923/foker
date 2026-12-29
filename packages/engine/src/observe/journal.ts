/**
 * Experimental observer (ADR-081): what a hook does in most calls. Only node built-ins, so that it starts fast.
 *
 * A hook says that something happened. The disk says what changed. Each call appends one line to the journal of its
 * session, and everything else is worked out from the journal (`fold`), so there is no state that a killed process can
 * leave half written, and two hooks at once need no lock.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Moment = 'session' | 'prompt' | 'before' | 'after' | 'stop';
/** What an adapter tells, whatever the host is. */
export interface Happening {
  moment: Moment;
  session: string;
  /** Identifier of the tool call, when the host gives one. */
  id?: string;
  /** `edit` writes one file that it names. `command` can write anything. */
  tool?: 'edit' | 'command';
  /** Relative to the project. Only for `edit`. */
  path?: string;
  failed?: boolean;
  /** The command goes on after the call ends. */
  background?: boolean;
  /** The session starts or comes back, and it is not a compaction of a live one. */
  fresh?: boolean;
}
/** What a file looks like without reading it. `null`: it is not there. */
export type Look = Record<string, string | null>;
export type Control =
  | { do: 'begin'; task: string }
  | { do: 'unregistered'; error: string }
  | { do: 'judged'; task: string; state: string; stands: boolean; version: number }
  | { do: 'end'; task: string | null; state: string }
  | { do: 'adopt'; id: string; from: string; task: string | null; files: Record<string, string[]>; incidents: string[] }
  | { do: 'handed'; to: string };
export type Told = Omit<Happening, 'session'> & { files?: Look; first?: boolean; clean?: boolean; do?: undefined };
export type Line = { at: string } & (Told | Control);

export const sessionKey = (session: string) => createHash('sha256').update(session).digest('hex').slice(0, 32);
export const observeDir = (root: string) => join(root, '.foker/observe');
export const sessionDir = (root: string, key: string) => join(observeDir(root), key);
const journalOf = (root: string, key: string) => join(sessionDir(root, key), 'journal.jsonl');

/** It starts with a line break: a line that a killed process left without an end spoils itself only. */
export function append(root: string, key: string, line: Control | Told, at = new Date()): void {
  mkdirSync(sessionDir(root, key), { recursive: true });
  appendFileSync(journalOf(root, key), `\n${JSON.stringify({ at: at.toISOString(), ...line })}\n`);
}

/** `null` in the place of a line that cannot be read. */
export function readJournal(root: string, key: string): (Line | null)[] {
  let text: string;
  try {
    text = readFileSync(journalOf(root, key), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line): (Line | null)[] => {
    if (!line) return [];
    try {
      const value = JSON.parse(line) as Line | null;
      return [typeof value === 'object' && value && typeof value.at === 'string' ? value : null];
    } catch {
      return [null];
    }
  });
}

/** Size, times and mode. The time of the change of the entry is there because `cp -p` and `mv` keep the other one. The engine compares contents later; here it is enough to know that something wrote. */
export function lookAt(root: string, path: string): string | null {
  try {
    const s = lstatSync(join(root, path), { bigint: true });
    return s.isDirectory() ? 'folder' : `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${s.mode.toString(8)}`;
  } catch {
    return null;
  }
}

const GIT = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
function git(root: string, args: string[]): string | null {
  const run = spawnSync('git', [...GIT, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
  });
  return run.status === 0 ? run.stdout : null;
}

interface Seen {
  prefix: string;
  files: Look;
}
const seenPath = (root: string, key: string) => join(sessionDir(root, key), 'seen.json');
/** Only saves work: an entry that is missing or old makes a line longer, and `fold` ignores what it already knows. */
function readSeen(root: string, key: string): Seen | null {
  try {
    const seen = JSON.parse(readFileSync(seenPath(root, key), 'utf8')) as Seen;
    return typeof seen.prefix === 'string' && seen.files && typeof seen.files === 'object' ? seen : null;
  } catch {
    return null;
  }
}
function writeSeen(root: string, key: string, seen: Seen): void {
  const temporary = `${seenPath(root, key)}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(seen));
  try {
    renameSync(temporary, seenPath(root, key));
  } catch {
    // Windows, while another hook reads it. The next look is longer, not wrong.
  }
}

/** Everything that Git lists as changed, and what was seen before: only what is not as in the last look. */
function wholeLook(root: string, key: string): { files: Look; first: boolean } | null {
  const before = readSeen(root, key);
  const prefix = before?.prefix ?? git(root, ['rev-parse', '--show-prefix'])?.trim();
  if (prefix === undefined) return null;
  const listed = git(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames', '--', '.']);
  if (listed === null) return null;
  const now: Look = {};
  for (const path of listed.split('\0').flatMap((e) => (e ? [e.slice(3)] : []))) {
    const own = path.startsWith(prefix) ? path.slice(prefix.length).replace(/\/$/, '') : '';
    if (own && !own.startsWith('.foker/')) now[own] = lookAt(root, own);
  }
  for (const path of Object.keys(before?.files ?? {})) if (!(path in now)) now[path] = lookAt(root, path);
  writeSeen(root, key, { prefix, files: now });
  const files = Object.fromEntries(Object.entries(now).filter(([path, look]) => before?.files[path] !== look));
  return { files, first: before === null };
}

/** The file that says that this session has a task, or that it tried. While it is there, a tool needs no engine. */
export const openPath = (root: string, key: string) => join(sessionDir(root, key), 'open.json');
export const hasOpen = (root: string, key: string) => existsSync(openPath(root, key));
/** The file that says which session went on with the work of this one. */
export const adoptedPath = (root: string, key: string) => join(sessionDir(root, key), 'adopted');

/** Whether the file is as the task found it: nothing pending, and no commit since `begin` changed it. */
function asAtBegin(root: string, key: string, path: string): boolean {
  const at = ['--literal-pathspecs'];
  const status = ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames', '--', path];
  if (git(root, [...at, ...status]) !== '') return false;
  try {
    const { head } = JSON.parse(readFileSync(openPath(root, key), 'utf8')) as { head?: string | null };
    return !head || git(root, [...at, 'diff', '--name-only', '--no-ext-diff', '--no-renames', head, '--', path]) === '';
  } catch {
    return false;
  }
}

/** Writes down that something happened, with what the disk says at that moment. */
export function note(root: string, event: Happening): string {
  // Before the look: what is written while it runs is newer than the line, and `fold` counts it.
  const at = new Date();
  const key = sessionKey(event.session);
  mkdirSync(sessionDir(root, key), { recursive: true });
  const { session: _session, ...rest } = event;
  // An edit names its file: nothing else is looked at. What others write is found in the next whole look.
  if (event.tool === 'edit') {
    const { path } = event;
    // Before it, Git says if the file is as it was committed: a person can have written or deleted it since the last look.
    const clean = path && event.moment === 'before' ? { clean: asAtBegin(root, key, path) } : {};
    append(root, key, { ...rest, ...(path ? { files: { [path]: lookAt(root, path) }, ...clean } : {}) }, at);
    return key;
  }
  const look = wholeLook(root, key);
  append(root, key, { ...rest, ...(look ? { files: look.files, first: look.first } : {}) }, at);
  return key;
}
