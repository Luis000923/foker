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
| `pnpm check:privacy` | Rechaza enlaces e identificadores de sesiones de agentes en los archivos rastreados (también en `pnpm verify` y en el workflow Privacy) |
| `pnpm hooks:install` | Activa `.githooks/pre-push` en el clon: antes de cada push revisa los mensajes de commit y los archivos que el push añade |
| `pnpm build:native` | Compila el addon `foker-napi` para la plataforma local (`packages/core/*.node`) |
| `pnpm clean` | Borra `dist/` y `target/` |
| `pnpm smoke:install` | Empaqueta con `pack-local`, instala `@foker/cli` con npm fuera del monorepo y ejecuta el binario instalado (requiere `pnpm build` y `pnpm build:native`) |
| `pnpm --filter @foker/cli run manifest` | Regenera `packages/cli/src/command-manifest.generated.ts` (metadatos de comandos para el registro perezoso) tras `pnpm build`; `test/command-manifest.test.ts` falla si queda desactualizado |
| `pnpm verify` | Todo lo que exige la Definition of Done: fmt, clippy, Biome, tsc, regla de dependencias, privacidad, generados y tests |

### Comprobación de privacidad

`scripts/check-privacy.mjs` rechaza enlaces de sesiones de agentes, el trailer de sesión e identificadores de
sesión. Revisa:

- contenido y nombres de archivo;
- mensajes de commit;
- tags anotados que se envían, con su cadena completa y el árbol o blob al que apunten;
- título y cuerpo de la PR.

Dónde se ejecuta:

- **`.githooks/pre-push`.** Se activa en cada clon con `pnpm hooks:install`. Revisa lo que el push añade frente a la
  URL de destino real. En un clon superficial se niega a revisar.
- **`.github/workflows/privacy.yml`.** Corre en cada push a cualquier rama o tag y en cada PR, también al editarla.
  - Ejecuta el comprobador de la rama por defecto, que solo cambia mediante PR revisadas. Nunca usa el de la
    revisión que comprueba ni el de otra rama. En un push a la rama por defecto usa su punta anterior.
  - En un tag revisa el objeto que llegó en el push.
  - Sin una base utilizable, revisa lo que le falta a la rama por defecto.

Límites aceptados:

- GitHub toma la definición del workflow de la revisión enviada, tanto en un push como en una PR. Un cambio en
  `.github/workflows` puede quitar la comprobación de ese mismo push o PR, así que depende de la revisión humana
  de la PR.
- Mientras la base no tenga comprobador (el cambio que lo introduce), se usa la copia de la propia revisión.
- CI no puede impedir un push hecho con `--no-verify`: solo lo informa después.
- Los commits antiguos que GitHub conserva por hash no se pueden eliminar desde el repositorio.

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

### CI performance

Measured in December 2026 on the runners of GitHub, before and while changing `ci.yml`:

- **Windows decided the duration of every run** (38.7 of 40.4 minutes, median of 12 runs).
- **The temporary directory was on `C:`**, a much slower disk than `D:`, where the checkout is. The zero-config smoke
  installs the packages about a dozen times: 518 s on `C:`, 63 to 114 s on `D:`. `ci.yml` moves `TEMP` and `TMP`;
  `nightly.yml` keeps the default directory on x64.
- The default plan of 17 items is walked to `done` by `whole-plan.test.ts`, with its dependencies, agents, ledger and
  three interruptions: on Linux in every CI run, on the six platforms in `nightly.yml` (`FOKER_TEST_WHOLE_PLAN=1`). The
  other systems walk a plan of 14 items in CI, with the same kinds of item (`workflow.test.ts`).
- **The fault tests have two levels.** They end a command at each one of its writes and repeat it (`--plan`: 130 writes,
  `reconcile`: 63, and the migrations, which these tests do not run on Windows). Pull requests and `main`: Linux cuts every
  write; macOS and Windows a fixed sample (25 of 130 and 16 of 63). `nightly.yml` and the CI of a stable tag set
  `FOKER_FAULTS=all`: every write on every system, in four independent tests, each with its own limit. The step
  "Writes that were cut" of the nightly run lists how many. A defect that only one system has, in a write outside the
  sample, is found at night and not in the pull request. By hand: `FOKER_FAULTS=all pnpm test:ts cancelled-work`.
