import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'vitest';
import { validate } from '../src/index.js';

// Keep this file free of anything that loads Ajv: it asserts the hot path never does.
// (Vitest isolates test files, so the require cache below belongs to this file only.)
// Standalone validators legitimately load the tiny `ajv/dist/runtime/*` helpers; the Ajv core and fast-uri are what we avoid.
const loadedAjv = () =>
  Object.keys(createRequire(import.meta.url).cache).filter(
    (file) =>
      /[\\/]node_modules[\\/](ajv|fast-uri)[\\/]/.test(file) && !/[\\/]ajv[\\/]dist[\\/]runtime[\\/]/.test(file),
  );

test('validating foker-config uses the precompiled validator and never loads Ajv', () => {
  assert.deepEqual(loadedAjv(), []);
  const ok = validate('foker-config', { version: 1 });
  const bad = validate('foker-config', { version: 1, nope: true });
  assert.equal(ok.ok, true);
  assert.equal(bad.ok, false);
  assert.deepEqual(loadedAjv(), [], 'ajv must stay unloaded after validating a precompiled ref');
});
