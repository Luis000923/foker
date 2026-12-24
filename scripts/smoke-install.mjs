// Prueba de instalación limpia del CLI empaquetado (FST-003).
//
// Uso: node scripts/smoke-install.mjs [--keep] [--registry VERSIÓN|ETIQUETA]
//
// 1. Empaqueta los paquetes con `pack-local` (mecanismo real de distribución) en un directorio temporal.
//    Con `--registry`, no empaqueta: instala `@foker/cli@VERSIÓN` desde npm (smoke posterior a publicar). Si
//    VERSIÓN es una versión exacta, `--version` debe coincidir con ella.
// 2. Instala `@foker/cli` con npm en un proyecto vacío fuera del monorepo, cuya ruta tiene espacios.
// 3. Ejecuta el binario instalado sobre un proyecto externo: --version, init, map, doctor, task begin/list
//    desde un subdirectorio, context y el handshake MCP. No usa ningún archivo fuente del repositorio.
//
// Sin `--registry` requiere `pnpm build` y `pnpm build:native` previos. Sale con 1 al primer fallo.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProcess } from './lib/isolation.mjs';
import { packLocal } from './pack-local.mjs';

const keep = process.argv.includes('--keep');
const registryAt = process.argv.indexOf('--registry');
const registry = registryAt === -1 ? null : process.argv[registryAt + 1];
if (registryAt !== -1 && (!registry || registry.startsWith('--'))) {
  console.error('smoke-install: --registry exige una versión o etiqueta (p. ej. 0.1.6 o latest)');
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), 'foker smoke install '));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// Temporary HOME and configuration for everything this script starts (scripts/lib/isolation.mjs).
isolateProcess(work);

/** @param {string} label @param {boolean} ok @param {string} [detail] */
function check(label, ok, detail = '') {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ''}`);
  console.log(`ok  ${label}`);
}

try {
  let spec = `@foker/cli@${registry}`;
  let overrides = {};
  if (!registry) {
    const dist = packLocal(join(work, 'dist'));
    const manifest = JSON.parse(readFileSync(join(dist, 'install-local.json'), 'utf8'));
    spec = manifest.foker;
    overrides = manifest.overrides;
  }

  const app = join(work, 'app con espacio');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'foker-smoke', private: true, overrides }, null, 2));
  execFileSync(npm, ['install', '--no-audit', '--no-fund', spec], {
    cwd: app,
    stdio: ['ignore', 'ignore', 'inherit'],
    shell: process.platform === 'win32',
  });
  const bin = join(app, 'node_modules/@foker/cli/dist/bin.js');
  check('binario instalado', existsSync(bin));

  const project = join(work, 'proyecto ñ');
  mkdirSync(join(project, 'src/sub'), { recursive: true });
  writeFileSync(join(project, 'package.json'), '{"name":"demo","type":"module"}\n');
  writeFileSync(join(project, 'src/math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
  writeFileSync(join(project, 'src/sub/use.ts'), "import { add } from '../math.js';\nexport const two = add(1, 1);\n");
  execFileSync('git', ['init', '-q'], { cwd: project });

  /** @param {string} cwd @param {string[]} args @param {string} [input] */
  const foker = (cwd, args, input = '') => {
    const run = spawnSync(process.execPath, [bin, ...args], { cwd, input, encoding: 'utf8', timeout: 120_000 });
    return { code: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  /** @param {string} cwd @param {string[]} args */
  const json = (cwd, args) => {
    const run = foker(cwd, [...args, '--json']);
    const payload = JSON.parse(run.stdout);
    check(`foker ${args.join(' ')} --json`, payload.schema === 'foker.cli/v1' && run.code === payload.exit_code);
    return { ...run, payload };
  };

  const pkg = JSON.parse(readFileSync(join(app, 'node_modules/@foker/cli/package.json'), 'utf8'));
  const version = foker(project, ['--version']).stdout.trim();
  check('--version', version === pkg.version, version);
  if (registry && /^\d+\.\d+\.\d+/.test(registry)) check(`--version = ${registry}`, version === registry, version);
  check('init', json(project, ['init', '--skip-spec', '--skip-git-hooks']).code === 0);
  check('map', json(project, ['map']).payload.data.files === 2);
  check('doctor', json(project, ['doctor']).code === 0);
  const sub = join(project, 'src/sub');
  check('task begin desde subdirectorio', json(sub, ['task', 'begin', 'smoke', '--scope', 'src/**']).code === 0);
  check('sin .foker en el subdirectorio', !existsSync(join(sub, '.foker')));
  check('task list', json(project, ['task', 'list']).payload.data.length === 1);
  check('context', foker(project, ['context', 'add', '--anchor', 'src/math.ts']).stdout.includes('src/math.ts'));

  const messages = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ];
  const mcp = foker(project, ['mcp', '--root', '.'], `${messages.map((m) => JSON.stringify(m)).join('\n')}\n`);
  const replies = mcp.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  check(
    'mcp tools/list',
    replies.some((r) => r.id === 2 && Array.isArray(r.result?.tools) && r.result.tools.length > 0),
  );
  console.log(
    `smoke-install: correcto (${registry ? `registro ${spec}` : 'pack-local'}, ${process.platform}-${process.arch}, node ${process.version})`,
  );
} catch (error) {
  console.error(`smoke-install: FALLO: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (keep) console.log(`conservado: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
