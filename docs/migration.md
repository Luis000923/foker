# Código antiguo y migraciones

Dos encargos distintos ([ADR-067](adr/ADR-067-assisted-migration.md), propuesto):

| Quieres… | Usa |
|---|---|
| Arreglar o ampliar código antiguo **sin cambiar de tecnología** | `/autofoker --legacy "…"` |
| Pasar el proyecto, o una capa, a **otra tecnología o versión** | `/autofoker --migrate "…"` o `foker migrate "…"` |

Qué lenguajes y rutas están comprobados: [compatibilidad](compatibility.md).

## Mantener código antiguo

```sh
npx foker autofoker --legacy "Corrige el total de la factura"
```

Lee el proyecto sin ejecutarlo y muestra qué archivos dependen de otros, cuáles comparten muchas páginas, qué funciones
ya no existen en versiones actuales y si hay pruebas. Añade dos tareas: registrar lo que hace hoy la parte afectada y,
después, el cambio. No propone migrar ni actualiza dependencias.

## Migrar

```sh
npx foker migrate "Migra este PHP a Laravel conservando MySQL"   # crea el plan
npx foker migrate --plan                                        # vuelve a mostrar el plan
npx foker migrate --start                                       # crea la carpeta de trabajo aislada
```

También por capas: `--from`, `--to`, `--frontend`, `--backend`, `--db`, `--language`, `--style`, `--auth`,
`--package-manager`, `--infra`, `--deploy` y `--architecture`. Ejemplos:

```sh
npx foker migrate --from php --to laravel --plan --dry-run      # solo muestra el plan
npx foker migrate --frontend react --backend nestjs --db mysql
npx foker migrate --from jquery --to react
npx foker migrate --from mysql --to postgresql --plan
```

Lo que no nombras se queda como está. Si Foker no conoce una tecnología, o pides dos para la misma capa, lo dice y se
detiene: nunca la cambia por otra. Todos los modos aceptan `--json` y no hacen preguntas.

### Etapas

1. **Plan.** `foker/migrations/MIG-0001/PLAN.md` contiene los componentes, la estrategia, el riesgo y la validación de
   cada uno, las incompatibilidades y los incrementos.
2. **Decisiones.** Una persona resuelve en una terminal lo que una regla no puede decidir:
   `foker migrate --decide C05=adaptable --reason "…"`.
3. **Carpeta de trabajo.** `--start` crea `<proyecto>-mig-0001` junto al original: un worktree si hay Git o una copia si
   no. No copia archivos que puedan contener secretos.
4. **Línea base.** Completa `scenarios.yaml`, arranca el original en tu equipo con datos sintéticos y ejecuta
   `foker migrate --baseline --source-url http://127.0.0.1:8080`.
5. **Desarrollo.** Los incrementos son tareas de Foker: `foker autofoker next`, dentro de la carpeta de trabajo.
6. **Verificación.** `foker migrate --verify --target-url http://127.0.0.1:8000`.
7. **Entrega.** Una persona revisa las diferencias y decide el despliegue. Foker no despliega.

`--status` y `--resume` muestran la etapa y el siguiente comando desde cualquiera de las dos carpetas; no cambian nada.
Si `--start` se interrumpió, indican repetirlo: termina la copia y enlaza las tareas sin duplicarlas.

### Escenarios

```yaml
schema_version: 1
migration: MIG-0001
paths:
  - { from: "/libro.php?id={id}", to: "/libros/{id}" }
ignore:
  - { pattern: "\\d{2}:\\d{2}:\\d{2}", reason: "reloj" }
scenarios:
  - id: pedir
    covers: [C04, C09]
    steps:
      - { path: "/libro.php?id=2", redirects: true, compare: [status, title, text, seo] }
      - { path: "/libro.php?id=2", form: { nombre: "", correo: "no" } }
      - { path: "/libro.php?id=2", form: { nombre: "Persona de prueba", correo: "persona@example.test" } }
```

Los pasos de un escenario comparten cookies y reenvían los campos ocultos del formulario, así que un token CSRF no
estorba. `redirects: true` comprueba además que la dirección antigua redirige a la nueva. Los campos comparables son
`status`, `location`, `type`, `title`, `text`, `json`, `seo` y `forms`. Las reglas de `paths` se aplican también a la
dirección canónica, siempre que conserve el nombre del sitio.

Un error del servidor en el original no demuestra nada: `--baseline` se niega si fallan todos los pasos y avisa si falla
alguno, que después necesita a una persona aunque la aplicación nueva responda lo mismo.

Para lo que pasa después de un clic, escribe un guion de navegador, ejecútalo contra las dos aplicaciones y compara sus
resultados con `snapshot: { original: a.json, migrated: b.json }`.

### Resultado

| Estado | Significa |
|---|---|
| `VERIFIED` | Todos sus escenarios coinciden |
| `PARTIALLY_VERIFIED` | Coincide lo probado, pero falta algo por probar |
| `FAILED` | Hay una diferencia sin aceptar |
| `NOT_TESTED` | Ningún escenario lo cubre |
| `REQUIRES_HUMAN_REVIEW` | Hay una diferencia aceptada en el archivo o una decisión pendiente |

Que compile o arranque no cambia ningún estado. Si el código cambia después, `--status` avisa de que el resultado es
antiguo.

### Volver atrás

- **Archivos:** el original no se modifica. `foker migrate --rollback` cierra la migración y conserva la carpeta de
  trabajo; muestra los comandos para borrarla.
- **Código:** vuelve al último commit bueno dentro de la carpeta de trabajo.
- **Datos:** Foker no se conecta a bases de datos ni las restaura. Necesitas una copia de seguridad cuya restauración
  hayas probado.

## Límites

- El inventario sale de reglas que leen archivos. No ve la configuración del servidor, las tareas programadas fuera del
  proyecto ni lo que otros sistemas llaman.
- Las peticiones no miden carga, aspecto visual ni accesibilidad.
- La carpeta de trabajo aísla los archivos, no los procesos: arranca las aplicaciones sin credenciales reales.
