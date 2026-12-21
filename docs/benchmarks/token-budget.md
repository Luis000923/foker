# Token Budget benchmark (SIMULADO)

> **SIMULADO. NO ES UNA MEDICIÓN DE PROVEEDOR.** No se llamó a ningún modelo ni se pagó nada. Los costes son ESTIMACIONES con precios ilustrativos, no facturación. La latencia es solo sobrecarga local de la simulación, no latencia de modelo.

Semilla 26, 120 tareas sobre 114 archivos reales del repositorio; estimador `bytes-lf/3.2@1`. Comando: `node scripts/bench-token-budget.ts --tasks 120 --seed 26`.

Las cinco configuraciones reproducen las MISMAS trazas (lecturas, ediciones, reintentos, agentes, salidas y archivos gold) frente al MISMO límite de proyecto.

- **A off**: sin ledger y sin reutilización de contexto; una reanudación reconstruye todo el historial.
- **B observe**: `BudgetLedger` real registra uso y reservas; nunca interviene ni reutiliza contexto.
- **C advisory**: B más `planAdaptive` real en modo advisory; se cuentan avisos y no cambia el comportamiento.
- **D adaptive**: decisiones reales de `planAdaptive` aplicadas (reutilización con `ContextLedger` real, descarte de referencias, tope de resultados de herramienta, escalado de reservas, reclamos solo esenciales, checkpoints). Testing y review nunca se reducen.
- **E strict**: `BudgetLedger` real en modo strict; una reserva por encima del límite se rechaza y la tarea no se ejecuta.

## Parámetros

- Consumo total de A (entrada + salida): 19.328.928 tokens.
- Límite de proyecto principal: **40% del consumo de A = 7.731.571 tokens**, calculado una sola vez a partir de A. Elegido para que el presupuesto ligue de verdad y se crucen los umbrales 60/80/90/100 %. Sensibilidad con 75% = 14.496.696 tokens (más abajo).
- Precios ilustrativos ESTIMADOS: entrada USD 3/Mtok, salida USD 15/Mtok (no proceden de `models.yaml` ni de ningún proveedor).
- Estimador de reserva por tarea (idéntico en todas): esperado = 1,5 × tokens de archivos distintos leídos + salida + handoff si reanuda; conservador = coste ingenuo de A.

## Comparación A–E (límite 40% de A)

| Métrica | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Tareas ejecutadas (de 120) | 120 | 120 | 120 | 98 | 51 |
| Tareas bloqueadas (strict) / aplazadas (adaptive) | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 22 | 69 / 0 |
| Tokens de contexto/entrada | 18.992.928 | 18.992.928 | 18.992.928 | 7.234.465 | 7.636.868 |
| Tokens de salida | 336.000 | 336.000 | 336.000 | 264.600 | 141.500 |
| Lecturas redundantes (tokens) | 7.491.703 | 7.491.703 | 7.491.703 | 24.840 | 2.842.812 |
| Contexto innecesario (reenvíos, reconstrucciones) | 9.574.915 | 9.574.915 | 9.574.915 | 24.840 | 3.639.798 |
| Coste ESTIMADO (USD) | USD 62.02 | USD 62.02 | USD 62.02 | USD 25.67 | USD 25.03 |
| Latencia local total (ms, no es latencia de modelo) | 52 | 38.668 | 26.873 | 12.128 | 7.776 |
| Latencia local por tarea ejecutada (ms) | 0.43 | 322.23 | 223.94 | 123.75 | 152.48 |
| Memoria RSS tras la configuración (MB) | 112 | 162 | 142 | 145 | 151 |
| Salida de comandos recortada por el tope (tokens) | 0 | 0 | 0 | 305.919 | 0 |
| Reintentos | 117 | 117 | 117 | 101 | 42 |
| Calidad funcional (tareas buenas / 120) | 120 (100%) | 120 (100%) | 120 (100%) | 98 (81.7%) | 51 (42.5%) |
| Cobertura de contenido gold completo | 100% | 100% | 100% | 100% | 100% |
| Validaciones obligatorias ejecutadas | 24/24 | 24/24 | 24/24 | 24/24 | 10/24 |
| Entrada por tarea buena (tokens) | 158.274 | 158.274 | 158.274 | 73.821 | 149.743 |
| Intervenciones humanas (tareas que necesitan una persona) | n/a | n/a | n/a | 22 | 69 |
| Reservas pendientes al final | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Sobreconsumo sobre reservas (tokens; tareas) | n/a | 14.596.153; 120 | 14.596.153; 120 | 4.057.180; 93 | 5.830.569; 51 |
| Sobreconsumo sobre el límite (tokens) | 11.597.357 | 11.597.357 | 11.597.357 | 0 | 46.797 |
| Avisos advisory/adaptive (conteo) | n/a | n/a | 1964 | 625 | n/a |
| Aplazamientos que advisory habría hecho | n/a | n/a | 72 | n/a | n/a |
| Checkpoints solicitados | n/a | n/a | 627 | 78 | n/a |
| Utilización máxima (usado + reservado) / límite | 250% | 246.9% | 249.7% | 97% | 100.6% |
| Umbrales cruzados (%) | 60/80/90/100 | 60/80/90/100 | 60/80/90/100 | 60/80/90 | 60/80/90/100 |

