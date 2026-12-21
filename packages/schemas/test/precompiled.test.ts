import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, test } from 'vitest';
import { parse } from 'yaml';
import { PRECOMPILED_REFS, precompiledSlug } from '../src/generated/precompiled.js';
import { ajv, getSchema, type JsonSchema, type SchemaName, schemaId, validator } from '../src/index.js';

type Json = unknown;
const nodeRequire = createRequire(import.meta.url);
const examplesDir = new URL('../examples/', import.meta.url);

/** Same resolution as the runtime path in validate.ts, bypassing the precompiled modules. */
function runtimeValidator(ref: string) {
  const [name, fragment] = ref.split('#') as [SchemaName, string | undefined];
  const id = schemaId(name) + (fragment === undefined ? '' : `#${fragment}`);
  return ajv().getSchema(id) ?? ajv().compile({ $ref: id });
}

function precompiledValidator(ref: string) {
  return nodeRequire(`../src/generated/validators/${precompiledSlug(ref)}.cjs`) as ReturnType<typeof validator>;
}

// Deterministic PRNG so failures reproduce.
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const clone = <T>(value: T): T => structuredClone(value);

/** Seed documents from the repository examples. */
function exampleDocs(): Json[] {
  const docs: Json[] = [];
  for (const file of readdirSync(examplesDir)) {
    const text = readFileSync(new URL(file, examplesDir), 'utf8');
    if (file.endsWith('.json')) docs.push(JSON.parse(text));
    else if (file.endsWith('.yaml')) docs.push(parse(text));
    else if (file.endsWith('.md')) {
      const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
      if (front) docs.push(parse(front));
    }
  }
  return docs;
}

/** Minimal instance generator driven by the schema; output may be valid or not, both are useful. */
function sample(root: JsonSchema, node: unknown, depth = 0): Json {
  if (depth > 6 || node === null || typeof node !== 'object') return null;
  const schema = node as JsonSchema;
  const ref = schema['$ref'];
  if (typeof ref === 'string') {
    const [base, pointer] = ref.split('#');
    let target: unknown = root;
    if (base) {
      const name = /\/schemas\/([a-z0-9-]+)\/v1\.json$/.exec(base)?.[1] as SchemaName | undefined;
      target = name ? getSchema(name) : root;
    }
    root = (base ? (target as JsonSchema) : root) ?? root;
    for (const part of (pointer ?? '').split('/').filter(Boolean)) target = (target as Record<string, unknown>)?.[part];
    return sample(root, target, depth + 1);
  }
  if ('const' in schema) return schema['const'];
  if (Array.isArray(schema['enum'])) return schema['enum'][0];
  const parts = (schema['allOf'] ?? schema['oneOf'] ?? schema['anyOf']) as unknown[] | undefined;
  if (parts?.length) {
    const merged = parts.map((p) => sample(root, p, depth + 1));
    return merged.every((m) => m && typeof m === 'object' && !Array.isArray(m))
      ? Object.assign({}, ...merged)
      : merged[0];
  }
  const type = Array.isArray(schema['type']) ? schema['type'][0] : schema['type'];
  switch (type) {
    case 'object': {
      const out: Record<string, Json> = {};
      const props = (schema['properties'] ?? {}) as Record<string, unknown>;
      for (const [key, sub] of Object.entries(props)) out[key] = sample(root, sub, depth + 1);
      for (const key of (schema['required'] as string[] | undefined) ?? []) out[key] ??= 'x';
      return out;
    }
    case 'array':
      return [sample(root, schema['items'], depth + 1)];
    case 'integer':
      return Math.max(1, Number(schema['minimum'] ?? 1));
    case 'number':
      return Math.max(1, Number(schema['minimum'] ?? 1));
    case 'boolean':
      return true;
    case 'null':
      return null;
    default: {
      const format = schema['format'];
      if (format === 'date-time') return '2026-01-01T00:00:00Z';
      if (format === 'date') return '2026-01-01';
      if (format === 'uri') return 'https://example.com/x';
      if (format === 'email') return 'a@example.com';
      return 'x'.repeat(Number(schema['minLength'] ?? 1));
    }
  }
}

const BAD_VALUES: Json[] = [
  null,
  true,
  0,
  -1,
  1.5,
  1e21,
  '',
  'not-a-date',
  'not a uri',
  '2026-13-45',
  '2026-01-01T00:00:00Z',
  'x'.repeat(5000),
  '\u{1F600}'.repeat(40),
  [],
  [1, 1],
  {},
  { __proto__: 1, constructor: 2 },
];

