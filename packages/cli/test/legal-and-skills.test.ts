import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { copyLegal, LEGAL_FILES } from '../../../scripts/native-pack.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('copyLegal', () => {
  it('copies the legal notices and lists them in files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'foker-legal-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', files: ['dist'] }));
    copyLegal(dir);
    for (const file of LEGAL_FILES) {
      expect(readFileSync(join(dir, file), 'utf8')).toBe(readFileSync(join(root, file), 'utf8'));
    }
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    expect(pkg.files).toEqual(['dist', ...LEGAL_FILES]);
  });

  it('keeps the third-party license header of toolschema.ts', () => {
    const source = readFileSync(join(root, 'packages/engine/src/compressor/toolschema.ts'), 'utf8');
    expect(source.split('\n')[0]).toBe('// SPDX-License-Identifier: Apache-2.0');
  });
});

describe('skills', () => {
  const slug = (heading: string) =>
    heading
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-');

  it('every workflow_ref points to an existing SKILL.md heading', () => {
    const skillsDir = join(root, 'skills');
    for (const name of readdirSync(skillsDir)) {
      const yaml = readFileSync(join(skillsDir, name, 'foker.skill.yaml'), 'utf8');
      const ref = /workflow_ref:\s*['"]?SKILL\.md#([\w-]+)/.exec(yaml)?.[1];
      expect(ref, name).toBeTruthy();
      const markdown = readFileSync(join(skillsDir, name, 'SKILL.md'), 'utf8');
      const anchors = [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(m[1] ?? ''));
      expect(anchors, name).toContain(ref);
    }
  });
});
