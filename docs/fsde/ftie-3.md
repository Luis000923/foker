# FTIE-3 · Cryptographic Authorization y Trusted Identity Engine

**Estado:** cerrado en `acb0afa`. FSDE-P0-02 sigue abierto:
FTIE-3 corrige R3, R3c, R4 y R7 en modo `enforced`, pero R1 y R5 quedan para FTIE-4.
Benchmark: [../benchmarks/ftie-3.md](../benchmarks/ftie-3.md). Reproducción:
[evidence/ftie-3-repro.md](evidence/ftie-3-repro.md). Decisión marco:
[ADR-048](../adr/ADR-048-ftie-integridad-transaccional.md).

## 1. Alcance

Hecho en FTIE-3:

- Identidades con tipo, credencial pública, operaciones, alcance, nivel, estado, vigencia y revocación.
- Desafío de autorización canónico (`foker.authz/1`) con separación de dominio.
- Verificación SSHSIG delegada en `ssh-keygen -Y verify`. Foker no contiene criptografía propia.
- Protección contra replay: nonce, caducidad, un solo uso, invalidación y consumo atómico.
- Authorization Registry encadenado y firmado, con bootstrap explícito y ancla.
- Trust v2: confianza de comandos firmada y ligada a repo, worktree, comandos, configuración y política.
- Aplicación en el dominio (`TaskStore`, `grantTrust`, `applyRegistryChange`), no solo en la CLI.
- Comandos `foker auth …` y nuevas opciones `--authorization`/`--signature` en las acciones humanas.

Fuera de alcance:

- Commit Integrity Gate completo (FTIE-4).
- Recaptura del candidato en la transición (R1, FTIE-4).
- Verificador externo L3: solo se define el contrato.
- Cambios de `foker.config.yaml`: la sección 16 los propone para aprobación humana.

## 2. Módulos

Todos en `packages/engine/src/authz/`:

| Módulo | Responsabilidad |
|---|---|
| `model.ts` | Niveles, tipos de identidad, operaciones, perfiles, requisitos y `AuthorizationError` |
| `sshsig.ts` | Proveedor SSHSIG: análisis de claves y firmas, `verifySignature`, `signFile`, capacidades |
| `challenge.ts` | Desafío: construcción, bytes canónicos, digest, análisis estricto, frescura, resumen humano |
| `registry.ts` | Identidades, cadena de entradas, reproducción, almacenamiento y anclas |
| `replay.ts` | Pendientes, marcadores de consumo, invalidación |
| `authority.ts` | Resolución del modo, emisión y verificación de autorizaciones, sujeto de tarea |
| `trust.ts` | Trust v2: desafío, concesión, verificación en lectura |
| `admin.ts` | Génesis y cambios del registro bajo bloqueo |

Contratos versionados: `packages/schemas/schemas/authz.schema.json` (desafío, identidad, registro,
marcador, entrada de trust) y los campos `assurance` y `authorization` del evento del ledger en
`task.schema.json`. La aprobación pública (`approvals[]`) no cambia: así el catálogo MCP sigue por
debajo de su presupuesto de 9000 tokens (medido: 8995).

## 3. Identidades

| Tipo | Humano | Operaciones permitidas |
|---|---|---|
| `developer` | sí | `task.reject`, `trust.grant`, `trust.revoke`, `registry.revoke` |
| `approver` | sí | `task.approve`, `task.reject`, `task.unblock` (incluye `item.resume`), `task.scope_expand` |
| `policy_admin` | sí | `policy.change`, `registry.*`, `security.level`, `trust.grant`, `trust.revoke` |
| `ci` | no | `trust.grant`, `task.reject`, `registry.revoke` |
| `agent` | no | ninguna |
| `external_verifier` | no | ninguna (contrato L3) |

Campos: `id`, `type`, `public_key`, `operations`, `scope.repos`, `assurance`, `key_options`, `status`,
`valid_from`, `valid_until` y `revocation`. Las operaciones humanas (`approve`, `unblock`,
`scope_expand`, cambios de registro, política y nivel) exigen un tipo humano. `validateIdentity` rechaza
un `agent` o un `ci` con operaciones humanas. Una misma clave puede figurar en varias identidades. El
desafío nombra la identidad que autoriza y la firma debe corresponder a su clave.

