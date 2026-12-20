import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { openEngine } from '@foker/engine';
import type { ProjectMap } from '@foker/schemas';
import { msg } from './messages.js';

export interface ScopeProposal {
  title: string;
  scope: string[];
  basis: 'explicit' | 'module-match' | 'default';
  modules: string[];
  parallel_safe: boolean;
  reason: string;
}

const normalize = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const forms = (s: string) => {
  const word = normalize(s);
  return new Set([word, word.endsWith('es') ? word.slice(0, -2) : word, word.endsWith('s') ? word.slice(0, -1) : word]);
};
const covered = (module: string, authorized: string[]) =>
  authorized.some((glob) => {
    if (!glob.endsWith('/**')) return false;
    const prefix = glob.slice(0, -3);
    return !/[*?[\]{}!]/.test(prefix) && (module === prefix || module.startsWith(`${prefix}/`));
  });
const shared = (file: string, module: string) =>
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb|Cargo\.lock|poetry\.lock)$/.test(file) ||
  /(^|\/)schemas\//.test(file) ||
  /(^|\/)\.github\//.test(file) ||
  /(^|\/)[^/]*\.config\.[^/]+$/.test(file) ||
  /\.d\.ts$/.test(file) ||
  file === `${module}/index.ts` ||
  /^(package\.json|tsconfig[^/]*\.json)$/.test(file);

export async function proposeScopes(
  root: string,
  tasks: { title: string; scope?: string[] }[],
  options: {
    authorized: string[];
    /** Scopes of open backlog items (not done or cancelled): new work must also be independent of them. */
    occupied?: string[];
  },
): Promise<ScopeProposal[]> {
  // Open work outside a literal `dir/**` scope cannot be placed in the graph: no narrowed scope is proven safe.
  const occupied = (options.occupied ?? []).map((glob) => {
    const prefix = glob.endsWith('/**') ? glob.slice(0, -3) : '';
    return prefix && !/[*?[\]{}!]/.test(prefix) ? prefix : null;
  });
  const occupiedUnknown = occupied.some((m) => m === null);
  let map: ProjectMap | undefined;
  try {
    await readFile(join(root, '.foker/project-map.json'));
    const engine = await openEngine(root, { readOnly: true });
    if (engine.status().contentHash) map = JSON.parse(await engine.exportMapJson()) as ProjectMap;
  } catch {
    /* Missing or unreadable maps cannot establish independence. */
  }
  let modules: string[] = [];
  if (map) {
    modules = [...map.project.packages.map((p) => p.path), ...map.files.map((f) => posix.dirname(f.id))].filter(
      (p) => p !== '.',
    );
  } else {
    for (const glob of options.authorized) {
      if (!glob.endsWith('/**')) continue;
      const parent = glob.slice(0, -3);
      if (!parent || /[*?[\]{}!]|(^|\/)\.\.(\/|$)/.test(parent)) continue;
      modules.push(parent);
      try {
        for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
          if (entry.isDirectory() && !['node_modules', 'dist', '.git', '.foker'].includes(entry.name))
            modules.push(`${parent}/${entry.name}`);
        }
      } catch {
        /* Missing authorized directory. */
      }
    }
  }
  modules = [...new Set(modules)].sort();
  const matches = tasks.map((task) => {
    const tokens = normalize(task.title)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((s) => s.length >= 3);
    return modules.filter(
      (module) =>
        covered(module, options.authorized) &&
        tokens.some((token) => [...forms(token)].some((f) => forms(posix.basename(module)).has(f))),
    );
  });
  const sharedModules = new Set<string>();
  async function scan(directory: string, module: string): Promise<void> {
    try {
      for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory() && !['node_modules', 'dist', '.git', '.foker'].includes(entry.name))
          await scan(path, module);
        else if (entry.isFile() && shared(path, module)) sharedModules.add(module);
        else if (entry.isSymbolicLink()) sharedModules.add(module);
      }
    } catch {
      sharedModules.add(module);
    }
  }
  await Promise.all([...new Set(matches.flat())].map((module) => scan(module, module)));
  return tasks.map((task, i) => {
    const found = matches[i] ?? [];
    if (task.scope !== undefined)
      return {
        title: task.title,
        scope: [...task.scope],
        basis: 'explicit',
        modules: found,
        parallel_safe: false,
        reason: msg('scope.explicit'),
      };
    const module = found[0];
    let safe = Boolean(map && found.length === 1 && module);
    if (safe && map && module) {
      if (
        sharedModules.has(module) ||
        map.files.some((file) => file.id.startsWith(`${module}/`) && shared(file.id, module))
      )
        safe = false;
      if (matches.some((match, j) => j !== i && match.length !== 1)) safe = false;
      const belongs = (id: string, path: string) =>
        id === path || id.startsWith(`${path}/`) || map?.project.packages.some((p) => p.path === path && p.id === id);
      if (occupiedUnknown) safe = false;
      for (const other of [...matches.flat(), ...occupied.filter((m): m is string => m !== null)]) {
        if (other === module) {
          if (matches.filter((m) => m.includes(module)).length > 1 || occupied.includes(module)) safe = false;
          continue;
        }
        // Open work on a parent or child directory overlaps this module.
        if (module.startsWith(`${other}/`) || other.startsWith(`${module}/`)) safe = false;
        if (
          map.edges.some(
            (edge) =>
              (belongs(edge.from, module) && belongs(edge.to, other)) ||
              (belongs(edge.to, module) && belongs(edge.from, other)),
          )
        )
          safe = false;
      }
      if (tasks.some((other) => other.scope !== undefined)) safe = false;
      if (map.diagnostics.length) safe = false;
    }
    return safe && module
      ? {
          title: task.title,
          scope: [`${module}/**`],
          basis: 'module-match',
          modules: found,
          parallel_safe: true,
          reason: msg('scope.independent'),
        }
      : {
          title: task.title,
          scope: [...options.authorized],
          basis: 'default',
          modules: found,
          parallel_safe: false,
          reason: msg('scope.notIndependent'),
        };
  });
}
