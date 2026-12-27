import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { approveLegacyTrust, submitTask } from '@foker/engine';
import { applyPlan, type Mode, planProject } from '../src/index.js';

export const ANSWERS = {
  schema_version: 1,
  name: 'TareaApp',
  app_kind: 'saas',
  problem: 'Equipos pequeños pierden tareas en chats',
  goals: ['Centralizar tareas'],
  requirements: { schema_version: 1, idea: 'Gestor de tareas para equipos pequeños', product: { type: 'saas' } },
  acceptance: ['Un usuario crea una tarea en menos de 30 segundos'],
};

/** A project whose plan has every kind of item, agent and dependency of `ANSWERS`, without its repeated cases. */
export const SMALL_ANSWERS = {
  ...ANSWERS,
  requirements: {
    ...ANSWERS.requirements,
    architecture: { routes: [{ path: '/' }, { path: '/tasks', auth: true }], entities: [{ name: 'Task' }] },
  },
};

export const TARGET = { appDir: '.', cssPath: 'foker/tokens.css' };

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'ignore' });

/** Proyecto git confiado cuyo perfil default solo ejecuta el builtin static-security (rápido, sin red). */
export async function project(): Promise<{
  root: string;
  trustBaseDir: string;
  write: (p: string, t: string) => void;
}> {
  const root = mkdtempSync(join(tmpdir(), 'autofoker-'));
  const trustBaseDir = mkdtempSync(join(tmpdir(), 'autofoker-trust-'));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(
    'foker.config.yaml',
    'version: 1\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n',
  );
  write('package.json', JSON.stringify({ name: 'tarea-app', private: true }));
  write('.gitignore', '.foker/\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  return { root, trustBaseDir, write };
}

/** Commit de la persona: Foker valida contra el alcance todo lo que difiere del commit inicial de una tarea. */
export function commitAll(root: string, message = 'trabajo'): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', message, '--allow-empty');
}

export async function planned(root: string, mode: Mode = 'guided', clock?: () => number, answers: unknown = ANSWERS) {
  const plan = await planProject(root, answers, { mode, target: TARGET });
  const applied = await applyPlan(root, plan, { mode, ...(clock ? { clock } : {}) });
  commitAll(root, 'plan');
  return applied;
}

/** Ruta concreta dentro de un glob de alcance (lo que «editaría» el subagente simulado). */
export function concrete(glob: string): string {
  return glob
    .replace(/\/\*\*$/, '/auto.ts')
    .replace(/^\*\*\//, 'auto/')
    .replace(/\*\*\//g, '')
    .replace(/\*/g, 'auto');
}

/** Subagente simulado: edita un archivo del alcance y envía la tarea a los gates reales de Foker. */
export async function work(
  root: string,
  trustBaseDir: string,
  taskId: string,
  scope: string[],
  write: (p: string, t: string) => void,
) {
  const path = concrete(scope.find((s) => !/middleware\.ts$/.test(s)) ?? scope[0] ?? 'auto.ts');
  write(path, path.endsWith('.md') ? `# ${taskId}\n` : `export const done = ${JSON.stringify(taskId)};\n`);
  const out = await submitTask(root, taskId, { trustBaseDir });
  if (out.state === 'COMPLETED') commitAll(root, taskId);
  return out;
}
