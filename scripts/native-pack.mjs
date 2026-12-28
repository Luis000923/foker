import { execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Target Rust → sufijo de plataforma de napi-rs (`<binaryName>.<sufijo>.node`). Solo plataformas PUBLICADAS:
 * de aquí salen los tarballs de release y las `optionalDependencies` de `@foker/core`. */
export const PLATFORMS = {
  'x86_64-unknown-linux-gnu': 'linux-x64-gnu',
  'aarch64-unknown-linux-gnu': 'linux-arm64-gnu',
  'x86_64-apple-darwin': 'darwin-x64',
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-pc-windows-msvc': 'win32-x64-msvc',
};

/** Se compilan y se prueban en `release.yml` pero aún no se publican (ADR-014: Windows ARM64 no está en la beta).
 * Publicarlos exige crear antes el paquete en npm; hasta entonces no entran en `PLATFORMS`. */
export const UNPUBLISHED_PLATFORMS = {
  'aarch64-pc-windows-msvc': 'win32-arm64-msvc',
};

/** Todo lo que CI sabe compilar y probar: publicadas + sin publicar. */
export const BUILD_PLATFORMS = { ...PLATFORMS, ...UNPUBLISHED_PLATFORMS };

/** Campos `os`/`cpu`/`libc` de cada paquete de plataforma; npm instala solo el que casa con el host. */
const PLATFORM_FIELDS = {
  'linux-x64-gnu': { os: ['linux'], cpu: ['x64'], libc: ['glibc'] },
  'linux-arm64-gnu': { os: ['linux'], cpu: ['arm64'], libc: ['glibc'] },
  'darwin-x64': { os: ['darwin'], cpu: ['x64'] },
  'darwin-arm64': { os: ['darwin'], cpu: ['arm64'] },
  'win32-x64-msvc': { os: ['win32'], cpu: ['x64'] },
  'win32-arm64-msvc': { os: ['win32'], cpu: ['arm64'] },
};

export const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const corePkgDir = join(root, 'packages', 'core');
const isWindows = process.platform === 'win32';

/**
 * Ejecuta un comando sin shell y devuelve su stdout.
 * En Windows, npm/pnpm son scripts `.cmd` y requieren shell; los argumentos son constantes o rutas propias.
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 */
export function run(command, args, cwd) {
  // Un archivo evita depender de pipes bloqueados por algunos entornos aislados.
  const capture = mkdtempSync(join(tmpdir(), 'foker-command-'));
  const output = join(capture, 'stdout');
  // 'w+': the same descriptor is read back, so the path is never reopened after creation.
  const fd = openSync(output, 'w+');
  try {
    // With shell: true (Windows .cmd shims) cmd.exe splits on spaces: quote arguments that contain them.
    const argv = isWindows ? args.map((a) => (/[\s&()^]/.test(a) ? `"${a}"` : a)) : args;
    execFileSync(command, argv, { cwd, stdio: ['ignore', fd, 'inherit'], shell: isWindows });
    const buffer = Buffer.alloc(fstatSync(fd).size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.toString('utf8', 0, offset);
  } finally {
    closeSync(fd);
    rmSync(capture, { recursive: true, force: true });
  }
}

/** Legal notices shipped in every published package (AGPL-3.0-or-later, NOTICE, additional permission). */
// LICENSES/Apache-2.0.txt: NOTICE points to it for the Apache-2.0 material (packages/engine/src/compressor/toolschema.ts).
export const LEGAL_FILES = ['LICENSE', 'NOTICE', 'LICENSE-EXCEPTION.md', 'LICENSES/Apache-2.0.txt'];

/**
 * Copies the repository legal notices into a staged package directory.
 * @param {string} dir
 */
export function copyLegal(dir) {
  for (const file of LEGAL_FILES) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    copyFileSync(join(root, file), join(dir, file));
  }
  // npm only adds LICENSE on its own: NOTICE and the permission must be listed in `files`.
  const manifest = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (Array.isArray(pkg.files)) {
    pkg.files = [...new Set([...pkg.files, ...LEGAL_FILES])];
    writeFileSync(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
  }
}

/** Crea el paquete de plataforma con el addon ya compilado.
 * @param {string} coreDir
 * @param {string} platform
 * @param {string} binariesDir
 */
export function prepareNative(coreDir, platform, binariesDir = coreDir) {
  const pkg = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8'));
  const binaryFile = `${pkg.napi.binaryName}.${platform}.node`;
  const binary = join(binariesDir, binaryFile);
  if (!existsSync(binary)) throw new Error(`no existe el binario ${binary}`);
  const platformDir = join(coreDir, 'npm', platform);
  mkdirSync(platformDir, { recursive: true });
  copyFileSync(binary, join(platformDir, binaryFile));
  writeNativePackage(platformDir, pkg, platform, binaryFile);
  copyLegal(platformDir);
  return platformDir;
}

/** Etiqueta de npm para una versión: el identificador de prerelease (`0.1.0-beta.0` → `beta`) o `latest`.
 * @param {string} version
 */
export function distTag(version) {
  return /^\d+\.\d+\.\d+-([a-z]+)/.exec(version)?.[1] ?? 'latest';
}

/** Escribe el package.json del paquete de plataforma (versión, licencia, `os`/`cpu`/`libc`, `publishConfig`).
 * No usa `napi create-npm-dirs`: su bloqueo del sistema de archivos agota el tiempo en Windows.
 * @param {string} platformDir
 * @param {{ version: string, license: string, author?: string, repository?: object, engines?: object }} corePkg
 * @param {string} platform
 * @param {string} binaryFile
 */
export function writeNativePackage(platformDir, corePkg, platform, binaryFile) {
  const fields = PLATFORM_FIELDS[/** @type {keyof typeof PLATFORM_FIELDS} */ (platform)];
  if (!fields) throw new Error(`plataforma sin definición os/cpu/libc: ${platform}`);
  const pkg = {
    name: `@foker/core-${platform}`,
    version: corePkg.version,
    description: `Foker native addon (napi-rs) for ${platform}.`,
    license: corePkg.license,
    author: corePkg.author,
    repository: corePkg.repository,
    ...fields,
    main: binaryFile,
    files: [binaryFile],
    engines: corePkg.engines,
    publishConfig: { access: 'public', tag: distTag(corePkg.version) },
  };
  writeFileSync(join(platformDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
}

/** `optionalDependencies` de `@foker/core`: un paquete por plataforma soportada, versión exacta.
 * Se inyecta al empaquetar, no en el repo: antes de publicar, pnpm no puede resolverlos en el registro.
 * @param {string} version
 */
export function nativeOptionalDependencies(version) {
  return Object.fromEntries(Object.values(PLATFORMS).map((platform) => [`@foker/core-${platform}`, version]));
}

/** Empaqueta únicamente archivos locales; no ejecuta lifecycle scripts ni consulta el registro.
 * @param {string} dir
 * @param {string} out
 */
export function pack(dir, out) {
  const result = JSON.parse(
    run(
      'npm',
      [
        'pack',
        '.',
        '--update-notifier=false',
        '--json',
        '--offline',
        '--ignore-scripts',
        '--cache',
        join(out, '.npm-cache'),
        '--pack-destination',
        out,
      ],
      dir,
    ),
  );
  if (!result[0]?.filename) throw new Error('npm pack no devolvió el nombre del tarball');
  return result[0].filename;
}

/** Empaqueta `@foker/core` y los paquetes de plataforma desde los `.node` ya compilados por la matriz de CI.
 * @param {string} binariesDir directorio con `<binaryName>.<plataforma>.node` de las 5 plataformas
 * @param {string} out directorio de salida de los tarballs
 */
export function packRelease(binariesDir, out) {
  binariesDir = resolve(binariesDir);
  out = resolve(out);
  const source = JSON.parse(readFileSync(join(corePkgDir, 'package.json'), 'utf8'));
  const missing = Object.values(PLATFORMS).filter(
    (platform) => !existsSync(join(binariesDir, `${source.napi.binaryName}.${platform}.node`)),
  );
  if (missing.length) throw new Error(`faltan binarios en ${binariesDir}: ${missing.join(', ')}`);
  if (!existsSync(join(corePkgDir, 'dist', 'index.js')))
    throw new Error('falta packages/core/dist: ejecuta pnpm build');
  const work = mkdtempSync(join(tmpdir(), 'foker-release-'));
  try {
    const stage = join(work, 'core');
    mkdirSync(stage);
    for (const file of ['package.json', ...source.files])
      cpSync(join(corePkgDir, file), join(stage, file), { recursive: true });
    const staged = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'));
    staged.optionalDependencies = nativeOptionalDependencies(staged.version);
    // Same dist-tag as the platform packages: `latest` for a stable version, the prerelease identifier otherwise.
    staged.publishConfig = { ...staged.publishConfig, tag: distTag(staged.version) };
    writeFileSync(join(stage, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`);
    copyLegal(stage);
    mkdirSync(out, { recursive: true });
    const tarballs = Object.values(PLATFORMS).map((platform) => pack(prepareNative(stage, platform, binariesDir), out));
    tarballs.push(pack(stage, out));
    return tarballs;
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(join(out, '.npm-cache'), { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const option = (/** @type {string} */ name) => args[args.indexOf(name) + 1];
    if (args.length !== 4 || !option('--binaries') || !option('--out'))
      throw new Error('uso: node scripts/native-pack.mjs --binaries <dir-con-.node> --out <dir>');
    for (const tarball of packRelease(
      /** @type {string} */ (option('--binaries')),
      /** @type {string} */ (option('--out')),
    ))
      console.log(tarball);
  } catch (error) {
    console.error(`empaquetado fallido: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
