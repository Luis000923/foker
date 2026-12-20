/**
 * Migration of legacy unredacted history: dry run, backup, redaction, idempotence. Secrets are synthetic and
 * built at run time.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { addTasks, minimizeActor, PATHS, readCheckpoints, readDecisions, writeCheckpoint } from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';

// Assertions read the English catalog; the CLI default is Spanish.
beforeEach(() => setMessageLanguage('en'));

import { protectHistory, scanUnprotected } from '../src/migrate.js';
import { project } from './helpers.js';

const KEY = ['sk-', 'proj-', 'Zq7Xw2Lm9Pk4Rt8Vb3Nc6Hd1Jf5Gs0Ya'].join('');
const PASS = ['hunter', '2-legacy', '-value'].join('');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}
const snapshot = (root: string) => Object.fromEntries(walk(join(root, '.foker')).map((f) => [f, sha(readFileSync(f))]));

async function legacy() {
  const env = await project();
  await addTasks(env.root, [{ title: 'Build api', scope: ['api/**'] }], { defaultScope: ['src/**'] });
  await writeCheckpoint(env.root, 'tasks.added');
  const { root } = env;
  const decisions = [
    { id: 'dec_a', at: '2026-01-01T00:00:00.000Z', text: `use key ${KEY}` },
    { id: 'dec_b', at: '2026-01-01T00:00:01.000Z', text: 'clean decision' },
  ];
  const w = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  w(PATHS.decisions, `${decisions.map((d) => JSON.stringify(d)).join('\n')}\n`);
  w(PATHS.events, `${JSON.stringify({ type: 'x', password: PASS })}\nnot json ${KEY}\nnot json clean\n`);
  w(PATHS.session, JSON.stringify({ schema_version: 1, session_id: 's', actor: 'cli:alice' }));
  w(PATHS.handoff, `# Handoff\nkey: ${KEY}\n`);
  return env;
}

describe('protectHistory', () => {
  it('dry run changes no byte and the report holds no secret', async () => {
    const { root } = await legacy();
    const before = snapshot(root);
    const dry = await protectHistory(root, { apply: false });
    expect(snapshot(root)).toEqual(before);
    expect(dry.dry_run).toBe(true);
    expect(dry.backup_dir).toBeNull();
    const scan = await scanUnprotected(root);
    expect(scan.needs_protection).toBe(true);
    const text = JSON.stringify([dry, scan]);
    for (const secret of [KEY, PASS, 'alice']) expect(text).not.toContain(secret);
    const events = scan.files.find((f) => f.path === PATHS.events);
    expect(events).toMatchObject({ records: 3, unparsable: 2, records_changed: 2, indexes: [0, 1] });
  });

  it('apply redacts, keeps exact originals, leaves checkpoints identical and valid', async () => {
    const { root } = await legacy();
    const files = [PATHS.decisions, PATHS.events, PATHS.session, PATHS.handoff];
    const originals = Object.fromEntries(files.map((p) => [p, readFileSync(join(root, p))]));
    const ckDir = join(root, PATHS.checkpoints);
    const ckBefore = Object.fromEntries(readdirSync(ckDir).map((n) => [n, readFileSync(join(ckDir, n))]));
    const ids = (await readDecisions(root)).map((d) => d.id);

    const out = await protectHistory(root, { apply: true, clock: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
    expect(out.backup_dir).toBe('.foker/backups/autofoker-protect-20260102T030405Z');
    expect(out.note).toMatch(/originals kept in backup_dir/);
    for (const p of files) {
      const live = readFileSync(join(root, p), 'utf8');
      expect(live).not.toContain(KEY);
      expect(live).not.toContain(PASS);
      const backup = join(root, out.backup_dir as string, p);
      expect(readFileSync(backup).equals(originals[p] as Buffer)).toBe(true);
      // POSIX permission bits; Windows has no equivalent mode (ACLs), so only the bytes are checked there.
      if (process.platform !== 'win32') expect(statSync(backup).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(join(root, PATHS.session), 'utf8')).actor).toBe(minimizeActor('cli:alice'));
    expect(readFileSync(join(root, PATHS.events), 'utf8')).toContain('{"redacted_unparsable":true}');
    expect(readFileSync(join(root, PATHS.events), 'utf8')).toContain('not json clean');
    for (const [n, b] of Object.entries(ckBefore)) expect(readFileSync(join(ckDir, n)).equals(b)).toBe(true);
    const read = await readCheckpoints(root);
    expect(read.corrupt).toEqual([]);
    expect(read.valid.length).toBe(Object.keys(ckBefore).length);
    expect((await readDecisions(root)).map((d) => d.id)).toEqual(ids);
  });

  it('is idempotent: a second apply changes nothing and creates no backup', async () => {
    const { root } = await legacy();
    await protectHistory(root, { apply: true });
    const before = snapshot(root);
    const backups = readdirSync(join(root, '.foker/backups'));
    const again = await protectHistory(root, { apply: true });
    expect(again.backup_dir).toBeNull();
    expect(again.files).toEqual([]);
    expect(snapshot(root)).toEqual(before);
    expect(readdirSync(join(root, '.foker/backups'))).toEqual(backups);
    expect((await scanUnprotected(root)).needs_protection).toBe(false);
  });

  it('reports checkpoints with sensitive fields as not rewritable and leaves them alone', async () => {
    const { root } = await legacy();
    const ckDir = join(root, PATHS.checkpoints);
    const name = readdirSync(ckDir)[0] as string;
    const path = join(ckDir, name);
    const tampered = JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), note: `key ${KEY}` });
    writeFileSync(path, tampered);
    const scan = await scanUnprotected(root);
    expect(scan.checkpoints_affected).toBe(1);
    expect(scan.checkpoints_rewritable).toBe(false);
    await protectHistory(root, { apply: true });
    expect(readFileSync(path, 'utf8')).toBe(tampered);
  });
  it('refuses to work through a symlinked backups directory and writes nothing outside the project', async () => {
    const { root } = await legacy();
    const outside = mkdtempSync(join(tmpdir(), 'foker-protect-outside-'));
    try {
      symlinkSync(outside, join(root, '.foker/backups'), 'dir');
      const before = sha(readFileSync(join(root, PATHS.decisions)));
      await expect(protectHistory(root, { apply: true })).rejects.toThrow(/\.foker\/backups/);
      expect(readdirSync(outside)).toEqual([]);
      expect(sha(readFileSync(join(root, PATHS.decisions)))).toBe(before);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports a log it could not scan instead of claiming there is nothing to protect', async () => {
    const { root } = await project();
    await addTasks(root, [{ title: 'Build api', scope: ['api/**'] }], { defaultScope: ['src/**'] });
    mkdirSync(join(root, PATHS.decisions), { recursive: true });
    const scan = await scanUnprotected(root);
    expect(scan.skipped).toEqual([PATHS.decisions]);
  });
});
