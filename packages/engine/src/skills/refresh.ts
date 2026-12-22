import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError, normalizePath } from '@foker/core';
import { includedSkillsDir, listSkills, validateSkill } from './index.js';
import { RELEASED_SKILL_DIGESTS } from './released.generated.js';

/** Files of a skill directory, POSIX relative. A symbolic link or another special file makes it unreadable: `null`. */
async function filesOf(dir: string, prefix = ''): Promise<string[] | null> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) {
      const inner = await filesOf(join(dir, entry.name), `${path}/`);
      if (!inner) return null;
      out.push(...inner);
    } else if (entry.isFile()) out.push(path);
    else return null;
  }
  return out;
}

/** Digest of a skill directory; line endings do not count, because Git may convert them on checkout. */
export async function skillDigest(dir: string): Promise<string | null> {
  const files = await filesOf(dir);
  if (!files) return null;
  const hash = createHash('sha256');
  for (const path of files.sort()) {
    const content = (await readFile(join(dir, path))).toString('latin1').replaceAll('\r\n', '\n');
    hash.update(`${path}\0${content.length}\0`).update(content, 'latin1');
  }
  return hash.digest('hex');
}

/**
 * Included skills copied to `foker/skills/` by an earlier version and never edited. They hide the included version,
 * so without a refresh an existing project would keep the old text for ever. An edited copy is never listed.
 */
export async function outdatedSkills(
  root: string,
  options: Parameters<typeof listSkills>[1] = {},
  released: Record<string, readonly string[]> = RELEASED_SKILL_DIGESTS,
): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await listSkills(root, options)) {
    if (entry.source !== 'project' || !Object.hasOwn(released, entry.name)) continue;
    const digest = await skillDigest(entry.dir);
    if (!digest || !released[entry.name]?.includes(digest)) continue;
    const included = join(await includedSkillsDir(), entry.name);
    const current = await skillDigest(included).catch(() => null);
    if (current && current !== digest) out.push(entry.name);
  }
  return out;
}

/** Replaces the outdated copies with the included version; the previous copy goes to `.foker/backups/skills/`. */
export async function refreshSkills(
  root: string,
  options: Parameters<typeof listSkills>[1] & { dryRun?: boolean; only?: readonly string[] } = {},
): Promise<string[]> {
  const names = (await outdatedSkills(root, options)).filter((n) => !options.only || options.only.includes(n));
  if (options.dryRun) return names;
  const done: string[] = [];
  for (const name of names) {
    const source = join(await includedSkillsDir(), name);
    const check = await validateSkill(source);
    if (!check.valid) throw new FokerError('FKR-SKL-002', `${name}: ${check.errors.join('; ')}`);
    const dest = join(root, normalizePath(root, `foker/skills/${name}`));
    const id = `${name}-${randomUUID().slice(0, 8)}`;
    const base = join(root, normalizePath(root, '.foker/backups/skills'));
    const staged = join(base, `${id}.new`);
    const backup = join(base, id);
    await mkdir(base, { recursive: true });
    if (!(await lstat(base)).isDirectory()) throw new FokerError('FKR-SKL-002', 'No se puede guardar la copia previa');
    try {
      await cp(source, staged, { recursive: true, errorOnExist: true, force: false, dereference: false });
      // An interruption between the two renames leaves no project copy: the included version applies.
      await rename(dest, backup);
      await rename(staged, dest).catch(async (error: unknown) => {
        await rename(backup, dest);
        throw error;
      });
      done.push(name);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new FokerError(
        'FKR-SKL-002',
        `No se pudo actualizar ${name}: ${reason}. Actualizadas: ${done.join(', ') || '—'}`,
      );
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  }
  return names;
}