- **The slow suites of Windows wait for Git.** One suite of 7 tests starts 4688 `git` processes, at about 40 ms each on
  Windows. Neither a faster disk nor a RAM disk changes that much. Fewer processes do: a capture of a
  plain repository starts 20 instead of 31 since the snapshot asks for the layout of the repository and for its
  configuration once, and lists the files once per pass. The walk of the default plan went from 1733 to 1253.
- **The launcher of Git on Windows is not avoided**, although it costs time. `git.exe` in the `PATH` starts the real
  program: 26 ms a call instead of 18 in a loop. Without it, one nightly run of Windows x64 took 1412 s of Vitest,
  against 1952 and 2204 s with it; the shards of `ci.yml` did not get faster (+9 %), and Windows ARM64 varies more
  between equal runs (1665 to 2434 s) than the difference. The tests keep the `git` that a person has.
- **The speed test of 5000 files needs memory.** Its map has 200,000 symbols. On macOS Intel, building
  its whole document in memory took about 40 % of the time (27 s, 16 without it, the test alone). Its limit is 30 s: 19 to 25 s in three full runs with the streamed map writer.
- **More Vitest workers are not used**: with 4 and 6 workers on Windows, a different test ran out of time in each run.

What follows from it:

- `vitest --shard` splits the files by measured duration (`scripts/test-shard.ts`). The weights only balance: a file
  without one still runs, in exactly one shard (`packages/engine/test/ci-shard.test.ts`). Renew them when the shards of
  Windows drift apart, or when the run says that more than a tenth of the files have no weight: download the logs of
  its jobs and run `node scripts/test-weights.mjs <log>...`.
- A pull request reuses the native addon when nothing it is built from changed: an exact cache key over the crates,
  the lockfiles, the toolchain, the build scripts and `ci.yml`. Only a push to `main` saves it, and it always
  compiles it. A pull request that changes the addon, or finds no copy, compiles it as before.
- A restored addon is not trusted for its key alone. `scripts/ci-addon.mjs` checks its digest, platform and version and
  loads it in another process. A copy that is damaged, incomplete or from another processor is deleted and the addon is
  compiled; no later step is skipped (`packages/engine/test/ci-addon.test.ts`).
- Only the entry with `extra: true` saves the Rust cache: the others compile less and would leave it incomplete.
- The repository has 10 GB for caches, and GitHub deletes first what was used longest ago. Only `main` saves the Rust
  cache of `release.yml` and `release-beta.yml`; the other branches read it. Each branch used to save its own copy, about
  950 MB, that almost no run read again: 4.9 of the 10.7 GB in use. No workflow deletes caches: GitHub removes those
  without use in 7 days.
- Tests are not selected by the files a change touches. Replayed on the last 60 merged pull requests, a selection by the
  package graph kept 93 % of the test files on average, and it missed the failing file in 2 of 35 real failures.

### Temporales de los tests

Cada ejecución de vitest tiene un directorio temporal propio. Durante la ejecución `TMPDIR`, `TMP` y `TEMP`
apuntan a él, así que `os.tmpdir()` de los tests y de los procesos hijo que heredan el entorno escribe ahí. El
padre es `TMPDIR`/`TMP`/`TEMP` o el temporal del sistema. Ningún modo borra ficheros de forma recursiva.

