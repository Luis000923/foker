import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Marcador de un proyecto Foker: lo crea `foker init` y lo leen todos los comandos. */
export const PROJECT_MARKER = 'foker.config.yaml';

/**
 * Raíz del proyecto Foker que contiene `start`: el directorio más cercano, subiendo desde `start`, que tiene
 * `foker.config.yaml`. Gana el más cercano, así cada worktree y cada subproyecto anidado conserva su propio
 * estado. Sin marcador en ningún ancestro devuelve `start` sin cambios (comportamiento previo).
 */
export function findProjectRoot(start: string): string {
  const origin = resolve(start);
  let dir = origin;
  for (;;) {
    const marker = join(dir, PROJECT_MARKER);
    if (existsSync(marker) && statSync(marker).isFile()) return dir;
    const parent = dirname(dir);
    if (parent === dir) return origin;
    dir = parent;
  }
}

const AUTOFOKER_STATE = '.foker/autofoker/state.json';
/** Modes and options of `foker autofoker` that work on an existing project; anything else can create one. */
const EXISTING = ['tasks', 'tasks-file', 'optimize', 'analyze', 'audit', 'fix', 'status', 'cost'];

/**
 * Root for `foker autofoker`: the nearest run, from `start` up to the project root. Without a run, a call that
 * can create a project stays in `start`, so a new application in a subfolder is not planned over its parent.
 */
export function findAutofokerRoot(start: string, args: string[], flags: Record<string, unknown>): string {
  const project = findProjectRoot(start);
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, AUTOFOKER_STATE))) return dir;
    if (dir === project || dirname(dir) === dir) break;
  }
  return args.length || EXISTING.some((name) => flags[name]) ? project : resolve(start);
}
