# Desarrollo de Foker

Resumen de FOKER-SPEC §7.7 y §19.

## Entorno

| Herramienta | Versión | Cómo |
|---|---|---|
| Node.js | ≥ 22.14 | Sistema o gestor de versiones |
| pnpm | `packageManager` de `package.json` | `corepack enable` o instalador de pnpm |
| Rust | `rust-toolchain.toml` | rustup instala la versión fijada al primer `cargo` |
| cargo-nextest, cargo-deny | última | `cargo install cargo-nextest cargo-deny --locked` |
| actionlint (opcional) | última | Valida `.github/workflows/` |

## Comandos

| Comando | Qué hace |
|---|---|
| `pnpm install` | Instala dependencias JS |
| `pnpm build` | Compila los paquetes TS (`dist/`) en orden topológico |
| `pnpm typecheck` | `tsc` sobre todo el código TS, tests y scripts incluidos |
| `pnpm lint` / `pnpm format` | Biome |
| `pnpm check:deps` | Regla de dependencias entre módulos (REQ-REPO-001) |
| `pnpm build:native` | Compila el addon `foker-napi` para la plataforma local (`packages/core/*.node`) |
| `pnpm clean` | Borra `dist/` y `target/` |
| `pnpm smoke:install` | Empaqueta con `pack-local`, instala `@foker/cli` con npm fuera del monorepo y ejecuta el binario instalado (requiere `pnpm build` y `pnpm build:native`) |
| `pnpm --filter @foker/cli run manifest` | Regenera `packages/cli/src/command-manifest.generated.ts` (metadatos de comandos para el registro perezoso) tras `pnpm build`; `test/command-manifest.test.ts` falla si queda desactualizado |
| `pnpm verify` | Todo lo que exige la Definition of Done: fmt, clippy, Biome, tsc, regla de dependencias, generados y tests |

## Organización del código TS

- Cada paquete compila `src/` a `dist/` con `tsc` y publica solo `dist/`.
- Los tests (`*.test.ts`) viven junto al código en `src/` o en `test/`, y no se compilan a `dist/`.
- Los tests y `pnpm typecheck` consumen el código fuente de otros paquetes del workspace sin
  compilar: Vitest usa un alias y `tsc` la condición de exportación `@foker/source`.

### Contrato de compilación y validación (FSDE-P2-08)

- **Typecheck.** `pnpm typecheck` no lee `dist/`. Comprueba el candidato desde un checkout limpio sin
  compilar. Los scripts de `scripts/` también toman sus tipos de `packages/*/src`:
  - en TS, con `typeof import('../packages/<paquete>/src/index.js')`;
  - en `.mjs`, con el equivalente JSDoc.
  - Un `dist/` desactualizado no puede hacer pasar ni fallar el typecheck.
- **Ejecución de scripts.** Node no ejecuta el TS de los paquetes, así que los scripts cargan los
  artefactos compilados solo con `loadBuilt` o `builtPath` (`scripts/lib/built.mjs`). Antes de cargar,
  se exige:
  - que el artefacto exista;
  - que ningún archivo de `src/` de un paquete compilado sea posterior a su `dist/index.js`.
  - Si no se cumple, falla con un error que pide `pnpm build`. No ejecuta código desactualizado en
    silencio.
- **Prohibido:** un `import` estático de `../packages/*/dist/...` en `scripts/`.
- **Límite.** La frescura se decide por mtime:
  - detecta ediciones y checkouts posteriores a la compilación;
  - no detecta un `dist/` con fechas falsificadas.
- **Validación con Foker.**
  - En `in_place`, los checks usan el working tree y `typecheck` ya no depende de `dist/`.
  - En `snapshot`, `prepare` (`install`, `build`) reconstruye `dist/` dentro de la copia aislada del
    candidato. Así los checks que ejecutan código compilado prueban artefactos derivados del
    candidato.

## Esquemas y tipos

`packages/schemas/schemas/*.json` (JSON Schema 2020-12) son la fuente única de los formatos de Foker
(ADR-019). Tras cambiar un esquema o `data/error-codes.json`:

```sh
pnpm --filter @foker/schemas run generate   # src/generated/types.ts y packages/core/src/error-codes.generated.ts
```

El mismo comando regenera los validadores precompilados de `src/generated/validators/` (Ajv standalone, una
ref por archivo; las refs se declaran en `scripts/gen-validators.mjs`). CI falla si los generados están
desactualizados (`generate:check`). Los ejemplos de `examples/`
reproducen los de FOKER-SPEC y se validan en los tests. `mcpTools()` publica los esquemas de las
herramientas MCP autocontenidos (sin `$ref`), como exigen los clientes.

## Tests