Niveles adaptativos por paso (C advisory y D adaptive):

- C advisory: normal 304, optimize 69, reduce 35, essential 20, paused 607.
- D adaptive: normal 488, optimize 177, reduce 102, essential 78, paused 0.

## Calidad medida

Definición: una tarea es **buena** si se ejecutó, si en cada lectura de un archivo gold el contenido VIGENTE quedó disponible completo para el agente (entregado completo, o referenciado tras una entrega completa sin cambios en la misma sesión; tras una edición debe entregarse completo otra vez) y si ejecutó su validación obligatoria (testing/review). El tope de `planAdaptive` solo recorta salida de comandos y logs (`applies_to: command_output`); el contenido de archivos del alcance de la tarea nunca se trunca. Una tarea no ejecutada no es buena.

- B observe: sin ahorro de contexto frente a A (calidad 100%).
- C advisory: sin ahorro de contexto frente a A (calidad 100%).
- D adaptive: AHORRO NO VÁLIDO COMO MEJORA. Ahorra 11.758.463 tokens de entrada (61.9%) pero la calidad baja de 100% a 81.7% (98/120 tareas buenas; 98/120 ejecutadas; cobertura de contenido gold 100%).
- E strict: AHORRO NO VÁLIDO COMO MEJORA. Ahorra 11.356.060 tokens de entrada (59.8%) pero la calidad baja de 100% a 42.5% (51/120 tareas buenas; 51/120 ejecutadas; cobertura de contenido gold 100%).

Descartes de referencias, topes y reservas reducidas son hipótesis de `planAdaptive` (constantes sin ajustar con evidencia). Una referencia descartada se modela como si no quitara contenido de la sesión.

## Historial del hallazgo: D (antes de la corrección del tope)

Una versión anterior de `planAdaptive` aplicaba `max_tool_result_tokens` también al contenido de archivos del alcance de la tarea. Con el mismo límite del 40 %, trazas de solo archivos (sin salida de comandos) y 114 archivos de corpus, D dio: 111/120 tareas ejecutadas, 9 aplazadas, 5.503.846 tokens de entrada, coste ESTIMADO USD 21,10, cobertura gold completa 83,6 %, **calidad 86/120 = 71,7 %** (24/24 validaciones). El ahorro de contexto del 63,9 % costaba 28,3 puntos de calidad y se marcó como AHORRO NO VÁLIDO. Con el 75 % la calidad era 100 %. Corrección: el tope pasa a aplicarse solo a salida de comandos y logs; esta tabla ya refleja esa corrección. Las cifras anteriores no son comparables 1:1 con las actuales porque ahora todas las configuraciones reciben además una salida de comandos simulada por paso.

## Sensibilidad (límite 75% de A = 14.496.696 tokens)

| Métrica | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Tareas ejecutadas | 120 | 120 | 120 | 120 | 93 |
| Bloqueadas / aplazadas | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 27 / 0 |
| Tokens de entrada | 18.992.928 | 18.992.928 | 18.992.928 | 9.539.311 | 14.290.120 |
| Coste ESTIMADO (USD) | USD 62.02 | USD 62.02 | USD 62.02 | USD 33.66 | USD 46.74 |
| Calidad (tareas buenas) | 120 (100%) | 120 (100%) | 120 (100%) | 120 (100%) | 93 (77.5%) |
| Intervenciones humanas | n/a | n/a | n/a | 0 | 27 |
| Sobreconsumo sobre el límite (tokens) | 4.832.232 | 4.832.232 | 4.832.232 | 0 | 51.724 |
| Umbrales cruzados (%) | 60/80/90/100 | 60/80/90/100 | 60/80/90/100 | 60 | 60/80/90/100 |

