// FKR-100: distribución local de los artefactos ya compilados, sin publicar ni usar red.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyLegal, PLATFORMS, pack, prepareNative, root } from './native-pack.mjs';

// Todos los paquetes publicables: @foker/cli depende de autofoker y devcmd, y sin ellos no se instala.
const packages = [
  'cli',
  'core',
  'engine',
  'integrations',
  'mcp',
  'policy',
  'schemas',
  'autofoker',
  'devcmd',
  'install',
];

export function hostPlatform() {
  const libc =
    process.platform === 'linux'
      ? /** @type {{ header: { glibcVersionRuntime?: string } }} */ (process.report.getReport()).header
          .glibcVersionRuntime
        ? 'gnu'
        : 'musl'
      : '';
  const suffix = [process.platform, process.arch, process.platform === 'win32' ? 'msvc' : libc]
    .filter(Boolean)
    .join('-');
  if (!Object.values(PLATFORMS).includes(suffix)) throw new Error(`plataforma no soportada: ${suffix}`);
  return suffix;
}

const TEXT_FILE = /\.(?:c?js|mjs|d\.c?ts|json|md|ya?ml|txt|css|html|tsx?)$/;

/** Reescribe `@foker/` por `<scope>/` en los archivos de texto de un paquete ya preparado (nunca en binarios).
 * Sirve para publicar el mismo código bajo otro scope, p. ej. el del dueño del repositorio en GitHub Packages.
 * @param {string} dir
 * @param {string} scope por ejemplo `@luis000923`
 */
export function rewriteScope(dir, scope) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const entry = item.name;
    const path = join(dir, entry);
    // Directory entries carry their own type: no separate stat of the path before it is read.
    if (item.isDirectory()) rewriteScope(path, scope);
    else if (item.isFile() && TEXT_FILE.test(entry)) {
      const text = readFileSync(path, 'utf8');
      if (text.includes('@foker/')) writeFileSync(path, text.replaceAll('@foker/', `${scope}/`));
    }
  }
}

