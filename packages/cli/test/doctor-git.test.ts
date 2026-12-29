import { expect, it } from 'vitest';
import { gitVersionStatus } from '../src/commands/doctor.js';

it.each([
  ['git version 2.32.0', 'ok'],
  ['git version 2.50.1 (Apple Git-155)', 'ok'],
  ['git version 2.51.0.windows.2', 'ok'],
  ['git version 3.0.0', 'ok'],
  ['git version 2.31.8', 'warn'],
  ['git version 1.8.3.1', 'warn'],
  ['something else', 'warn'],
])('doctor says when Git is too old: %s', (output, status) => {
  const found = gitVersionStatus(`${output}\n`);
  expect(found.status).toBe(status);
  expect(Boolean(found.hint)).toBe(status === 'warn');
});
