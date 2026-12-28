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
npx foker migrate "…" --mode light                              # fija cuánto proceso usa; por defecto, auto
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

### Cuánto proceso usa

Un proyecto pequeño no necesita diez tareas ni varios agentes. `auto` elige según el tamaño del código, el riesgo y lo que
queda por decidir, y el plan dice por qué ([ADR-073](adr/ADR-073-proportionate-execution.md), propuesto):

| Modo | Para | Tareas |
|---|---|---|
| `direct` | Proyectos muy pequeños | Una, sin otros agentes |
| `light` | Pequeños, o con acceso, pagos o datos | Pocas; el acceso de usuarios va aparte |
| `standard` | Medianos, o con decisiones pendientes | Por tamaño; delega solo si sale más barato |
| `advanced` | Grandes | Por capas, con revisión de otro agente |

Los controles de seguridad, el alcance, la confianza y la comparación con el original son los mismos en todos.

### Con tus palabras

`foker autofoker "…"` entiende peticiones como estas y hace sin preguntar lo que no puede dañar nada:

| Petición | Qué hace |
|---|---|
| «Quiero mejorar mi página PHP sin cambiar de tecnología» | Prepara el mantenimiento; no migra |
| «Quiero migrar mi página a Laravel y React conservando el diseño y la base de datos» | Crea el plan y la carpeta de trabajo |
| «Quiero actualizar únicamente el frontend» | Limita el alcance a la interfaz |
| «Quiero continuar una migración interrumpida» | Termina lo que se cortó y dice el siguiente paso |
| «Quiero comprobar que ninguna funcionalidad se perdió» | Dice qué está demostrado y qué no |

Pregunta solo por lo que nadie más puede decidir, como el destino cuando no lo nombras.

### Etapas

1. **Plan.** `foker/migrations/MIG-0001/PLAN.md` contiene los componentes, la estrategia, el riesgo y la validación de
   cada uno, las incompatibilidades y los incrementos.
2. **Decisiones.** Una persona resuelve en una terminal lo que una regla no puede decidir:
   `foker migrate --decide C05=adaptable --reason "…"`.
3. **Carpeta de trabajo.** `--start` crea `<proyecto>-mig-0001` junto al original: un worktree si hay Git o una copia si
   no. No copia archivos que puedan contener secretos.
