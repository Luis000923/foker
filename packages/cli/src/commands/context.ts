import { createHash } from 'node:crypto';
import { applyEffect, ContextLedger, msg, planForOperation, recordFokerActivity } from '@foker/autofoker';
import { type ContextRequest, estimateTokens, FokerError, openEngine } from '@foker/core';
import { gatherContextInputs, loadConfig, TaskStore } from '@foker/engine';
import { type Command, flag } from '../types.js';

export const contextCommand: Command = {
  name: 'context',
  description: 'Construye un Context Pack',
  maxArgs: 1,
  flags: [
    flag('anchor', 'string[]', 'Ruta o símbolo (repetible)'),
    flag(
      'spec',
      'string[]',
      'Sección de REQUIREMENTS.md a inyectar (repetible o por comas): summary, routes, data, design…',
    ),
    ...['intent', 'budget', 'skill', 'task', 'format'].map((name) => flag(name, 'string', name)),
    flag('explain', 'boolean', 'Explica selección'),
    flag('session', 'string', 'Sesión: no reenvía archivos ya entregados y sin cambios'),
    flag(
      'run',
      'string',
      'Con --session: comparte entregas con otras sesiones del mismo run (solo si comparten contexto)',
    ),
  ],
  async run(ctx) {
    // --task enlaza el pack con una tarea del ledger: añade su alcance como anclas débiles (§9.5).
    const record = ctx.flags['task'] ? await new TaskStore(ctx.cwd).get(String(ctx.flags['task'])) : undefined;
    const task = ctx.args[0] ?? record?.description;
    if (!task) throw new FokerError('FKR-INP-001', 'Indica una tarea o --task <task_id>.');
    const format = ctx.flags['format'] || 'md';
    if (format !== 'md' && format !== 'json') throw new FokerError('FKR-INP-001', '--format debe ser md o json.');
    const budget = ctx.flags['budget'] ? Number(ctx.flags['budget']) : undefined;
    if (budget !== undefined && (!Number.isInteger(budget) || budget < 1000 || budget > 200000))
      throw new FokerError('FKR-INP-001', '--budget debe ser un entero entre 1000 y 200000.');
    const intent = ctx.flags['intent'] ? String(ctx.flags['intent']) : undefined;
    if (intent && !['fix', 'add', 'modify', 'refactor', 'test', 'explain'].includes(intent))
      throw new FokerError('FKR-INP-001', '--intent inválido.');
    const anchors = ctx.flags['anchor'] as string[];
    const skill = ctx.flags['skill'] ? String(ctx.flags['skill']) : (record?.skill ?? undefined);
    const specSections = (ctx.flags['spec'] as string[]).flatMap((value) =>
      value
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    );
    const inputs = await gatherContextInputs(ctx.cwd, {
      task,
      ...(skill ? { skill } : {}),
      ...(specSections.length ? { specSections } : {}),
      ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
    });
    const loaded = await loadConfig(ctx.cwd, ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {});
    // Token Budget adaptive: scale the default context budget. Never over an explicit --budget, and never when
    // anchors or a task scope exist (the engine may degrade them under a smaller budget, so they are not risked).
    const defaultBudget = loaded.config.context.default_budget_tokens;
    const sessionFlag = ctx.flags['session'] ? String(ctx.flags['session']) : undefined;
    const plan = await planForOperation(ctx.cwd, { session: sessionFlag ?? null });
    const effect = plan?.effects.find((e) => e.effect === 'context_budget');
    let effectiveBudget = budget ?? defaultBudget;
    let scaledFrom: number | null = null;
    if (plan && effect && plan.mode === 'adaptive') {
      if (budget !== undefined) effect.note = msg('adaptive.note.explicitBudget');
      else if (anchors.length > 0 || record) effect.note = msg('adaptive.note.anchors');
      else {
        const scaled = Math.max(1000, Math.floor(defaultBudget * plan.adjustments.context_multiplier));
        if (scaled < defaultBudget) {
          effectiveBudget = scaled;
          scaledFrom = defaultBudget;
        } else effect.note = msg('adaptive.note.noChange');
      }
    }
    const engine = await openEngine(ctx.cwd, { ...loaded.mapConfig, readOnly: true });
    const pack = await engine.buildContext({
      task,
      ...inputs,
      anchors: {
        files: anchors.filter((a) => !a.includes('#') && (a.includes('/') || /\.[\w]+$/.test(a))),
        symbols: anchors.filter((a) => a.includes('#') || (!a.includes('/') && !/\.[\w]+$/.test(a))),
      },
      coreFiles: loaded.config.context.core_files,
      ...(record
        ? {
            taskScope: {
              taskId: record.task_id,
              description: record.description,
              paths: record.scope.paths,
              checks: loaded.config.validation.profiles[record.profile]?.checks ?? [],
            },
          }
        : {}),
      budgetTokens: effectiveBudget,
      ...(intent ? { intent: intent as NonNullable<ContextRequest['intent']> } : {}),
      explain: Boolean(ctx.flags['explain']),
    });
    const data = JSON.parse(pack.json) as PackJson;
    let human = pack.rendered;
    if (plan && effect && scaledFrom !== null) {
      const applied = await applyEffect(
        ctx.cwd,
        plan,
        'context_budget',
        {
          before: scaledFrom,
          after: effectiveBudget,
          unit: 'tokens',
          // A lowered limit, not a saving: the pack that was actually returned is kept next to it.
          kind: 'limit',
          observed: (data as { budget?: { used?: number } }).budget?.used ?? 0,
        },
        { session_id: sessionFlag ?? null, task_id: record?.task_id ?? null, agent: 'cli' },
      );
      if (applied.applied && format === 'md')
        human += `\n${msg('adaptive.footer.context', { before: scaledFrom, after: effectiveBudget })}\n`;
    }
    const session = sessionFlag;
    const run = ctx.flags['run'] ? String(ctx.flags['run']) : undefined;
    if (run !== undefined && session === undefined) throw new FokerError('FKR-INP-001', '--run requiere --session.');
    if (session !== undefined) {
      const applied = await applySession(ctx.cwd, session, data, human, record?.task_id ?? null, run);
      human = applied.human;
      if (plan && applied.removed)
        await applyEffect(ctx.cwd, plan, 'drop_redundant_refs', applied.removed, {
          session_id: session,
          task_id: record?.task_id ?? null,
          agent: 'cli',
        });
    }
    if (plan)
      (data as PackJson & { adaptive?: unknown }).adaptive = {
        level: plan.level,
        mode: plan.mode,
        effects: plan.effects,
      };
    return {
      data,
      human,
      whole: true,
      json: format === 'json',
      warnings: pack.diagnostics.map(({ code, message }) => ({ code, message })),
      exitCode: 0,
    };
  },
};

