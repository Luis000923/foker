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
| JavaScript y TypeScript | gramática | incluida | 4 (con jQuery o Express); 3 en el resto |
| Python | gramática | `python3`, si está instalado | 4 (con MySQL); 3 en el resto |
| Rust | gramática | incluida | 3 |
| Vue, Svelte, Astro | gramática | no; usa las órdenes del proyecto | 3 |
| Ruby | declaraciones | `ruby`, si está instalado | 2 |
| Java, Kotlin, C#, Go, Dart, Swift, C, C++, Shell, PowerShell, SQL | declaraciones | no | 2 |
| HTML, CSS | relaciones entre archivos | no | 2 |
| COBOL, Perl, Visual Basic, Delphi, Elixir, Scala, Lua, R, Haskell, Groovy, ColdFusion | solo texto | no | 1 |
| Cualquier otro | solo texto | no | 0 |

En todos los niveles funcionan las tareas, el alcance, los permisos, el contexto por texto y las órdenes de prueba que
configures. En los niveles 0 a 2, un cambio solo está validado si el proyecto tiene pruebas, compilación o lint.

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
comprueba que detecta un defecto introducido a propósito. El código migrado está escrito de antemano en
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

Cualquier otra combinación se puede planificar, pero el plan dice que la ruta no está comprobada y solo cuenta la
verificación de tu proyecto. WordPress a Next.js y Laravel a NestJS están en ese caso.

## Escenarios de prueba

| Escenario | Evidencia | Estado |
|---|---|---|
| PHP sin Composer; PHP antiguo con includes y MySQL; HTML, CSS y JS sin Node; WordPress; Laravel con MySQL; React con PHP; Django con SQLite; Express en JavaScript; varios lenguajes; tecnología desconocida; sin manifiestos | `packages/autofoker/test/technology.test.ts` | Proyectos sintéticos: solo detección |
| Instalación sin archivos de npm | `packages/install/test/external.test.ts` | Automática |
| Proyecto sin Git, interrupción y reanudación, rollback de una migración incompleta | `packages/autofoker/test/migration.test.ts` | Automática |
| PHP a Laravel, jQuery a React, Express a FastAPI, MySQL a PostgreSQL con datos sintéticos, actualización de PHP, migración parcial, rutas y SEO, permisos y autenticación | `scripts/demo-migrations.mjs` | Aplicaciones sintéticas en marcha |
| Los cuatro anfitriones con un modelo que migra solo | — | **Pendiente**: exige sesiones reales |
