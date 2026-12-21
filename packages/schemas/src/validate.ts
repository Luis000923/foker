import { createRequire } from 'node:module';
import type { Ajv2020, ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';
import { PRECOMPILED_REFS, precompiledSlug } from './generated/precompiled.js';
import { getSchema, SCHEMA_NAMES, type SchemaName, schemaId } from './registry.js';

/** Error de validación legible: ruta JSON + mensaje. */
export interface ValidationIssue {
  /** JSON Pointer del valor inválido (`""` = raíz). */
  path: string;
  message: string;
  /** Palabra clave de JSON Schema que falló. */
  keyword: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ValidationIssue[] };

// Ajv (~17 ms to import, ~60 ms to register all schemas) is loaded lazily and synchronously, only when a runtime
// validator is requested. Precompiled standalone validators (see scripts/gen-validators.mjs) never touch it.
const nodeRequire = createRequire(import.meta.url);

let ajvInstance: Ajv2020 | undefined;

/** Instancia Ajv con todos los esquemas de Foker registrados. */
export function ajv(): Ajv2020 {
  if (!ajvInstance) {
    const { Ajv2020: Ajv } = nodeRequire('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
    // CommonJS plugin: `module.exports` is the function and also `.default`.
    const formats = nodeRequire('ajv-formats') as { default: (ajv: Ajv2020) => Ajv2020 };
    const addFormats = formats.default;
    const instance = new Ajv({
      strict: true,
      // required en if/then y anyOf, y prefixItems + items, son 2020-12 válidos y se usan a propósito.
      strictRequired: false,
      strictTuples: false,
      allErrors: true,
      allowUnionTypes: true,
    });
    addFormats(instance);
    // Anotaciones propias de mcp-tools.json; no validan nada.
    instance.addKeyword({ keyword: 'foker_mcp_api' });
    instance.addKeyword({ keyword: 'tools' });
    instance.addKeyword({ keyword: 'executionTools' });
    for (const name of SCHEMA_NAMES) instance.addSchema(getSchema(name));
    ajvInstance = instance;
  }
  return ajvInstance;
}

function toIssues(errors: ErrorObject[] | null | undefined): ValidationIssue[] {
  return (errors ?? []).map((e) => ({
    path: e.instancePath,
    message: e.message ?? 'inválido',
    keyword: e.keyword,
  }));
}

const validators = new Map<string, ValidateFunction>();

/** Resolves a JSON Pointer fragment (`/$defs/x`) inside a schema; the whole schema when there is none. */
function pointer(schema: unknown, fragment: string | undefined): unknown {
  if (!fragment) return schema;
  return fragment
    .split('/')
    .slice(1)
    .reduce<unknown>(
      (node, token) => (node as Record<string, unknown>)[token.replaceAll('~1', '/').replaceAll('~0', '~')],
      schema,
    );
}

/** Standalone validator generated at build time (identical semantics to the runtime path), if the ref has one. */
function precompiled(ref: string, name: SchemaName, fragment: string | undefined): ValidateFunction | undefined {
  if (!PRECOMPILED_REFS.has(ref)) return undefined;
  const fn = nodeRequire(`./generated/validators/${precompiledSlug(ref)}.cjs`) as ValidateFunction;
  // Keep the public shape of Ajv-compiled functions: `.schema` is the registered schema, or the subschema the
  // fragment points to, as the runtime path returns. Ajv's internal `schemaEnv` is not provided.
  if (!('schema' in fn))
    Object.defineProperty(fn, 'schema', { value: pointer(getSchema(name), fragment), enumerable: true });
  return fn;
}

/**
 * Validador compilado para un esquema o un fragmento suyo.
 * @param ref nombre del esquema, opcionalmente con fragmento JSON Pointer (`task#/$defs/event`).
 */
export function validator(ref: SchemaName | `${SchemaName}#${string}`): ValidateFunction {
  let fn = validators.get(ref);
  if (!fn) {
    const [name, fragment] = ref.split('#') as [SchemaName, string | undefined];
    const id = schemaId(name) + (fragment === undefined ? '' : `#${fragment}`);
    fn = precompiled(ref, name, fragment) ?? ajv().getSchema(id) ?? ajv().compile({ $ref: id });
    validators.set(ref, fn);
  }
  return fn;
}

/** Valida `data` contra un esquema de Foker. */
export function validate<T = unknown>(ref: SchemaName | `${SchemaName}#${string}`, data: unknown): ValidationResult<T> {
  const fn = validator(ref);
  return fn(data) ? { ok: true, value: data as T } : { ok: false, issues: toIssues(fn.errors) };
}

/** Formatea incidencias en una línea por error, para mensajes `FKR-CFG-001`/`FKR-INP-001`. */
export function formatIssues(issues: ValidationIssue[]): string {
  return issues.map((i) => `${i.path || '/'}: ${i.message}`).join('\n');
}
