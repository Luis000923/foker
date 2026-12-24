import {
  type Component,
  findMigration,
  type LegacyBrief,
  legacyBrief,
  listCheckpoints,
  migrationStatus,
  readIntent,
  restoreCheckpoint,
  StateStore,
  startMigration,
  VERIFIED_ROUTES,
} from '@foker/autofoker';
import { FokerError } from '@foker/core';
import { gitDirtyFiles } from '@foker/engine';
import type { Context, Result } from '../types.js';
import { legacyCommand, migrateCommand, planCommand } from './migrate.js';
import { applyUiLanguage } from './ui-language.js';

/**
 * A request in the words of somebody who does not know Foker. It chooses the work, does the part that cannot harm
 * anything and says in one line what it understood. It asks only what nobody but the person can answer.
 */

const FOKER_FILES =
  /^(\.gitignore|foker\.config\.yaml|AGENTS\.md|CLAUDE\.md|opencode\.json|\.mcp\.json)$|^(\.foker|\.claude|\.codex|\.agents|\.opencode|foker)\//;

const with_ = (understood: string, result: Result, extra: Record<string, unknown> = {}): Result => ({
  ...result,
  data: { understood, ...extra, ...(result.data as Record<string, unknown>) },
  human: `${understood}\n${result.human}`,
});

