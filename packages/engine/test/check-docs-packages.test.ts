import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { anchors, brokenLinks, personalPath } from '../../../scripts/check-docs.mjs';
import { inspect, readTarball } from '../../../scripts/check-packages.mjs';

const home = (name: string) => `/${'home'}/${name}/work`;

describe('check-docs', () => {
  it('reports missing files and headings, and ignores code and external links', () => {
    const text = [
      '# Title',
      '[ok](other.md#a-heading) [gone](gone.md) [head](other.md#nope) [web](https://example.com/x)',
      '`[code](gone.md)`',
      '```md',
      '[fenced](gone.md)',
      '```',
      '[self](#title)',
    ].join('\n');
    const read = (path: string) => (path === 'docs/other.md' ? '## A heading' : undefined);
    expect(brokenLinks('docs/a.md', text, read)).toEqual([
      { line: 2, link: 'gone.md', why: 'missing file' },
      { line: 2, link: 'other.md#nope', why: 'missing heading' },
    ]);
  });

  it('numbers repeated headings like GitHub', () => {
    expect([...anchors('# Uso · ñ\n## Same\n## Same')]).toEqual(['uso--ñ', 'same', 'same-1']);
  });

  it('tells a person from an example or a runner', () => {
    expect(personalPath(home('maria'))).toBe(true);
    expect(personalPath('C:\\\\Users\\\\Maria\\\\x')).toBe(true);
    for (const name of ['runner', 'user', '<name>', '.napi-rs']) expect(personalPath(home(name))).toBe(false);
  });
});

/** One tar entry. */
function entry(path: string, body: string, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(path, 0);
  header.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  data.write(body);
  return Buffer.concat([header, data]);
}
const tarball = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
const legal = [entry('package/LICENSE', 'x'), entry('package/NOTICE', 'x')];

describe('check-packages', () => {
  it('accepts a clean package', () => {
    expect(inspect(readTarball(tarball(...legal, entry('package/dist/index.js', 'export {};'))))).toEqual([]);
  });

  it('finds personal paths inside binaries, private files, links and a missing licence', () => {
    const files = readTarball(
      tarball(
        entry('package/LICENSE', 'x'),
        entry('package/a.node', `\0\x01${home('maria')}\0`),
        entry('package/.env', 'A=1'),
        entry('package/.env.example', 'A='),
        entry('package/link', '', '2'),
      ),
    );
    expect(inspect(files).map((f) => f.kind)).toEqual([
      'personal path',
      'unexpected file',
      'unexpected file',
      'missing file',
    ]);
  });

  it('reads long names from the pax header', () => {
    const path = `package/${'d'.repeat(120)}/.npmrc`;
    const record = ` path=${path}\n`;
    const pax = `${record.length + 3}${record}`;
    const files = readTarball(tarball(...legal, entry('package/PaxHeader', pax, 'x'), entry('package/short', 'x')));
    expect(files.at(-1)?.path).toBe(path.slice('package/'.length));
  });
});