4. **Línea base.** Completa `scenarios.yaml`, arranca el original en tu equipo con datos sintéticos y ejecuta
   `foker migrate --baseline --source-url http://127.0.0.1:8080`. El plan trae reglas encontradas en el código (`R01`…) y
   escenarios generados a partir de los formularios: revísalos, no sustituyen a leer el original.
   `fetch` no permite algunos puertos (por ejemplo 6000, 6666 o 10080; [lista del
   estándar](https://fetch.spec.whatwg.org/#port-blocking)). Con `--source-url` o `--target-url` en uno de ellos, Foker
   no envía ni guarda nada: arranca la aplicación en otro puerto y pasa esa dirección.
5. **Desarrollo.** Los incrementos son tareas de Foker: `foker autofoker next`, dentro de la carpeta de trabajo.
   `foker autofoker finish U01 --message "…" --next` valida, hace el commit, cierra la tarea y da la siguiente.
   Si no puede hacer el commit, dice por qué; corrige eso y repite la misma orden: lo que cambió se valida otra vez.
6. **Verificación.** `foker migrate --verify --target-url http://127.0.0.1:8000`. Si algo que ya estaba cerrado deja de
   coincidir, se crea una tarea de corrección; se cierra sola si nadie la empezó y la siguiente comparación lo demuestra.
   Para probar que un fallo se detecta, añade `--rehearsal`: compara y no guarda nada. `foker migrate --trace` comprueba
   que cada componente del original tiene su archivo en el destino; las pruebas, los documentos y los archivos de
   Foker no hay que declararlos.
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

### Peticiones simultáneas

Si la aplicación escribe datos, un escenario con `concurrent` envía varias peticiones a la vez a las dos aplicaciones y
lee después los datos:

```yaml
  - id: a-la-vez
    covers: [C04]
    concurrent:
      times: 10    # visitantes a la vez (máximo 50)
      rounds: 10   # repeticiones (máximo 20)
      send: { path: /pedir.php, form: { nombre: "Ana {id}", dia: "2030-01-{n}" } }
      read: { path: /lista.php }
      each: "Ana {id}"   # cada petición aceptada aparece una vez
```

`{id}` es distinto en cada petición; `{n}` y `{round}` son números. Para un recurso limitado, `statuses: { 201: 1, 409: 9 }`
con `rounds: 1`. Cada visitante hace antes los `steps` del escenario: ahí van el inicio de sesión o la página del
formulario con token CSRF. Arranca las dos aplicaciones con varios procesos (`PHP_CLI_SERVER_WORKERS=8` en PHP): si no, nada
coincide. Solo se admiten direcciones de este equipo.

| Clasificación | Significa | Efecto |
|---|---|---|
| `EQUIVALENT` | Ninguna de las dos falla | Pasa |
| `IMPROVED_BEHAVIOR` | Fallaba el original y la nueva no | Pasa |
| `EXISTING_DEFECT` | Fallan las dos: equivalente, pero incorrecto | Lo decide una persona |
| `INTRODUCED_REGRESSION` | La nueva tiene un fallo que no se vio en el original | `FAILED` |
| `INCONCLUSIVE` | No se pudo comprobar, o falta el escenario | `PARTIALLY_VERIFIED` |
| `NOT_APPLICABLE` | No escribe datos, o `no_concurrency: "motivo"` | Ninguno |

`integrity` dice aparte si los datos de cada aplicación quedan bien. Una carrera depende de la suerte: no verla no
demuestra que no exista.

### Resultado

| Estado | Significa |
|---|---|
| `VERIFIED` | Todos sus escenarios coinciden. Se decide por componente: las reglas del código sin escenario salen aparte (`rules_untested`) y hay que revisarlas |
| `PARTIALLY_VERIFIED` | Coincide lo probado, pero falta algo por probar |
| `FAILED` | Hay una diferencia sin aceptar |
| `NOT_TESTED` | Ningún escenario lo cubre |
| `REQUIRES_HUMAN_REVIEW` | Hay una diferencia aceptada en el archivo o una decisión pendiente |

Que compile o arranque no cambia ningún estado. Si el código cambia después, `--status` avisa de que el resultado es
antiguo. Las cachés que dejan las herramientas (`.phpunit.result.cache`, `.eslintcache`…) no cuentan si Git las ignora.
Los archivos sensibles, como `.env`, no se leen nunca: si cambias uno, repite `--verify`.

`foker migrate --status` dice en qué punto está cada paso según los registros. «Verificada» quiere decir que la última
comparación demostró los archivos actuales; «finalizada», que además sus tareas están cerradas. Si cambias el código, la
verificación deja de contar. Al final, `completion` separa lo implementado, la equivalencia, las tareas cerradas, los
bloqueos y lo que decide una persona: solo con `complete: true` está todo hecho. Foker no lee las carpetas que escribe una compilación (`dist`, `build`): si cambias solo eso,
repite `--verify`.

### Volver atrás

- **Archivos:** el original no se modifica. `foker migrate --rollback` cierra la migración y conserva la carpeta de
  trabajo; muestra los comandos para borrarla.
- **Código:** `foker migrate --checkpoint "nota"` guarda un punto y `--restore CP-002` vuelve a él. Antes guarda lo que
  hay, así que también se deshace; comprueba el contenido de cada archivo y no dice «completo» sin haberlo leído. No
  toca lo que otra persona cambió entretanto. El trabajo terminado que se pierde vuelve a la cola como tarea. Si se
  interrumpe, repítelo. Foker crea un punto al iniciar, tras cada verificación correcta y
  cuando una que falla demuestra más componentes que antes. Conserva los 12 últimos y los mejores.
- **Datos:** Foker no se conecta a bases de datos ni las restaura. Necesitas una copia de seguridad cuya restauración
  hayas probado.

## Límites

- El inventario sale de reglas que leen archivos. No ve la configuración del servidor, las tareas programadas fuera del
  proyecto ni lo que otros sistemas llaman.
- Las peticiones no miden carga, aspecto visual ni accesibilidad.
- En un proyecto de Node, la carpeta de trabajo nace sin `node_modules`: hasta que instales las dependencias en ella, Foker
  y sus ganchos no arrancan ahí. `foker migrate --start` dice la orden.
- La carpeta de trabajo aísla los archivos, no los procesos: arranca las aplicaciones sin credenciales reales.