## 4. Niveles de garantía

| Nivel | Mecanismo | Qué garantiza | Qué no garantiza |
|---|---|---|---|
| L0 | Declarativo (`trust --yes --ci`, API legacy) | Registro de quién dice actuar | Nada sobre la persona ni el proceso |
| L1 | Confirmación en TTY | Evita aprobaciones accidentales | Un proceso con pseudo-terminal la satisface (R3c) |
| L2a | SSHSIG con clave software | La firma corresponde a una clave registrada para esa identidad, operación, repo, intento, árbol y evidencia | Si el agente puede leer la clave o usar el agente SSH, no prueba que haya una persona |
| L2b | SSHSIG con clave `sk-*` (FIDO2) | Además, presencia (UP) y, con `verify-required`, verificación (UV) del dispositivo | No prueba identidad civil. Las pruebas de este repo no ejercitan hardware real |
| L3 | Credencial aislada y verificador externo | Contrato: el verificador y la credencial no están al alcance del proceso local | No implementado: `validateIdentity` rechaza identidades L3 |

Foker no promete resistencia frente a un proceso que controle a la vez el registro, el verificador y
las credenciales. Con L2a, la frontera de autorización humana es tan fuerte como el aislamiento de la
clave privada. Una clave accesible al agente no es una frontera.

## 5. Perfiles

El registro fija el perfil. Los requisitos salen de `requirement(profile, op)`:

| Perfil | Nivel mínimo | FIDO2 | Aislamiento para `task.approve` |
|---|---|---|---|
| `legacy` (sin registro) | L1 | no | cualquiera |
| `standard` | L2; `task.reject` admite L1 | no | `snapshot` |
| `high` | L2 | UP y UV en operaciones humanas | `snapshot` |

- Bajar el perfil (`high` → `standard`) exige una firma de `policy_admin` que cumpla el perfil vigente.
  No hay degradación silenciosa.
- `legacy` no se puede fijar desde un registro (`profile_invalid`).

## 6. Desafío

Un desafío `foker.authz/1` (dominio `foker.authz.challenge/1`) enlaza estos campos:

- versión de protocolo, operación y perfil;
- `repo_id` (raíces del historial) y `worktree_id` (git dir y raíz de trabajo);
- sujeto;
- solicitante, identidad y tipo del autorizador;
- nonce (16 bytes aleatorios), emisión, caducidad (900 s por defecto, 3600 s como máximo, 60 s de
  tolerancia de reloj);
- parámetros exactos (`reason`, `scope`, cambio del registro).

Sujetos:

- `task`: `task_id`, `attempt`, `state` y `state_version` (hash del último evento del ledger).
  Incluye también:
  - el digest de la evidencia v2 estable, el hash del ledger, la revisión, el modo y la integridad;
  - el árbol candidato y el digest del manifiesto;
  - `base_commit`, los digests de política, configuración y comandos, y las rutas protegidas.
- `trust`: ruta real, `commands_hash`, digests de configuración y política, nombres de comandos.
- `registry`: cabeza y secuencia del registro.
- `policy`: interfaz reservada para FTIE-4.

Bytes firmados: `canonicalJson(desafío) + "\n"`. El análisis es estricto: un desafío no canónico, de otro
dominio o con campos extra se rechaza. Antes de firmar, `describeChallenge` muestra a la persona un
resumen legible.

## 7. SSHSIG

- Verificación: `ssh-keygen -Y verify` con un `allowed_signers` temporal de una línea, que incluye:
  - el principal;
  - `namespaces="foker-authz-v1"`;
  - `verify-required` si la identidad lo exige.
- El entorno es mínimo: sin `SSH_AUTH_SOCK` y con `LC_ALL=C`. La salida se compara con el prefijo exacto
  `Good "foker-authz-v1" signature for <principal>`.
