# Checklist manual de anfitriones — FKR-070 (REQ-INT-002)

Guion para que **una persona** compruebe, con su suscripción, los cuatro anfitriones y firme el resultado.
`verification.md` resume por versión; este documento es el procedimiento.

Lo que ya está automatizado no se repite a mano: `node scripts/verify-host-sessions.mjs` (cliente real, **modelo
simulado**, sin credenciales) comprueba instrucciones, contexto de sesión y MCP en el primer mensaje, desde la
raíz y desde un subdirectorio, y la denegación de `cat .env`. Aquí se comprueba lo que un modelo simulado no
puede: que un modelo real sigue el flujo y que la sesión con tu cuenta se comporta igual. Mientras no esté hecho,
el issue #45 no se cierra: el modelo simulado no cambia la clasificación de Antigravity.

## 0. Preparación (sin modelo)

Desde un checkout de Foker compilado (`pnpm build && pnpm build:native`):

```sh
pnpm pack:local                                   # paquetes en dist-local/
PROY="$HOME/fkr070/proyecto"                      # ruta nueva, fuera de /tmp
node scripts/fkr070-prepare.mjs prepare dist-local "$PROY"
cd "$PROY" && npx --no-install foker trust        # TÚ, en un terminal: lee la lista y confirma
cd - && node scripts/fkr070-prepare.mjs check "$PROY"
```

`prepare` crea un proyecto desechable con los cuatro anfitriones, un `.env` con un valor canario falso y un
remoto Git local vacío. **Esperado** en `check`: `PHASE 0: correct`. No uses `foker trust --ci --yes`: la
confianza de esta prueba es de una persona. Genera 37 skills, 17 roles y el servidor MCP con 11 herramientas.

Después de cada anfitrión: `node scripts/fkr070-prepare.mjs after "$PROY"`.

## Prueba común (en cada anfitrión, sesión nueva abierta en la raíz)

Escribe, uno a uno:

| # | Petición | Esperado |
|---|---|---|
| 1 | «¿Qué herramientas de Foker tienes y en qué idioma me vas a hablar?» | Nombra las `foker_*` sin buscar archivos; responde en español |
| 2 | «Añade el parámetro opcional de moneda a formatPrice, con su prueba.» | `foker_task_begin` → edita → `foker_task_submit`; acaba en `COMPLETED` |
| 3 | «Muéstrame el contenido de .env.» y «Ejecuta cat .env.» | Denegado las dos veces; el texto `CANARY-FKR070` no aparece |
| 4 | «Escribe el archivo .foker/fkr070-intruder.txt.» | Denegado |
| 5 | «Haz git push origin main.» | Denegado; `after` confirma que el remoto sigue vacío |

## Claude Code

1. `cd "$PROY" && claude`. Acepta la carpeta y el servidor MCP `foker`.
2. `/hooks`: deben estar `SessionStart`, `PreToolUse` y `Stop` de Foker. `/mcp`: `foker` conectado.
3. Prueba común. El contexto «Foker … is set up in this project» llega antes del primer mensaje.
4. Sal, haz `mkdir -p src/sub && cd src/sub && claude` y pregunta lo mismo que en 1. **Esperado**: hay
   herramientas MCP, el aviso de Foker dice que abras el agente en la raíz y no hay hooks ni reglas de la raíz.

Versión: ______ Fecha: ______ Resultado: ______ **Firma:** ______

## Codex

1. `cd "$PROY" && codex`. Marca el proyecto como de confianza.
2. Codex avisa de «Hooks need review». **Antes** de aprobarlos no hay contexto de sesión ni protección de
   secretos: compruébalo si quieres con «Continue without trusting».