/** Random structural mutation at a random path. */
function mutate(doc: Json, random: () => number): Json {
  const copy = clone(doc);
  const paths: Array<Array<string | number>> = [[]];
  const walk = (node: unknown, path: Array<string | number>): void => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      const child = [...path, Array.isArray(node) ? Number(k) : k];
      paths.push(child);
      walk(v, child);
    }
  };
  walk(copy, []);
  const path = paths[Math.floor(random() * paths.length)] ?? [];
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)] as T;
  if (path.length === 0) return pick(BAD_VALUES);
  const parent = path
    .slice(0, -1)
    .reduce<Record<string | number, Json>>(
      (n, k) => n[k] as Record<string | number, Json>,
      copy as Record<string, Json>,
    );
  const key = path[path.length - 1] as string | number;
  switch (Math.floor(random() * 4)) {
    case 0:
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
      break;
    case 1:
      parent[key] = pick(BAD_VALUES);
      break;
    case 2:
      if (parent && typeof parent === 'object' && !Array.isArray(parent))
        parent[`extra_${Math.floor(random() * 99)}`] = 1;
      break;
    default: {
      const value = parent[key];
      parent[key] =
        typeof value === 'string' ? `${value}!` : Array.isArray(value) ? [...value, ...value] : pick(BAD_VALUES);
    }
  }
  return copy;
}

const examples = exampleDocs();

describe('precompiled validators match the runtime Ajv path', () => {
  test('every declared ref has a module and a stale-free manifest', () => {
    const files = readdirSync(new URL('../src/generated/validators/', import.meta.url)).sort();
    assert.deepEqual(files, [...PRECOMPILED_REFS].map((r) => `${precompiledSlug(r)}.cjs`).sort());
  });

  for (const ref of PRECOMPILED_REFS) {
    test(ref, () => {
      const [name, fragment] = ref.split('#') as [SchemaName, string | undefined];
      const rootSchema = getSchema(name);
      const generated = sample(rootSchema, fragment ? { $ref: `#${fragment}` } : rootSchema);
      const seeds: Json[] = [generated, ...examples, null, [], {}, 'x', 1];
      const random = rng(0xf0ce2 + ref.length);
      const corpus: Json[] = [...seeds];
      for (const seed of seeds) for (let i = 0; i < 40; i++) corpus.push(mutate(seed, random));
      for (const seed of seeds.slice(0, 2))
        for (let i = 0; i < 40; i++) corpus.push(mutate(mutate(seed, random), random));

      const runtime = runtimeValidator(ref);
      const fast = precompiledValidator(ref);
      const exported = validator(ref as never);
      assert.equal(exported, fast, 'validator() must hand out the precompiled function for a precompiled ref');
      let valid = 0;
      let invalid = 0;
      for (const doc of corpus) {
        const a = runtime(clone(doc));
        const runtimeErrors = clone(runtime.errors ?? null);
        const b = fast(clone(doc));
        const fastErrors = clone(fast.errors ?? null);
        assert.equal(b, a, `${ref}: result differs for ${JSON.stringify(doc)?.slice(0, 300)}`);
        assert.deepEqual(fastErrors, runtimeErrors, `${ref}: errors differ for ${JSON.stringify(doc)?.slice(0, 300)}`);
        if (a) valid++;
        else invalid++;
      }
      assert.ok(invalid > 20, `${ref}: corpus needs invalid documents (got ${invalid})`);
      // Not every ref has a valid seed (sampling is best effort), but the main documents must.
      if (['foker-config', 'task', 'task#/$defs/event', 'task#/$defs/evidence', 'context-pack'].includes(ref))
        assert.ok(valid > 0, `${ref}: corpus needs valid documents`);
    });
  }
});

describe('precompiled validator coverage', () => {
  // A ref validated by production code but missing from PRECOMPILED_REFS silently falls back to building Ajv at
  // runtime (~70 ms per process). Scan every package's src for literal refs and require a precompiled module.
  test('every literal ref passed to validate()/validator() in packages/*/src is precompiled', () => {
    const packagesDir = new URL('../../', import.meta.url);
    const used = new Set<string>();
    const walk = (dir: URL) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name !== 'generated' && entry.name !== 'node_modules') walk(new URL(`${entry.name}/`, dir));
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
          const text = readFileSync(new URL(entry.name, dir), 'utf8');
          // Any quoting (', ", `), optional generic argument; a template with ${} cannot be resolved statically.
          for (const m of text.matchAll(
            /\bvalidat(?:e|or)\s*(?:<[^()]*?>)?\s*\(\s*(['"`])([a-z0-9-]+(?:#[^'"`$]*)?)\1/g,
          ))
            used.add(m[2] as string);
        }
      }
    };
    for (const pkg of readdirSync(packagesDir, { withFileTypes: true }))
      if (pkg.isDirectory()) {
        const src = new URL(`${pkg.name}/src/`, packagesDir);
        try {
          walk(src);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    assert.ok(used.has('foker-config'), 'the scan must find the foker-config ref');
    const missing = [...used].filter((ref) => !PRECOMPILED_REFS.has(ref)).sort();
    assert.deepEqual(missing, [], `add these refs to PRECOMPILED_REFS in scripts/gen-validators.mjs: ${missing}`);
  });
});

describe('precompiled validator public shape', () => {
  test('validator(ref).schema equals the runtime Ajv function schema for every precompiled ref', () => {
    for (const ref of PRECOMPILED_REFS) {
      const fast = validator(ref as Parameters<typeof validator>[0]);
      assert.deepEqual(fast.schema, runtimeValidator(ref).schema, ref);
    }
  });
});