- Algoritmos permitidos: `ssh-ed25519`, `sk-ssh-ed25519@openssh.com`, `ecdsa-sha2-nistp256` y
  `sk-ecdsa-sha2-nistp256@openssh.com`. RSA y DSA se rechazan (`algorithm_not_allowed`).
- Hashes permitidos: `sha512` y `sha256`. OpenSSH mínimo: 8.2. El sistema de pruebas usa 10.6p2.
- Las banderas UP y UV se leen de la firma `sk`.
- `signFile` (`foker auth sign`) exige un TTY. No usa el agente SSH salvo con `--use-agent`.
- Foker nunca pide, lee ni guarda claves privadas: solo pasa a `ssh-keygen` la ruta que indica la
  persona.

## 8. Replay y consumo

- `issueChallenge` registra el desafío como pendiente (`<git-common-dir>/foker/authz/pending/`).
- Consumir crea un marcador `consumed/<digest>.json` con `O_EXCL` y `fsync`, en estado `consuming`.
  - La transición se ejecuta bajo el bloqueo de la tarea.
  - Al terminar, el marcador pasa a `applied`, o a `aborted` si la transición falla.
- Un desafío consumido, abortado o invalidado no se acepta otra vez (`replay`). Uno que nunca se
  emitió tampoco (`challenge_not_issued`).
- El sujeto incluye `state_version`: tras cualquier transición el desafío deja de corresponder
  (`subject_mismatch`), aunque nadie lo haya consumido.
- Dos procesos que consumen la misma autorización: solo uno gana (prueba de carrera).
- Interrupción: si el proceso muere entre el marcador y la transición, el marcador queda en `consuming`
  y la autorización se pierde. Se falla cerrado: hace falta un desafío nuevo.
- `foker auth invalidate` invalida un pendiente.
- Dependencia de FTIE-5: la recuperación ordenada de marcadores `consuming` y la reconciliación con el
  ledger pertenecen al motor de recuperación. FTIE-3 solo garantiza que nunca se aplica dos veces.

## 9. Registro y bootstrap

- Ubicación: `<git-common-dir>/foker/authz/registry.json`, compartido por todos los worktrees.
- Cada entrada contiene un desafío firmado y su `prev`, el digest canónico de la entrada anterior. El
  desafío de un cambio nombra la cabeza vigente: un desafío preparado contra otra cabeza no aplica.
- Génesis: la firma una identidad `policy_admin` incluida en el propio génesis, de modo que es
  autofirmado. El ancla es el digest del génesis.
- Anclas:
  - `~/.config/foker/authz-anchors.json`: ancla de usuario, por `repo_id`, fijada al aplicar el
    génesis;
  - `authorization.anchor` en `foker.config.yaml`: raíz de confianza versionada, la que se recomienda.
- Modo:
  - `enforced` si existe un registro o cualquier ancla;
  - registro ausente con ancla: `registry_missing`;
  - registro sin ancla: `registry_unanchored`;
  - ancla distinta: `anchor_mismatch`.
- Antes de usar el registro, todo él se reproduce y verifica.
- No hay bloqueo de administración: siempre queda un `policy_admin` activo con `registry.add`. Se
  permite la autorrevocación.
- Bootstrap TOFU: el primer génesis se acepta porque la persona lo ejecuta en su terminal y fija el
  ancla. La protección contra un génesis sustituido es el ancla versionada.

## 10. Trust v2, worktrees, clones y configuración heredada

- `foker.trust/2` enlaza estos campos y se verifica al leerse:
  - ruta real, `repo_id`, `worktree_id`;
  - `commands_hash`, digests de configuración y política;
  - identidad, nivel y desafío firmado.
- En modo `enforced`, una entrada v1, por ejemplo escrita por API con `TrustStore.approve`, se ignora
  (`trust_unsigned`).
- La confianza deja de valer en estos casos:
  - cambia un comando, la configuración de validación o la política;
  - se revoca la identidad.
- Worktrees: el registro se comparte (common dir), pero la confianza es por worktree (`worktree_id` y
  ruta). Cada worktree necesita su propio `trust.grant`.
