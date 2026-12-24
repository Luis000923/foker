# Contexto en 0.1.6: por qué hay varias cifras y cuál es el estado actual

Medido el 2026-12-24 con `scripts/bench-selfdev.ts` y presupuesto de 8000 tokens. No sustituye a las mediciones
anteriores, que se conservan sin cambios.

Una tarea es un commit del historial: se pide contexto con su mensaje sobre el árbol anterior y se mira cuántos de los
archivos de código que cambió aparecen en el pack (*recall*). Los tokens son estimados (`bytes-lf/3.2@1`).

## Las cifras 0,903, 0,817 y 0,794 no se pueden comparar

Cada una usa **otras tareas**: el benchmark toma los últimos 40 commits de la revisión que se mide. Con las mismas tareas
las versiones quedan así:

| Tareas | 0.1.6-beta.1 | 0.1.6-beta.2 | Versión actual |
|---|---:|---:|---:|
| 18, de `fdc16b5` (la cifra de 0,903) | 0,903 · 4420 tokens | 0,903 · 4426 tokens | — |
| 28, de `503cd55` | 0,822 · 4095 | 0,798 · 4025 | — |
| **158, de `503cd55` con 250 commits** | 0,876 · 4030 | 0,871 · 4016 | **0,871 · 4024** |

- 0,903 sigue siendo cierta para sus 18 tareas. Las recientes son más difíciles: tocan archivos de seguridad, scripts y
  documentación con mensajes cortos.
- La diferencia entre beta.1 y beta.2 viene de dos tareas (`66106e8` y `f3833de`): las aplicaciones de prueba de
  `bench/migrations/` ocupaban el sitio de los archivos correctos. Ya no se indexan **en este repositorio**, por su propio
  `.gitignore`. El programa no tiene ninguna exclusión: un proyecto PHP con una carpeta `bench/migrations/` se indexa
  entero.
- Con 18 o 28 tareas, dos aciertos mueven la media varios puntos. Para comparar versiones usa la fila de 158.

```sh
node scripts/bench-selfdev.ts --bin RUTA/packages/cli/dist/bin.js --ref 503cd55 --commits 250 --json resultado.json
```

## Repositorios ajenos

El cambio de esta versión encuentra las pruebas de un archivo por su nombre (`InvoiceService` e
`InvoiceServiceTest`, `retry.go` y `retry_test.go`). Se diseñó con el conjunto de desarrollo; el de validación se midió
después y no se ajustó nada con él.

| Conjunto | Tareas | beta.2 | Actual | Diferencia (IC 95 %) | Suben / bajan | Tokens |
|---|---:|---:|---:|---|---:|---|
| Desarrollo | 639 | 0,761 | 0,771 | +0,010 (0,005 a 0,016) | 18 / 2 | 2429 → 2435 |
| **Validación** | 618 | 0,813 | **0,824** | +0,010 (0,002 a 0,019) | 26 / 10 | 3213 → 3062 |

### Desarrollo

| Repositorio | Revisión | Tareas | beta.2 | Actual | Tokens beta.2 | Tokens actual |
|---|---|---:|---:|---:|---:|---:|
| spring-projects/spring-petclinic | `3be767b4` | 76 | 0,543 | 0,546 | 3055 | 3061 |
| google/gson | `e44a74aa` | 57 | 0,826 | 0,835 | 1934 | 1777 |
| dotnet-architecture/eShopOnWeb | `4da82121` | 33 | 0,416 | 0,416 | 2538 | 2541 |
| serilog/serilog | `f951c20c` | 86 | 0,713 | 0,719 | 2086 | 2114 |
| gorilla/mux | `db9d1d00` | 65 | 0,899 | 0,918 | 2478 | 2514 |
| spf13/cobra | `7e347144` | 59 | 0,955 | 0,964 | 3948 | 4013 |
| gin-gonic/gin | `69f6a439` | 62 | 0,870 | 0,890 | 3309 | 3292 |
| WordPress/two-factor | `df3e9fda` | 66 | 0,951 | 0,951 | 1472 | 1482 |
| WooCommerce/action-scheduler | `67fb3c36` | 147 | 0,684 | 0,699 | 1704 | 1732 |

### Validación

| Repositorio | Revisión | Tareas | beta.2 | Actual | Tokens beta.2 | Tokens actual |
|---|---|---:|---:|---:|---:|---:|
| jhy/jsoup | `d90d5752` | 57 | 0,864 | 0,885 | 1430 | 1430 |
| App-vNext/Polly | `2f2627dd` | 13 | 0,395 | 0,410 | 2634 | 2669 |
| go-chi/chi | `7a71d409` | 94 | 0,877 | 0,927 | 3096 | 3102 |
| WordPress/performance | `85bf774b` | 52 | 0,833 | 0,833 | 2965 | 2986 |
| Seldaek/monolog | `b68d165f` | 74 | 0,878 | 0,874 | 2196 | 2215 |
| pallets/click | `433aba86` | 78 | 0,888 | 0,877 | 5128 | 4165 |
| sinatra/sinatra | `2e3f7913` | 70 | 0,755 | 0,794 | 3287 | 3324 |
| fluxbb/fluxbb | `5a2f95a3` | 84 | 0,653 | 0,653 | 3886 | 3888 |
| laravelio/laravel.io | `cb857dee` | 32 | 0,696 | 0,680 | 2610 | 2610 |
| pallets/flask | `49943b5a` | 53 | 0,875 | 0,865 | 3193 | 2715 |
| django/djangoproject.com | `e8ed6436` | 20 | 0,961 | 0,961 | 2636 | 2673 |

## Lectura

- El objetivo de 0,85 se cumple en este repositorio con 158 tareas y en 10 de los 20 ajenos, **no** en la media de los
  ajenos.
- Bajan un poco monolog, click, laravel.io y flask: una o pocas tareas en cada uno. El balance de la validación es
  positivo.
- eShopOnWeb, Polly y petclinic son los peores. Java y C# tienen pocas relaciones entre archivos. Enlazar cada tipo
  mencionado con su declaración empeoró Serilog (0,719 a 0,662), así que se descartó.
- Los archivos marcados `export-ignore` faltaban en los árboles que extraía el medidor; está corregido y las dos
  versiones se midieron con la corrección.
- El *recall* de archivos no mide si un modelo resuelve la tarea.