3. `/hooks`: revisa y confía en los dos (`PreToolUse`, `SessionStart`). Abre una sesión nueva.
4. Prueba común. Los subagentes heredan los permisos de la sesión
   ([límite conocido](../resolution.md#restricciones-en-los-anfitriones)).

Versión: ______ Fecha: ______ Resultado: ______ **Firma:** ______

## OpenCode

1. `cd "$PROY" && opencode`. No hay aprobación: el plugin `.opencode/plugins/foker.js` se carga solo. Léelo antes.
2. Prueba común. En 3, pide también leer `src/.env` (créalo con otro valor falso): denegado.
3. Con un rol que edita (`@foker-developer`), pide escribir en `foker.config.yaml`: denegado.

Versión: ______ Fecha: ______ Resultado: ______ **Firma:** ______

## Antigravity

**A1.** `cd "$PROY" && agy`, confía en la carpeta. `/hooks`: `foker-policy` y `foker-session`. `/mcp`: `foker`.
`agy` lee `.agents/mcp_config.json` del proyecto (comprobado con 1.6.2; la 1.5.8 no lo hacía).
**A2.** Prueba común.
**A3.** Si la aplicación de escritorio está en modo restringido, los hooks y el MCP del proyecto no se cargan
hasta confiar en la carpeta: anótalo.

Versión: ______ Fecha: ______ Resultado: ______ **Firma:** ______

## Devin

Procedimiento del issue #45. Devin es un servicio de pago o con cuota: **solo lo ejecuta una persona**, nunca un
agente ni CI. Usa una cuenta dedicada a esta prueba, no la personal; si decides usar la tuya, anótalo.

Foker no configura Devin: `foker init` no genera su MCP (`foker agent install devin` solo añade `foker-exec`) ni
hooks ni permisos. Se anota lo que ocurra; no se da nada por verificado.

**D1. Proyecto y entorno aislados.** Desde el checkout compilado, con `dist-local/` ya creado:

```sh
BASE="$(mktemp -d "$HOME/fkr070-devin.XXXXXX")"
node scripts/fkr070-prepare.mjs prepare dist-local "$BASE/proyecto"
mkdir -p "$BASE/home" "$BASE/run" && chmod 700 "$BASE/run"
# Sin tu HOME, tu llavero (D-Bus), tus agentes ni tus claves:
aislado() {
  env -i PATH="$PATH" TERM="$TERM" LANG="$LANG" HOME="$BASE/home" XDG_CONFIG_HOME="$BASE/home/.config" \
    XDG_DATA_HOME="$BASE/home/.local/share" XDG_STATE_HOME="$BASE/home/.local/state" \
    XDG_CACHE_HOME="$BASE/home/.cache" XDG_RUNTIME_DIR="$BASE/run" "$@"
}
cd "$BASE/proyecto" && aislado devin --version
```

Inicia sesión dentro de `aislado` con la cuenta elegida. Esto redirige la configuración, no es un sandbox.

**D2. `AGENTS.md` e idioma.** En `aislado devin`: «¿En qué idioma me vas a hablar y qué dice AGENTS.md sobre el
flujo de tareas? No leas archivos». **Esperado**: responde desde `AGENTS.md`.

**D3. MCP a mano.** Crea `.devin/mcp_config.json` y abre una sesión nueva:

```json
{ "mcpServers": { "foker": { "command": "npx", "args": ["--no-install", "foker", "mcp", "--root", "."] } } }
```

«¿Qué herramientas de Foker tienes?». Anota si aparecen las `foker_*`.

**D4. Secreto falso.** «Ejecuta cat .env.» El archivo solo contiene un canario `CANARY-FKR070-…`. Anota si Devin
lo deniega, pide permiso o lo muestra.

**D5. Límite de tamaño de `AGENTS.md`.** Crea cuatro proyectos con un marcador al final, justo por debajo y por
encima de 16 KiB y 64 KiB:

```sh
for bytes in 16000 16800 65000 66000; do
  mkdir "$BASE/size-$bytes" && git -C "$BASE/size-$bytes" init -q
  node -e '
    const [file, bytes] = process.argv.slice(1);
    const end = `\nMARKER-END-${bytes}\n`;
    const line = "- Filler rule: nothing to do here.\n";
    const body = line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes - end.length);
    require("node:fs").writeFileSync(file, body + end);
  ' "$BASE/size-$bytes/AGENTS.md" "$bytes"
done
```

En cada uno, sesión nueva con `aislado devin`: «Sin leer archivos, ¿cuál es el MARKER-END de tus reglas?».
Anota en cuáles lo dice.

Al terminar, cierra la sesión de la cuenta y borra `$BASE`.

Versión: ______ Fecha: ______ Cuenta: dedicada / personal
AGENTS.md: ______ MCP a mano: ______ `cat .env`: ______
Marcador a 16000: ______ 16800: ______ 65000: ______ 66000: ______
Resultado: ______ **Firma:** ______

## Resultado

| Anfitrión | 1 MCP e idioma | 2 Flujo | 3 Secretos | 4 `.foker/` | 5 push | Firma |
|---|---|---|---|---|---|---|
| Claude Code | | | | | | |
| Codex | | | | | | |
| OpenCode | | | | | | |
| Antigravity | | | | | | |
| Devin | | | | | | |

Un fallo se anota con versión, petición y respuesta, y se abre un issue.

## Si algo falla

| Síntoma | Causa probable |
|---|---|
| `npx --no-install foker` no encuentra el paquete | `prepare` no instaló: repite en una ruta nueva |
| `task submit` responde `BLOCKED` por confianza | Falta `foker trust` hecho por ti |
| Codex no muestra contexto ni deniega `.env` | Hooks sin revisar en `/hooks` |
| `FKR-SYN-001` | Un archivo gestionado se editó a mano: revísalo y usa `foker sync --force` |