- **Linux con espacios de nombres de usuario sin privilegios** (`scripts/test-namespace.ts`, esperado desde
  `vitest.config.ts`). vitest se vuelve a lanzar dentro de espacios de nombres de usuario, de montaje y de PID,
  con un `tmpfs` privado montado en `<TMPDIR>/foker-vitest-ns`. El proceso de los tests vuelve a tu uid/gid y no
  tiene capacidades.
  - *Contención:* `rename(2)` y `link(2)` no cruzan sistemas de ficheros (`EXDEV`). Nada de fuera puede moverse ni
    enlazarse dentro y nada de dentro puede salir.
  - *Vida:* al terminar vitest termina el PID 1 del espacio de nombres y el kernel mata a todos los procesos que
    queden, también los lanzados en segundo plano. Después libera el `tmpfs` con todos sus inodos, también con
    tests fallidos o SIGKILL de vitest. Una señal (SIGINT, SIGTERM, SIGHUP) al lanzador termina todo el espacio de
    nombres. Si se mata el lanzador con SIGKILL, vitest sigue hasta acabar y la limpieza ocurre igual al terminar.
  - *Sin borrados:* el punto de montaje es un directorio fijo por padre que se crea una vez y nunca se borra; en el
    sistema queda vacío. Ejecuciones simultáneas montan cada una su `tmpfs` en él, en su propio espacio de montaje.
  - *Límites:* `size=4g,nr_inodes=2097152` (solo ocupa memoria lo escrito); `FOKER_TEST_TMPFS_OPTIONS` los
    sustituye.
  - *Comprobación:* la cadena completa (espacios de nombres, montaje y vuelta a tu usuario) se prueba al empezar.
    Si el vitest del espacio de nombres no llega a arrancar, se avisa y la ejecución sigue sin él (modo siguiente).
    Un vitest anidado no reutiliza el montaje de otro.
- **macOS, Windows, Linux sin espacios de nombres o `FOKER_TEST_NAMESPACE=off`.** No se puede demostrar que
  un borrado quede contenido: otro proceso del mismo usuario podría mover datos ajenos dentro a mitad del borrado.
  El directorio `<TMPDIR>/foker-vitest-XXXXXX` se conserva y se informa al final con el comando para borrarlo.
  La siguiente ejecución lo vuelve a listar. No es un fallo, ni siquiera en modo estricto. En CI los runners
  son efímeros.
- **Fugas.** Lo que un test escriba fuera (una ruta `/tmp` fija, o un hijo lanzado con un entorno vacío) se
  informa al final con el total y las primeras 20 rutas. Se vigilan el directorio padre y `/tmp`. Solo cuentan
  las entradas propias creadas durante la ejecución con un prefijo de fixture de Foker o con la forma que da
  `mkdtemp` (prefijo y 6 caracteres). Es una heurística: otro proceso del mismo usuario que cree esos nombres a
  la vez no se distingue.
- **Modo estricto.** Con `CI` o `FOKER_TEST_LEAKS=fail`, una fuga hace fallar la ejecución. En local solo
  avisa; `FOKER_TEST_LEAKS=warn` fuerza el aviso también en CI.
- **Restos.** Cada ejecución lista los `foker-vitest-*` propios que quedaron (nunca `foker-vitest-ns`) y nunca
  los borra. El fichero de dueño (`.foker-vitest-owner.json`: pid, inicio y, en Linux, la hora de inicio del
  proceso y su espacio de nombres de PID) se escribe aparte y se renombra completo, así que otra ejecución nunca lee uno a medias.
  - con el comando para borrarlos (`rm -rf`, o `Remove-Item` en Windows): el dueño registrado ya no existe, o en
    Linux su pid lo usa otro proceso (otra hora de inicio, `/proc/<pid>/stat`);
  - solo listados, para revisarlos: dueño desconocido (sin fichero de dueño tras un minuto inactivo, ilegible, o
    con un pid registrado en otro espacio de nombres de PID, como el de una ejecución dentro o fuera del `tmpfs`
    contenido), o pid vivo sin hora de inicio con la que distinguirlo de uno reutilizado y más de 24 h de antigüedad.
- **Tests de este mecanismo.** Solo borran sus fixtures de forma recursiva dentro del `tmpfs` contenido; fuera,
  quedan en el directorio conservado. Las pruebas de integración del espacio de nombres se omiten donde no está
  disponible (por ejemplo, runners con la restricción de AppArmor de Ubuntu 24.04).
- **Sin limpieza automática.** Nunca se borra nada fuera del propio directorio de la ejecución: ni otros
  directorios de `/tmp` ni ejecuciones de otras sesiones.

### Aislamiento de tu configuración