| Nivel | Herramienta |
|---|---|
| Unit e integración Rust | `cargo test --workspace` (`crates/*/tests/`) |
| Unit TS | `node:test` nativo (Node ≥ 22.18 quita los tipos): `packages/*/test/*.test.ts` |
| E2E MCP | `node:test` lanzando `foker mcp` por stdio (`packages/mcp/test/`) |
| Tokens y latencia | `pnpm bench:tokens -- --baseline-ref <ref>` ([informe](benchmarks/tokens.md)) |

`pnpm test` compila los paquetes, ejecuta los tests TS contra `dist/` (los importan por nombre de
paquete; `tsc` los comprueba contra `src/` con la condición `@foker/source`) y después `cargo test`.
Los tests no dependen de red ni de la hora; los fixtures se crean en directorios temporales.

### Temporales de los tests

Cada ejecución de vitest crea un directorio privado `<TMPDIR>/foker-vitest-XXXXXX` (`scripts/test-tmp.ts`,
`globalSetup`). El padre es `TMPDIR`/`TMP`/`TEMP` o el temporal del sistema. Durante la ejecución,
`TMPDIR`, `TMP` y `TEMP` apuntan a ese directorio, así que `os.tmpdir()` de los tests y de los procesos hijo
que heredan el entorno escribe ahí. Al terminar, también con tests fallidos, se restaura el entorno y, en
Linux con `/proc` utilizable (se comprueba al empezar), se borra entero; en otro caso se conserva (ver más abajo). Un test nuevo no necesita limpiar a mano, aunque conviene hacerlo si crea muchos ficheros.

- **Fugas.** Lo que un test escriba fuera (una ruta `/tmp` fija, o un hijo lanzado con un entorno vacío) se
  informa al final con el total y las primeras 20 rutas. Se vigilan el directorio padre y `/tmp`. Solo cuentan las entradas propias creadas durante la
  ejecución con un prefijo de fixture de Foker o con la forma que da `mkdtemp` (prefijo y 6 caracteres). Es una heurística: otro proceso del mismo
  usuario que cree esos nombres a la vez no se distingue.
- **Modo estricto.** Con `CI` o `FOKER_TEST_LEAKS=fail`, una fuga o un borrado incompleto hacen fallar la
  ejecución. En local solo avisa; `FOKER_TEST_LEAKS=warn` fuerza el aviso también en CI.
- **Ctrl-C.** Si algún worker sigue escribiendo y no se puede borrar todo, el directorio conserva
  `.foker-vitest-owner.json` (pid e inicio). El fichero se borra el último.
- **Interrupción abrupta** (SIGKILL, corte de luz). No hay limpieza posible. La siguiente ejecución lista los
  `foker-vitest-*` propios en estos casos y da el comando para borrarlos (`rm -rf`, o `Remove-Item` en
  Windows):
  - el proceso dueño no existe;
  - el dueño lleva más de 24 h (pid reutilizado);
  - no hay fichero de dueño y el directorio lleva más de un minuto inactivo.
- **Sin seguir enlaces.** Nunca se siguen enlaces simbólicos. En Linux el borrado se hace a través de un
  descriptor abierto con `O_NOFOLLOW` (`/proc/self/fd/N`), también en cada subdirectorio. El directorio padre
  también se fija: el `rmdir` final nombra la entrada bajo ese descriptor. Si alguien sustituye la ruta por un
  enlace antes de fijarla, la limpieza se detiene sin tocar nada y avisa. Si la sustituye después, solo se vacía
  el directorio original. En ambos casos el destino del enlace no se toca.
- **macOS, Windows y Linux sin `/proc`.** No hay forma de fijar el directorio por descriptor, así que un borrado recursivo por ruta
  podría desviarse si otro proceso del mismo usuario cambia la ruta por un enlace a mitad del borrado. Por eso
  allí el directorio de la ejecución se conserva y se informa con el comando para borrarlo; la siguiente
  ejecución lo vuelve a listar. No es un fallo, ni siquiera en modo estricto. En CI los runners son efímeros.
- **Modelo de amenaza.** El directorio se crea con `mkdtemp` (permisos `0700`): solo procesos del mismo usuario
  pueden cambiarlo durante el borrado. Frente a ellos se garantiza que nunca se sigue un enlace, a ninguna
  profundidad. No se cubre que otro proceso del mismo usuario mueva directorios reales dentro o fuera del árbol
  a mitad del borrado (igual que `rm -rf`); ese proceso ya podría borrar esos ficheros por sí mismo.
  Límite de POSIX: no existe `rmdir` por descriptor. Entre la comprobación de identidad y el `rmdir` final ese
  proceso podría colocar otro directorio en el mismo nombre. Como `rmdir` solo borra directorios vacíos, lo
  único que podría eliminarse es un directorio vacío recién colocado allí; nunca un fichero ni contenido.