export function packLocal(out = join(root, 'dist-local'), { scope = '' } = {}) {
  if (scope && !/^@[a-z0-9][a-z0-9-]*$/.test(scope)) throw new Error(`scope no válido: ${scope}`);
  out = resolve(out);
  const platform = hostPlatform();
  const manifests = packages.map((dir) =>
    JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')),
  );
  const versions = Object.fromEntries(manifests.map((pkg) => [pkg.name, pkg.version]));
  const work = mkdtempSync(join(tmpdir(), 'foker-pack-'));
  try {
    for (const [index, dir] of packages.entries()) {
      const source = join(root, 'packages', dir);
      const stage = join(work, dir);
      const pkg = manifests[index];
      if (!existsSync(join(source, 'dist', 'index.js')))
        throw new Error(`falta ${source}/dist: compila TypeScript antes de empaquetar`);
      mkdirSync(stage);
      for (const file of pkg.files) {
        // A negated entry (`!dist/x.*`) excludes files: npm pack applies it to the staged copy below.
        if (file.startsWith('!')) continue;
        if (!existsSync(join(source, file))) throw new Error(`falta el artefacto ${source}/${file}`);
        cpSync(join(source, file), join(stage, file), { recursive: true });
      }
      writeFileSync(join(stage, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
      copyLegal(stage);
    }
    // Solo los manifiestos raíz pertenecen a los paquetes publicados.
    // Los manifiestos anidados (incluidas las plantillas) conservan sus bytes originales.
    for (const dir of packages) {
      const file = join(work, dir, 'package.json');
      const pkg = JSON.parse(readFileSync(file, 'utf8'));
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const [name, version] of Object.entries(pkg[section] ?? {})) {
          if (typeof version !== 'string' || !version.startsWith('workspace:')) continue;
          if (version !== 'workspace:*' || !versions[name])
            throw new Error(`dependencia workspace no resoluble: ${name}@${version}`);
          pkg[section][name] = versions[name];
        }
      }
      writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
    }
    const core = join(work, 'core');
    const native = prepareNative(core, platform, join(root, 'packages', 'core'));
    // El lote local solo contiene el host actual: no resolver otras plataformas en el registro.
    const nativePkg = JSON.parse(readFileSync(join(native, 'package.json'), 'utf8'));
    const corePkg = JSON.parse(readFileSync(join(core, 'package.json'), 'utf8'));
    corePkg.optionalDependencies = { [nativePkg.name]: nativePkg.version };
    writeFileSync(join(core, 'package.json'), `${JSON.stringify(corePkg, null, 2)}\n`);
    mkdirSync(out, { recursive: true });
    if (scope) {
      // Mismo código, otro scope: GitHub Packages exige que el scope sea el del dueño del repositorio.
      for (const dir of [...packages.map((name) => join(work, name)), native]) {
        rewriteScope(dir, scope);
        const file = join(dir, 'package.json');
        const pkg = JSON.parse(readFileSync(file, 'utf8'));
        pkg.publishConfig = { ...pkg.publishConfig, registry: 'https://npm.pkg.github.com' };
        writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
      }
    }
    /** @type {Record<string, string>} */
    const overrides = {};
    let cliTarball;
    for (const dir of [...packages.map((name) => join(work, name)), native]) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const tarball = pack(dir, out);
      if (pkg.name === `${scope || '@foker'}/cli`) cliTarball = tarball;
      else overrides[pkg.name] = `file:${join(out, tarball)}`;
    }
    writeFileSync(
      join(out, 'install-local.json'),
      `${JSON.stringify({ foker: join(out, cliTarball), overrides }, null, 2)}\n`,
    );
    writeFileSync(
      join(out, 'README.md'),
      `# Instalación local de Foker\n\nNode >= 22.14; lote para ${platform}.\n\nInstala en otro proyecto, nunca dentro del repositorio de Foker. npm puede fallar\ncon "Cannot read properties of null (reading 'edgesOut')" sobre su node_modules de pnpm.\n\nEn un proyecto limpio ejecuta \`npm init -y\` y copia el bloque \`overrides\` de\n\`install-local.json\` al package.json del proyecto (${Object.keys(overrides).length} dependencias; sin entrada para el CLI).\nEl campo \`foker\` contiene la ruta del tarball que se instala directamente:\n\n\`npm install "${join(out, cliTarball)}"\`\n\nPara proyectos pnpm (como los creados con nextjs-turbo), añade los\noverrides de \`install-local.json\` como un mapa \`overrides\` en \`pnpm-workspace.yaml\`\n(conserva la configuración existente). Instala desde la raíz del proyecto:\n\n\`pnpm add -D -w "file:${join(out, cliTarball)}"\`\n\nComprueba con \`pnpm exec foker --version\` y \`pnpm exec foker doctor\`.\n\nPara npm, después: \`npx foker --version\` y \`npx foker doctor\`. \`npx foker-install\` o \`npx @foker/install\` respetan estos overrides:\ndeclaran la dependencia con el mismo texto. Las dependencias externas pueden requerir\nregistro o caché de npm. Los tarballs de Foker no requieren publicación. Si mueves\nel lote, actualiza las rutas absolutas de \`foker\` y de los overrides.\n`,
    );
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(join(out, '.npm-cache'), { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    /** @type {Record<string, string>} */
    const flags = {};
    for (let i = 0; i < args.length; i += 2) {
      const key = args[i];
      if ((key !== '--out' && key !== '--scope') || !args[i + 1])
        throw new Error('uso: node scripts/pack-local.mjs [--out <dir>] [--scope @propietario]');
      flags[key] = /** @type {string} */ (args[i + 1]);
    }
    console.log(`Paquetes locales: ${packLocal(flags['--out'], { scope: flags['--scope'] })}`);
  } catch (error) {
    console.error(`empaquetado fallido: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
