/**
 * Whether a dependency that nothing references can be removed with high confidence. Every doubt is a reason
 * to refuse: the analysis says "not referenced", this has to show that nothing else can load it.
 */
import { posix } from 'node:path';
import { references } from './dependencies.js';
import { type Collection, LIMITS, readBytes } from './files.js';
import type { Text } from './finding.js';
import { mask } from './scan.js';

const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|pdf|mp[34]|webm|zip|gz|wasm)$/i;
const LOCKS = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|npm-shrinkwrap\.json)$/;
const CONVENTION =
  /(^|[-/.@])(plugin|preset|loader|config|transformer|transform|reporter|adapter|resolver|addon|polyfill|register|types)([-/.]|$)|^@types\/|^(babel|eslint|prettier|postcss|rollup|webpack|vite|jest|karma|grunt|gulp|stylelint|remark|rehype|tailwind)/i;
/** `require(x)`, `import(x)` or a template with a hole: any package could be loaded. */
const COMPUTED = /\b(?:require(?:\.resolve)?|import)\s*\(\s*(?!(["'`])(?:(?!\1|\$\{)[^\\\n])*\1\s*[),])/;
const OTHER_FIELDS = [
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'bundleDependencies',
  'bundledDependencies',
  'overrides',
  'resolutions',
  'pnpm',
];
const PACKAGE_NAME = /^(@[\w-][\w.-]*\/)?[\w-][\w.-]*$/;

type Manifest = Record<string, unknown>;

const object = (value: unknown): Manifest => (value && typeof value === 'object' ? (value as Manifest) : {});

/** `package.json` of an installed package, looked up from `dir` to the root. */
async function installed(root: string, dir: string, name: string): Promise<Manifest | null> {
  if (!PACKAGE_NAME.test(name)) return null;
  for (let at = dir; ; at = posix.dirname(at)) {
    const bytes = await readBytes(root, posix.join(at, 'node_modules', name, 'package.json'), LIMITS.textBytes);
    if (bytes) {
      try {
        return object(JSON.parse(bytes.toString('utf8')));
      } catch {
        return null;
      }
    }
    if (at === '.') return null;
  }
}

/**
 * `null` when `name` can be removed from `manifestPath`. `c` must be collected without exclusions: a file
 * that was not read can hold the reference.
 */
export async function removalBlocker(c: Collection, manifestPath: string, name: string): Promise<Text | null> {
  if (CONVENTION.test(name))
    return ['its name is that of a plugin loaded by convention', 'su nombre es el de un plugin cargado por convención'];
  const dir = posix.dirname(manifestPath);
  const text = await c.read(manifestPath);
  let manifest: Manifest;
  try {
    manifest = object(JSON.parse((text ?? '').replace(/^\uFEFF/, '')));
  } catch {
    return ['package.json cannot be parsed', 'no se puede interpretar package.json'];
  }
  if (
    dir === '.' &&
    (manifest['workspaces'] !== undefined || c.byPath.has('pnpm-workspace.yaml')) &&
    c.files.some((f) => f.path !== manifestPath && posix.basename(f.path) === 'package.json')
  )
    return ['it is the root of a workspace with other packages', 'es la raíz de un workspace con otros paquetes'];
  for (const field of OTHER_FIELDS)
    if (references(JSON.stringify(manifest[field] ?? null)).has(name))
      return [`it is also declared in ${field}`, `también está declarada en ${field}`];
  const self = await installed(c.root, dir, name);
  if (!self)
    return [
      'it is not installed, so its commands and peers cannot be checked',
      'no está instalada: no se pueden comprobar sus comandos ni sus dependencias pares',
    ];
  if (self['bin'] !== undefined)
    return ['it installs a command that may be run by hand', 'instala un comando que puede ejecutarse a mano'];
  const others = [
    ...Object.keys(object(manifest['dependencies'])),
    ...Object.keys(object(manifest['devDependencies'])),
  ];
  for (const other of others.slice(0, 500)) {
    if (other === name) continue;
    const found = await installed(c.root, dir, other);
    if (!found)
      return [
        `${other} is not installed, so it cannot be shown that nothing needs it`,
        `${other} no está instalada: no se puede demostrar que nada la necesita`,
      ];
    if (['peerDependencies', 'peerDependenciesMeta', 'optionalDependencies'].some((f) => name in object(found[f])))
      return [`${other} uses it as a peer or optional dependency`, `${other} la usa como dependencia par u opcional`];
  }
  const unscoped = name.replace(/^@[^/]+\//, '');
  for (const file of c.files) {
    if (dir !== '.' && !file.path.startsWith(`${dir}/`)) continue;
    if (BINARY.test(file.path) || LOCKS.test(file.path) || posix.basename(file.path) === 'package.json') continue;
    const source = await c.read(file.path);
    if (source === null) return [`${file.path} could not be read`, `no se pudo leer ${file.path}`];
    const used = references(source);
    if (used.has(name) || used.has(unscoped)) return [`${file.path} mentions it`, `${file.path} la menciona`];
    if (/\.([mc]?[jt]sx?|vue|svelte|astro)$/i.test(file.path) && COMPUTED.test(mask(source, false)))
      return [`${file.path} loads modules by a computed name`, `${file.path} carga módulos por un nombre calculado`];
  }
  return c.truncated.some((t) => t.startsWith('only the first'))
    ? ['the project was not read completely', 'no se leyó el proyecto completo']
    : null;
}

/** The command that brings the lockfile up to date; Foker never runs it. */
export function installCommand(c: Collection): string {
  const has = (pattern: RegExp) => c.files.some((f) => pattern.test(f.path));
  if (has(/(^|\/)pnpm-lock\.yaml$/)) return 'pnpm install';
  if (has(/(^|\/)yarn\.lock$/)) return 'yarn install';
  return has(/(^|\/)bun\.lockb?$/) ? 'bun install' : 'npm install';
}