Las pruebas automatizadas y los scripts de humo no deben leer ni cambiar tu configuración real
(`scripts/lib/isolation.mjs`). Son tres mecanismos de fuerza distinta.

- **Entorno redirigido** (todas las plataformas): vitest (`scripts/test-home.ts`), `smoke-install`,
  `smoke-zero-config`, `smoke-registry-installer`, `smoke-native`, `fkr070-prepare` y `fsde-isolation`.
  - El entorno se construye desde una lista permitida: `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`,
    `XDG_*`, `GNUPGHOME`, npm, pnpm, yarn, bun y git apuntan a un directorio temporal. No pasan tokens,
    `*_API_KEY`, `npm_config_*`, `DBUS_SESSION_BUS_ADDRESS`, `SSH_AUTH_SOCK` ni proxies con contraseña.
  - Los clientes de tus cuentas (`claude`, `codex`, `opencode`, `agy`, `gemini`, `devin`…) desaparecen del `PATH`: la
    ejecución los ve como no instalados, igual que en CI, y no puede arrancarlos por su nombre.
  - Antes de empezar se comprueba que un proceso hijo ve el `HOME` nuevo. Si no, no se ejecuta nada.
  - Única caché compartida: `COREPACK_HOME` (los gestores que corepack ya descargó), para no bajarlos en cada
    ejecución.
  - Un test que necesite algo real lo pide con `realHome()` y dice por qué.
- **Vigilancia** (todas las plataformas): antes y después se comparan metadatos (existencia, tamaño, fecha,
  inodo y modo; nunca el contenido) de estos archivos:
  - `~/.npmrc`, `~/.yarnrc.yml`, `~/.bunfig.toml`, `~/.gitconfig`, `~/.config/git/config`, `~/.config/pnpm/rc`;
  - `~/.codex/config.toml`, `~/.codex/hooks.json`, `~/.codex/AGENTS.md`, `~/.codex/auth.json`;
  - `~/.claude/settings.json`, `~/.claude/settings.local.json`, `~/.claude/CLAUDE.md`, `~/.claude.json`;
  - `~/.config/opencode/opencode.json`, `opencode.jsonc` y `AGENTS.md`, `~/.local/state/opencode`;
  - `~/.gemini`, `~/.gemini/settings.json`, `~/.gemini/GEMINI.md`, `~/.gemini/antigravity-cli/settings.json`;
  - `~/.config/foker` hasta dos niveles (en Windows también `%APPDATA%\foker`).

  `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `CODEX_HOME` y `CLAUDE_CONFIG_DIR` cambian esas rutas. De un enlace
  simbólico (stow, chezmoi) se comparan su destino y los metadatos de este. No se vigila nada más: ni skills,
  agentes, comandos o plugins de los hosts. En CI o con `FOKER_TEST_TRIPWIRE=fail` un cambio hace fallar; en local avisa
  (`warn` lo fuerza en CI). Lo que un host en marcha reescribe solo (`~/.claude.json`, `~/.codex/auth.json`,
  `~/.gemini`, el estado de OpenCode) se informa como «cannot tell». Detecta, no impide ni restaura, y no atribuye el cambio.
- **Sandbox de bubblewrap** (solo Linux): sin red, sin bus de sesión y con `/home`, `/tmp` y `/run` vacíos.
  `verify-host-sessions.mjs`, `packages/cli/test/hosts.smoke.mjs` y la consulta a `claude`/`codex` de
  `fkr070-prepare check` solo arrancan clientes reales dentro. Sin bubblewrap (también en macOS y Windows) se
  niegan o los omiten.
  - El repositorio y los programas necesarios se montan en solo lectura. El resto del sistema de archivos,
    fuera de esos directorios, sigue legible.

**Para ejecutar un cliente real a mano** (también si eres un agente) usa siempre la caja, incluso para preguntarle la
versión o su configuración:

```sh
node scripts/host-sandbox.mjs opencode debug config
node scripts/host-sandbox.mjs --project /ruta/al/proyecto claude mcp list
node scripts/measure-start.mjs /ruta/al/proyecto   # lo que Claude Code envía al empezar, sin red ni modelo
```

Sin ella, `opencode debug config` deja un servicio vivo y `agy models` abre tu llavero, aunque cambies `HOME`. Las dos
cosas ocurrieron en diciembre de 2026 con órdenes sueltas, fuera de las pruebas. La caja no tiene red, cuenta ni bus de
sesión, monta el proyecto en solo lectura y mata al final lo que el cliente haya arrancado. Sin bubblewrap se niega.

Lo que **no** se garantiza:

- Redirigir `HOME` o usar el espacio de nombres de los temporales no es un sandbox de seguridad. Un programa
  puede encontrar tu directorio real con `getpwuid` y abrir lo que tu usuario pueda abrir, y tiene red.
- Un programa que arranque un cliente por su ruta completa lo consigue. De los demás programas instalados no se quita
  ninguno.
- `fkr070-prepare check` lee tu configuración de Foker (`foker doctor`) para saber si concediste la confianza.
- Los scripts `bench-*` y las demás sondas no usan este módulo.

## Addon nativo

`pnpm build:native` ejecuta `napi build --platform --release` en `packages/core`. Genera:

- `foker-core.<plataforma>.node`: el binario (ignorado por git).
- `binding.cjs` y `binding.d.cts`: cargador y tipos generados por napi-rs. Se versionan; regenéralos
  y revisa el diff al cambiar la API nativa.

`@foker/core` carga el binario y exige que `versionInfo().coreVersion` coincida con su propia versión
(REQ-NAPI-003, `FKR-INT-002`). Sin binario para la plataforma lanza `FKR-INT-003`.

Reglas del crate `foker-napi`:

- Solo delega en `foker-map`, `foker-context` y `foker-vision` (REQ-NAPI-001); sus tests viven en esos crates y en `@foker/core`.
- Cada función exportada envuelve su cuerpo en `guard()`, que convierte un pánico en `FKR-INT-001`.
- Las funciones `#[napi]` escriben `napi::Result<T, FokerCode>` de forma literal; la macro no expande alias.

