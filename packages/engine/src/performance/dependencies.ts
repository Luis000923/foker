/** Conservative dependency hygiene. Nothing is ever removed: a tool may load a package by convention. */
import { posix } from 'node:path';
import { type EngineConfig, openEngine } from '@foker/core';
import type { Collection } from './files.js';
import { finding, RULES } from './finding.js';
import { lineAt } from './scan.js';
import type { Finding } from './types.js';

/** Packages that tooling loads without any textual reference. */
const IMPLICIT =
  /^(@foker\/|@types\/|typescript$|prettier|eslint|postcss|autoprefixer|tailwindcss$|husky$|lint-staged$|@biomejs\/|sharp$|react-dom$|@next\/|tslib$)/;
const PURPOSES: Record<string, string[]> = {
  'date handling': ['moment', 'dayjs', 'date-fns', 'luxon'],
  'HTTP client': ['axios', 'got', 'node-fetch', 'superagent', 'request', 'ky'],
  utilities: ['lodash', 'underscore', 'ramda'],
  'unique ids': ['uuid', 'nanoid', 'shortid', 'cuid'],
  validation: ['zod', 'yup', 'joi', 'superstruct', 'valibot'],
  'state management': ['redux', 'mobx', 'zustand', 'jotai', 'recoil'],
};
const TEXT =
  /\.(m?[jt]sx?|cjs|cts|json|ya?ml|toml|vue|svelte|astro|css|scss|less|html|sh|mdx)$|(^|\/)(\.[\w-]+rc|Dockerfile|Makefile)$/i;
const LOCKS = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|npm-shrinkwrap\.json)$/;
const ENTRY =
  /(^|\/)(index|main|app|server|cli|bin|page|layout|route|middleware|loading|error|not-found|template|default)\.[a-z]+$|\.(config|setup|test|spec|stories|d)\.[a-z]+$|(^|\/)(pages|app|routes|bin|scripts|tests?|__tests__|e2e|migrations|public|api)\//i;

/**
 * Names a text can refer to: every word, plus each segment and scoped prefix of a path or dotted token
 * (`@scope/pkg/sub`, `./node_modules/.bin/vite`, `vite.config`). One pass over the text.
 */
export function references(text: string, into: Set<string> = new Set()): Set<string> {
  for (const [token] of text.matchAll(/[\w@./-]+/g)) {
    into.add(token);
    if (!/[./@]/.test(token) || token.length > 300) continue;
    const parts = token.split('/');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      into.add(part);
      if (part.startsWith('@') && parts[i + 1]) into.add(`${part}/${parts[i + 1]}`);
      for (const piece of part.split('.')) into.add(piece);
    }
  }
  return into;
}

const DEP_FIELDS = ['dependencies', 'devDependencies'] as const;

export async function analyzeDependencies(c: Collection): Promise<Finding[]> {
  const findings: Finding[] = [];
  const manifests = c.files.filter((f) => posix.basename(f.path) === 'package.json').slice(0, 100);
  if (!manifests.length) return findings;
  const sources: { path: string; names: Set<string> }[] = [];
  for (const file of c.files) {
    if (!TEXT.test(file.path) || LOCKS.test(file.path) || posix.basename(file.path) === 'package.json') continue;
    const text = await c.read(file.path);
    if (text !== null) sources.push({ path: file.path, names: references(text) });
  }
  for (const manifest of manifests) {
    const text = await c.read(manifest.path);
    if (text === null) continue;
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(text) as Record<string, unknown>;
      if (!pkg || typeof pkg !== 'object') continue;
    } catch {
      c.unread.add(manifest.path);
      c.truncated.push(`${manifest.path}: not analysed (invalid JSON)`);
      continue;
    }
    const dir = posix.dirname(manifest.path);
    // Everything in the manifest except the declarations themselves: scripts, bin and tool configuration.
    const used = references(
      JSON.stringify(
        Object.fromEntries(Object.entries(pkg).filter(([key]) => !/ependencies$|^overrides$|^resolutions$/.test(key))),
      ),
    );
    for (const source of sources)
      if (dir === '.' || source.path.startsWith(`${dir}/`)) for (const name of source.names) used.add(name);
    const declared = DEP_FIELDS.flatMap((field) =>
      Object.keys((pkg[field] as Record<string, unknown> | undefined) ?? {}),
    ).slice(0, 500);
    for (const name of declared) {
      if (IMPLICIT.test(name)) continue;
      // Imports, config strings, scripts and bin invocations all contain the package or its bin name.
      if (used.has(name) || used.has(name.replace(/^@[^/]+\//, ''))) continue;
      findings.push(
        finding(RULES.unusedDependency, {
          path: manifest.path,
          line: lineAt(text, text.indexOf(`"${name}"`)),
          evidence: name,
        }),
      );
    }
    for (const [purpose, names] of Object.entries(PURPOSES)) {
      const same = names.filter((n) => declared.includes(n));
      if (same.length > 1)
        findings.push(
          finding(RULES.duplicatePurpose, { path: manifest.path, evidence: `${purpose}: ${same.join(', ')}` }),
        );
    }
  }
  return findings;
}

/** JS/TS source files that no other file imports, from the Project Map edges. */
export async function unreferencedFiles(c: Collection, config: EngineConfig): Promise<Finding[]> {
  let map: { files?: { id: string; kind?: string }[]; edges?: { kind: string; from: string; to: string }[] };
  try {
    const engine = await openEngine(c.root, { ...config, readOnly: true });
    await engine.refresh({});
    map = JSON.parse(await engine.exportMapJson()) as typeof map;
  } catch {
    c.unread.add('project map');
    c.truncated.push('unreferenced files not analysed (the Project Map is not available)');
    return [];
  }
  const strip = (id: string) => id.replace(/^file:/, '').split('#')[0] as string;
  const imported = new Set(
    (map.edges ?? []).filter((e) => /^(imports|imports_type|reexports)$/.test(e.kind)).map((e) => strip(e.to)),
  );
  const known = new Set(c.files.map((f) => f.path));
  const mentions = new Set<string>();
  for (const f of c.files.filter((x) => TEXT.test(x.path))) {
    const text = await c.read(f.path);
    if (text !== null) references(text, mentions);
  }
  return (map.files ?? [])
    .filter(
      ({ id: path, kind }) =>
        known.has(path) &&
        /\.(m?[jt]sx?)$/.test(path) &&
        (kind ?? 'source') === 'source' &&
        !imported.has(path) &&
        !ENTRY.test(path) &&
        // Referenced by name from HTML, scripts or configuration.
        !mentions.has(posix.basename(path)),
    )
    .slice(0, 50)
    .map(({ id }) => finding(RULES.unreferencedFile, { path: id, evidence: 'no incoming import edge' }));
}
