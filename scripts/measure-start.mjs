#!/usr/bin/env node
// Measures what a real Claude Code sends to the model before it does anything, without a model.
//
//   node scripts/measure-start.mjs [--save FILE] [--with DIR]... [--eager] PROJECT...
//
// `--with` mounts another folder that the projects need, read-only. `--eager` loads the tools without tool search, as a
// host without it does.
//
// The client runs in the same sandbox as scripts/host-sandbox.mjs: no network, no real home, no account. The only API
// it can reach is a stub on the loopback of the sandbox, which records the request and answers with one word. So the
// text is exact and costs nothing. Tokens are NOT measured here: that needs the tokenizer of the provider.
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideSandbox, findOnPath, isolatedEnv, runInSandbox } from './lib/isolation.mjs';
import { listenFetchable } from './lib/listen.mjs';

const INSIDE = '--inside';
const OUT = '/tmp/foker-out';
const args = process.argv.slice(2);
if (args[0] === INSIDE) await inside(.../** @type {[string, string, string]} */ (args.slice(1)));
else outside();

/** @param {string} source @param {string} client @param {string} search */
async function inside(source, client, search) {
  assertInsideSandbox();
  mkdirSync('/tmp/foker', { recursive: true });
  // A copy: the hooks of the project write their own state, and the original is mounted read-only.
  const project = '/tmp/foker/project';
  cpSync(source, project, { recursive: true, verbatimSymlinks: true });
  /** @type {any[]} */
  const requests = [];
  const create = () =>
    createServer((req, res) => {
      let body = '';
      req.on('data', (part) => {
        body += part;
      });
      req.on('end', () => {
        if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages')) return void res.writeHead(404).end('{}');
        try {
          requests.push(JSON.parse(body));
        } catch {
          // Not a request for a model.
        }
        const message = { id: 'msg_stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: null };
        const usage = { input_tokens: 1, output_tokens: 1 };
        const events = [
          { type: 'message_start', message: { ...message, content: [], stop_sequence: null, usage } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
          { type: 'message_stop' },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
      });
    });
  const { server, port } = await listenFetchable(create);
  const { env } = isolatedEnv({ root: '/tmp/foker' });
  const own = '/tmp/foker/client';
  mkdirSync(own);
  symlinkSync(client, join(own, basename(client)));
  Object.assign(env, {
    PATH: [own, env['PATH']].join(delimiter),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    // Not a credential: the stub accepts anything.
    ANTHROPIC_API_KEY: 'stub',
    ENABLE_TOOL_SEARCH: search,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  const mcp = join(project, '.mcp.json');
  const run = spawn(
    client,
    ['-p', 'Say ok.', '--model', 'claude-opus-5-6', '--strict-mcp-config', '--mcp-config', mcp],
    { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  for (const stream of [run.stdout, run.stderr])
    stream.on('data', (part) => {
      log += part;
    });
  const timer = setTimeout(() => run.kill(), 45_000);
  await new Promise((done) => run.on('close', done));
  clearTimeout(timer);
  server.close();
  // The main request is the one that carries the tools; the client may send small ones for its own use.
  const main = requests.find((r) => r.tools?.length) ?? null;
  writeFileSync(join(OUT, 'start.json'), JSON.stringify({ main, log: log.slice(-2000) }), {
    flag: 'wx',
    mode: 0o600,
  });
  process.exit(0);
}

function outside() {
  /** @type {string | undefined} */
  let save;
  /** @type {string[]} */
  const extra = [];
  let search = 'true';
  while (args[0]?.startsWith('--')) {
    const name = args.shift();
    if (name === '--eager') search = 'false';
    else if (name === '--save' && args[0]) save = resolve(/** @type {string} */ (args.shift()));
    else if (name === '--with' && args[0]) extra.push(realpathSync(/** @type {string} */ (args.shift())));
    else args.length = 0;
  }
  const client = findOnPath('claude');
  if (!args.length || !client) {
    console.error(
      client
        ? 'usage: node scripts/measure-start.mjs [--save FILE] [--with DIR] [--eager] PROJECT...'
        : 'claude is not on PATH',
    );
    process.exit(2);
  }
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const given of args) {
    const project = realpathSync(given);
    const shared = mkdtempSync(join(tmpdir(), 'foker-start-'));
    const run = runInSandbox({
      args: [fileURLToPath(import.meta.url), INSIDE, project, client, search],
      binaries: [client],
      readonly: [fileURLToPath(new URL('../', import.meta.url)), project, ...extra],
      writable: [[shared, OUT]],
    });
    if (!run) {
      console.error('refused: bubblewrap (Linux) is required, the client was not started');
      process.exit(1);
    }
    const file = join(shared, 'start.json');
    const found = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    rmSync(shared, { recursive: true, force: true });
    if (!found?.main) {
      console.error(`${given}: no request was recorded\n${found?.log ?? ''}`);
      process.exit(1);
    }
    out[given] = found.main;
    const size = (/** @type {unknown} */ v) => (v === undefined ? 0 : JSON.stringify(v).length);
    const { system, tools, messages } = found.main;
    console.log(JSON.stringify({ project: given, system: size(system), tools: size(tools), messages: size(messages) }));
  }
  if (save) writeFileSync(save, JSON.stringify(out));
}