- Clones: comparten `repo_id`, porque se deriva de las raíces del historial. En la misma máquina, un
  clon de un repo anclado y sin registro falla cerrado (`registry_missing`): no vuelve en silencio a
  `legacy`. Para usarlo, la persona copia el registro o aplica un génesis nuevo.
  - Riesgo: el ancla de usuario de un repo pasa a sus forks locales.
  - Recomendación: usar el ancla versionada.
- Configuración heredada: el ancla versionada viaja con el repositorio. Un clon de otra persona exige
  ese mismo registro, o falla cerrado.

## 11. CI

- `--ci` y `CI=true` ya no sustituyen a una persona en approve, reject ni unblock. Se eliminó el
  camino de la CLI.
- Para CI existe el tipo `ci`, con sus propias claves y solo con operaciones no humanas:
  `trust.grant`, `task.reject` y `registry.revoke`.
- `trust --yes --ci` (con `CI=true`) se conserva solo en `legacy`. Se registra como `ci:<usuario>` con
  L0 y avisa por stderr.

## 12. FIDO2

- Opcional en `standard` y obligatorio (UP y UV) en `high`. No se exige comprar hardware: `standard`
  funciona con claves software (L2a).
- Las pruebas cubren las reglas: `high` rechaza una firma software (`fido2_required`) y bajar de `high`
  exige cumplir `high`.
- No hay una llave física en el entorno de pruebas. No se declara verificado el funcionamiento físico
  de `sk-*`.
- Procedimiento de verificación manual para quien tenga una llave:
  1. Generar una clave: `ssh-keygen -t ed25519-sk -O verify-required`.
  2. Registrarla con `key_options.verify_required: true`.
  3. Firmar con `foker auth sign`.
  4. Comprobar que `foker auth verify` informa `user_presence` y `user_verification`.

## 13. CLI

| Comando | Uso |
|---|---|
| `foker auth status` / `doctor` | Modo, perfil, anclas, identidades, pendientes; capacidades de OpenSSH |
| `foker auth identities` | Lista del registro |
| `foker auth challenge <op>` | Emite un desafío (tarea, trust, génesis o cambio del registro) y lo guarda en `.foker/authz/` |
| `foker auth sign <desafío> --key <ruta>` | Firma con `ssh-keygen -Y sign`; exige TTY |
| `foker auth verify` | Verifica sin consumir |
| `foker auth apply` | Aplica un génesis o un cambio del registro (el génesis exige TTY e imprime el ancla propuesta) |
| `foker auth invalidate <digest>` | Invalida un pendiente |
| `foker task approve\|reject\|unblock … --authorization F --signature F.sig` | Acción humana firmada |
| `foker trust --authorization F --signature F.sig` | Confianza firmada |

## 14. Aplicación en el dominio y MCP

- Las comprobaciones viven en el motor:
  - `TaskStore.approve`, `reject` y `unblock` exigen firma en modo `enforced`, sea cual sea el actor;
  - `isTrustedAuthorized` decide la confianza en submit, exec y MCP;
  - `applyRegistryChange` decide los cambios del registro.
- En modo `enforced`, la CLI, la API y el MCP pasan por el mismo punto.
- El MCP no expone herramientas de aprobación, confianza, autorización ni registro. Lo comprueba
  `packages/cli/test/auth.test.ts`.

## 15. Estado R1–R9 y pruebas

| Id | Estado tras FTIE-3 |
|---|---|
| R1 | Abierto. Mitigado: la aprobación queda ligada al árbol y la evidencia selladas, y falla si la configuración cambia. La recaptura en la transición es de FTIE-4 |
| R2 | Corregido en FTIE-2 |
| R3 | Corregido: `--ci` ya no aprueba, en ningún modo |
| R3c | Corregido en `enforced`. En `legacy`, el TTY sigue siendo L1 y se reproduce |
| R4 | Corregido en `enforced` (`signature_required`). En `legacy` se reproduce: el actor de la API no se puede verificar sin registro |
| R5 | Abierto (FTIE-4) |
| R6 | Corregido en FTIE-2 |
| R7 | Corregido en `enforced` (trust v2 verificado en lectura). En `legacy` se reproduce |
| R8 | Corregido en FTIE-2 |
| R9 | Corregido en FTIE-2 |

