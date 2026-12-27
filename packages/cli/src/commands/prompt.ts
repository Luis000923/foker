import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import {
  addTasks,
  autoCheckpoint,
  loadPromptProject,
  MAX_TASK_INPUT_BYTES,
  msg,
  optimizePrompt,
  type PromptBrief,
  protectDeep,
  redact,
  sanitizeText,
  type TaskInput,
  withSessionWriter,
} from '@foker/autofoker';
import { FokerError } from '@foker/engine';
import { assertOpenedPathIsRegular, readHandleBounded } from '../fs-bounded.js';
import { type Command, type Context, flag, type Message } from '../types.js';
import { userFile } from '../user-file.js';
import { defaultScope } from './autofoker.js';
import { toConfirm } from './to-confirm.js';
import { applyUiLanguage } from './ui-language.js';

/** `foker prompt`: a plain request in, a compact brief out (issue #21, ADR-058). Read-only without --tasks. */

function decodeUtf8(data: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

async function readRequest(path: string, shown: string): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const unreadable = (detail: string) =>
    new FokerError('FKR-INP-001', msg('prompt.unreadable', { path: shown, detail }));
  const handle = await open(path, flags).catch((error: NodeJS.ErrnoException) => {
    throw unreadable(error.code ?? 'open');
  });
  try {
    if (!(await handle.stat()).isFile() || !(await assertOpenedPathIsRegular(handle, path)))
      throw unreadable('not a regular file');
    const data = await readHandleBounded(handle, MAX_TASK_INPUT_BYTES);
    if (!data) throw new FokerError('FKR-INP-001', msg('prompt.tooLarge', { max: MAX_TASK_INPUT_BYTES }));
    // Text only: a binary file is refused rather than read as noise.
    const text = data.includes(0) ? null : decodeUtf8(data);
    if (text === null) throw unreadable('binary content');
    return text;
  } finally {
    await handle.close();
  }
}

async function requestText(ctx: Context): Promise<string> {
  const [argument] = ctx.args;
  const file = String(ctx.flags['file'] || '');
  if ((argument === undefined) === !file) throw new FokerError('FKR-INP-001', msg('prompt.oneSource'));
  if (file) return readRequest(await userFile(ctx, file), file);
  if (argument !== '-') return argument as string;
  if (!ctx.stdin) throw new FokerError('FKR-INP-001', msg('prompt.oneSource'));
  return ctx.stdin();
}

export function parseAnswers(values: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const value of values) {
    const match = /^([a-z]+(?:-\d{1,3})?)=([\s\S]*\S[\s\S]*)$/.exec(value);
    if (!match)
      throw new FokerError('FKR-INP-001', msg('prompt.badAnswer', { value: sanitizeText(value.slice(0, 80), 80) }));
    out[match[1] as string] = (match[2] as string).trim();
  }
  return out;
}

/** A backlog list holds 20 entries of 300 characters: the rest is joined into the last one, not lost silently. */
function capped(list: string[]): string[] {
  return list.length <= 20 ? list : [...list.slice(0, 19), list.slice(19).join('; ').slice(0, 280)];
}

/** Backlog inputs of a ready brief. Dependencies travel as titles, which `addTasks` resolves to ids. */
export function taskInputs(brief: PromptBrief): TaskInput[] {
  const titles = new Map(brief.tasks.map((t) => [t.id, t.title]));
  return brief.tasks.map((task) => {
    const of = (requested: boolean) =>
      task.criteria.filter((c) => (c.source === 'requested') === requested).map((c) => c.text);
    // The first requested criterion only restates the title.
    const acceptance = of(true).slice(1);
    return {
      title: task.title,
      ...(task.kind === 'product' ? {} : { kind: task.kind }),
      agent: task.agent,
      priority: task.priority,
      ...(task.deps.length ? { deps: task.deps.map((id) => titles.get(id) as string) } : {}),
      skills: task.skills.map((s) => s.name),
      tests: capped(of(false)),
      ...(acceptance.length ? { acceptance: capped(acceptance) } : {}),
    };
  });
}

export const promptCommand: Command = {
  name: 'prompt',
  description: 'Convierte una petición en lenguaje natural en un encargo compacto para el agente, sin modelo',
  maxArgs: 1,
  flags: [
    flag('file', 'string', 'Lee la petición de un archivo (o usa - como texto para leer stdin)'),
    flag('answer', 'string[]', 'Responde una pregunta: id=valor (repetible)'),
    flag('tasks', 'boolean', 'Añade las tareas al backlog de Autofoker; exige que el encargo esté listo'),
    flag('session', 'string', '--tasks: tu id de sesión de Autofoker (o FOKER_SESSION)'),
  ],
  async run(ctx) {
    const root = resolve(ctx.cwd);
    const language = await applyUiLanguage(root);
    try {
      const text = await requestText(ctx);
      const project = await loadPromptProject(root);
      const brief = optimizePrompt({
        ...project,
        text,
        language,
        answers: parseAnswers((ctx.flags['answer'] as string[] | undefined) ?? []),
      });
      const warnings: Message[] = brief.warnings.map((message) => ({ code: 'FKR-INP-001', message }));
      if (!ctx.flags['tasks'])
        return protectDeep({ data: brief, warnings, exitCode: 0, human: brief.brief, whole: brief.ready });
      if (!brief.ready) {
        const ids = brief.questions.filter((q) => !q.default).map((q) => q.id);
        return protectDeep({
          data: brief,
          warnings: [...warnings, { code: 'FKR-INP-001', message: msg('prompt.notReady', { ids: ids.join('=, ') }) }],
          exitCode: 6,
          human: brief.brief,
        });
      }
      // A new product has requirements to agree before it has tasks.
      if (brief.tasks.some((t) => t.kind === 'product'))
        return protectDeep({
          data: brief,
          warnings: [...warnings, { code: 'FKR-INP-001', message: msg('prompt.product') }],
          exitCode: 6,
          human: brief.brief,
        });
      const inputs = taskInputs(brief);
      if (ctx.flags['dry-run'])
        return protectDeep({ data: { ...brief, backlog: inputs }, warnings, exitCode: 0, human: brief.brief });
      const session = String(ctx.flags['session'] || '') || process.env['FOKER_SESSION'] || null;
      const added = await withSessionWriter(root, { sessionId: session, host: null }, async () => {
        const result = await addTasks(root, inputs, {
          defaultScope: defaultScope(ctx, project.recognition),
        });
        const checkpoint = await autoCheckpoint(root, 'tasks.added', {
          host: null,
          actor: `cli:${userInfo().username}`,
        });
        if (checkpoint.error)
          warnings.push({ code: 'FKR-INP-001', message: msg('cli.checkpointFailed', { error: checkpoint.error }) });
        return result;
      });
      warnings.push(...toConfirm(added.to_confirm));
      const ids = added.added.map((a) => a.id).join(', ') || '—';
      return protectDeep({
        data: { ...brief, backlog: added },
        warnings,
        exitCode: 0,
        human: `${brief.brief}\n${msg('prompt.added', { ids })}\n`,
      });
    } catch (error) {
      if (error instanceof FokerError) throw new FokerError(error.code, redact(error.message));
      throw error;
    }
  },
};