interface PackFile {
  id: string;
  tokens: number;
  hash?: string;
  reasons: string[];
  level?: string;
  unchanged?: true;
}

interface PackJson {
  files: PackFile[];
  rendered?: string;
  session_cache?: {
    session: string;
    reused: { path: string; content_hash: string; tokens: number; at: string; source?: string; by?: string }[];
    invalidated: { path: string; previous: string; current: string }[];
    sent: number;
    tokens_saved: number;
    /** Reuse from other sessions of the same run (`--run`). */
    shared?: number;
  };
}

/** Files that carry rules, the task contract or core context are never replaced by a reference. */
const ESSENTIAL_REASONS = /^(CORE|TASK_SCOPE|SKILL_CONTEXT)$/;
/** L3 blocks and L1/L2 grouped entries have a delimiter that can be swapped for a reference (L0 never). */
const REPLACEABLE_LEVELS = new Set(['L1', 'L2', 'L3']);

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Swaps one delivered entry for `line`: a whole `<foker:file>` block (L3) or one entry of a grouped
 * `<foker:files level="L1|L2">` section (its path line plus the indented lines below it). Returns null when the
 * entry is not found, so the caller never counts a saving for something it did not remove.
 */
function replaceEntry(input: string, path: string, level: string, line: string): string | null {
  const id = escapeRegExp(path);
  // Full-text entries (L3, and L2 when it carries a body) have their own wrapper.
  const block = new RegExp(`<foker:file id="${id}"[^>]*>[\\s\\S]*?</foker:file>`);
  if (block.test(input)) return input.replace(block, () => line);
  if (level !== 'L1' && level !== 'L2') return null;
  const group = new RegExp(`(<foker:files level="${level}"[^>]*>\\n)([\\s\\S]*?)(</foker:files>)`);
  const found = group.exec(input);
  if (!found) return null;
  const entry = new RegExp(`^${id}\\n(?:  .*\\n)*`, 'm');
  const inner = found[2] ?? '';
  if (!entry.test(inner)) return null;
  const replaced = inner.replace(entry, () => `${line}\n`);
  return (
    input.slice(0, found.index) +
    (found[1] ?? '') +
    replaced +
    (found[3] ?? '') +
    input.slice(found.index + found[0].length)
  );
}