- **Datos previos.** No se borra nada nacido antes del directorio de la ejecución (con la granularidad del
  reloj del sistema de ficheros; fecha de nacimiento,
  `statx` btime, leída sobre el descriptor ya abierto en los directorios). Un directorio o fichero que otro
  proceso del mismo usuario mueva dentro del árbol conserva su fecha: se conserva y se lista para revisarlo, y
  la ejecución cuenta como limpieza incompleta. Sin fechas de nacimiento en el sistema de ficheros, el
  directorio se conserva entero. Límite residual: un fichero (no directorio) cambiado justo entre la lectura de
  su fecha y el `unlink`, o un fichero creado después de empezar la ejecución y movido dentro.
- **Desaparición.** Si el directorio desaparece antes de la limpieza (renombrado o borrado por otro proceso),
  se avisa en vez de darlo por borrado: su contenido puede seguir con otro nombre.
- **Sin limpieza automática.** Nunca se borra nada fuera del propio directorio de la ejecución: ni otros
  directorios de `/tmp` ni ejecuciones de otras sesiones.

## Addon nativo

`pnpm build:native` ejecuta `napi build --platform --release` en `packages/core`. Genera:

- `foker-core.<plataforma>.node`: el binario (ignorado por git).
- `binding.cjs` y `binding.d.cts`: cargador y tipos generados por napi-rs. Se versionan; regenéralos
  y revisa el diff al cambiar la API nativa.

`@foker/core` carga el binario y exige que `versionInfo().coreVersion` coincida con su propia versión
(REQ-NAPI-003, `FKR-INT-002`). Sin binario para la plataforma lanza `FKR-INT-003`.

Reglas del crate `foker-napi`:

- Solo delega en `foker-map` y `foker-context` (REQ-NAPI-001); sus tests viven en esos crates y en `@foker/core`.
- Cada función exportada envuelve su cuerpo en `guard()`, que convierte un pánico en `FKR-INT-001`.
- Las funciones `#[napi]` escriben `napi::Result<T, FokerCode>` de forma literal; la macro no expande alias.

Las demás plataformas se compilan en CI (`release.yml`): Linux con `--use-napi-cross` (glibc ≥ 2.17),
macOS y Windows (x64 y ARM64) en sus runners. Windows ARM64 se compila y se prueba, pero no se publica en la beta (ADR-014): por eso `PLATFORMS` en `scripts/native-pack.mjs` solo lista las plataformas publicadas y `BUILD_PLATFORMS` añade las que solo se compilan. `node scripts/smoke-native.mjs <target> <dir>` empaqueta `@foker/core`
y su paquete de plataforma con `npm pack`, los instala en un directorio limpio y ejecuta `versionInfo()`.

## Publicar paquetes (npm y GitHub Packages)

Ningún workflow publica: las reglas de CI prohíben `secrets` y `github.token` (`scripts/check-ci-sandbox.mjs`), así que la publicación la hace una persona desde su máquina con su propia sesión.

`pnpm pack:local` empaqueta los 9 paquetes (`@foker/*`) y el addon nativo del host. Los demás addons salen de `release-beta.yml` (artefacto `tarballs-native`).

| Destino | Empaquetado | Registro |
|---|---|---|
| npm | `node scripts/pack-local.mjs --out ~/foker-X.Y.Z` | `https://registry.npmjs.org`, scope `@foker` |
| GitHub Packages | `node scripts/pack-local.mjs --out ~/foker-gh-X.Y.Z --scope @<dueño>` | `https://npm.pkg.github.com`, scope = dueño del repositorio |

`--scope` reescribe `@foker/` por el scope indicado en los archivos de texto de cada paquete (manifiestos, JS compilado y tipos), nunca en binarios, y añade `publishConfig.registry` de GitHub Packages. El código fuente conserva `@foker/*`. GitHub Packages exige que el scope sea el del dueño del repositorio, por eso no se puede publicar `@foker` allí.

Orden de publicación (cada paquete antes que quienes dependen de él): `schemas`, `core` y su paquete de plataforma, `policy`, `integrations`, `engine`, `mcp`, `autofoker`, `devcmd`, `cli`. Usa la etiqueta `beta` mientras la versión sea beta.

```sh
# GitHub Packages: token clásico con permiso write:packages (nunca lo pegues en un chat ni en el repositorio)
npm login --scope=@<dueño> --registry=https://npm.pkg.github.com
npm publish ~/foker-gh-X.Y.Z/<dueño>-schemas-X.Y.Z.tgz   # y el resto en el orden indicado
```
