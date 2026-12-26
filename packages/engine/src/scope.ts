import { readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { FokerError, matchGlobs, normalizePath } from '@foker/core';
import type { ContextPack, ProjectMap } from '@foker/schemas';

const literalPrefix = (glob: string) => glob.split(/[?*{[]/, 1)[0] ?? '';
const representative = (glob: string) =>
  glob
    .replace(/\*\*|\*|\?/g, 'x')
    .replace(/\{([^}]+)\}/g, (_, choices: string) => choices.split(',')[0] ?? 'x')
    .replace(/\[[^\]]+\]/g, 'x');

/** A scope is a list of globs. One that starts with `!` takes its paths out, whatever its place in the list. */
const isExclusion = (glob: string) => glob.startsWith('!');
export const scopeExclusions = (scope: readonly string[]) => scope.filter(isExclusion).map((glob) => glob.slice(1));
const scopeInclusions = (scope: readonly string[]) => scope.filter((glob) => !isExclusion(glob));

/** Every path of `inner` is a path of `outer`, for the forms where it can be told for sure: otherwise false. */
function within(inner: string, outer: string): boolean {
  if (inner === outer) return true;
  // A glob without `/` matches at any depth. One with `/` starts at the root, unless it begins with `**/`.
  if (!inner.includes('/') && outer.includes('/')) return outer.startsWith('**/') && within(inner, outer.slice(3));
  if (literalPrefix(inner) === inner) return matchGlobs(inner, [outer]);
  const folder = outer.endsWith('/**') ? outer.slice(0, -2) : '';
  return Boolean(folder) && literalPrefix(folder) === folder && inner.startsWith(folder);
}

/** The one meaning of a scope: an inclusion matches the path and no exclusion does. */
export function pathInScope(path: string, scope: readonly string[]): boolean {
  return matchGlobs(path, scopeInclusions(scope)) && !matchGlobs(path, scopeExclusions(scope));
}

/** Detecta intersecciones potenciales incluso cuando el mapa omite rutas protegidas. */
export function protectedPathsInScope(scope: string[], protectedGlobs: string[], files: string[] = []): string[] {
  const wanted = scopeInclusions(protectedGlobs);
  const out = scopeExclusions(scope);
  const paths = new Set(files.filter((path) => pathInScope(path, scope) && matchGlobs(path, wanted)));
  for (const protectedGlob of wanted) {
    if (out.some((glob) => within(protectedGlob, glob))) continue;
    for (const glob of scopeInclusions(scope)) {
      const prefixes = [literalPrefix(glob), literalPrefix(protectedGlob)];
      if (
        (prefixes[0] && matchGlobs(prefixes[0], [protectedGlob])) ||
        (prefixes[1] && matchGlobs(prefixes[1], [glob])) ||
        matchGlobs(representative(protectedGlob), [glob]) ||
        matchGlobs(representative(glob), [protectedGlob])
      )
        paths.add(protectedGlob);
    }
  }
  return [...paths].sort();
}

export interface SplitScope {
  /**
   * What an agent may write. Every protected glob that could meet it is taken out by name, except when a name without
   * `/` is on one side and a folder on the other (`app/foker.config.yaml`): the gates refuse those when the work is
   * submitted.
   */
  writable: string[];
  /** Globs that ask for protected paths and for nothing else. Only a person can change those. */
  person: string[];
}

/**
 * Separates a scope by permission before a task exists. It only takes paths out, so no task gets a permission that
 * its author did not write, and `assertUnprotectedScope` accepts the writable part.
 */
export function splitScope(scope: readonly string[], protectedGlobs: readonly string[]): SplitScope {
  const inclusions = scopeInclusions(scope);
  const person = inclusions.filter((glob) => protectedGlobs.some((p) => within(glob, p)));
  const kept = inclusions.filter((glob) => !person.includes(glob));
  if (!kept.length) return { writable: [], person };
  const known = scope.filter(isExclusion);
  // `protectedPathsInScope` compares examples and can miss two globs that only meet in some names. Here every
  // protected glob that could start like the scope goes out: taking out one too many changes nothing.
  const wild = kept.filter((glob) => literalPrefix(glob) !== glob).map(literalPrefix);
  const meets = (glob: string) => {
    const start = literalPrefix(glob);
    return wild.some((prefix) => prefix.startsWith(start) || start.startsWith(prefix));
  };
  const reached = new Set([
    ...protectedPathsInScope([...kept, ...known], [...protectedGlobs]),
    ...scopeInclusions(protectedGlobs).filter((p) => meets(p) && !known.some((k) => within(p, k.slice(1)))),
  ]);
  return { writable: [...new Set([...kept, ...known, ...[...reached].sort().map((glob) => `!${glob}`)])], person };
}

export interface ScopeAccess {
  /** Globs that the agent may write, and what is taken out of them. */
  write: string[];
  /** Everything else can be read, except secrets. */
  read_only: 'everything else';
  /** Never written by an agent. */
  protected: string[];
  /** Inside the scope, and a person approves the change before it counts. */
  approval_required: string[];
  /** Written by Foker only. */
  generated: string[];
}

export function scopeAccess(
  scope: readonly string[],
  policy: { protected_paths: string[]; approval_required: { paths: string[] } },
): ScopeAccess {
  const generated = policy.protected_paths.filter((glob) => /^\.foker\//.test(glob));
  return {
    write: [...scope],
    read_only: 'everything else',
    protected: policy.protected_paths.filter((glob) => !generated.includes(glob)),
    approval_required: protectedPathsInScope([...scope], policy.approval_required.paths),
    generated,
  };
}

export function assertUnprotectedScope(scope: string[], protectedGlobs: string[], files: string[] = []): void {
  const protected_paths_in_scope = protectedPathsInScope(scope, protectedGlobs, files);
  if (protected_paths_in_scope.length)
    throw new FokerError('FKR-POL-002', `Alcance protegido: ${JSON.stringify({ protected_paths_in_scope })}`);
}

/** Segmentos literales de un glob, sin el último si es un archivo/patrón: «src/**» → ['src']. */
function literalDirectory(glob: string): string[] {
  const segments = glob.split('/').filter(Boolean);
  const literal: string[] = [];
  for (const segment of segments) {
    if (/[*?[\]{}!]/.test(segment)) break;
    literal.push(segment);
  }
  // «src/a.ts» sin comodines: el último segmento es un archivo, no un directorio.
  if (literal.length === segments.length) literal.pop();
  return literal;
}
/**
 * Admite archivos nuevos solo cuando su directorio ya existe, o cuando todo el árbol
 * de primer nivel es nuevo (andamiaje: «src/components/**» en un repo sin src/); no sigue symlinks.
 */
export async function nonexistentScopePaths(root: string, scope: string[], files: string[]): Promise<string[]> {
  for (const glob of [...scopeInclusions(scope), ...scopeExclusions(scope)]) {
    normalizePath(root, glob);
    matchGlobs('validation', [glob]);
  }
  const unmatched = scopeInclusions(scope).filter((glob) => !files.some((file) => matchGlobs(file, [glob])));
  if (!unmatched.length) return [];
  const directories = ['.'];
  async function walk(directory: string) {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      if (!entry.isDirectory() || ['.git', '.foker', 'node_modules'].includes(entry.name)) continue;
      const path = directory === '.' ? entry.name : `${directory}/${entry.name}`;
      directories.push(path);
      await walk(path);
    }
  }
  await walk('.');
  return unmatched.filter((glob) => {
    const parent = glob.endsWith('/') ? glob.slice(0, -1) : posix.dirname(glob);
    const literal = literalDirectory(glob);
    const [top] = literal;
    if (literal.length >= 1 && top && !top.startsWith('.') && top !== 'node_modules' && !directories.includes(top))
      return false;
    return !directories.some(
      (directory) =>
        // Ancla el directorio al root: «src» como glob de basename también
        // coincidiría con packages/catalog/src y aceptaría un «src/**» inventado.
        (parent === '.' && directory === '.') ||
        matchGlobs(`root/${directory}`, [`root/${glob}`, `root/${parent}`]) ||
        matchGlobs(`root/${directory}/`, [`root/${glob}`, `root/${parent}`]),
    );
  });
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/**
 * Directorio de un archivo como alcance glob. Un archivo de la raíz se acota a sí mismo:
 * `**` intersecta siempre las rutas protegidas y begin lo rechazaría (ADR-032).
 */
export const directoryScope = (file: string) => {
  const directory = posix.dirname(file);
  return directory === '.' ? file : `${directory}/**`;
};
/** Puntuación descendente, id ascendente en empate. */
export const rankPackFiles = (files: ContextPack['files']) =>
  [...files].sort((a, b) => b.score - a.score || compare(a.id, b.id));

const DIRECT = /^(ANCHOR|PATH_MENTION|SYMBOL_MENTION|LEXICAL:)/;
/** Señal propia de la tarea; CORE o DEPENDENCY_OF/DEPENDENT_OF solo llegan por el grafo. */
const directSignal = (file: ContextPack['files'][number]) => file.reasons.some((reason) => DIRECT.test(reason));

/**
 * Alcance derivado del pack preliminar (ADR-031 fase 2b); usa niveles, nunca texto renderizado.
 * Sin L3, toma tres L1/L2 con señal directa y luego L2 del grafo (ADR-036 D5).
 * Añade hasta dos paquetes no raíz nombrados en la descripción (ADR-038 D6).
 */
export function deriveScopePaths(
  pack: Pick<ContextPack, 'files'>,
  description = '',
  packages: Pick<ProjectMap['project']['packages'][number], 'name' | 'path'>[] = [],
): string[] {
  const targets = pack.files.filter((file) => file.level === 'L3');
  const candidates = pack.files.filter((file) => file.level === 'L2' || file.level === 'L1');
  const files = targets.length
    ? targets
    : [
        ...rankPackFiles(candidates.filter(directSignal)),
        ...rankPackFiles(candidates.filter((file) => file.level === 'L2' && !directSignal(file))),
      ].slice(0, 3);
  // Límites npm idénticos a mentions_package (D4); excluir raíz antes del límite D6.
  const packageChar = (char: string) => /[A-Za-z0-9@/._-]/.test(char);
  const named = packages.filter(({ name, path }) => {
    if (!name || path === '.') return false;
    let start = description.indexOf(name);
    while (start !== -1) {
      if (!packageChar(description[start - 1] ?? '') && !packageChar(description[start + name.length] ?? ''))
        return true;
      start = description.indexOf(name, start + name.length);
    }
    return false;
  });
  const paths = files.map((file) => directoryScope(file.id));
  if (named.length <= 2) paths.push(...named.map(({ path }) => `${path}/**`));
  return [...new Set(paths)].sort(compare);
}
