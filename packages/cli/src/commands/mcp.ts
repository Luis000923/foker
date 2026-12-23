import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { FokerError } from '@foker/engine';
import { findProjectRoot } from '../root.js';
import { type Command, flag } from '../types.js';

/** Whether a git repository starts between the directory of the session and the root served (excluded). */
function inOtherRepository(start: string, root: string): boolean {
  for (let dir = start; dir !== root && dirname(dir) !== dir; dir = dirname(dir))
    if (existsSync(join(dir, '.git'))) return true;
  return false;
}

export const mcpCommand: Command = {
  name: 'mcp',
  description: 'Arranca MCP stdio',
  maxArgs: 0,
  flags: [
    flag('root', 'string', 'Raíz'),
    flag('expose-check', 'string[]', 'Publica solo exec/log para estos checks (repetible)'),
    flag('commands-hash', 'string', 'Hash revisado; obligatorio con --expose-check'),
  ],
  async run(ctx) {
    // Import perezoso: el servidor MCP (SDK y validadores Ajv) solo se carga para `foker mcp`.
    const { runStdio } = await import('@foker/mcp');
    const checks = ctx.flags['expose-check'] as string[];
    const hash = String(ctx.flags['commands-hash'] || '');
    if (Boolean(checks.length) !== Boolean(hash) || checks.some((c) => !/^[a-z][a-z0-9-]{0,63}$/.test(c)))
      throw new FokerError('FKR-INP-001', 'Usa --expose-check NOMBRE junto con --commands-hash HASH.');
    const declared = String(ctx.flags['root'] || '.');
    const start = resolve(ctx.cwd, declared);
    // Generated host configs say `--root .`, and hosts launch the server in the directory of the session: from a
    // subdirectory that is not the project. An explicit path is used as written, and so is the execution server.
    const root = declared === '.' && !checks.length ? findProjectRoot(start) : start;
    const startedIn = root === start ? undefined : relative(root, start);
    if (checks.length && (await realpath(root)) !== (await realpath(process.cwd())))
      throw new FokerError('FKR-POL-001', 'El servidor de ejecución debe arrancar en la raíz revisada.');
    try {
      await runStdio({
        root,
        ...(startedIn ? { startedIn } : {}),
        ...(startedIn && inOtherRepository(start, root) ? { otherRepository: true } : {}),
        ...(checks.length
          ? { execution: { checks, hash, budgetTokens: Number(ctx.env['FOKER_MCP_RESPONSE_TOKENS'] ?? 600) } }
          : {}),
        ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
      });
    } catch (error) {
      const data = (error as { data?: { code?: string } }).data;
      if (data?.code === 'FKR-CFG-002') throw new FokerError('FKR-CFG-002', 'Root inexistente o no es directorio.');
      throw error;
    }
    return { data: null, warnings: [], exitCode: 0, human: '' };
  },
};
