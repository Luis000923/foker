# Configuración, confianza y checks

`loadConfig(root, {configPath?})` valida YAML con el esquema estricto. Sin el archivo predeterminado devuelve
`source: null`; los defaults del mapa siguen en el núcleo Rust. `map` y `context` aplican la
configuración antes de sus flags. Una ruta --config explícita ausente falla con FKR-CFG-001.
Context transmite context.core_files al núcleo; cero desactiva la selección core. Validation por defecto no contiene comandos.

Las protecciones de §11.3 se unen a las del proyecto. Solo overrides justificados eliminan
entradas; el resultado devuelve las relajaciones aplicadas para el futuro doctor (FKR-069).
La allowlist de entorno del proyecto reemplaza la predeterminada.

`foker trust` muestra argv antes de confirmar. `--yes` exige tanto `--ci` explícito como
`CI=true`. El almacén externo usa realpath y BLAKE3 de { validation, env_allowlist } efectivos, JSON canónico
del núcleo; cambiar checks, network, perfiles o la allowlist invalida la confianza. `TrustStore(baseDir)` permite
inyectar el directorio de configuración, sin introducir variables de política.
Desde ADR-056 la entrada guarda también `binding_digest` y `binding_sources` (localizador → digest) de los comandos
efectivos (`resolveCommandBinding`, `@foker/engine`); `TrustStore.put`/`revoke` se serializan con `trust.json.lock`.
Sin binding, o con un binding distinto, la comprobación devuelve `binding_missing` / `binding_changed`
(ver [seguridad](security.md#confianza-y-aprobación)).

`runCheck` ejecuta argv sin shell, filtra entorno, limita salida a 1 MiB y devuelve sus últimas
50 líneas redactadas. Timeout y aborto matan el grupo POSIX o usan taskkill en Windows.
Una señal ya abortada omite el lanzamiento incluso después de resolver las rutas.
En Windows los scripts .cmd/.bat usan ComSpec con argumentos restringidos según
[ADR-022](adr/ADR-022-checks-windows-cmd.md); valores inseguros fallan con FKR-VAL-004.
El resultado no ejecutado añade `notExecuted` y `code` al CheckResult; esos metadatos deben
separarse antes de validar/serializar el fragmento estricto common checkResult.
La redacción actual solo cubre valores de variables no permitidas; FKR-044 ampliará el escáner.
El ejecutor no es un sandbox de archivos o red. La comprobación de confianza corresponde
al orquestador de validación (FKR-048); MCP no puede concederla.

## Validaciones que el proyecto no tiene

Una skill puede pedir comprobaciones que el proyecto no tiene. `foker validate --discover` las lista sin ejecutar nada:

| Estado | Significado |
| --- | --- |
| `PASSED` / `FAILED` | se ejecutó |
| `NOT_APPLICABLE` | no tiene sentido aquí, como `typecheck` sin lenguajes tipados |
| `NOT_CONFIGURED` | ningún manifiesto declara una orden |
| `REQUIRES_APPROVAL` | un manifiesto la declara y nadie la ha aprobado; se muestra la línea para `foker.config.yaml` |
| `TOOLCHAIN_MISSING` | falta el programa |
| `NOT_EXECUTED` | está configurada y nadie la ha ejecutado para esta respuesta |

Al enviar la tarea, una comprobación ausente no cuenta como aprobada: la tarea queda en `AWAITING_APPROVAL` con su trabajo
y su evidencia, y la cierra una persona. Si el proyecto acepta otra prueba, una persona lo escribe una vez y renueva la
confianza:

```yaml
validation:
  alternatives:
    lint: [syntax, security]
```

Todas las alternativas deben pasar, y la evidencia sigue diciendo que `lint` no se ejecutó. `foker.config.yaml` es una ruta
protegida: un agente no puede aceptar alternativas ni órdenes por su cuenta.

## Estado de confianza presentado

Todas las superficies (gates, `foker exec`, `foker doctor`, estado del instalador, continuidad de Autofoker y MCP
`foker_status`) usan una sola clasificación, `trustStatus` en `@foker/engine`, sobre el motivo real de `trustState`:

| Estado | Motivos reales | ¿Positivo? |
| --- | --- | --- |
| `trusted` | confianza vigente | sí |
| `not_applicable` | no hay comandos `run` que confiar; el envío de una tarea exige igualmente `foker trust` una vez | sí |
| `missing` | `untrusted` (sin registro; también tras `foker trust --revoke` en legacy, que borra el registro) | no |
| `revoked` | `identity_revoked` (enforced) | no |
| `binding_changed` / `binding_missing` / `binding_unverifiable` | igual nombre | no |
| `invalid_signature` | `signature_invalid`, `signer_mismatch`, `key_invalid`, `trust_unsigned`, `algorithm_not_allowed`, `namespace_mismatch` | no |
| `commands_changed` | `commands_changed`, `config_changed` | no |
| `invalid` | cualquier otro (`trust_foreign`, `identity_unknown`, `registry_*`, `trust_invalid`, error al evaluar) | no |

No existe una marca de «revocado» en legacy: la revocación borra el registro y se lee como `missing`.
