import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveLegacyTrust } from '@foker/engine';
import { expect, it } from 'vitest';
import { main } from '../src/main.js';

async function run(root: string, trustBaseDir: string, args: string[]) {
  let stdout = '';
  let stderr = '';
  const env = { ...process.env };
  delete env['CI'];
  const code = await main([...args, '--cwd', root], env, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    isTTY: false,
    trustBaseDir,
  });
  return { code, stdout, stderr };
}

it('foker exec propaga el exit code y foker log recupera lo omitido', async () => {
  const root = await mkdtemp(join(tmpdir(), 'foker-cli-exec-'));
  const trustBaseDir = await mkdtemp(join(tmpdir(), 'foker-trust-'));
  await writeFile(
    join(root, 's.js'),
    'for (let i = 0; i < 300; i++) console.log(`src/f${i}.ts(1,1): error TS${1000 + i}: fallo ${i}`);\nprocess.exitCode = 2;\n',
  );
  const node = JSON.stringify(process.execPath);
  await writeFile(
    join(root, 'foker.config.yaml'),
    `version: 1\nvalidation:\n  profiles:\n    default: { checks: [t] }\n  checks:\n    t: { run: [${node}, "s.js"] }\n`,
  );
  const untrusted = await run(root, trustBaseDir, ['exec', 't']);
  expect(untrusted.code).toBe(6);
  // Con CI=true el error sale como JSON por stdout; sin CI, por stderr.
  expect(untrusted.stdout + untrusted.stderr).toContain('FKR-POL-010');

  await approveLegacyTrust(root, { trustBaseDir: trustBaseDir, approvedBy: 'test' });
  const compact = await run(root, trustBaseDir, ['exec', 't']);
  expect(compact.code).toBe(2);
  expect(compact.stdout).toMatch(/^<foker:output ref="LOG-0001"/);
  expect(compact.stdout).toContain('omitidos por presupuesto: foker log LOG-0001');
  expect(compact.stdout.length).toBeLessThan(4000);

  const json = await run(root, trustBaseDir, ['exec', 't', '--json', '--budget', '100']);
  const envelope = JSON.parse(json.stdout);
  expect(json.code).toBe(2);
  expect(envelope.ok).toBe(false);
  expect(envelope.data.command.exit_code).toBe(2);
  expect(envelope.data.groups_total).toBe(300);
  expect(envelope.data.summary.omitted.diagnostics).toBeGreaterThan(250);

  const log = await run(root, trustBaseDir, ['log', envelope.data.ref, '--grep', 'TS1299']);
  expect(log.code).toBe(0);
  expect(log.stdout).toContain('src/f299.ts(1,1): error TS1299');
  const bad = await run(root, trustBaseDir, ['log', '../x']);
  expect(bad.code).toBe(2);
});