- La distinción importa: FTIE-3 entrega primitivas y un modo `enforced` que cierra R3c, R4 y R7.
  - Mientras este repositorio no tenga registro, sigue en `legacy` y esos defectos siguen abiertos aquí.
  - Activar el modo `enforced` es un paso humano (§16).
- Pruebas:
  - `packages/engine/test/authz.test.ts` (20 casos): firma válida e inválida, namespace, algoritmo,
    firmante no autorizado, identidad falsificada, y otros repo, intento, operación, árbol, evidencia o
    política;
  - también caducidad, replay, carrera, revocación, cambio de configuración, rebaja no autorizada, API
    directa, TTY simulado, trust sin autorización, interrupción y compatibilidad `legacy`;
  - `packages/cli/test/auth.test.ts` (5 casos): R3 en la CLI, L1 en `legacy`, `auth status`,
    `auth sign` sin TTY y auditoría MCP;
  - `scripts/ftie-repro.ts`: filas `/E` en modo `enforced`.

## 16. Propuesta de activación (requiere aprobación humana)

No se ha modificado `foker.config.yaml` ni se ha registrado ninguna confianza.

**Requisito pendiente (ADR-048, decisión 5):** el valor por defecto sigue siendo `in_place`, mientras
ADR-048 pide `snapshot` para las operaciones protegidas.

- FTIE-3 ya lo hace cumplir en el dominio: en `standard` y `high`, aprobar sin evidencia `snapshot`
  falla con `isolation_required`. No hay degradación silenciosa, y si el aislamiento no está disponible
  la aprobación se rechaza.
- `in_place` sigue permitido para validar y para las operaciones declaradas con menos garantías
  (`legacy`, `reject`).

Diff propuesto para `foker.config.yaml` (el ancla sale de `foker auth status` tras el génesis):

```diff
 validation:
+  isolation:
+    mode: snapshot
   profiles:
@@
+authorization:
+  anchor: sha256:<digest del génesis>
```

Procedimiento, en el terminal de la persona y con sus propias claves (el agente no participa):

1. `ssh-keygen -t ed25519 -f ~/.ssh/foker_admin` (o `-t ed25519-sk` con llave).
2. Redactar `identities.json` con una identidad `policy_admin` y otra `approver`.
3. `foker auth challenge registry.genesis --identities identities.json --identity <admin> --profile standard`.
4. `foker auth sign .foker/authz/<digest>.challenge.json --key ~/.ssh/foker_admin`.
5. `foker auth apply .foker/authz/<digest>.challenge.json --signature …sig` (imprime el ancla).
6. Editar `foker.config.yaml` con el diff anterior y commitearlo por el flujo habitual.
7. `foker auth challenge trust.grant --identity <admin>`, firmar y `foker trust --authorization … --signature …`.
8. Comprobar con `foker auth status` y `foker auth doctor`.

## 17. FSDE-P3-05 · Evaluación del detector (sin cambios en la policy)

- `scripts/eval-p3-05.ts` contrasta la regla `generic-password-assignment` actual con la clasificación
  contextual propuesta.
  - Corpus: 34 muestras, con positivos, asignaciones simuladas, fixtures, expresiones, nombres de
    variable, referencias de entorno y casos ambiguos.
  - Los valores aleatorios se generan al ejecutar. Resultado en
    [evidence/p3-05-eval.json](evidence/p3-05-eval.json).

| Regla | Recall (13 positivos) | Falsos positivos (18 negativos) | Ambiguos marcados |
|---|---|---|---|
| Actual | 0,923 | 7 (38,9 %) | 2 de 3 |
| Propuesta | 0,923 | 0 | 2 de 3 |

- Los falsos positivos actuales son de tres tipos:
  - llamadas, miembros, ternarios y `readFileSync(...)`, este último el caso de FTIE-1;
  - identificadores en código y tipos de parámetro;
  - `"$VAR"` de shell.
- El único falso negativo (`DB_PASSWORD=…` en `.env`) es anterior y afecta a las dos reglas: `\b` no
  separa `_PASSWORD`. Se propone corregirlo por separado.
