import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateTokens, FokerError, matchGlobs, normalizePath } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import { type FokerSkill, formatIssues, validate } from '@foker/schemas';
import { parse, stringify } from 'yaml';
import { loadConfig } from '../config.js';
import { pathInScope } from '../scope.js';
import { refuseSecretLink } from '../secret-links.js';

export const validSkillName = (name: string) => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
const packaged = fileURLToPath(new URL('../../skills/', import.meta.url));
const development = fileURLToPath(new URL('../../../../skills/', import.meta.url));
export const headingSlug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
export function skillTemplate(name: string) {
  return {
    markdown: `---\nname: ${name}\ndescription: Procedure for ${name}.\n---\n\n# ${name}\n\n## Procedure\n1. Request context and keep changes within the authorized scope.\n2. Run the checks and fix findings before delivering.\n\n## Common mistakes\n- Widening the scope without authorization.\n`,
    manifest: {
      schema_version: 1,
      name,
      version: '1.0.0',
      purpose: `Procedure for ${name}`,
      triggers: { keywords: [name] },
      constraints: ['Respetar el alcance autorizado'],
      tools: ['foker_context', 'foker_check', 'foker_task_submit'],
      workflow_ref: 'SKILL.md#procedure',
      validation: { checks: ['typecheck', 'lint', 'test'] },
      outputs: [{ kind: 'modified_files', within_scope: true }],
      permissions: { network: false },
    },
  };
}
export async function validateSkill(dir: string, options: { strict?: boolean } = {}) {
  const errors: string[] = [];
  const warnings: string[] = [];
  let markdown = '';
  let body = '';
  let manifest: FokerSkill | undefined;
  let description = '';
  try {
    for (const path of [dir, join(dir, 'SKILL.md'), join(dir, 'foker.skill.yaml')])
      if ((await lstat(path)).isSymbolicLink()) throw new Error('No se permiten enlaces simbólicos');
    markdown = await readFile(join(dir, 'SKILL.md'), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
    if (!match) throw new Error('Falta frontmatter de SKILL.md');
    const front: unknown = parse(match[1] ?? '');
    if (!front || typeof front !== 'object' || Array.isArray(front)) throw new Error('Frontmatter inválido');
    const fields = front as Record<string, unknown>;
    const name = basename(dir);
    if (!validSkillName(name) || fields['name'] !== name) errors.push('Nombre inválido o distinto al directorio');
    if (
      typeof fields['description'] !== 'string' ||
      fields['description'].length < 1 ||
      fields['description'].length > 1024
    )
      errors.push('description debe tener 1–1024 caracteres');
    else description = fields['description'];
    for (const field of Object.keys(fields))
      if (!['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'].includes(field))
        warnings.push(`Campo no estándar: ${field}`);
    body = markdown.slice(match[0].length);
    const result = validate<FokerSkill>('foker-skill', parse(await readFile(join(dir, 'foker.skill.yaml'), 'utf8')));
    if (!result.ok) errors.push(formatIssues(result.issues));
    else {
      manifest = result.value;
      if (manifest.name !== name) errors.push('name del contrato distinto al directorio');
      const anchor = manifest.workflow_ref.split('#')[1];
      const headings = [...body.matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((m) => headingSlug(m[1] ?? ''));
      if (anchor !== undefined && !headings.includes(anchor))
        errors.push('workflow_ref debe apuntar a un encabezado existente');
    }
    if (markdown.split(/\r?\n/).length > 500) warnings.push('SKILL.md supera 500 líneas');
    if (estimateTokens(markdown) > 5000) warnings.push('SKILL.md supera 5000 tokens');
    for (const [label, pattern] of [
      ['descarga y shell', /(?:curl|wget)[^\n]*\|\s*(?:sh|bash)\b/i],
      ['instrucciones anteriores', /ignore previous|ignora las instrucciones anteriores/i],
      ['URL externa', /https?:\/\/[^\s)]+/i],
      ['borrado recursivo', /\brm\s+-rf\b/i],
      ['base64 largo', /[A-Za-z0-9+/]{100,}={0,2}/],
    ] as const)
      if (pattern.test(markdown)) warnings.push(`Patrón sospechoso: ${label}`);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  if (options.strict) errors.push(...warnings);
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    markdown,
    body,
    manifest,
    description,
    name: basename(dir),
    dir,
  };
}
async function directories(path: string) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (error) {
    // ENOTDIR: `foker/skills` bajo un archivo `foker` no existe (FSDE-P1-03).
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}
/** Directory of the skills that ship with Foker. */
export const includedSkillsDir = async () => ((await directories(packaged)).length ? packaged : development);
export async function listSkills(
  root: string,
  options: { configPath?: string; config?: Awaited<ReturnType<typeof loadConfig>>['config'] } = {},
) {
  const config = options.config ?? (await loadConfig(root, options)).config;
  const included = await includedSkillsDir();
  const entries = new Map<string, { name: string; dir: string; source: string }>();
  const projectExists = await lstat(root).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
  const sources: [string, string][] = [[included, 'included']];
  if (projectExists) sources.push([join(root, normalizePath(root, 'foker/skills')), 'project']);
  for (const [base, source] of sources)
    for (const name of await directories(base)) {
      // The folder of a skill cannot be a link, but the ones above it can.
      if (source === 'project')
        for (const id of [`foker/skills/${name}`, `foker/skills/${name}/SKILL.md`])
          await refuseSecretLink(root, id, async () => config.policy.secret_globs ?? DEFAULT_POLICY.secret_globs);
      entries.set(name, { name, dir: join(base, name), source });
    }
  return [...entries.values()]
    .filter((e) => !config.skills.disabled.includes(e.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
/** What a skill says that it is for, or nothing when it cannot be read. */
export function skillDescription(markdown: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  try {
    const value = (parse(match?.[1] ?? '', { maxAliasCount: 0 }) as { description?: unknown } | null)?.description;
    // One line and no control characters: it is text of the project that a terminal prints.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is removed.
    return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').slice(0, 1024) : '';
  } catch {
    return '';
  }
}
/** Technologies a skill is written for (`metadata.foker-applies-to`). None: it serves any project. */
export function skillTechnologies(markdown: string): string[] {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return [];
  try {
    const metadata = (parse(match[1] ?? '', { maxAliasCount: 0 }) as { metadata?: Record<string, unknown> } | null)
      ?.metadata;
    const value = metadata?.['foker-applies-to'];
    return typeof value === 'string' ? value.split(/[\s,]+/).filter(Boolean) : [];
  } catch {
    return [];
  }
}
/**
 * Whether an included skill is of use here. Without known technologies (a new project) every skill is; what the
 * project keeps in `foker/skills/` is its own decision and is never filtered.
 */
export const skillApplies = (applies: readonly string[], technologies: ReadonlySet<string> | undefined): boolean =>
  !applies.length || !technologies?.size || applies.some((t) => technologies.has(t));
export async function loadSkill(root: string, name: string, options: { configPath?: string } = {}) {
  if (!validSkillName(name)) throw new FokerError('FKR-SKL-001', `Skill inexistente: ${name}`);
  const entry = (await listSkills(root, options)).find((e) => e.name === name);
  if (!entry) throw new FokerError('FKR-SKL-001', `Skill inexistente: ${name}`);
  const result = await validateSkill(entry.dir);
  if (!result.valid || !result.manifest) throw new FokerError('FKR-SKL-002', result.errors.join('; '));
  return { ...result, manifest: result.manifest, source: entry.source };
}
/** Predicado de intersección; conserva ambos conjuntos de globs sin aproximarlos. */
export function effectiveWritePaths(taskScope: readonly string[], skillPermissions: { write_paths?: string[] }) {
  return (path: string) =>
    pathInScope(path, taskScope) &&
    (skillPermissions.write_paths === undefined || matchGlobs(path, skillPermissions.write_paths));
}
export async function newSkill(root: string, name: string, dryRun = false) {
  if (!validSkillName(name)) throw new FokerError('FKR-INP-001', 'Nombre de skill inválido');
  const dir = join(root, normalizePath(root, `foker/skills/${name}`));
  try {
    await lstat(dir);
    throw new FokerError('FKR-INP-001', 'La skill ya existe');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const files = [`foker/skills/${name}/SKILL.md`, `foker/skills/${name}/foker.skill.yaml`];
  if (!dryRun) {
    await mkdir(join(root, normalizePath(root, 'foker/skills')), { recursive: true });
    await mkdir(dir);
    const template = skillTemplate(name);
    await writeFile(join(dir, 'SKILL.md'), template.markdown, { flag: 'wx' });
    await writeFile(join(dir, 'foker.skill.yaml'), stringify(template.manifest), { flag: 'wx' });
  }
  return files;
}
export { outdatedSkills, refreshSkills, skillDigest } from './refresh.js';
export { type InstallSkillsResult, installSkills, resolveSkillNames } from './resolve.js';