/** Files that make one layer, for the scope of the tasks. Pages that mix code and markup belong to the front end too. */
export function layerScope(components: readonly Component[], layer: 'frontend' | 'backend' | 'database'): string[] {
  const kinds: Record<typeof layer, readonly Component['kind'][]> = {
    frontend: ['client', 'assets', 'form'],
    backend: ['endpoint', 'module', 'auth', 'scheduled', 'email', 'upload', 'payment'],
    database: ['table'],
  };
  const files = new Set<string>();
  for (const c of components)
    if (kinds[layer].includes(c.kind))
      for (const s of c.sources)
        files.add(c.kind === 'assets' ? (s === '.' ? '*' : `${s}/**`) : s.replace(/:\d+$/, ''));
  if (layer === 'frontend')
    for (const c of components)
      for (const s of c.sources) {
        const file = s.replace(/:\d+$/, '');
        if (c.kind === 'page' || /(^|\/)(partials?|templates?|views?|layouts?|components?)\//i.test(file))
          files.add(file);
      }
  const list = [...files].sort();
  if (list.length <= 40) return list;
  return [...new Set(list.map((f) => (f.includes('/') ? `${f.slice(0, f.lastIndexOf('/'))}/**` : f)))].slice(0, 40);
}

export async function naturalCommand(
  ctx: Context,
  sentence: string,
  run: (flags: Context['flags']) => Promise<Result>,
): Promise<Result> {
  const es = (await applyUiLanguage(ctx.cwd)) === 'es';
  const intent = readIntent(sentence);
  const existing = await findMigration(ctx.cwd).catch(() => undefined);
  const migrate = (flags: Context['flags']) => Promise.resolve(migrateCommand.run({ ...ctx, args: [], flags }));

  if (intent.kind === 'migrate') {
    const planned = await planCommand({ ...ctx, flags: {} }, sentence);
    const { id, plan } = planned.data as {
      id: string;
      plan: { issues: { severity: string }[]; mapping: { strategy: string; component: string }[] };
    };
    const decisions = plan.mapping.filter((r) => r.strategy === 'human_decision').map((r) => r.component);
    const dirty = (await gitDirtyFiles(ctx.cwd).catch(() => [])).filter((p) => !FOKER_FILES.test(p));
    const understood = es
      ? 'Entendido: migrar a otra tecnología en una carpeta aparte. Tu proyecto no se modifica.'
      : 'Understood: migrate to another technology in a separate folder. Your project is not modified.';
    const stop = plan.issues.some((i) => i.severity === 'blocker')
      ? 'blockers'
      : ctx.flags['plan']
        ? 'plan_only'
        : dirty.length
          ? 'uncommitted'
          : null;
    if (stop) {
      const why = {
        blockers: es
          ? 'Hay algo que impide empezar: está marcado con ✗.'
          : 'Something prevents the start: it is marked with ✗.',
        plan_only: es ? 'Solo el plan, como pediste.' : 'Only the plan, as you asked.',
        uncommitted: es
          ? `Hay cambios sin guardar en Git que no entrarían en la migración (${dirty.slice(0, 5).join(', ')}). Guárdalos y repite: foker migrate --start`
          : `There are uncommitted changes that the migration would not include (${dirty.slice(0, 5).join(', ')}). Commit them and run: foker migrate --start`,
      }[stop];
      return {
        ...with_(understood, planned, { intent: intent.kind, stopped: stop }),
        human: `${understood}\n${planned.human}${why}\n`,
        exitCode: stop === 'plan_only' ? 0 : 6,
      };
    }
    const started = await migrate({ start: true, id });
    const ask = decisions.length
      ? `${es ? 'Necesito que decidas' : 'You need to decide'} ${decisions.join(', ')}: foker migrate --decide ${decisions[0]}=adaptable --reason "…"\n`
      : '';
    return {
      ...with_(understood, started, { intent: intent.kind, plan: planned.data, decisions_needed: decisions }),
      human: `${understood}\n${planned.human}${started.human}${ask}`,
    };
  }

  if (intent.kind === 'migrate_unnamed') {
    const brief = await legacyBrief(ctx.cwd, '', ctx.env);
    const present = new Set([...brief.profile.languages, ...brief.profile.technologies].map((t) => t.id));
    const proven = [...new Set(VERIFIED_ROUTES.filter((r) => present.has(r.from) && r.to !== r.from).map((r) => r.to))];
    const question = es ? '¿A qué tecnología quieres pasarlo?' : 'Which technology do you want to move it to?';
    return {
      data: { intent: intent.kind, questions: [question], proven_destinations: proven },
      warnings: [],
      exitCode: 6,
      human: `${question} ${es ? 'Foker no la elige por ti.' : 'Foker does not choose it for you.'}${
        proven.length
          ? ` ${es ? 'Con prueba de Foker desde lo que tienes' : 'Proven by Foker from what you have'}: ${proven.join(', ')}.`
          : ''
      }\n`,
    };
  }

  if (intent.kind === 'continue') {
    if (!existing) {
      if (await new StateStore(ctx.cwd).exists())
        return with_(
          es ? 'Entendido: continuar el trabajo pendiente.' : 'Understood: continue the pending work.',
          await run({ resume: true }),
          { intent: intent.kind },
        );
      throw new FokerError(
        'FKR-INP-001',
        es
          ? 'Aquí no hay ninguna migración ni trabajo empezado. Abre la carpeta del proyecto original o la de trabajo.'
          : 'There is no migration or work in progress here. Open the folder of the original project or its workspace.',
      );
    }
    const id = existing.migration.id;
    const before = await migrationStatus(ctx.cwd, id);
    const done: string[] = [];
    // Both only finish what the person had already ordered, and neither writes in the original.
    if (before.next === 'restart') {
      await startMigration(before.migration.source.root, id);
      done.push(es ? 'He terminado de crear la carpeta de trabajo.' : 'The workspace is now complete.');
    } else if (before.next === 'restore') {
      const target = (await listCheckpoints(before.home, id)).pending;
      if (target) {
        const r = await restoreCheckpoint(ctx.cwd, id, target);
        done.push(
          r.complete
            ? es
              ? `He terminado de volver a ${target} y he comprobado su contenido.`
              : `The restore to ${target} is finished and its content was checked.`
            : es
              ? `${target} no se ha podido restaurar del todo: ${r.conflicts.slice(0, 5).join(', ')}`
              : `${target} was not completely restored: ${r.conflicts.slice(0, 5).join(', ')}`,
        );
      }
    }
    const status = await migrate({ status: true, id });
    return with_(
      [es ? 'Entendido: continuar la migración.' : 'Understood: continue the migration.', ...done].join(' '),
      status,
      { intent: intent.kind },
    );
  }

  if (intent.kind === 'verify') {
    const understood = es ? 'Entendido: comprobar que no se perdió nada.' : 'Understood: check that nothing was lost.';
    if (!existing || existing.lost || existing.migration.stage !== 'started')
      return {
        data: { intent: intent.kind, comparable: false },
        warnings: [],
        exitCode: 6,
        human: `${understood} ${
          es
            ? 'No hay una migración iniciada con la que comparar, así que no puedo afirmarlo. Para registrar lo que hace hoy antes de cambiarlo: foker autofoker --legacy "lo que vas a cambiar"'
            : 'There is no started migration to compare with, so I cannot say so. To record what it does today before a change: foker autofoker --legacy "what you will change"'
        }\n`,
      };
    const id = existing.migration.id;
    const trace = await migrate({ trace: true, id });
    const status = await migrationStatus(ctx.cwd, id);
    const v = status.migration.verification;
    const proven =
      v !== null &&
      !status.verification_stale &&
      v.overall === 'VERIFIED' &&
      trace.exitCode === 0 &&
      status.rules_untested === 0;
    const verdict = proven
      ? es
        ? 'Todo lo que Foker conoce tiene destino y su prueba coincide con el original.'
        : 'Everything that Foker knows has a target, and its proof matches the original.'
      : es
        ? `Todavía no está demostrado: ${!v ? 'falta ejecutar la comparación' : status.verification_stale ? 'el código cambió después de la última comparación' : `el resultado es ${v.overall} y ${status.rules_untested} reglas no tienen prueba`}.`
        : `It is not proven yet: ${!v ? 'the comparison was not run' : status.verification_stale ? 'the code changed after the last comparison' : `the result is ${v.overall} and ${status.rules_untested} rules have no proof`}.`;
    const next = proven
      ? ''
      : `${es ? 'Siguiente: arranca las dos aplicaciones en tu equipo y ejecuta' : 'Next: start both applications on your computer and run'} foker migrate --verify --source-url http://127.0.0.1:<${es ? 'puerto' : 'port'}> --target-url http://127.0.0.1:<${es ? 'puerto' : 'port'}>\n`;
    return {
      ...trace,
      data: { intent: intent.kind, comparable: true, proven, ...(trace.data as object) },
      exitCode: proven ? 0 : 6,
      human: `${understood} ${verdict}\n${trace.human}${next}`,
    };
  }

  if (intent.kind === 'maintain') {
    let scope: string[] | undefined;
    if (intent.layer) {
      const brief: LegacyBrief = await legacyBrief(ctx.cwd, '', ctx.env);
      scope = layerScope(brief.components, intent.layer);
      if (!scope.length)
        throw new FokerError(
          'FKR-INP-001',
          es
            ? `No encuentro archivos de ${intent.layer} en este proyecto`
            : `No ${intent.layer} files were found in this project`,
        );
    }
    const understood = es
      ? `Entendido: trabajar sobre lo que hay, sin cambiar de tecnología${intent.layer ? `, solo en ${intent.layer} (${scope?.length} rutas)` : ''}. Primero se registra lo que hace hoy.`
      : `Understood: work on what is there, with the same technology${intent.layer ? `, only in the ${intent.layer} (${scope?.length} paths)` : ''}. What it does today is recorded first.`;
    return with_(understood, await legacyCommand(ctx, sentence, scope), {
      intent: intent.kind,
      layer: intent.layer,
      ...(scope ? { scope } : {}),
    });
  }

  const result = await run({ tasks: sentence });
  return with_(es ? 'Entendido como una tarea del proyecto.' : 'Understood as a task of the project.', result, {
    intent: intent.kind,
  });
}