- Regla propuesta, solo para `generic-password-assignment`, sin exclusiones globales y con el detector
  activo:
  1. Valor entre comillas: literal, salvo que empiece por `$`.
  2. Valor sin comillas con `(`, `)`, `.`, `?`, `[`, `]`, `+`, `=>` o `$`: expresión o referencia.
     Se descarta.
  3. Identificador sin comillas en un archivo de código: se descarta.
  4. El resto (`.env`, YAML, INI, shell): se trata como literal, como hoy.
- El cambio toca `packages/policy/src/secrets/index.ts`, una ruta protegida. Diff propuesto, sin
  aplicar:

```diff
-  ['generic-password-assignment', /\b(?:password|secret|token|api_key)["']?\s*[:=]\s*["']?([^\s"';,}]{12,})/gi, 1],
+  ['generic-password-assignment', /\b(?:password|secret|token|api_key)["']?\s*[:=]\s*(["']?)([^\s"';,}]{12,})/gi, 2],
@@ function matches(text: string): Match[] {
-      if (rule === 'generic-password-assignment' && entropy(value) < 3.5) continue;
+      if (rule === 'generic-password-assignment' && (entropy(value) < 3.5 || !literalValue(m[1] !== '', value, file))) continue;
```

  - Hace falta pasar `file` a `matches`.
  - `literalValue` implementa las cuatro reglas.
  - Se añaden fixtures del corpus a `packages/policy/test/`.
- Antes de integrar el cambio, hay que confirmar que la evaluación del corpus no empeora el recall.

## 18. FSDE-P2-08 · Propuesta (independiente, sin refactor del build)

- Reproducción: en un worktree limpio de `04c4f40` sin `dist/`, `tsc -p tsconfig.json` da 14 errores.
  Todos salen de 4 scripts con import estático de `../packages/*/dist/...`:
  - `fsde-probe.mjs`;
  - `bench-exec.ts`;
  - `bench-integration.ts`;
  - `exec-corpus.ts`.
- Los scripts que importan `dist` con una ruta dinámica, `join(repo, …)`, no participan.
- Propuesta mínima: en esos 4 scripts, cambiar el especificador estático por un `import()` de ruta
  calculada con un tipo local, igual que `bench-ftie2.ts`. El typecheck deja de depender de `dist/`
  ignorados.
  - No cambia `tsconfig.json` ni el build.
  - Alternativa descartada: declarar `build` como prerrequisito del perfil, porque encarece cada
    validación.
- En modo `snapshot` el problema no aparece, porque `prepare` reconstruye. Con la propuesta, tampoco
  en `in_place`.

## 19. Diseño de integración con FTIE-4

- R1 (recaptura): en la transición `AWAITING_APPROVAL → COMPLETED`, FTIE-4 recalculará el árbol del
  candidato y lo comparará con `subject.candidate.tree`. El desafío ya lleva el árbol y el manifiesto:
  no hace falta cambiar el contrato.
- R5 (commit): el Commit Integrity Gate pedirá una autorización consumida cuyo árbol coincida con
  `HEAD^{tree}`. El registro `authorization.ref` del evento del ledger es la entrada.
- `policy.change` y `security.level` ya tienen operación, tipo y sujeto (`policy`). FTIE-4 conectará los
  cambios de `foker.config.yaml` y de la policy protegida con esa verificación.
- Recuperación (FTIE-5): marcadores `consuming` sin evento en el ledger.

## 20. Límites conocidos

- L2a con una clave que el agente puede leer no prueba que haya una persona. Para que la frontera sea
  real, la clave debe estar fuera del alcance del agente: passphrase sin agente SSH, o `sk-*`.
- Un proceso que controle a la vez el registro, las anclas, el verificador (`ssh-keygen` en `PATH`) y
  las credenciales puede autorizarse. Foker no lo impide.
- El ancla de usuario y el registro son archivos del usuario. El ancla versionada mitiga el cambio
  silencioso, pero no un atacante con escritura en el repo y en `~/.config`.
- `legacy` mantiene R3c, R4 y R7 hasta que se active el modo `enforced`.
