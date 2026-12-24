# Compatibilidad con lenguajes y tecnologías

`foker detect` dice qué puede hacer Foker en *tu* proyecto. El nivel se calcula con lo que hay disponible, no por
reconocer una extensión ([ADR-065](adr/ADR-065-technology-profile.md), propuesto).

| Nivel | Significa |
|---|---|
| 0 | Lenguaje desconocido: archivos, búsqueda de texto y Git |
| 1 | Reconocido, sin índice estructural |
| 2 | Declaraciones y relaciones entre archivos |
| 3 | Gramática y algo que puede decir que un cambio está mal: sintaxis, pruebas, lint o compilación |
| 4 | Nivel 3 y una ruta de migración desde esa tecnología demostrada en este repositorio |

## Lenguajes

| Lenguaje | Índice | Comprobación propia de sintaxis | Nivel máximo |
|---|---|---|---:|
| PHP | gramática | `php`, si está instalado | 4 |
| JavaScript y TypeScript | gramática | Node, sin dependencias | 4 (con jQuery o Express); 3 en el resto |
| Python | gramática | `python3`, si está instalado | 4 (con MySQL); 3 en el resto |
| Rust | gramática | no; usa `cargo test` y `cargo clippy` | 3 |
| Vue, Svelte, Astro | gramática | no; usa las órdenes del proyecto | 3 |
| Ruby | declaraciones | `ruby`, si está instalado | 2 |
| Java | declaraciones | JDK 11 o posterior, si está instalado | 2 |
| Go | declaraciones | `gofmt`, si está instalado | 2 |
| C# | declaraciones | no; usa `dotnet build`, que exige el SDK | 2 |
| Kotlin, Dart, Swift, C, C++, Shell, PowerShell, SQL | declaraciones | no | 2 |
| HTML, CSS | relaciones entre archivos | no | 2 |
| COBOL, Perl, Visual Basic, Delphi, Elixir, Scala, Lua, R, Haskell, Groovy, ColdFusion | solo texto | no | 1 |
| Cualquier otro | solo texto | no | 0 |

En todos los niveles funcionan las tareas, el alcance, los permisos, el contexto por texto y las órdenes de prueba que
configures. En los niveles 0 a 2, un cambio solo está validado si hay comprobación de sintaxis o el proyecto tiene
pruebas, compilación o lint.

La sintaxis correcta no demuestra que el código funcione. La comprobación no ejecuta el proyecto ni instala nada en él.
En JavaScript y TypeScript quedan **sin comprobar**, y el informe los cuenta, los archivos JSX, los de Flow y las
plantillas con marcas de otro lenguaje. Si el proyecto ya tiene `typecheck`, `lint` o `test`, se usan esas órdenes.

En Java, C# y Swift las clases se usan sin importarlas por archivo, así que hay pocas relaciones entre archivos: el
contexto se apoya en el texto y en los nombres. Se probó a enlazar cada tipo mencionado con el archivo que lo declara y
el resultado empeoró en Serilog (de 0,719 a 0,662), así que no se incluyó.

## Tecnologías que se reconocen

Reconocer significa nombrarlas con su versión y elegir reglas y skills. No significa que Foker conozca su
funcionamiento interno.

- **Servidor:** Laravel, Symfony, CodeIgniter, WordPress, Drupal, Express, NestJS, Fastify, Django, Flask, FastAPI,
  Spring, ASP.NET, Rails, Gin, axum, Actix.
- **Interfaz:** React, React Native, Expo, Next.js, Vue, Nuxt, Angular, AngularJS, Svelte, Astro, Flutter, jQuery,
  Bootstrap, Tailwind, Twig.
- **Datos:** MySQL o MariaDB, PostgreSQL, SQLite, SQL Server, MongoDB, Redis y los ORM más usados.
- **Infraestructura:** Apache (`.htaccess`), Nginx, IIS, Docker, GitHub Actions, GitLab CI.
- **Rutas HTTP que se listan:** las de los marcos web que declaran sus rutas en el código; `foker detect` las muestra.

## Rutas de migración demostradas

`node scripts/demo-migrations.mjs` ejecuta cada una desde el plan hasta la comparación, con datos sintéticos, y
comprueba que detecta un defecto introducido a propósito. Con `FOKER_CLI=ruta/bin.js` usa un paquete instalado. El
código migrado está escrito de antemano en
`bench/migrations/`: demuestra el método, el aislamiento y la verificación, **no** que un modelo acierte solo.

