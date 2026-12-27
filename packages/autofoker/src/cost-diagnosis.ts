import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { FokerError } from '@foker/engine';
import { ANTHROPIC_MODELS, claudeModelAlias } from '@foker/integrations';

/**
 * Where the tokens of a Claude Code session went (ADR-073). It reads the transcript that the host already keeps on this
 * machine, only when a person or an agent asks for it, and returns numbers: no text of the conversation is returned,
 * stored or sent. The usage of each call is what the provider reported. How a call is shared between categories is an
 * estimate by characters, and money is that usage at list price, not an invoice.
 */

export const COST_CATEGORIES = [
  'initial_context',
  'thinking',
  'product_code',
  'tests',
  'documentation',
  'verification',
  'shell_and_git',
  'other_output',
  'messages',
  'foker_commands',
  'foker_records',
  'foker_output',
  'skills_and_agents',
  'delegation',
  'agent_reports',
] as const;
export type CostCategory = (typeof COST_CATEGORIES)[number];

/** What exists because of the process and not because of the product. */
const ADMINISTRATIVE: readonly CostCategory[] = [
  'foker_commands',
  'foker_records',
  'foker_output',
  'skills_and_agents',
  'delegation',
  'agent_reports',
];

/** What each category was for. A category belongs to one group, so the groups add up to the whole. */
export const COST_GROUPS = {
  start_context: ['initial_context'],
  product: ['product_code', 'tests', 'documentation'],
  reasoning: ['thinking', 'messages'],
  validation: ['verification'],
  tools: ['shell_and_git', 'other_output'],
  administration: ['foker_commands', 'foker_records', 'foker_output', 'skills_and_agents'],
  coordination: ['delegation', 'agent_reports'],
} as const satisfies Record<string, readonly CostCategory[]>;
export type CostGroup = keyof typeof COST_GROUPS;

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  output_tokens_details?: { thinking_tokens?: number };
}
interface Block {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}
interface Line {
  type?: string;
  subtype?: string;
  message?: { id?: string; model?: string; usage?: Usage; content?: string | Block[] };
}
type Shares = Partial<Record<CostCategory, number>>;
interface Call {
  model: string;
  usage: Usage;
  before: Shares[];
  made: Shares[];
}

export interface SessionTokens {
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}
export interface SessionCost extends SessionTokens {
  agent: string;
  models: string[];
  /** Model that the delegation asked for; null for the main session, `UNKNOWN` when it asked for none. */
  requested: string | null;
  /** The model that ran is of another family than the one asked for. */
  substituted: boolean;
  calls: number;
  starts_with: number;
  peak_context: number;
  usd: number | null;
}
export interface CostDiagnosis {
  sessions: SessionCost[];
  by_model: Record<string, SessionTokens & { calls: number; usd: number | null }>;
  /** Tokens written once and read again in each later call, shared by who put them there. Estimated. */
  by_category: Partial<Record<CostCategory, { tokens: number; usd: number; percent: number | null }>>;
  by_group: Record<CostGroup, { tokens: number; usd: number; percent: number | null }>;
  /** Tokens are not money: a token read from the cache costs a small part of one that is written. */
  tokens: { total: number; cache_read: number; cache_read_percent: number };
  /** Exact usage at list price. Null when a model has no known price. */
  usd: number | null;
  administrative_percent: number | null;
  delegations: number;
  repeated_reads: number;
  repeated_checks: number;
  failed_calls: number;
  compactions: number;
  exact: string[];
  estimated: string[];
}

/** [input, output, cache read, 5-minute write, 1-hour write] per million tokens, or null for an unknown model. */
function pricesOf(model: string, context: number): [number, number, number, number, number] | null {
  const family = claudeModelAlias(model);
  const known = ANTHROPIC_MODELS.find((m) => m.id === model);
  if (!known || !family) return null;
  const { input_per_mtok: input, output_per_mtok: output } = known.cost;
  // Haiku 5.5 costs five times more for a prompt over 100,000 tokens. A cache read is 1/20 of the input, 1/10 there.
  const many = family === 'haiku' && context > 100_000 ? 5 : 1;
  const read = family === 'haiku' ? 0.1 : 0.05;
  return [input * many, output * many, input * many * read, input * many * 1.25, input * many * 2];
}

