import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatherContextInputs } from '@foker/engine';
import { test } from 'vitest';

test('FSDE-P1-03: un archivo `foker` en la raíz no rompe la lectura de foker/rules.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'foker-ctx-'));
  try {
    await writeFile(join(root, 'foker'), '#!/bin/sh\nexec node cli.js "$@"\n');
    const inputs = await gatherContextInputs(root);
    assert.equal(inputs.rules, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('a document that links to a secret file is not read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'foker-ctx-'));
  try {
    for (const dir of ['foker', 'vault', 'docs']) await mkdir(join(root, dir));
    await writeFile(join(root, 'foker.config.yaml'), "version: 1\npolicy:\n  secret_globs: ['vault/**', 'SAFE/**']\n");
    await writeFile(join(root, 'vault/data.md'), 'canary');
    await writeFile(join(root, 'docs/shared.md'), 'shared rules');
    const rules = join(root, 'foker/rules.md');
    await symlink('../docs/shared.md', rules);
    assert.equal((await gatherContextInputs(root)).rules, 'shared rules');
    // Directly, and through a secret name that is a link itself.
    await symlink('../docs/shared.md', join(root, 'vault/link.md'));
    for (const target of ['../vault/data.md', '../vault/link.md']) {
      await rm(rules);
      await symlink(target, rules);
      await assert.rejects(gatherContextInputs(root), /FKR-POL-001|secreto/);
    }
    await rm(rules);
    // Case does not matter, neither in the glob nor on disk.
    await mkdir(join(root, 'Safe'));
    await writeFile(join(root, 'Safe/data.md'), 'canary');
    await symlink('../Safe/data.md', rules);
    await assert.rejects(gatherContextInputs(root), /FKR-POL-001|secreto/);
    await rm(rules);
    // A linked parent folder of the skills.
    await mkdir(join(root, 'vault/skills/demo'), { recursive: true });
    await writeFile(join(root, 'vault/skills/demo/SKILL.md'), 'canary');
    await symlink('../vault/skills', join(root, 'foker/skills'));
    await assert.rejects(gatherContextInputs(root, { skill: 'demo' }), /FKR-POL-001|secreto/);
    await rm(join(root, 'foker/skills'));
    await symlink('vault/data.md', join(root, 'REQUIREMENTS.md'));
    await assert.rejects(gatherContextInputs(root, { task: 'canary' }), /FKR-POL-001|secreto/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