- B observe: sin ahorro de contexto frente a A (calidad 100%).
- C advisory: sin ahorro de contexto frente a A (calidad 100%).
- D adaptive: ahorra 9.453.617 tokens de entrada (49.8%) con calidad igual a A (100%). Válido solo dentro de esta simulación.
- E strict: AHORRO NO VÁLIDO COMO MEJORA. Ahorra 4.702.808 tokens de entrada (24.8%) pero la calidad baja de 100% a 77.5% (93/120 tareas buenas; 93/120 ejecutadas; cobertura de contenido gold 100%).

## Contabilidad

- B observe: 120 eventos reproducidos dos veces, 120 duplicados detectados, 0 contados de más, uso confirmado perdido 0, secreto sintético expuesto: false.
- C advisory: 120 eventos reproducidos dos veces, 120 duplicados detectados, 0 contados de más, uso confirmado perdido 0, secreto sintético expuesto: false.
- D adaptive: 98 eventos reproducidos dos veces, 98 duplicados detectados, 0 contados de más, uso confirmado perdido 0, secreto sintético expuesto: false.
- E strict: 51 eventos reproducidos dos veces, 51 duplicados detectados, 0 contados de más, uso confirmado perdido 0, secreto sintético expuesto: false.
- Detector de desperdicio (`detectWaste`) sobre la actividad de lectura de D: 676 hallazgos; incluye lecturas servidas por referencia, por lo que no mide tokens transferidos.

## Por escenario (límite principal)

| Escenario | Entrada A | Entrada B | Entrada C | Entrada D | Entrada E | Buenas A | Buenas D | Buenas E | Tareas |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| recognition | 2.632.822 | 2.632.822 | 2.632.822 | 630.244 | 931.099 | 12 | 9 | 5 | 12 |
| feature | 1.786.765 | 1.786.765 | 1.786.765 | 617.166 | 697.978 | 12 | 9 | 5 | 12 |
| bugfix | 823.484 | 823.484 | 823.484 | 398.135 | 393.055 | 12 | 12 | 6 | 12 |
| refactor | 1.754.804 | 1.754.804 | 1.754.804 | 713.108 | 529.871 | 12 | 9 | 5 | 12 |
| review | 1.188.197 | 1.188.197 | 1.188.197 | 848.336 | 668.961 | 12 | 12 | 5 | 12 |
| testing | 1.925.672 | 1.925.672 | 1.925.672 | 931.787 | 842.019 | 12 | 12 | 5 | 12 |
| docs | 678.491 | 678.491 | 678.491 | 337.527 | 233.871 | 12 | 9 | 5 | 12 |
| resume | 3.066.242 | 3.066.242 | 3.066.242 | 785.977 | 976.713 | 12 | 9 | 5 | 12 |
| provider-switch | 2.956.242 | 2.956.242 | 2.956.242 | 927.872 | 1.387.286 | 12 | 9 | 5 | 12 |
| multi-agent | 2.180.209 | 2.180.209 | 2.180.209 | 1.044.313 | 976.015 | 12 | 8 | 5 | 12 |

## Simulado frente a real

- Nada de esto es una medición de proveedor: ninguna cifra procede de uso facturado ni de latencia de modelo.
- El coste es ESTIMADO con precios ilustrativos declarados; no es facturación y no debe compararse con una factura.
- La latencia es sobrecarga local de la simulación (ledger en disco incluido), no tiempo de modelo ni de red.
- La memoria es el RSS del proceso del benchmark; las configuraciones se ejecutan en el mismo proceso, así que el valor es orientativo y solo crece.
- La calidad es una definición operativa (contenido gold completo + validación ejecutada), no la corrección real de código producido por un modelo.
- Las trazas (lecturas, ediciones, reintentos) son sintéticas sobre archivos reales; un agente real puede leer por rangos o pedir de nuevo un resultado truncado.
- Las constantes de `planAdaptive` son hipótesis; un benchmark real con proveedores queda pendiente y requiere autorización.
- Una tarea no ejecutada por strict o aplazada por adaptive no cuenta como ahorro: baja la calidad medida.
