# Idioma del proyecto

Foker guarda el idioma en que los agentes se comunican con cada persona: preguntas, avances, explicaciones,
diagnósticos e informes. Hay dos: el tuyo, que solo ves tú, y el del proyecto, que comparten todos. El tuyo prevalece.
Valores: `es` (español) y `en` (inglés). Comandos, rutas,
identificadores, código y errores originales se conservan literalmente: no se traducen código ni contratos.

## Elegir el idioma

```bash
foker init --language es
```

En la primera ejecución interactiva de `foker init` (terminal con TTY y sin preferencia guardada) aparece:

```text
Selecciona tu idioma preferido / Select your preferred language
1. Español
2. English
```

Acepta `1`, `2`, `es` o `en`. Una respuesta no válida repite la pregunta (hasta tres veces). Ctrl+C cancela
sin escribir ningún archivo.

Precedencia en `foker init`:

1. `--language es|en`.
2. Preferencia válida guardada en `foker.config.yaml` (por ejemplo, al repetir `init --force`).
3. Selector interactivo, solo con TTY.
4. Sin valor: no se fija idioma y cada anfitrión conserva su comportamiento anterior.

Con `--ci`, `--non-interactive`, `CI=true` o sin TTY, Foker nunca espera entrada. Un valor no válido
(`--language fr`) termina con `FKR-INP-001` y exit 2 antes de escribir nada.

## Cambiarlo después

```bash
foker language              # muestra el idioma actual (o que no hay ninguno)
foker language en           # cambia el tuyo: no toca ningún archivo del proyecto
foker language en --project # cambia el de todo el proyecto y ejecuta sync
foker language --select     # abre el selector (requiere TTY)
```

Tu idioma se guarda en `.foker/personal.json`, que Git ignora: no hay nada que confirmar, no bloquea una tarea y una
sesión nueva lo recuerda. La carpeta de trabajo de una migración lo hereda. Si el proyecto pide otro idioma, la orden lo
avisa, porque sus archivos siguen diciéndolo a los agentes.

`foker language --project` reescribe solo `integrations.language` en `foker.config.yaml`, conserva comentarios y
claves ajenas, y regenera la configuración de los anfitriones. Si sync detecta un conflicto (por ejemplo, un
`language` editado a mano en `.claude/settings.json`), sale con 1 y no cambia el idioma guardado.

## Dónde se guarda y qué genera

```yaml
# foker.config.yaml
integrations:
  targets: [claude-code, codex]
  language: es
```

El idioma del proyecto no se copia a otros proyectos ni a la configuración global del usuario. `foker sync` lo lleva a
cada anfitrión. El tuyo llega al empezar la sesión en los anfitriones con gancho de inicio (Claude Code, Codex, OpenCode
y Antigravity); sin gancho, el agente solo lee el del proyecto:

| Anfitrión | Mecanismo | Efecto |
|---|---|---|
| Claude Code | `language` en `.claude/settings.json` (`spanish` / `english`) y la instrucción en `AGENTS.md` | La configuración de proyecto prevalece sobre la de usuario; `.claude/settings.local.json` y la política gestionada prevalecen sobre ella. |
| Codex | Instrucción en el bloque gestionado de `AGENTS.md` | Codex no tiene un ajuste de idioma propio: la instrucción del proyecto lo sustituye. |
| OpenCode | Instrucción en `AGENTS.md` | Igual que Codex. |
| Antigravity | Instrucción en `AGENTS.md` y en `.agents/rules/foker.md` (`always_on`) | Igual que Codex. |

Las instrucciones del propio usuario (por ejemplo, un `CLAUDE.md` personal que pida otro idioma) también llegan
al modelo y pueden pesar más que la del proyecto. Si las respuestas no siguen el idioma elegido, revisa esas
instrucciones.

`foker init --force` regenera `foker.config.yaml` (como antes, sin conservar sus comentarios) pero mantiene el
idioma guardado. Si el valor guardado no es válido o el YAML no se puede leer, avisa con `FKR-CFG-001` y lo trata
como ausente. Para cambiar solo el idioma sin regenerar nada, usa `foker language --project`. La salida `--json` de
`foker init` incluye `language` (o `null`) y `language_source` (`flag`, `saved`, `prompt` o `default`).

## Proyectos anteriores

Un proyecto sin `integrations.language` genera exactamente los mismos archivos que antes. El idioma solo
cambia cuando se elige de forma explícita con `foker language --project` o `foker init --force --language`.

La interfaz de la CLI sigue en español, excepto el selector (bilingüe), los mensajes de `foker language` y los
pasos siguientes de `foker init`, que siguen el idioma elegido.
