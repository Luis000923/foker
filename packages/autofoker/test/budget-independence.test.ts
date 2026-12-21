/**
 * Token Budget never decides permissions (issue #26): the budget modules do not import trust,
 * policy, sandbox or approval code, and no budget state field names a permission.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = resolve(__dirname, '../src/budget');
const sources = readdirSync(dir)
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: f, text: readFileSync(join(dir, f), 'utf8') }));

describe('budget is independent from permissions', () => {
  it('imports no trust, policy, sandbox or approval module', () => {
    for (const { file, text } of sources) {
      const imports = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1] ?? '');
      for (const spec of imports)
        expect(spec, `${file} imports ${spec}`).not.toMatch(/trust|polic|sandbox|approv|permission/i);
    }
  });

  it('the state schema has no permission field', () => {
    const schema = readFileSync(resolve(__dirname, '../../schemas/schemas/budget-state.schema.json'), 'utf8');
    expect(schema).not.toMatch(/"(trust|permission|permissions|allow_exec|approved_commands)"\s*:/);
  });
});
