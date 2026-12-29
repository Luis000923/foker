#!/usr/bin/env node
/**
 * Experimental observer (ADR-081): the hooks of Claude Code (code.claude.com/docs/en/hooks), in the terms of the engine.
 *   node claude-code.js session|prompt|before|after|stop      the JSON of the hook on stdin
 *
 * It never answers about a permission and always ends with 0: when it fails, the host goes on with its own controls and
 * the work is not registered. Most calls load node built-ins only; the engine is loaded to open and to close a task.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import module from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Happening, hasOpen, type Moment, note, observeDir, sessionKey } from '@foker/engine/observe';

interface HookInput {
  session_id?: string;
  cwd?: string;
  source?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: { file_path?: string; notebook_path?: string; run_in_background?: boolean };
  hook_event_name?: string;
  /** The model is still working because a Stop hook asked for it. */
  stop_hook_active?: boolean;
}
const EDITS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const MOMENTS = new Set<string>(['session', 'prompt', 'before', 'after', 'stop']);

/** The same folder has several names (a link, a short name of Windows): the file may not be there yet. */
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}
export function projectPath(root: string, cwd: string, path: string): string | undefined {
  const inside = relative(real(root), real(resolve(cwd, path)));
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return undefined;
  return process.platform === 'win32' ? inside.replaceAll('\\', '/') : inside;
}

export function happening(moment: Moment, input: HookInput, root: string): Happening | null {
  if (typeof input.session_id !== 'string' || !input.session_id) return null;
  const event: Happening = { moment, session: input.session_id };
  // A compaction starts the context again, not the session.
  if (moment === 'session') event.fresh = input.source !== 'compact' && input.source !== 'clear';
  if (moment !== 'before' && moment !== 'after') return event;
  if (input.tool_use_id) event.id = input.tool_use_id;
  const named = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  const path = typeof named === 'string' ? projectPath(root, input.cwd ?? root, named) : undefined;
  event.tool = EDITS.has(input.tool_name ?? '') && path ? 'edit' : 'command';
  if (event.tool === 'edit' && path) event.path = path;
  if (input.hook_event_name === 'PostToolUseFailure') event.failed = true;
  if (moment === 'after' && input.tool_input?.run_in_background === true) event.background = true;
  return event;
}

export function findRoot(input: HookInput, env: NodeJS.ProcessEnv): string | null {
  const given = env['CLAUDE_PROJECT_DIR'];
  for (let dir = resolve(given || input.cwd || process.cwd()); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'foker.config.yaml'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

async function run(moment: Moment): Promise<string> {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}') as HookInput;
  const root = findRoot(input, process.env);
  const event = root && happening(moment, input, root);
  if (!root || !event) return '';
  try {
    const key = sessionKey(event.session);
    const engine = async () => {
      module.enableCompileCache?.();
      return import('@foker/engine/observe/work');
    };
    // The task goes first: its baseline is what was there before the tool.
    if (moment === 'before' && !hasOpen(root, key)) await (await engine()).openWork(root, key);
    note(root, event);
    if (moment === 'session' && event.fresh) {
      const { model } = await (await engine()).recoverWork(root, key);
      return model
        ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: model } })
        : '';
    }
    if (moment === 'stop') {
      const { model, person } = await (await engine()).closeWork(root, key);
      // Once for each turn. A check that writes files would look like new work each time, and the turn would never end.
      if (model && input.stop_hook_active) return JSON.stringify({ systemMessage: `Foker: ${model}` });
      if (model) return JSON.stringify({ decision: 'block', reason: model });
      if (person) return JSON.stringify({ systemMessage: person });
    }
  } catch (error) {
    // Kept for the person. The host and the model hear nothing: it is not about their work.
    mkdirSync(observeDir(root), { recursive: true });
    const message = String((error as Error).message ?? error).slice(0, 500);
    appendFileSync(
      join(observeDir(root), 'errors.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), moment, message })}\n`,
    );
  }
  return '';
}

if (process.argv[1] && import.meta.url === pathToFileURL(real(process.argv[1])).href) {
  const moment = process.argv[2] ?? '';
  try {
    if (MOMENTS.has(moment)) process.stdout.write(await run(moment as Moment));
  } catch {
    // An input that is not JSON.
  }
}