| Origen | Destino | Alcance | Qué cubre | Qué no cubre |
|---|---|---|---|---|
| PHP con páginas sueltas y MySQL 8.4 | Laravel 13 | completa, conserva la base de datos | formularios, sesión, permisos, redirecciones, SEO y mismas filas | subidas, correo, pagos, colas |
| jQuery 3.7 en páginas PHP | React 19 | parcial, solo la interfaz | estado tras cada acción, con jsdom | aspecto visual, navegadores reales |
| Express 5 | FastAPI 0.128 | completa | filtros, errores, clave en cabecera, redirección | base de datos, WebSocket |
| MySQL 8.4 | PostgreSQL 17 | base de datos | esquema, copia y comparación de filas, texto sin distinguir mayúsculas ni acentos, `ENUM`, booleanos, decimales y siguiente id, en un servicio Flask de dos tablas | procedimientos, disparadores, volumen, cambio sin parar el servicio |
| PHP 5.6 | PHP 8.4 | versión | funciones y sintaxis retiradas, cada versión en su contenedor | extensiones retiradas, base de datos |

La CI repite jQuery a React y Express a FastAPI. Las otras tres arrancan contenedores, que el aislamiento de la CI no
permite: se ejecutan en un equipo con Docker antes de publicar.

| Estado | Rutas |
|---|---|
| Verificada con aplicaciones sintéticas | PHP a Laravel, Express a FastAPI, MySQL a PostgreSQL, PHP 5.6 a PHP 8.4 |
| Parcialmente implementada | jQuery a React: solo la interfaz, sin comprobar el aspecto en un navegador |
| Experimental | Cualquier otra con origen y destino reconocidos, como WordPress a Next.js o Laravel a NestJS |
| Pendiente | Migraciones hechas por un modelo sin supervisión y con proyectos reales |

PHP a Laravel se repitió con una segunda aplicación cuyo código Laravel se escribió durante el proceso, después de
registrar la línea base: 6 páginas, 4 formularios, sesión con dos permisos, una API y SQLite. 18 de 20 componentes
quedaron `VERIFIED` y 2 `REQUIRES_HUMAN_REVIEW` (la protección CSRF responde 419 donde antes había un 403). Las filas y el
esquema de las dos bases de datos coincidieron, el original no cambió y un precio alterado a propósito dio `FAILED`. La
aplicación y su migración las escribió el mismo agente de IA, así que es una prueba del proceso, no una medida
independiente. No forma parte del repositorio.

Cualquier otra combinación se puede planificar, pero el plan dice que la ruta no está comprobada y solo cuenta la
verificación de tu proyecto. WordPress a Next.js y Laravel a NestJS están en ese caso.

## Escenarios de prueba

| Escenario | Evidencia | Estado |
|---|---|---|
| PHP sin Composer; PHP antiguo con includes y MySQL; HTML, CSS y JS sin Node; WordPress; Laravel con MySQL; React con PHP; Django con SQLite; Express en JavaScript; varios lenguajes; tecnología desconocida; sin manifiestos | `packages/autofoker/test/technology.test.ts` | Proyectos sintéticos: solo detección |
| Un archivo roto falla en la comprobación configurada, y sano pasa: PHP, PHP antiguo, Laravel, WordPress, Python, Java, Go, Rust, JavaScript sin Node y varios lenguajes; C# con el SDK 9 | Ejecución manual de las órdenes que configura `foker init`, el 2026-12-24 | Proyectos sintéticos; sin pasar por `foker validate`, que exige la confianza de una persona |
| Falsos avisos de sintaxis | Unos 6300 archivos de repositorios públicos | 4 archivos Flow sin `@flow`; el resto de avisos eran errores reales |
| Instalación sin archivos de npm | `packages/install/test/external.test.ts` | Automática |
| Proyecto sin Git, interrupción y reanudación (también con `SIGKILL` real en 16 instantes, a mano), rollback de una migración incompleta | `packages/autofoker/test/migration.test.ts` | Automática |
| PHP a Laravel, jQuery a React, Express a FastAPI, MySQL a PostgreSQL con datos sintéticos, actualización de PHP, migración parcial, rutas y SEO, permisos y autenticación | `scripts/demo-migrations.mjs` | Aplicaciones sintéticas en marcha |
| Los cuatro anfitriones con un modelo que migra solo | — | **Pendiente**: exige sesiones reales |