/**
 * Replaces files already delivered unchanged in this session (or run) by a reference line.
 * Only metadata (paths, hashes, token counts) is stored; the pack itself is never persisted.
 * Saved tokens are NET and only counted for blocks that were really replaced: tokens of the removed
 * block minus tokens of the reference line (same estimator, same request).
 */
async function applySession(
  cwd: string,
  session: string,
  data: PackJson,
  rendered: string,
  taskId: string | null,
  run?: string,
): Promise<{ human: string; removed: { before: number; after: number; unit: 'tokens'; kind: 'measured' } | null }> {
  const ledger = new ContextLedger(cwd);
  const items = data.files
    .filter((file): file is PackFile & { hash: string } => typeof file.hash === 'string')
    .map((file) => ({
      path: file.id,
      content_hash: file.hash,
      tokens: file.tokens,
      // The engine hash covers the rendered text, so a different level is a different hash. L0 entries are one
      // line each and are always sent.
      essential:
        file.reasons.some((reason) => ESSENTIAL_REASONS.test(reason)) || !REPLACEABLE_LEVELS.has(file.level ?? ''),
    }));
  const plan = await ledger.plan(session, items, run);
  let text = rendered;
  let body = data.rendered ?? rendered;
  const replaced: typeof plan.reuse = [];
  let before = 0;
  let after = 0;
  for (const ref of plan.reuse) {
    const hash8 = ref.content_hash.slice(0, 8);
    const line =
      ref.source === 'run'
        ? `[unchanged in run ${run}, sent by ${ref.by ?? 'another session'} at ${ref.at}: ${ref.path}@${hash8} — reuse shared copy]`
        : `[unchanged since ${ref.at}: ${ref.path}@${hash8} — reuse earlier copy]`;
    const level = data.files.find((entry) => entry.id === ref.path)?.level ?? '';
    // A reference that costs as much as the entry is no saving: keep the entry and send it.
    if (estimateTokens(line) >= ref.tokens) {
      plan.send.push({ path: ref.path, content_hash: ref.content_hash, tokens: ref.tokens });
      continue;
    }
    const swap = (input: string): string | null => replaceEntry(input, ref.path, level, line);
    const nextText = swap(text);
    if (nextText === null) {
      // Never claim a saving for something that was not removed: send it and let the ledger refresh it.
      plan.send.push({ path: ref.path, content_hash: ref.content_hash, tokens: ref.tokens });
      continue;
    }
    text = nextText;
    body = swap(body) ?? body;
    const file = data.files.find((entry) => entry.id === ref.path);
    if (file) file.unchanged = true;
    before += ref.tokens;
    after += estimateTokens(line);
    replaced.push(ref);
  }
  plan.reuse = replaced;
  plan.tokens_saved = Math.max(0, before - after);
  await ledger.commit(session, plan.send, {
    ...(run !== undefined ? { run } : {}),
    adopted: replaced.filter((ref) => ref.source === 'run'),
  });
  data.session_cache = {
    session,
    reused: plan.reuse,
    invalidated: plan.invalidated,
    sent: plan.send.length,
    tokens_saved: plan.tokens_saved,
    ...(run !== undefined ? { shared: replaced.filter((ref) => ref.source === 'run').length } : {}),
  };
  if (data.rendered !== undefined) data.rendered = body;
  text += `\n[session ${session}: ${plan.reuse.length} reused, ${plan.send.length} sent, ${plan.tokens_saved} tokens saved]\n`;
  const sentTokens = plan.send.reduce((total, item) => total + item.tokens, 0);
  const set = createHash('sha256')
    .update(
      plan.send
        .map((item) => `${item.path}@${item.content_hash}`)
        .sort()
        .join('\n'),
    )
    .digest('hex')
    .slice(0, 16);
  // One metadata-only event per delivery: set hash, tokens delivered and saved, reference count.
  await recordFokerActivity(cwd, {
    kind: 'context_retrieved',
    ref: `context-pack:${set}`,
    session_id: session,
    task_id: taskId,
    agent: 'cli',
    content_hash: set,
    tokens: sentTokens,
    tokens_saved: plan.tokens_saved,
    refs: plan.reuse.length,
  });
  const removed =
    replaced.length > 0 && after < before
      ? { before, after, unit: 'tokens' as const, kind: 'measured' as const }
      : null;
  return { human: text, removed };
}
