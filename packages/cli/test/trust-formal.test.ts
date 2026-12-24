/** Properties of formal/core/Trust.tla on the real command and the real check of the trust. */
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, trustState } from '@foker/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/main.js';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'trust-formal-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function project() {
  const [root, base] = [temp(), temp()];
  writeFileSync(
    join(root, 'foker.config.yaml'),
    'version: 1\nvalidation:\n  profiles:\n    default: { checks: [test] }\n  checks:\n    test: { run: [npm, test] }\n',
  );
  const script = (body: string, place = root) =>
    writeFileSync(join(place, 'package.json'), JSON.stringify({ scripts: { test: body } }));
  script('node a.js');
  const run = (args: string[], answer: () => boolean) =>
    main(
      [...args, '--cwd', root],
      {},
      {
        stdout: () => {},
        stderr: () => {},
        isTTY: true,
        trustBaseDir: base,
        confirm: async () => answer(),
      },
    );
  const state = async (bindingRoot = root) =>
    trustState(root, (await loadConfig(root)).commandsHash, { trustBaseDir: base, bindingRoot });
  return { root, script, run, state };
}

describe('trust (formal/core/Trust.tla)', () => {
  it('saves the definition that was on the screen, not the one that is there after the answer', async () => {
    const p = project();
    const code = await p.run(['trust'], () => {
      p.script('node other.js');
      return true;
    });
    expect(code).toBe(0);
    expect(await p.state()).toMatchObject({ trusted: false, reason: 'binding_changed' });
    p.script('node a.js');
    expect((await p.state()).trusted).toBe(true);
  });

  it('compares the copy that will run, not the project', async () => {
    const p = project();
    expect(await p.run(['trust'], () => true)).toBe(0);
    const copy = temp();
    cpSync(p.root, copy, { recursive: true });
    p.script('node other.js');
    expect((await p.state(copy)).trusted).toBe(true);
    expect((await p.state()).trusted).toBe(false);
    p.script('node a.js');
    p.script('node other.js', copy);
    expect((await p.state(copy)).trusted).toBe(false);
  });

  it('a withdrawn trust does not come back when the definition does', async () => {
    const p = project();
    await p.run(['trust'], () => true);
    await p.run(['trust', '--revoke'], () => false);
    expect(await p.state()).toMatchObject({ trusted: false, reason: 'untrusted' });
    await p.run(['trust'], () => false);
    expect((await p.state()).trusted).toBe(false);
  });
});
