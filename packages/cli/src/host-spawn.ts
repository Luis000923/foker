import { realpath } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { buildSpawnCommand } from '@foker/engine';

/** `path` es `dir` o está dentro; en Windows sin distinguir mayúsculas. */
export function insideDir(dir: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === 'win32' ? win32 : posix;
  const rel = p.relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

/** Lee una variable como Windows, sin distinguir mayúsculas (`Path`, `SystemRoot`). */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
}

/** cmd.exe de la instalación: `%SystemRoot%\System32\cmd.exe`, nunca uno del proyecto. */
export function systemComSpec(env: NodeJS.ProcessEnv, root: string): string | undefined {
  const systemRoot = envValue(env, 'SystemRoot') ?? envValue(env, 'windir');
  if (systemRoot && win32.isAbsolute(systemRoot) && !insideDir(root, systemRoot, 'win32'))
    return win32.join(systemRoot, 'System32', 'cmd.exe');
  return undefined;
}

/** Destinos canónicos de los directorios absolutos de PATH que quedan fuera del proyecto. */
export async function externalPath(
  env: NodeJS.ProcessEnv,
  root: string,
  platform: NodeJS.Platform = process.platform,
  real: (path: string) => Promise<string> = realpath,
): Promise<string[]> {
  const p = platform === 'win32' ? win32 : posix;
  const out: string[] = [];
  for (const dir of (envValue(env, 'PATH') ?? '').split(p.delimiter)) {
    if (!dir || !p.isAbsolute(dir) || insideDir(root, dir, platform)) continue;
    const target = await real(dir).catch(() => undefined);
    if (target && !insideDir(root, target, platform)) out.push(target);
  }
  return out;
}

export interface HostSpawn {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsVerbatimArguments: boolean;
}

/**
 * Prepara la sonda de un CLI de host resuelto a ruta absoluta en Windows. Los shims
 * `.cmd` de npm van por el cmd.exe del sistema (ADR-022); el proceso arranca en el
 * directorio del binario y con un PATH sin directorios del proyecto (el shim busca `node`).
 * `root` y `binary` deben llegar ya canonicalizados con realpath.
 */
export function hostSpawn(
  binary: string,
  args: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
  path: readonly string[],
  platform: NodeJS.Platform = process.platform,
): HostSpawn {
  const p = platform === 'win32' ? win32 : posix;
  if (!p.isAbsolute(binary) || insideDir(root, binary, platform))
    throw new Error(`${binary} no es un binario externo al proyecto`);
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) if (key.toUpperCase() === 'PATH') delete childEnv[key];
  childEnv['PATH'] = path.join(p.delimiter);
  const base = { cwd: p.dirname(binary), env: childEnv };
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(binary))
    return { executable: binary, args: [...args], windowsVerbatimArguments: false, ...base };
  if (!systemComSpec(env, root)) throw new Error('No se encontró el cmd.exe del sistema');
  return { ...buildSpawnCommand(binary, args, platform, env), ...base };
}