const FOKER_COMMAND = /(^|[\s/;(])(foker|run\.mjs|bin\.js)\s+(autofoker|task|migrate|context|prompt|map|sync|doctor)\b/;
const CHECK = /\b(test|phpunit|pytest|vitest|jest|curl|cmp|lint|tsc|mypy)\b/;
const GUIDE = /\.(claude|agents|codex|opencode)\/(skills|agents)|(^|\/)(AGENTS|CLAUDE)\.md/;
const RECORD = /(^|[\s/'"])foker\/|foker\.config\.yaml/;
const TEST_FOLDER = /(^|\/)(tests?|specs?|__tests__)\//;
const TEST_NAME = /[._-](test|spec)\.\w+$/;

const kindOfFile = (path: string): CostCategory =>
  GUIDE.test(path)
    ? 'skills_and_agents'
    : RECORD.test(path)
      ? 'foker_records'
      : TEST_FOLDER.test(path) || TEST_NAME.test(path)
        ? 'tests'
        : /\.md$/.test(path)
          ? 'documentation'
          : 'product_code';

const add = (into: Shares, kind: CostCategory, n: number) => {
  if (n > 0) into[kind] = (into[kind] ?? 0) + n;
};

/** What a shell command wrote, by the destination of its here-documents, and what is left of it. */
function commandShares(command: string): Shares {
  const out: Shares = {};
  const rest = command.replace(
    /([^\n]*)<<-?[ \t]*(['"]?)(\w+)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3(?=\n|$|\))/g,
    (all: string, before: string, _q, _tag, after: string) => {
      const target = /(?:>>?|\btee(?:\s+-a)?)\s*(['"]?)([^\s'"|;&]+)\1/.exec(`${before} ${after}`)?.[2];
      add(out, target ? kindOfFile(target) : 'verification', all.length);
      return '\n';
    },
  );
  for (const line of rest.split(/\n|;|&&/)) {
    if (!line.trim()) continue;
    add(
      out,
      FOKER_COMMAND.test(line) ? 'foker_commands' : CHECK.test(line) ? 'verification' : 'shell_and_git',
      line.length + 1,
    );
  }
  return out;
}

function useShares(block: Block): Shares {
  const size = JSON.stringify(block.input ?? {}).length;
  const input = block.input ?? {};
  if (block.name === 'Bash') return commandShares(String(input['command'] ?? ''));
  if (block.name?.startsWith('mcp__foker')) return { foker_commands: size };
  if (block.name === 'Agent' || block.name === 'Task') return { delegation: size };
  if (typeof input['file_path'] === 'string' && block.name !== 'Read')
    return { [kindOfFile(input['file_path'])]: size };
  return { shell_and_git: size };
}

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((c: Block) => c?.text ?? '').join('')
      : '';

function resultShares(use: Block | undefined, length: number): Shares {
  const command = String(use?.input?.['command'] ?? use?.input?.['file_path'] ?? '');
  if (use?.name === 'Agent' || use?.name === 'Task') return { agent_reports: length };
  if (use?.name === 'Skill') return { skills_and_agents: length };
  if (use?.name?.startsWith('mcp__foker')) return { foker_output: length };
  // A command that mixes several things is shared between them by equal parts: the output does not say whose it is.
  const parts = new Set<CostCategory>();
  for (const line of command.split(/\n|;|&&/)) {
    if (!line.trim()) continue;
    if (FOKER_COMMAND.test(line) || RECORD.test(line)) parts.add('foker_output');
    else if (GUIDE.test(line)) parts.add('skills_and_agents');
    else if (/^\s*(cat|sed|head|tail|git|ls|grep|rg|find|php|node|python3?|npm|composer|curl)\b/.test(line))
      parts.add('other_output');
  }
  if (!parts.size) parts.add('other_output');
  return Object.fromEntries([...parts].map((p) => [p, length / parts.size]));
}

interface Parsed {
  calls: Call[];
  uses: Block[];
  failed: number;
  compactions: number;
}

async function parse(file: string): Promise<Parsed> {
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  const uses = new Map<string, Block>();
  const answered = new Set<string>();
  const said = new Set<string>();
  let before: Shares[] = [];
  let failed = 0;
  let compactions = 0;
  for await (const raw of createInterface({
    input: createReadStream(file, 'utf8'),
    crlfDelay: Number.POSITIVE_INFINITY,
  })) {
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      continue;
    }
    if (line.subtype === 'compact_boundary') compactions += 1;
    const message = line.message;
    if (!message) continue;
    const blocks: Block[] =
      typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content ?? []);
    if (line.type === 'assistant' && message.id && message.usage) {
      // The transcript repeats a message while it grows: it is one call, and its last usage counts.
      let call = byId.get(message.id);
      if (!call) {
        call = { model: message.model ?? 'UNKNOWN', usage: message.usage, before, made: [] };
        before = [];
        byId.set(message.id, call);
        // Messages that the client writes itself were never a call.
        if (call.model !== '<synthetic>') calls.push(call);
      }
      call.usage = message.usage;
      for (const b of blocks) {
        if (b.type === 'text') {
          // A message is written again while it grows: the same text counts once.
          const key = `${message.id} ${b.text}`;
          if (said.has(key)) continue;
          said.add(key);
          call.made.push({ messages: b.text?.length ?? 0 });
        }
        if (b.type !== 'tool_use' || !b.id || uses.has(b.id)) continue;
        uses.set(b.id, b);
        call.made.push(useShares(b));
      }
    } else if (line.type === 'user') {
      for (const b of blocks) {
        if (b.type === 'text')
          before.push(
            /^Base directory for this skill/.test(b.text ?? '')
              ? { skills_and_agents: b.text?.length ?? 0 }
              : { other_output: b.text?.length ?? 0 },
          );
        if (b.type !== 'tool_result' || !b.tool_use_id || answered.has(b.tool_use_id)) continue;
        answered.add(b.tool_use_id);
        if (b.is_error) failed += 1;
        before.push(resultShares(uses.get(b.tool_use_id), textOf(b.content).length));
      }
    }
  }
  return { calls, uses: [...uses.values()], failed, compactions };
}

const merge = (list: Shares[]): { shares: Shares; total: number } => {
  const shares: Shares = {};
  let total = 0;
  for (const one of list)
    for (const [kind, n] of Object.entries(one)) {
      add(shares, kind as CostCategory, n);
      total += n;
    }
  return { shares, total };
};
const parts = (s: Shares, total: number) =>
  Object.entries(s).map(([kind, n]) => [kind as CostCategory, n / total] as const);

/** Files of a session: the main one and its subagents, with the agent of each one. */
async function sessionFiles(file: string): Promise<{ file: string; agent: string; use: string | null }[]> {
  const folder = join(dirname(file), basename(file, '.jsonl'), 'subagents');
  const names = await readdir(folder).catch(() => [] as string[]);
  const agents = await Promise.all(
    names
      .filter((n) => n.endsWith('.jsonl'))
      .sort()
      .map(async (n) => {
        const meta = await readFile(join(folder, n.replace(/\.jsonl$/, '.meta.json')), 'utf8')
          .then((t) => JSON.parse(t) as { agentType?: string; toolUseId?: string })
          .catch(() => null);
        return { file: join(folder, n), agent: meta?.agentType ?? 'UNKNOWN', use: meta?.toolUseId ?? null };
      }),
  );
  return [{ file, agent: 'main', use: null }, ...agents];
}

/** `last` is the newest session of this folder; anything else is the path of a transcript. */
export async function findTranscript(root: string, wanted: string, home = homedir()): Promise<string> {
  if (wanted !== 'last') {
    const file = resolve(root, wanted);
    if (!file.endsWith('.jsonl') || !(await stat(file).catch(() => null))?.isFile())
      throw new FokerError('FKR-INP-001', `No es una transcripción .jsonl: ${wanted.slice(0, 200)}`);
    return file;
  }
  const base = process.env['CLAUDE_CONFIG_DIR'] || join(home, '.claude');
  const folder = join(base, 'projects', resolve(root).replace(/[^a-zA-Z0-9]/g, '-'));
  const files = await Promise.all(
    (await readdir(folder).catch(() => [] as string[]))
      .filter((n) => n.endsWith('.jsonl'))
      .map(async (n) => ({ file: join(folder, n), at: (await stat(join(folder, n))).mtimeMs })),
  );
  const newest = files.sort((a, b) => b.at - a.at)[0];
  if (!newest)
    throw new FokerError('FKR-INP-001', 'No hay sesiones de Claude Code de esta carpeta: indica el archivo .jsonl');
  return newest.file;
}

function tokensOf(sessions: readonly SessionTokens[]): CostDiagnosis['tokens'] {
  const read = sessions.reduce((s, x) => s + x.cache_read, 0);
  const total = sessions.reduce((s, x) => s + x.input + x.cache_write + x.cache_read + x.output, 0);
  return { total, cache_read: read, cache_read_percent: total ? Math.round((read / total) * 1000) / 10 : 0 };
}

export async function diagnoseCost(file: string): Promise<CostDiagnosis> {
  const sessions: SessionCost[] = [];
  const by_model: CostDiagnosis['by_model'] = {};
  const spent = new Map<CostCategory, { tokens: number; usd: number }>();
  const put = (kind: CostCategory, tokens: number, usd: number) => {
    const one = spent.get(kind) ?? { tokens: 0, usd: 0 };
    spent.set(kind, { tokens: one.tokens + tokens, usd: one.usd + usd });
  };
  const seen = new Map<string, number>();
  const checks = new Map<string, number>();
  const asked = new Map<string, string>();
  let delegations = 0;
  let failed_calls = 0;
  let compactions = 0;
  let priced = true;
  for (const source of await sessionFiles(file)) {
    const { calls, uses, failed, compactions: compacted } = await parse(source.file);
    failed_calls += failed;
    compactions += compacted;
    for (const u of uses) {
      const input = u.input ?? {};
      if (u.name === 'Agent' || u.name === 'Task') {
        delegations += 1;
        if (u.id) asked.set(u.id, typeof input['model'] === 'string' ? input['model'] : 'UNKNOWN');
      }
      if (u.name === 'Read') {
        const key = `${source.file} ${JSON.stringify(input)}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      const command = String(input['command'] ?? '').trim();
      if (u.name === 'Bash' && CHECK.test(command)) checks.set(command, (checks.get(command) ?? 0) + 1);
    }
    if (!calls.length) continue;
    const requested = source.agent === 'main' ? null : ((source.use && asked.get(source.use)) ?? 'UNKNOWN');
    const models = [...new Set(calls.map((c) => c.model))];
    const wanted = requested ? claudeModelAlias(requested) : null;
    const session: SessionCost = {
      agent: source.agent,
      models,
      requested,
      substituted: wanted !== null && models.some((m) => claudeModelAlias(m) !== wanted),
      calls: calls.length,
      starts_with: 0,
      peak_context: 0,
      input: 0,
      cache_write: 0,
      cache_read: 0,
      output: 0,
      usd: 0,
    };
    let previous = 0;
    const owners: Shares = {};
    let owned = 0;
    calls.forEach((call, i) => {
      const u = call.usage;
      const input = u.input_tokens ?? 0;
      const read = u.cache_read_input_tokens ?? 0;
      const write = u.cache_creation_input_tokens ?? 0;
      const output = u.output_tokens ?? 0;
      const context = input + read + write;
      const hour = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const price = pricesOf(call.model, context);
      if (!price) priced = false;
      const [pIn, pOut, pRead, pWrite, pHour] = price ?? [0, 0, 0, 0, 0];
      const inputUsd = (input * pIn + (write - hour) * pWrite + hour * pHour) / 1e6;
      const usd = inputUsd + (output * pOut + read * pRead) / 1e6;
      if (i === 0) session.starts_with = context;
      session.peak_context = Math.max(session.peak_context, context);
      const model = by_model[call.model] ?? { calls: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, usd: 0 };
      by_model[call.model] = model;
      model.calls += 1;
      for (const into of [session, model]) {
        into.input += input;
        into.cache_write += write;
        into.cache_read += read;
        into.output += output;
        into.usd = price && into.usd !== null ? into.usd + usd : null;
      }
      // New tokens belong to what arrived since the last call and to what that call wrote.
      const arrived =
        i === 0 ? { shares: {} as Shares, total: 0 } : merge([...call.before, ...(calls[i - 1] as Call).made]);
      const fresh = arrived.total ? parts(arrived.shares, arrived.total) : ([['initial_context', 1]] as const);
      for (const [kind, share] of fresh) put(kind, (input + write) * share, inputUsd * share);
      // What was read from the cache belongs to whoever put it there. A context that shrank was compacted.
      const grown = i === 0 ? context : Math.max(0, context - previous);
      for (const [kind, share] of fresh) {
        add(owners, kind, grown * share);
        owned += grown * share;
      }
      if (read)
        for (const [kind, share] of parts(owners, owned || 1)) put(kind, read * share, (read * pRead * share) / 1e6);
      const made = merge(call.made);
      const thinking = Math.min(
        output,
        u.output_tokens_details?.thinking_tokens ?? Math.max(0, output - Math.ceil(made.total / 3)),
      );
      put('thinking', thinking, (thinking * pOut) / 1e6);
      for (const [kind, share] of made.total ? parts(made.shares, made.total) : ([['messages', 1]] as const))
        put(kind, (output - thinking) * share, ((output - thinking) * pOut * share) / 1e6);
      previous = context;
    });
    sessions.push(session);
  }
  if (!sessions.length) throw new FokerError('FKR-INP-001', 'La transcripción no tiene llamadas a un modelo');
  const total = [...spent.values()].reduce((s, c) => s + c.usd, 0);
  const share = (usd: number) => (total ? Math.round((usd / total) * 1000) / 10 : 0);
  const repeated = (counts: Map<string, number>) => [...counts.values()].reduce((s, n) => s + n - 1, 0);
  return {
    sessions,
    by_model,
    by_category: Object.fromEntries(
      [...spent]
        .sort((a, b) => b[1].usd - a[1].usd)
        .map(([kind, c]) => [
          kind,
          { tokens: Math.round(c.tokens), usd: c.usd, percent: priced ? share(c.usd) : null },
        ]),
    ),
    by_group: Object.fromEntries(
      Object.entries(COST_GROUPS).map(([group, kinds]) => {
        const all = kinds.map((k) => spent.get(k) ?? { tokens: 0, usd: 0 });
        const money = all.reduce((s, c) => s + c.usd, 0);
        return [
          group,
          {
            tokens: Math.round(all.reduce((s, c) => s + c.tokens, 0)),
            usd: money,
            percent: priced ? share(money) : null,
          },
        ];
      }),
    ) as CostDiagnosis['by_group'],
    tokens: tokensOf(sessions),
    usd: priced ? total : null,
    administrative_percent: priced ? share(ADMINISTRATIVE.reduce((s, k) => s + (spent.get(k)?.usd ?? 0), 0)) : null,
    delegations,
    repeated_reads: repeated(seen),
    repeated_checks: repeated(checks),
    failed_calls,
    compactions,
    exact: ['tokens', 'calls', 'models', 'delegations', 'repeated_reads', 'repeated_checks', 'failed_calls'],
    estimated: ['by_category', 'by_group', 'administrative_percent', 'usd (list price, not an invoice)'],
  };
}
