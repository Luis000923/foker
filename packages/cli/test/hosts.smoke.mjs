// Smoke opcional sin login, modelos ni trust. No usar las configuraciones personales del operador.
// Arranca clientes reales: solo dentro de bubblewrap (Linux), sin red, sin bus de sesión y con /home vacío.
// Sin bubblewrap se niega a ejecutar (scripts/lib/isolation.mjs).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { assertInsideSandbox, findOnPath, runInSandbox } from '../../../scripts/lib/isolation.mjs';

const HOSTS = [
  ['claude-code', 'claude', ['mcp', 'get', 'foker-exec']],
  ['codex', 'codex', ['mcp', 'get', 'foker-exec', '--json']],
  ['devin', 'devin', ['mcp', 'get', 'foker-exec', '--process-model', 'in-process']],
  ['opencode', 'opencode', ['mcp', 'list']],
  ['antigravity', 'agy', ['mcp', 'list']],
];
if (process.env.FOKER_SANDBOXED) {
  assertInsideSandbox();
  // A client installed outside and missing inside is a broken sandbox, never an absent client.
  for (const cmd of (process.env.FOKER_SANDBOXED_CLIENTS ?? '').split(',').filter(Boolean))
    if (!findOnPath(cmd)) throw new Error(`${cmd} is installed but missing inside the sandbox`);
} else {
  const found = HOSTS.map(([, cmd]) => cmd).filter((cmd) => findOnPath(cmd));
  const sandboxed = runInSandbox({
    args: [fileURLToPath(import.meta.url)],
    binaries: found.map((cmd) => findOnPath(cmd)),
    readonly: [fileURLToPath(new URL('../../../', import.meta.url))],
    env: { FOKER_SANDBOXED: '1', FOKER_SANDBOXED_CLIENTS: found.join(',') },
  });
  if (!sandboxed) console.error('refused: bubblewrap is required, the clients are never run unprotected');
  process.exit(sandboxed ? (sandboxed.status ?? 1) : 1);
}

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'fsde-hosts-'));
for (const [target, cmd, args] of HOSTS) {
  const cwd = join(tmp, target);
  const home = join(cwd, 'home');
  mkdirSync(join(home, '.codex'), { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    CODEX_HOME: join(home, '.codex'),
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
  };
  const run = (program, argv) =>
    spawnSync(program, argv, { cwd, env, encoding: 'utf8', timeout: 15000, maxBuffer: 65536 });
  writeFileSync(
    join(cwd, 'foker.config.yaml'),
    `version: 1\nvalidation:\n  checks:\n    noop: { run: [${JSON.stringify(process.execPath)}, "--version"] }\n`,
  );
  const installed = run(process.execPath, [bin, 'agent', 'install', target, '--expose-check', 'noop', '--json']);
  if (installed.status !== 0) throw new Error(`install ${target}: ${installed.status}`);
  const r = run(cmd, args);
  const output = `${r.stdout ?? ''} ${r.stderr ?? ''}`;
  console.log(
    JSON.stringify({
      target,
      version: run(cmd, ['--version']).stdout?.match(/\d+\.\d+\.\d+/)?.[0],
      exit: r.status,
      error: r.error?.code,
      listed: r.status === 0 && output.includes('foker-exec'),
      approval: /pending approval/i.test(output),
      connected: r.status === 0 && /foker-exec\s+connected/i.test(stripVTControlCharacters(output)),
    }),
  );
  if (target === 'codex' && !(r.status === 0 && output.includes('foker-exec'))) {
    // Sobrescritura de una invocación: comprueba el parser stdio sin confiar en un proyecto por el usuario.
    const config = JSON.parse(installed.stdout).data.proposed.split('\n');
    const flags = config
      .slice(1)
      .filter(Boolean)
      .flatMap((line) => ['-c', `mcp_servers.foker-exec.${line}`]);
    const single = run(cmd, [...flags, ...args]);
    console.log(
      JSON.stringify({
        target,
        scope: 'invocation',
        listed: single.status === 0 && single.stdout.includes('foker-exec'),
      }),
    );
    if (single.status === 0) {
      const child = spawn(cmd, ['app-server', ...flags], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
      const timer = setTimeout(() => child.kill(), 15000);
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
      const rpc = async (id, method, params) => {
        send({ id, method, params });
        for (;;) {
          const line = await lines.next();
          if (line.done) throw new Error(`Codex cerrado en ${method}`);
          const msg = JSON.parse(line.value);
          if (msg.id === id) return msg.result;
        }
      };
      try {
        await rpc(1, 'initialize', { clientInfo: { name: 'fsde', title: 'FSDE', version: '1' } });
        send({ method: 'initialized', params: {} });
        const status = await rpc(2, 'mcpServerStatus/list', { serverName: 'foker-exec', detail: 'full' });
        const tools = Object.keys(status?.data?.[0]?.tools ?? {}).sort();
        console.log(JSON.stringify({ target, scope: 'invocation', tools }));
        if (tools.join(',') !== 'foker_exec,foker_log') throw new Error('Codex no recibió el catálogo mínimo');
      } finally {
        clearTimeout(timer);
        child.kill();
      }
    }
  }
}