Las demás plataformas se compilan en CI (`release.yml`): Linux con `--use-napi-cross` (glibc ≥ 2.17),
macOS y Windows (x64 y ARM64) en sus runners. Windows ARM64 se compila y se prueba, pero no se publica en la beta (ADR-014): por eso `PLATFORMS` en `scripts/native-pack.mjs` solo lista las plataformas publicadas y `BUILD_PLATFORMS` añade las que solo se compilan. `node scripts/smoke-native.mjs <target> <dir>` empaqueta `@foker/core`
y su paquete de plataforma con `npm pack`, los instala en un directorio limpio y ejecuta `versionInfo()`.

## Publicar paquetes (npm y GitHub Packages)

Las versiones estables se publican solas (FKR-080): al empujar un tag `vX.Y.Z` sin guion, `release.yml` comprueba que
el tag coincide con la versión de todos los paquetes, ejecuta el CI completo, compila y prueba el addon en cada
plataforma, publica los 15 paquetes en npm con `latest` y procedencia mediante trusted publishing (OIDC, sin token ni
código OTP) y crea el GitHub Release marcado como Latest, con `docs/versions/X.Y.Z.md`, las notas generadas, los
tarballs y `SHA256SUMS.txt`. Un tag con guion (`v0.1.6-beta.1`) no construye ni publica nada. Requisito, una vez por
paquete en npmjs.com: *Settings → Trusted publishing → GitHub Actions* con el repositorio `Luis000923/foker`, el
workflow `release.yml` y el entorno `npm`. Solo se puede configurar en un paquete que ya existe; el job `gate` falla
antes de compilar si falta alguno. `scripts/check-ci-sandbox.mjs` solo permite `id-token: write` en el job `publish` y
`contents: write` en `github-release`, ambos en `release.yml`; los demás workflows siguen sin credenciales.

Las betas y GitHub Packages se siguen publicando a mano, desde la máquina de una persona con su propia sesión.

`pnpm pack:local` empaqueta los 10 paquetes (`@foker/*`) y el addon nativo del host. Los demás addons salen de `release-beta.yml` (artefacto `tarballs-native`).

