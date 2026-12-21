import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FokerError, isTrustedAuthorized, loadConfig } from '@foker/engine';
import {
  detectExecutionHosts,
  type ExecutionHost,
  executionPaths,
  executionRoute,
  hostBinaries,
} from '@foker/integrations';
import { envValue, externalPath, hostSpawn, insideDir } from '../host-spawn.js';
import { type Command, flag } from '../types.js';
import { manageExecution } from './agent-files.js';

const bin = fileURLToPath(new URL('../bin.js', import.meta.url));

/** Nombre del cliente sin la extensión ejecutable; los shims `.cmd`/`.bat` de npm solo en Windows. */
export function clientBinaryName(path: string, platform: NodeJS.Platform = process.platform): string {
  return basename(path).replace(platform === 'win32' ? /\.(exe|cmd|bat)$/i : /\.exe$/i, '');
}
const checkFlag = flag('expose-check', 'string[]', 'Check revisado que se publica por MCP (repetible)');
const verbs = {
  detect: 'Identifica marcadores del cliente sin ejecutar programas del proyecto',
  status: 'Muestra checks, trust y registro MCP del cliente (no prueba conectividad)',
  preview: 'Previsualiza un registro MCP de proyecto sin aplicar cambios',
  install: 'Crea o actualiza solo el registro MCP gestionado; nunca concede permisos',
  uninstall: 'Retira solo el registro MCP intacto generado por Foker',
  route: 'Clasifica un descriptor JSON de ejecución; nunca ejecuta ni interpreta shell',
} as const;
export const agentCommands: Command[] = Object.entries(verbs).map(([verb, description]) => ({
  name: `agent ${verb}`,
  description,
  maxArgs: verb === 'detect' ? 0 : 1,
  flags:
    verb === 'detect'
      ? [flag('client-bin', 'string', 'Binario absoluto del usuario para consultar --version (opcional)')]
      : verb === 'route'
        ? [flag('request', 'string', 'Descriptor de equivalencia y permisos efectivos')]
        : verb === 'install' || verb === 'preview'
          ? [checkFlag]
          : [],
  async run(ctx) {
    const ok = (data: unknown) => ({ data, human: `${JSON.stringify(data, null, 2)}\n`, warnings: [], exitCode: 0 });
    const root = await realpath(ctx.cwd);
    if (verb === 'detect') {
      const hints = detectExecutionHosts((p) => existsSync(join(root, p)), ctx.env);
      const path = String(ctx.flags['client-bin'] || '');
      if (!path) return ok(hints);
      const client = Object.entries(hostBinaries).find(([, name]) => name === clientBinaryName(path));
      if (!client || !isAbsolute(path))
        throw new FokerError('FKR-INP-001', 'Se requiere un binario conocido con ruta absoluta.');
      const binary = await realpath(path);
      const search = await externalPath(ctx.env, root);
      const pathDir = await realpath(dirname(path));
      const rel = relative(root, binary);
      if (
        (!rel.startsWith(`..${sep}`) && !isAbsolute(rel)) ||
        !search.some((dir) => insideDir(dir, pathDir) && insideDir(pathDir, dir)) ||
        clientBinaryName(binary) !== client[1]
      )
        throw new FokerError('FKR-POL-001', 'El sondeo acepta solo el cliente instalado en PATH, fuera del proyecto.');
      const env = { HOME: ctx.env['HOME'], SystemRoot: envValue(ctx.env, 'SystemRoot') };
      const spawnable = hostSpawn(binary, ['--version'], root, env, search);
      const { stdout } = await promisify(execFile)(spawnable.executable, spawnable.args, {
        cwd: spawnable.cwd,
        env: spawnable.env,
        timeout: 3000,
        maxBuffer: 4096,
        windowsHide: true,
        windowsVerbatimArguments: spawnable.windowsVerbatimArguments,
      });
      return ok({ ...hints, installed: client[0], version: stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null });
    }
    const host = (ctx.args[0] === 'claude' ? 'claude-code' : ctx.args[0]) as ExecutionHost;
    if (!Object.hasOwn(executionPaths, host))
      throw new FokerError('FKR-INP-001', 'Selecciona claude, codex, devin, opencode o antigravity.');
    const apply = !ctx.flags['dry-run'];
    if (verb === 'uninstall') return ok(await manageExecution(root, host, bin, undefined, apply, true));
    const { config, commandsHash: hash } = await loadConfig(root);
    const trusted = await isTrustedAuthorized(root, hash, ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {});
    const checks = config.validation.checks;
    if (verb === 'status' || verb === 'route') {
      const state = await manageExecution(root, host, bin);
      const stale = !!state.binding && state.binding.hash !== hash;
      const published = stale ? [] : (state.binding?.checks ?? []);
      if (verb === 'status')
        return ok({
          client: host,
          ...state,
          stale,
          trusted,
          checks: Object.keys(checks).sort(),
          hash,
          mode: trusted && published.length ? 'mcp-configured' : 'manual',
          connectivity: 'unknown',
          hooks: 'not-probed',
          custom_tools: 'mcp',
          client_permissions: 'unknown',
        });
      let request: unknown;
      try {
        request = JSON.parse(String(ctx.flags['request']));
      } catch {
        throw new FokerError('FKR-INP-001', 'Se requiere --request con JSON válido.');
      }
      return ok(executionRoute({ root, hash, trusted, checks, published }, request));
    }
    const names = [...new Set(ctx.flags['expose-check'] as string[])].sort();
    if (
      !names.length ||
      names.some((n) => {
        const c = checks[n];
        return (
          !/^[a-z][a-z0-9-]{0,63}$/.test(n) ||
          !Object.hasOwn(checks, n) ||
          !c ||
          ('builtin' in c && c.builtin === 'secret-scan')
        );
      })
    )
      throw new FokerError('FKR-INP-001', 'Selecciona --expose-check entre los checks ejecutables configurados.');
    return ok(await manageExecution(root, host, bin, { hash, checks: names }, verb === 'install' && apply));
  },
}));
