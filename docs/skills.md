# Skills de Foker

El catálogo combina las skills incluidas con las de `foker/skills/<name>/`.
La versión del proyecto sombrea a la incluida; `skills.disabled` en la configuración
oculta ambos orígenes. No se ejecutan scripts de skills.

Cada directorio contiene `SKILL.md` con frontmatter Agent Skills y
`foker.skill.yaml` conforme a `packages/schemas/schemas/foker-skill.schema.json`.
El nombre (1–64 caracteres, minúsculas ASCII, números y guiones simples internos)
debe coincidir en directorio, frontmatter y contrato. La descripción tiene 1–1024
caracteres. Los campos portables son name, description, license, compatibility,
metadata y allowed-tools; otros campos producen avisos.

Una skill escrita para una tecnología la declara en `metadata.foker-applies-to` (por ejemplo `"react"`; varias,
separadas por espacios o comas). `foker sync` y `foker prompt` solo ofrecen las incluidas que sirven a las tecnologías
que encuentra `foker detect`; `foker skill list` las muestra todas. En un proyecto vacío se ofrecen todas. Las copias
de `foker/skills/` son decisión del proyecto y nunca se filtran.

El contrato declara triggers, constraints, tools, outputs, permissions y checks
existentes del perfil (las incluidas usan typecheck, lint y test).
`workflow_ref` apunta a un encabezado, por ejemplo `SKILL.md#procedimiento`.
El slug usa minúsculas, quita puntuación y convierte espacios en guiones.
`required_context.files/symbols` aporta anclas débiles al contexto.
Los permisos de escritura se intersecan con el alcance y la política: nunca
amplían la autorización. Omitir write_paths conserva el alcance; una lista vacía
no permite escrituras. network: false no habilita red.

`foker skill new mi-skill` crea una plantilla válida sin sobrescribir.
`--dry-run` lista los dos archivos sin escribir. Edita el procedimiento y errores
comunes y ejecuta `foker skill validate mi-skill --strict`.
Sin nombre, validate revisa todo el catálogo visible y sale con 3 si hay errores
(FKR-SKL-002). list muestra orígenes y show entrega SKILL.md; `foker skill show autofoker references/new-project.md` entrega
un archivo de apoyo, para anfitriones que no lo leen del disco.

Se avisa al superar 500 líneas o 5000 tokens (estimador nativo), ante campos no
estándar y patrones sospechosos de descarga con shell, instrucciones anteriores,
URLs externas, borrado recursivo o base64 largo. --strict convierte avisos en errores.
La detección es conservadora y puede señalar ejemplos legítimos; no es una auditoría.

Las skills base incluidas son foker-workflow, ts-strict-change, react-component,
next-route, secure-form, write-tests y asvs-l2-review. Autofoker (ADR-043) añade 26 skills
de categoría producto, diseño, arquitectura, desarrollo, calidad y seguridad (por ejemplo
requirements-analysis, ui-design, api-design, e2e-testing o threat-modeling); cada rol las
carga bajo demanda según su campo `skills`. Developer Commands (ADR-044) añade technical-writing,
performance-optimization, git-workflow y dev-commands. Su fuente es `skills/` en este repositorio.
El build de engine ejecuta `scripts/copy-skills.mjs` y copia esas fuentes a
`packages/engine/skills/`, incluido en files del paquete npm. La resolución usa
import.meta.url tanto desde src como desde dist; en desarrollo sin copia usa
la carpeta raíz. Tras editar las fuentes, vuelve a ejecutar el build si hay copia.

Según §13.3, Claude Code recibe `.claude/skills/<name>/` e ignora el contrato;
OpenCode y Antigravity reciben `.agents/skills/<name>/`. La materialización por
sync corresponde a su integración; no edites las copias generadas. La posible
duplicación en OpenCode sigue pendiente de verificación. Para anfitriones sin
skills, MCP ofrece `foker://skills/{name}` y devuelve FKR-SKL-001 si no está visible.

`workflow_ref: SKILL.md` referencia el documento completo. Si se indica un fragmento,
el encabezado correspondiente debe existir. Los assets binarios conservan sus bytes al sincronizar.

## Actualizar un proyecto existente (ADR-057)

Una copia en `foker/skills/` oculta la versión incluida. Para que un proyecto reciba las mejoras:

- `foker skill update` sustituye las copias que **nadie editó** (su huella coincide con la de una versión publicada) y
  guarda la anterior en `.foker/backups/skills/`. Una copia editada nunca se toca. `--dry-run` solo lista.
- El instalador (`npx @foker/install`), `foker init` y `foker skill install` hacen lo mismo. `foker sync` solo avisa.
- Desinstalar Foker no toca `foker/skills/` ni sus copias previas: son archivos del proyecto.
- Después de cada tag de versión, quien mantiene Foker ejecuta `node scripts/generate-skill-history.mjs`.

## Escribir una skill

- La descripción dice qué hace y cuándo usarla ("Use when…"), en tercera persona. Los anfitriones la mantienen siempre
  en contexto: hazla corta.
- El cuerpo se carga al usarla: incluye lo que el modelo no puede saber (comandos, archivos, límites) y no repitas la
  descripción.
- Si parte del contenido solo sirve en algunos casos, llévalo a `references/` y enlázalo desde `SKILL.md`, a un solo
  nivel. `skills/autofoker` es el ejemplo.

## Instalación sin configuración (ADR-039)

`foker.md` puede declarar `architecture` (`stack`, `orm`, `auth`, `security.owasp_asvs`).
`foker skill install --yes` resuelve con una tabla fija las skills incluidas necesarias y las **copia**
a `foker/skills/` (no enlaza: las skills no admiten symlinks, ADR-010). No sobrescribe las del
proyecto que alguien editó. `foker init` hace lo mismo si `foker.md` declara `architecture`. `--dry-run` solo lista.
Sin `--yes` y en modo no interactivo, el comando falla en lugar de preguntar.

Las skills cargadas viajan en las secciones `static` del Context Pack (`rules`, `skill`), antes de
`session` y `task`: es el prefijo estable que favorece el caché del anfitrión (ADR-016). El ahorro se
mide, no se supone.