**`@foker/core` se publica siempre desde `tarballs-native`, nunca desde `pack-local`.** El tarball de `pack-local` solo declara en `optionalDependencies` el addon del equipo que lo creó: publicado, dejaría sin addon a las demás plataformas. Antes de publicar, comprueba que el manifiesto lista las cinco:

```sh
tar xOzf foker-core-X.Y.Z.tgz package/package.json | grep '@foker/core-'
```

| Destino | Empaquetado | Registro |
|---|---|---|
| npm | `node scripts/pack-local.mjs --out ~/foker-X.Y.Z` | `https://registry.npmjs.org`, scope `@foker` |
| GitHub Packages | `node scripts/pack-local.mjs --out ~/foker-gh-X.Y.Z --scope @<dueño>` | `https://npm.pkg.github.com`, scope = dueño del repositorio |

`--scope` reescribe `@foker/` por el scope indicado en los archivos de texto de cada paquete (manifiestos, JS compilado y tipos), nunca en binarios, y añade `publishConfig.registry` de GitHub Packages. El código fuente conserva `@foker/*`. GitHub Packages exige que el scope sea el del dueño del repositorio, por eso no se puede publicar `@foker` allí.

Orden de publicación (cada paquete antes que quienes dependen de él): `schemas`, `core` y su paquete de plataforma, `policy`, `integrations`, `engine`, `mcp`, `autofoker`, `devcmd`, `cli`, `install`. Pasa siempre `--tag` de forma explícita: los manifiestos declaran `beta` y los paquetes de plataforma, `latest` en versiones estables. Después de publicar, ejecuta el workflow «Smoke del registro».

```sh
# GitHub Packages: token clásico con permiso write:packages (nunca lo pegues en un chat ni en el repositorio)
npm login --scope=@<dueño> --registry=https://npm.pkg.github.com
npm publish ~/foker-gh-X.Y.Z/<dueño>-schemas-X.Y.Z.tgz   # y el resto en el orden indicado
```

## Beta privada en un registro local

`scripts/private-beta.mjs` compila una versión preliminar a partir de un commit y la publica en un Verdaccio que solo
escucha en `127.0.0.1`. No usa tu cuenta de npm: el registro y `npm publish` tienen su propio
directorio personal dentro de `DIR`. `build` compila con tu pnpm y tu Cargo, como cualquier compilación del
repositorio. Solo Linux y macOS. Los demás paquetes se descargan de npm a través de ese registro.

| Orden (`node scripts/private-beta.mjs …`) | Qué hace |
|---|---|
| `build DIR [--ref COMMIT] [--version 0.1.6-beta.1] [--native CARPETA]` | Exporta el commit, fija la versión, compila y empaqueta. Sin `--native` solo incluye el addon de esta máquina |
| `start DIR [--port 4873]` · `status DIR` · `stop DIR` | Arranca, consulta y para el registro |
| `publish DIR` | Publica los paquetes con la etiqueta `beta` |
| `project DIR RUTA` | Crea un proyecto de prueba que usa ese registro con npm, pnpm, Yarn y Bun |

`node scripts/check-private-beta.mjs DIR [npm,pnpm,yarn,bun]` comprueba la instalación desde cero, la repetición, la
desinstalación, la actualización desde 0.1.5 y la vuelta atrás, en un directorio personal temporal.

- `latest` de los paquetes ya publicados no cambia. `@foker/install` todavía no existe en npm, y un paquete nuevo recibe
  también `latest` con su primera versión.
- `bunx` no lee la configuración del proyecto: usa `BUN_CONFIG_REGISTRY=http://127.0.0.1:4873/ bunx @foker/install@beta`.
  Si recompilas la misma versión, `bunx` reutiliza la anterior, guardada en la carpeta temporal
  (`bunx-<uid>-@foker`): bórrala o cambia el número de versión.
- Para volver a una versión anterior recupera también `foker.config.yaml` (por ejemplo, desde Git): el CLI 0.1.5
  rechaza las claves que no conoce, como `integrations.language`.
