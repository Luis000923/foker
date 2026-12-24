import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installSkills, listSkills, outdatedSkills, refreshSkills, validateSkill } from '../src/index.js';

// Exact files of the secure-form skill in release v0.1.5, as `foker init` copied them to foker/skills/.
const released = fileURLToPath(new URL('./fixtures/skills-0.1.5/secure-form/', import.meta.url));
const catalog = fileURLToPath(new URL('../../../skills/', import.meta.url));

describe('refresh of the skills copied by an earlier version (ADR-057)', () => {
  let root: string;
  let copy: string;
  const text = (dir = copy) => readFileSync(join(dir, 'SKILL.md'), 'utf8');
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'foker-skill-refresh-'));
    writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\n');
    copy = join(root, 'foker/skills/secure-form');
    cpSync(released, copy, { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('replaces an unedited copy, keeps a backup and then has nothing to do', async () => {
    const before = text();
    expect(await outdatedSkills(root)).toEqual(['secure-form']);
    expect(await refreshSkills(root, { dryRun: true })).toEqual(['secure-form']);
    expect(text()).toBe(before);
    expect(await refreshSkills(root)).toEqual(['secure-form']);
    expect(text()).toBe(text(join(catalog, 'secure-form')));
    const backups = readdirSync(join(root, '.foker/backups/skills'));
    expect(backups).toHaveLength(1);
    expect(text(join(root, '.foker/backups/skills', backups[0] as string))).toBe(before);
    expect(await refreshSkills(root)).toEqual([]);
  });

  it('recognizes a copy that Git checked out with CRLF', async () => {
    writeFileSync(join(copy, 'SKILL.md'), text().replaceAll('\n', '\r\n'));
    expect(await outdatedSkills(root)).toEqual(['secure-form']);
  });

  it('never touches an edited copy, an added file or a symbolic link', async () => {
    const edited = `${text()}\n- Company rule.\n`;
    writeFileSync(join(copy, 'SKILL.md'), edited);
    expect(await refreshSkills(root)).toEqual([]);
    expect(text()).toBe(edited);
    rmSync(copy, { recursive: true });
    cpSync(released, copy, { recursive: true });
    writeFileSync(join(copy, 'notes.md'), 'mine');
    expect(await refreshSkills(root)).toEqual([]);
    if (process.platform !== 'win32') {
      rmSync(join(copy, 'notes.md'));
      symlinkSync(join(copy, 'SKILL.md'), join(copy, 'link.md'));
      expect(await refreshSkills(root)).toEqual([]);
    }
  });

  it('installSkills reports the update apart from the copies it keeps', async () => {
    const result = await installSkills(root, ['secure-form', 'write-tests']);
    expect(result).toMatchObject({ installed: ['write-tests'], updated: ['secure-form'], existing: [] });
    expect((await installSkills(root, ['secure-form'])).existing).toEqual(['secure-form']);
  });

  it('a disabled skill is left alone', async () => {
    writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\nskills:\n  disabled: [secure-form]\n');
    expect(await refreshSkills(root)).toEqual([]);
  });
});

describe('included skills', () => {
  it('autofoker keeps the design approval in the part that every run reads', () => {
    const skill = readFileSync(join(catalog, 'autofoker/SKILL.md'), 'utf8');
    expect(skill).toMatch(/Never delegate the design approval `D02`.*approve-design --gate/);
  });

  it('are strictly valid, say when to use them and link only to files that exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'foker-skill-catalog-'));
    try {
      writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\n');
      const entries = await listSkills(root);
      expect(entries).toHaveLength(39);
      let listing = 0;
      for (const entry of entries) {
        const dir = join(catalog, entry.name);
        const skill = await validateSkill(dir, { strict: true });
        expect(skill.errors, entry.name).toEqual([]);
        expect(skill.description, entry.name).toMatch(/\bUse (?:with|for|when|before|after|to)\b/);
        expect(skill.manifest?.purpose, entry.name).toBe(skill.description);
        expect(skill.markdown, entry.name).toContain(`foker-skill-version: "${skill.manifest?.version}"`);
        for (const [, path] of skill.body.matchAll(/\]\(([^)]+)\)/g))
          expect(existsSync(join(dir, path as string)), `${entry.name}: ${path}`).toBe(true);
        listing += skill.description.length;
      }
      // Hosts keep every description in context: the whole listing stays small.
      expect(listing).toBeLessThan(4500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
