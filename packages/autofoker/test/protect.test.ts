/**
 * ADR-054 rev. 2 · persisted and exported Autofoker data never carries recognised secrets.
 * Every secret below is synthetic and built at run time (no literal key in the repository).
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addTasks,
  minimizeActor,
  openSession,
  PATHS,
  protectDeep,
  recognizeProject,
  recordDecision,
  redact,
  resumeRun,
  StateStore,
  sanitizeText,
  writeCheckpoint,
} from '../src/index.js';
import { project } from './helpers.js';

const k = (...parts: string[]) => parts.join('');
const SECRETS = {
  openai: k('sk-', 'proj-', 'Zq7Xw2Lm9Pk4Rt8Vb3Nc6Hd1Jf5Gs0Ya'),
  anthropic: k('sk-', 'ant-', 'api03-', 'Qm4Wn8Er2Ty6Ui0Op3As7Df1Gh5Jk9L'),
  aws: k('AKIA', 'Q7TZ4K9M2WXP5R3N'),
  github: k('ghp_', 'Xy7Kd9Qm2Lp4Rt8Vb3Nc6Hd1Jf5Gs0YaWe12'),
  assigned: k('hunter', '2-Synthetic-Pw'),
  url: k('s3cr', 'etUrlPw'),
  jwt: k('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTYifQ', '.', 'SflKxwRJSMeKKF2QT4fwpM'),
  bearer: k('Bearer ', 'Tk9zYW1wbGVUb2tlblZhbHVlMTIzNDU2'),
};
const RAW = [
  SECRETS.openai,
  SECRETS.anthropic,
  SECRETS.aws,
  SECRETS.github,
  SECRETS.assigned,
  SECRETS.url,
  'hbGciOiJIUzI1NiJ9',
  'Tk9zYW1wbGVUb2tlblZhbHVlMTIzNDU2',
];
const TEXT = `Call ${SECRETS.openai} or ${SECRETS.anthropic}; aws ${SECRETS.aws}; gh ${SECRETS.github}; password=${SECRETS.assigned}; db postgres://app:${SECRETS.url}@db:5432/x; jwt ${SECRETS.jwt}; Authorization: ${SECRETS.bearer}`;

const noRaw = (where: string, text: string) => {
  for (const raw of RAW) expect(text, `${where} leaks ${raw.slice(0, 6)}…`).not.toContain(raw);
};

describe('redaction rules', () => {
  it('redacts every synthetic format and keeps ids, hashes and plain prose intact', () => {
    noRaw('redact', redact(TEXT));
    const hash = 'a'.repeat(64);
    const plain = `Build api U01 tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ ckp_01HZZZZZZZZZZZZZZZZZZZZZZZ ${hash} src/**`;
    expect(redact(plain)).toBe(plain);
    expect(protectDeep({ evidence_hash: hash, n: 3, list: [TEXT] }).evidence_hash).toBe(hash);
    // Redaction happens before truncation: a cut key cannot escape.
    expect(sanitizeText(`x ${SECRETS.openai}`, 20)).not.toContain(SECRETS.openai.slice(0, 18));
  });

  it('minimizes actors to a stable reference', () => {
    expect(minimizeActor('cli:alice')).toMatch(/^cli:[0-9a-f]{12}$/);
    expect(minimizeActor('cli:alice')).toBe(minimizeActor('cli:alice'));
    expect(minimizeActor(minimizeActor('cli:alice'))).toBe(minimizeActor('cli:alice'));
    expect(minimizeActor(null)).toBeNull();
  });
});

describe('no secret reaches a persisted or transferred artifact', () => {
  it('state.json, decisions.jsonl, events, session.json, checkpoints, recognition.json and handoff.md', async () => {
    const { root, write } = await project();
    write('.env', `API_KEY=${SECRETS.openai}\nAWS=${SECRETS.aws}\n`);
    await addTasks(
      root,
      [{ title: `Rotate ${SECRETS.github}`, scope: ['api/**'], description: TEXT, acceptance: [TEXT] }],
      { defaultScope: ['src/**'], objective: `Ship with ${SECRETS.openai}` },
    );
    await recordDecision(root, { text: TEXT, refs: [`config?token=${SECRETS.assigned}`] });
    await openSession(root, { host: 'claude-code', actor: 'cli:alice' });
    await writeCheckpoint(root, 'manual', { host: 'claude-code', actor: 'cli:alice', note: TEXT });
    await recognizeProject(root);
    const resumed = await resumeRun(root, { host: 'codex', actor: 'cli:alice', takeover: true });
    expect(resumed.resumed).toBe(true);
    const dir = join(root, '.foker/autofoker');
    const files = [
      PATHS.state,
      PATHS.decisions,
      PATHS.events,
      PATHS.session,
      PATHS.handoff,
      '.foker/autofoker/recognition.json',
      ...readdirSync(join(dir, 'checkpoints')).map((f) => join(PATHS.checkpoints, f)),
    ];
    for (const file of files) {
      const text = readFileSync(join(root, file), 'utf8');
      noRaw(file, text);
      expect(text, `${file} names the OS user`).not.toContain('cli:alice');
    }
    noRaw('resume result', JSON.stringify(resumed));
  });

  it('a state written before protection is redacted on its next save (compatibility)', async () => {
    const { root } = await project();
    await addTasks(root, [{ title: 'Build api', scope: ['api/**'] }], { defaultScope: ['src/**'] });
    const path = join(root, PATHS.state);
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    legacy.items[0].description = TEXT;
    writeFileSync(path, JSON.stringify(legacy));
    const store = new StateStore(root);
    expect((await store.load()).items[0]?.description).toContain(SECRETS.aws);
    await store.update(() => {});
    noRaw('state.json', readFileSync(path, 'utf8'));
  });
});
