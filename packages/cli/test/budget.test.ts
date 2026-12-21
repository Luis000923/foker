import { closeSync, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

interface Out {
  ok: boolean;
  exit_code: number;
  // biome-ignore lint/suspicious/noExplicitAny: test helper over arbitrary JSON
  data: any;
  errors?: { code: string; message: string }[];
}
let root: string;

async function foker(argv: string[], options: { confirm?: boolean; json?: boolean } = {}) {
  const chunks: string[] = [];
  const io: IO = {
    stdout: (t) => chunks.push(t),
    stderr: () => {},
    isTTY: options.confirm !== undefined,
    prompt: async () => '',
    confirm: async () => options.confirm === true,
  };
  const json = options.json !== false;
  const code = await main([...argv, ...(json ? ['--json'] : []), '--cwd', root], {}, io);
  const raw = chunks.join('');
  return { code, raw, out: (json ? JSON.parse(raw) : null) as Out };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker-budget-'));
  await writeFile(join(root, 'foker.config.yaml'), 'version: 1\nintegrations:\n  language: en\n');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('foker budget', () => {
  it('status is read-only: the budget directory is never created', async () => {
    expect(existsSync(join(root, '.foker'))).toBe(false);
    const r = await foker(['budget', 'status']);
    expect(r.code).toBe(0);
    expect(r.out.data).toMatchObject({ mode: 'observe', enforcement: { level: 'ADVISORY' } });
    expect(r.out.data.views[0].scope).toBe('project');
    expect(r.out.data.log).toMatchObject({ bad_lines: 0, torn_tail: false });
    expect(existsSync(join(root, '.foker'))).toBe(false);
  });

  it('set lowers or first-sets limits non-interactively; defaults need no --id', async () => {
    expect((await foker(['budget', 'set', '--project', '500000'])).code).toBe(0);
    expect((await foker(['budget', 'set', '--session', '100000'])).code).toBe(0);
    expect((await foker(['budget', 'set', '--task', '30000'])).code).toBe(0);
    expect((await foker(['budget', 'set', '--task', '9000', '--id', 'T1'])).code).toBe(0);
    const s = await foker(['budget', 'status']);
    expect(s.out.data.views.find((v: { scope: string }) => v.scope === 'project').limit).toEqual({ tokens: 500000 });
    expect(s.out.data.defaults).toEqual({ session: { tokens: 100000 }, task: { tokens: 30000 } });
    expect((await foker(['budget', 'set', '--project', '400000'])).code).toBe(0);
  });

  it('refuses to raise a limit non-interactively (FKR-BUD-003) and keeps it', async () => {
    await foker(['budget', 'set', '--project', '1000']);
    const raise = await foker(['budget', 'set', '--project', '5000']);
    expect(raise.code).toBe(6);
    expect(raise.out.errors?.[0]?.code).toBe('FKR-BUD-003');
    const s = await foker(['budget', 'status']);
    expect(s.out.data.views[0].limit).toEqual({ tokens: 1000 });
    expect((await foker(['budget', 'set', '--project', '2000'], { confirm: false })).code).toBe(6);
    expect((await foker(['budget', 'set', '--project', '2000'], { confirm: true })).code).toBe(0);
    expect((await foker(['budget', 'set', '--mode', 'strict'])).code).toBe(0);
    expect((await foker(['budget', 'set', '--mode', 'observe'])).out.errors?.[0]?.code).toBe('FKR-BUD-003');
  });

  it('record dedupes by --event-id and never turns omitted counts into zero', async () => {
    const args = ['budget', 'record', '--agent', 'dev', '--input', '100', '--event-id', 'req-1'];
    const first = await foker(args);
    expect(first.out.data.duplicate).toBe(false);
    expect(first.out.data.event.tokens).toMatchObject({ input: 100, output: null });
    expect((await foker(args)).out.data.duplicate).toBe(true);
    const report = await foker(['budget', 'report', '--by-agent']);
    expect(report.out.data.totals).toMatchObject({ events: 1, input: 100, unknown_events: 1, cost_unknown_events: 1 });
    expect(report.out.data.by.agent[0]).toMatchObject({ key: 'dev', tokens: 100 });
    expect(report.out.data.projection.kind).toBe('projection');
  });

  it('record with a provider usage object and explicit cost splits cost by origin', async () => {
    await foker([
      'budget',
      'record',
      '--agent',
      'dev',
      '--format',
      'anthropic',
      '--cost-amount',
      '0.5',
      '--currency',
      'USD',
      '--usage-json',
      JSON.stringify({ input_tokens: 10, output_tokens: 5 }),
    ]);
    const r = await foker(['budget', 'report']);
    expect(r.out.data.totals.cost.USD).toMatchObject({ provider_reported: '0.5', estimated: '0', total: '0.5' });
  });

  it('report --json exposes provenance sections and null savings with a reason', async () => {
    await foker(['budget', 'record', '--agent', 'dev', '--input', '100', '--event-id', 'r1']);
    const d = (await foker(['budget', 'report', '--by-session'])).out.data;
    expect(Object.keys(d)).toEqual(
      expect.arrayContaining(['schema', 'usage', 'cost', 'savings', 'by', 'waste', 'reservations', 'projection']),
    );
    expect(d.usage.unknown.events).toBe(1);
    expect(d.cost.estimated_label).toBe('ESTIMATED');
    expect(d.savings.simulated).toMatchObject({ tokens_saved: null });
    expect(d.savings.measured.reason).toBeTruthy();
    expect(d.by.session).toBeDefined();
  });

  it('report headings render in English and Spanish', async () => {
    await foker(['budget', 'record', '--agent', 'dev', '--input', '100', '--event-id', 'r2']);
    const en = await foker(['budget', 'report'], { json: false });
    expect(en.raw).toContain('Usage reported by the provider');
    expect(en.raw).toContain('Usage unknown');
    expect(en.raw).toContain('Simulated savings: no data');
    await writeFile(join(root, 'foker.config.yaml'), 'version: 1\nintegrations:\n  language: es\n');
    const es = await foker(['budget', 'report'], { json: false });
    expect(es.raw).toContain('Consumo informado por el proveedor');
    expect(es.raw).toContain('Consumo desconocido');
    expect(es.raw).toContain('Ahorro medido: sin datos');
  });

  it('estimate prints a labelled range', async () => {
    const r = await foker(['budget', 'estimate', 'fix login bug', '--files', '3']);
    expect(r.code).toBe(0);
    const d = r.out.data;
    expect(d.kind).toBe('estimate');
    expect(d.optimistic).toBeLessThanOrEqual(d.expected);
    expect(d.expected).toBeLessThanOrEqual(d.conservative);
    expect(d.basis).toBe('heuristic');
    const human = await foker(['budget', 'estimate', 'fix login bug'], { json: false });
    expect(human.raw).toMatch(/Estimate \(not a measurement\)/);
  });

  it('request does not change limits; approve needs a person; approval raises only the budget', async () => {
    await foker(['budget', 'set', '--project', '1000']);
    const req = await foker(['budget', 'request', '--scope', 'project', '--increase', '500', '--reason', 'more work']);
    expect(req.code).toBe(0);
    const id = req.out.data.request.id as string;
    expect(req.out.data.request).toMatchObject({
      status: 'open',
      original: { tokens: 1000 },
      increase: { tokens: 500 },
    });
    expect((await foker(['budget', 'status'])).out.data.views[0].limit).toEqual({ tokens: 1000 });
    const denied = await foker(['budget', 'approve', id]);
    expect(denied.out.errors?.[0]?.code).toBe('FKR-BUD-003');
    expect((await foker(['budget', 'approve', id], { confirm: true })).code).toBe(0);
    expect((await foker(['budget', 'status'])).out.data.views[0].limit).toEqual({ tokens: 1500 });
  });

  it('reserve, settle and strict rejection', async () => {
    await foker(['budget', 'set', '--project', '1000', '--mode', 'strict']);
    const first = await foker(['budget', 'reserve', '--operation', 'op1', '--agent', 'dev', '--tokens', '800']);
    expect(first.out.data.granted).toBe(true);
    const over = await foker(['budget', 'reserve', '--operation', 'op2', '--agent', 'dev', '--tokens', '800']);
    expect(over.code).toBe(6);
    expect(over.out.errors?.[0]?.code).toBe('FKR-BUD-001');
    expect((await foker(['budget', 'settle', 'op1', '--unknown'])).out.data.status).toBe('pending_reconciliation');
    expect((await foker(['budget', 'release', 'op1'])).out.errors?.[0]?.code).toBe('FKR-BUD-003');
    expect((await foker(['budget', 'release', 'op1'], { confirm: true })).code).toBe(0);
  });

  it('export and import round trip; export refuses to overwrite without --force', async () => {
    await foker(['budget', 'record', '--agent', 'dev', '--input', '5', '--output', '5', '--event-id', 'e1']);
    const file = join(root, 'bundle.json');
    expect((await foker(['budget', 'export', '--out', file])).code).toBe(0);
    expect((await foker(['budget', 'export', '--out', file])).code).toBe(2);
    expect((await foker(['budget', 'export', '--out', file, '--force'])).code).toBe(0);
    // One descriptor for stat and read: no check-then-use window on the path.
    const fd = openSync(file, 'r');
    try {
      // POSIX permissions only: Windows reports 0o666 for any writable file.
      if (process.platform !== 'win32') expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(fd, 'utf8')).schema).toBe('foker.budget.export/1');
    } finally {
      closeSync(fd);
    }
    const again = await foker(['budget', 'import', file]);
    expect(again.out.data).toMatchObject({ added: 0, skipped: 1 });
    await rm(join(root, '.foker'), { recursive: true });
    expect((await foker(['budget', 'import', file])).out.data).toMatchObject({ added: 1, skipped: 0 });
  });

  it('history, explain, recover and compact answer', async () => {
    await foker(['budget', 'set', '--project', '1000']);
    expect((await foker(['budget', 'history'])).out.data.limit_changes).toHaveLength(1);
    const e = await foker(['budget', 'explain', '--task', 'T1', '--scope', 'project']);
    expect(e.out.data.binding).toBe('project');
    expect((await foker(['budget', 'recover'])).code).toBe(0);
    expect((await foker(['budget', 'compact'])).code).toBe(0);
  });

  it('follows the project language', async () => {
    const en = await foker(['budget', 'status'], { json: false });
    expect(en.raw).toMatch(/Budget: mode observe/);
    expect(en.raw).toMatch(/ADVISORY/);
    await writeFile(join(root, 'foker.config.yaml'), 'version: 1\n');
    const es = await foker(['budget', 'status'], { json: false });
    expect(es.raw).toMatch(/Presupuesto: modo observe/);
  });
});
