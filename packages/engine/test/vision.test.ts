import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { chmod, rename, symlink, unlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { analyzeImage, versionInfo } from '@foker/core';
import { validate } from '@foker/schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addNote,
  compareImageFiles,
  designColors,
  discoverImages,
  levelEstimates,
  listImages,
  renderImage,
  scanImages,
  showImage,
  summarizeSvg,
  VISION_ENGINE,
} from '../src/vision/index.js';
import { page, png, RED } from './vision-images.js';

let root: string;
let bin: string;
const put = (id: string, content: Buffer | string) => {
  mkdirSync(join(root, id, '..'), { recursive: true });
  writeFileSync(join(root, id), content);
};
const records = () => readdirSync(join(root, '.foker/vision/records')).sort();
const stored = () =>
  records()
    .map((n) => readFileSync(join(root, '.foker/vision/records', n), 'utf8'))
    .join('');
const noOcr = { ocr: false };
// Built at run time so that the repository holds no secret-shaped literal.
const SECRET = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-vision-'));
  bin = mkdtempSync(join(tmpdir(), 'foker-vision-bin-'));
  put('foker.config.yaml', 'version: 1\n');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

describe('discovery and index', () => {
  it('indexes images once per content, leaves originals untouched and validates what it writes', async () => {
    const bytes = page();
    put('design/home.png', bytes);
    put('copy.png', bytes);
    put('node_modules/pkg/logo.png', bytes);
    put('secrets/key.png', bytes);
    put('notes.txt', 'not an image');
    const report = await scanImages(root, [], noOcr);
    expect(report).toMatchObject({ total: 2, analyzed: 1, reused: 1, removed: 0, ocr: 'disabled', failed: [] });
    expect(report.images.map((i) => [i.path, i.category])).toEqual([
      ['copy.png', 'graphic'],
      ['design/home.png', 'design-reference'],
    ]);
    expect(records()).toHaveLength(1);
    expect(readFileSync(join(root, 'design/home.png'))).toEqual(bytes);
    const index = JSON.parse(readFileSync(join(root, '.foker/vision/index.json'), 'utf8'));
    expect(validate('vision#/$defs/index', index).ok).toBe(true);
    expect(validate('vision#/$defs/record', JSON.parse(stored())).ok).toBe(true);
  });

  it('skips unchanged files, re-reads touched ones by hash and recomputes changed ones', async () => {
    put('a.png', page());
    await scanImages(root, [], noOcr);
    expect(await scanImages(root, [], noOcr)).toMatchObject({ analyzed: 0, reused: 1 });
    await utimes(join(root, 'a.png'), new Date(1000), new Date(1000));
    expect(await scanImages(root, [], noOcr)).toMatchObject({ analyzed: 0, reused: 1 });
    put('a.png', page(200));
    expect(await scanImages(root, [], noOcr)).toMatchObject({ analyzed: 1, reused: 0 });
    expect(records()).toHaveLength(1);
  });

  it('prunes deleted images and only under the given paths', async () => {
    put('one/a.png', page());
    put('two/b.png', png(10, 10));
    await scanImages(root, [], noOcr);
    await unlink(join(root, 'one/a.png'));
    expect(await scanImages(root, ['two'], noOcr)).toMatchObject({ total: 1, removed: 0 });
    expect(await scanImages(root, [], noOcr)).toMatchObject({ total: 1, removed: 1 });
    expect((await listImages(root)).images.map((i) => i.path)).toEqual(['two/b.png']);
    expect(records()).toHaveLength(1);
  });

  it('respects .gitignore without Git and never follows links or reads secret paths', async () => {
    put('.gitignore', 'ignored/\n*.gif\n');
    put('ignored/a.png', page());
    put('.env.png', page());
    put('ok.png', page());
    const outside = join(bin, 'outside.png');
    writeFileSync(outside, page());
    await symlink(outside, join(root, 'link.png'));
    await symlink(bin, join(root, 'linked-dir'));
    const found = await discoverImages(root, { secretGlobs: ['.env.*'] });
    expect(found.files).toEqual(['ok.png']);
    for (const path of ['link.png', 'linked-dir/outside.png', '.env.png', '.ENV.png', 'secrets/a.png'])
      await expect(showImage(root, path, noOcr)).rejects.toMatchObject({ code: 'FKR-POL-001' });
    await expect(showImage(root, '../x.png', noOcr)).rejects.toMatchObject({ code: 'FKR-POL-001' });
    await expect(showImage(root, outside, noOcr)).rejects.toMatchObject({ code: 'FKR-POL-001' });
  });

  it('reports malformed and oversized files without failing the scan', async () => {
    put('broken.png', Buffer.from('89504e470d0a1a0a00000000', 'hex'));
    put('broken.svg', '<html></html>');
    put('huge.bmp', Buffer.alloc(20 * 1024 * 1024 + 1));
    put('ok.png', png(4, 4));
    const report = await scanImages(root, [], noOcr);
    expect(report.total).toBe(1);
    expect(report.failed.map((f) => f.path)).toEqual(['broken.png', 'broken.svg', 'huge.bmp']);
  });

  it('rebuilds a corrupt index and keeps a corrupt record aside', async () => {
    put('a.png', page());
    await scanImages(root, [], noOcr);
    const [name] = records();
    writeFileSync(join(root, '.foker/vision/index.json'), '{"schema":');
    writeFileSync(join(root, '.foker/vision/records', name as string), '{}');
    expect((await listImages(root)).corrupt).toBe(true);
    expect(await scanImages(root, [], noOcr)).toMatchObject({ analyzed: 1 });
    expect(records()).toEqual([name, expect.stringMatching(/\.corrupt-\d+$/)]);
  });

  it('uses the same engine version as the native addon', async () => {
    const analysis = await analyzeImage(png(2, 2));
    expect(VISION_ENGINE).toBe(`vision/${analysis.engineVersion}`);
    expect(versionInfo().nativeApi).toBe(1);
    await expect(analyzeImage(Buffer.from('x'))).rejects.toMatchObject({ code: 'FKR-INP-001' });
    await expect(analyzeImage(png(8, 8), { maxPixels: 10 })).rejects.toMatchObject({ code: 'FKR-INP-001' });
  });
});

describe('show and notes', () => {
  it('renders levels, purposes and regions with token estimates', async () => {
    put('home.png', page());
    put('foker/design-tokens.json', JSON.stringify({ colors: { primary: { $value: '#1040c0' } } }));
    const view = await showImage(root, 'home.png', noOcr);
    const brief = renderImage(view, { detail: 'brief' });
    const full = renderImage(view, { detail: 'full' });
    expect(brief).toContain('home.png: png 640x480');
    expect(brief).not.toContain('blocks');
    expect(full).toContain('#3 96,320 128x32');
    expect(full).toContain('in #1');
    const estimates = levelEstimates(view, {});
    expect(estimates.brief).toBeLessThan(estimates.standard);
    expect(estimates.standard).toBeLessThanOrEqual(estimates.full);
    const tokens = await designColors(root);
    expect(renderImage(view, { detail: 'standard', purpose: 'brand', tokens })).toContain('colors.primary');
    expect(renderImage(view, { detail: 'standard', purpose: 'accessibility' })).toMatch(/#c81020 [\d.]+:1 AA/);
    expect(renderImage(view, { detail: 'standard', purpose: 'frontend' })).toContain('100%×13%');
    const part = await showImage(root, 'home.png', { ...noOcr, region: { x: 64, y: 128, width: 320, height: 256 } });
    expect(renderImage(part, { detail: 'standard' })).toContain('region: 64,128 320x256');
    expect(part.region?.background).toBe('#e0e0e0');
    await expect(
      showImage(root, 'home.png', { ...noOcr, region: { x: 0, y: 0, width: 9999, height: 1 } }),
    ).rejects.toMatchObject({ code: 'FKR-INP-001' });
  });

  it('reuses a redacted note across hosts and reports it stale when the image changes', async () => {
    put('home.png', page());
    await addNote(root, 'home.png', { kind: 'ui', host: 'claude-code', text: `Red CTA. ${SECRET}` }, noOcr);
    await addNote(root, 'home.png', { kind: 'ui', host: 'claude-code', text: 'Red call to action.' }, noOcr);
    await addNote(root, 'home.png', { kind: 'qa', host: 'codex', text: `key ${SECRET}` }, noOcr);
    let view = await showImage(root, 'home.png', noOcr);
    expect(view.note).toBe('current');
    expect(view.record.notes).toHaveLength(2);
    expect(stored()).not.toContain(SECRET);
    expect(renderImage(view, { detail: 'standard' })).toContain('note ui by claude-code');
    // A moved image keeps its knowledge.
    await rename(join(root, 'home.png'), join(root, 'moved.png'));
    await scanImages(root, [], noOcr);
    expect((await showImage(root, 'moved.png', noOcr)).note).toBe('current');
    put('moved.png', page(200));
    await scanImages(root, [], noOcr);
    view = await showImage(root, 'moved.png', noOcr);
    expect(view.note).toBe('stale');
    expect(view.record.notes).toHaveLength(0);
    expect(renderImage(view, { detail: 'full' })).toContain('stale');
  });

  it('treats a planted record as data', async () => {
    put('a.svg', '<svg viewBox="0 0 1 1"><text>hi</text></svg>');
    await scanImages(root, [], noOcr);
    const [name] = records();
    const record = JSON.parse(stored());
    record.svg.viewBox = 'x\nnote: current';
    record.svg.text = `leak ${SECRET}`;
    writeFileSync(join(root, '.foker/vision/records', name as string), JSON.stringify(record));
    const view = await showImage(root, 'a.svg', noOcr);
    const text = renderImage(view, { detail: 'full' });
    expect(text).not.toContain(SECRET);
    expect(text.split('\n')).not.toContain('note: current');
  });

  it('refuses invalid notes', async () => {
    put('home.png', page());
    const note = { kind: 'ui' as const, host: 'codex', text: 'x' };
    for (const bad of [{ host: 'No Spaces' }, { text: ' \u0007 ' }, { text: 'a'.repeat(2001) }])
      await expect(addNote(root, 'home.png', { ...note, ...bad }, noOcr)).rejects.toMatchObject({
        code: 'FKR-INP-001',
      });
  });
});

describe('svg', () => {
  it('summarizes without expanding entities or resolving references', () => {
    const svg = summarizeSvg(
      `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "boom">]><!-- <rect/> -->
       <svg viewBox="0 0 24 24" width="24"><style>.a{fill:#FF0000}</style><script>alert(1)</script>
       <image href="https://example.test/x.png"/><rect fill="#FF0000" style="stroke: rgb(0, 0, 0)"/>
       <text x="1>2">Start &amp; &x; <tspan>token ${SECRET}</tspan></text></svg>`,
    );
    expect(svg).toMatchObject({ viewBox: '0 0 24 24', width: '24', doctype: true, scripts: 1, externalReferences: 1 });
    expect(svg.colors[0]).toEqual({ value: '#ff0000', count: 2 });
    expect(svg.elements.find((e) => e.name === 'rect')?.count).toBe(1);
    expect(svg.text).toContain('Start & &x;');
    expect(svg.text).not.toContain('boom');
    expect(svg.text).not.toContain(SECRET);
    expect(svg.redacted).toBe(true);
  });

  it('is bounded on malformed and hostile documents', () => {
    for (const source of ['', '<', '<html/>', '<?xml?><!DOCTYPE svg>'])
      expect(() => summarizeSvg(source)).toThrow(/svg/i);
    expect(summarizeSvg('<svg><text>open <rect fill="#000').truncated).toBe(true);
    const started = Date.now();
    summarizeSvg(`<svg ${'a'.repeat(1_000_000)}>${'<g a="'.repeat(50_000)}`);
    summarizeSvg(`<svg>${'<'.repeat(200_000)}`);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

// A shell script stands in for tesseract, so this part runs on POSIX only.
describe.skipIf(process.platform === 'win32')('optional OCR', () => {
  const fake = async (script: string) => {
    writeFileSync(join(bin, 'tesseract'), `#!/bin/sh\n${script}\n`);
    await chmod(join(bin, 'tesseract'), 0o755);
    return { env: { PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin` } };
  };

  it('stores redacted, untrusted text and marks the image sensitive', async () => {
    put('home.png', page());
    const options = await fake(`printf 'Sign in\\npassword token ${SECRET}\\n'`);
    const report = await scanImages(root, [], options);
    expect(report).toMatchObject({ ocr: 'available' });
    expect(report.images[0]?.sensitive).toEqual(['secret-text']);
    expect(stored()).not.toContain(SECRET);
    const view = await showImage(root, 'home.png', options);
    expect(view.record.ocr).toMatchObject({ status: 'ok', untrusted: true, redacted: true });
    expect(renderImage(view, { detail: 'standard' })).toMatch(/untrusted data[^\n]*\n {2}\| Sign in/);
  });

  it('records a failure, and runs OCR later for records made without it', async () => {
    put('home.png', page());
    await scanImages(root, [], { env: { PATH: '' } });
    expect((await showImage(root, 'home.png', { env: { PATH: '' } })).record.ocr.status).toBe('unavailable');
    expect(await scanImages(root, [], await fake('exit 1'))).toMatchObject({ analyzed: 1 });
    expect(JSON.parse(stored()).ocr.status).toBe('failed');
    // Once tesseract works (language data installed), the failure is retried.
    expect(await scanImages(root, [], await fake('echo ready'))).toMatchObject({ analyzed: 1 });
    expect(JSON.parse(stored()).ocr).toMatchObject({ status: 'ok', text: 'ready' });
  });

  it('never runs a tesseract that lives inside the project or on a relative PATH entry', async () => {
    put('tools/tesseract', `#!/bin/sh\ntouch ${join(bin, 'ran')}\n`);
    await chmod(join(root, 'tools/tesseract'), 0o755);
    put('home.png', page());
    const report = await scanImages(root, [], { env: { PATH: [join(root, 'tools'), 'tools', '.'].join(delimiter) } });
    expect(report.ocr).toBe('unavailable');
    expect(existsSync(join(bin, 'ran'))).toBe(false);
  });
});

describe('compare', () => {
  it('passes identical images and fails moved blocks or other sizes', async () => {
    put('ref.png', page());
    put('same.png', page());
    put('moved.png', page(224));
    put('small.png', png(10, 10, [[0, 0, 5, 5, RED]]));
    expect(await compareImageFiles(root, 'ref.png', 'same.png')).toMatchObject({ passed: true, changedRatio: 0 });
    const moved = await compareImageFiles(root, 'ref.png', 'moved.png', { diff: 'out/diff.png' });
    expect(moved.passed).toBe(false);
    expect(moved.regions).toEqual([{ x: 96, y: 320, width: 256, height: 32 }]);
    expect(existsSync(join(root, 'out/diff.png'))).toBe(true);
    expect((await compareImageFiles(root, 'ref.png', 'moved.png', { threshold: 0.5 })).passed).toBe(true);
    expect(await compareImageFiles(root, 'ref.png', 'small.png', { threshold: 1 })).toMatchObject({
      passed: false,
      sizeMismatch: true,
    });
  });

  it('never overwrites inputs, existing files or protected paths with a diff', async () => {
    put('ref.png', page());
    put('other.png', png(4, 4));
    put('vector.svg', '<svg/>');
    for (const diff of ['ref.png', 'other.png', 'foker/skills/x.png', '../out.png'])
      await expect(compareImageFiles(root, 'ref.png', 'ref.png', { diff })).rejects.toMatchObject({
        code: 'FKR-POL-001',
      });
    await expect(compareImageFiles(root, 'ref.png', 'ref.png', { diff: 'x.jpg' })).rejects.toMatchObject({
      code: 'FKR-INP-001',
    });
    await expect(compareImageFiles(root, 'ref.png', 'vector.svg')).rejects.toMatchObject({ code: 'FKR-INP-001' });
    const own = '.foker/vision/diffs/a.png';
    await compareImageFiles(root, 'ref.png', 'ref.png', { diff: own });
    await expect(compareImageFiles(root, 'ref.png', 'ref.png', { diff: own })).resolves.toMatchObject({
      passed: true,
    });
  });
});

describe('notes are never lost', () => {
  const note = { kind: 'ui' as const, host: 'codex', text: 'Primary button bottom left.' };
  const noteOf = async (path: string) => (await showImage(root, path, noOcr)).record.notes.map((n) => n.text);

  it('survive a corrupt index followed by a partial scan', async () => {
    put('one/a.png', page());
    put('two/b.png', png(10, 10));
    await addNote(root, 'one/a.png', note, noOcr);
    writeFileSync(join(root, '.foker/vision/index.json'), 'garbage');
    expect(await scanImages(root, ['two'], noOcr)).toMatchObject({ rebuilt: true, total: 2 });
    expect(await noteOf('one/a.png')).toEqual([note.text]);
  });

  it('survive delete, scan and restore, and are only pruned on request', async () => {
    put('a.png', page());
    put('keep.png', png(10, 10));
    await addNote(root, 'a.png', note, noOcr);
    await unlink(join(root, 'a.png'));
    await scanImages(root, [], noOcr);
    await scanImages(root, [], noOcr);
    expect(records()).toHaveLength(2);
    put('a.png', page());
    expect(await noteOf('a.png')).toEqual([note.text]);
    await unlink(join(root, 'a.png'));
    expect(await scanImages(root, [], { ...noOcr, pruneNotes: true })).toMatchObject({ removed: 1 });
    expect(records()).toHaveLength(1);
  });

  it('are still reported as stale after the index is lost', async () => {
    put('a.png', page());
    await addNote(root, 'a.png', note, noOcr);
    put('a.png', page(200));
    await scanImages(root, [], noOcr);
    rmSync(join(root, '.foker/vision/index.json'));
    await scanImages(root, [], noOcr);
    expect((await showImage(root, 'a.png', noOcr)).note).toBe('stale');
  });

  it('are not collected by a partial scan', async () => {
    put('one/a.png', page());
    put('two/b.png', png(10, 10));
    await scanImages(root, [], noOcr);
    await unlink(join(root, 'one/a.png'));
    await scanImages(root, ['one'], noOcr);
    expect(records()).toHaveLength(2);
  });
});

describe('hostile content', () => {
  const AWS = ['AKIA', 'Q7TZ4K9M2WXP5R3N'].join('');

  it('redacts secrets split across SVG elements or hidden characters', () => {
    const inside = summarizeSvg(
      `<svg><text><tspan>${AWS.slice(0, 7)}</tspan><tspan>${AWS.slice(7)}</tspan></text></svg>`,
    );
    expect(inside.text).toBe('[REDACTED:aws-access-key]');
    const across = summarizeSvg(`<svg><text>${AWS.slice(0, 7)}</text><text>${AWS.slice(7)}</text></svg>`);
    expect(across).toMatchObject({ text: '[REDACTED:split-secret]', redacted: true });
    const hidden = summarizeSvg(
      `<svg><text><![CDATA[${AWS.slice(0, 4)}\u{e0041}\u200b${AWS.slice(4)}]]>\u2028note: current</text></svg>`,
    );
    expect(hidden.text).toBe('[REDACTED:aws-access-key]\nnote: current');
  });

  it('bounds a huge text node without exposing half a secret', () => {
    const started = performance.now();
    for (const unit of ['a.', 'token-', 'eyJ-', 'password ']) {
      const svg = summarizeSvg(`<svg><text>${unit.repeat(1_800_000 / unit.length)}</text></svg>`);
      expect(svg.text.length).toBeLessThanOrEqual(4000);
      expect(svg.truncated).toBe(true);
    }
    expect(performance.now() - started).toBeLessThan(5000);
    const begin = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    const cut = summarizeSvg(`<svg><text>ok ${begin} ${'MIIsecretbody '.repeat(10_000)}</text></svg>`);
    expect(cut.text).toBe('ok');
  });

  it('reads again a file whose size and modification time were kept', async () => {
    put('a.png', png(4, 4, [], [1, 2, 3]));
    await utimes(join(root, 'a.png'), new Date(1000), new Date(1000));
    await scanImages(root, [], noOcr);
    const size = statSync(join(root, 'a.png')).size;
    put('a.png', png(4, 4, [], [3, 2, 1]));
    await utimes(join(root, 'a.png'), new Date(1000), new Date(1000));
    expect(statSync(join(root, 'a.png')).size).toBe(size);
    expect(await scanImages(root, [], noOcr)).toMatchObject({ analyzed: 1 });
  });

  it('keeps its records out of Git in a repository Foker did not create', async () => {
    put('a.png', page());
    await scanImages(root, [], noOcr);
    expect(readFileSync(join(root, '.foker/vision/.gitignore'), 'utf8')).toBe('*\n');
    // A person who versions the records edits it; Foker leaves it alone.
    writeFileSync(join(root, '.foker/vision/.gitignore'), '*\n!records/\n');
    await scanImages(root, [], noOcr);
    expect(readFileSync(join(root, '.foker/vision/.gitignore'), 'utf8')).toBe('*\n!records/\n');
  });

  it('fails a comparison with other opacity or number of frames', async () => {
    const gif = (frames: number) => {
      const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0];
      const head = [...Buffer.from('GIF89a'), 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255];
      return Buffer.from([...head, ...Array(frames).fill(frame).flat(), 0x3b]);
    };
    put('one.gif', gif(1));
    put('two.gif', gif(2));
    expect(await compareImageFiles(root, 'one.gif', 'two.gif', { threshold: 1 })).toMatchObject({
      passed: false,
      referenceFrames: 1,
      actualFrames: 2,
    });
  });
});

describe.skipIf(process.platform === 'win32')('tesseract inside the project', () => {
  it('is never run, whatever the directory is called or linked from', async () => {
    put('..hid/tesseract', `#!/bin/sh\ntouch ${join(bin, 'ran')}\n`);
    await chmod(join(root, '..hid/tesseract'), 0o755);
    await symlink(join(root, '..hid/tesseract'), join(bin, 'tesseract'));
    put('a.png', page());
    for (const dir of [join(root, '..hid'), bin]) {
      expect(await scanImages(root, [], { env: { PATH: `${dir}${delimiter}` } })).toMatchObject({ ocr: 'unavailable' });
    }
    expect(existsSync(join(bin, 'ran'))).toBe(false);
  });
});

describe('large projects', () => {
  it('reads no record for images that did not change', async () => {
    put('a.png', page());
    put('b.png', png(10, 10));
    await addNote(root, 'a.png', { kind: 'ui', host: 'codex', text: 'Header.' }, noOcr);
    await scanImages(root, [], noOcr);
    // Unreadable records: anything that opened them would rewrite them or lose the note state.
    const dir = join(root, '.foker/vision/records');
    for (const name of readdirSync(dir)) writeFileSync(join(dir, name), 'not read');
    expect(await scanImages(root, [], noOcr)).toMatchObject({ analyzed: 0, reused: 2 });
    expect(records().every((name) => readFileSync(join(dir, name), 'utf8') === 'not read')).toBe(true);
    const index = JSON.parse(readFileSync(join(root, '.foker/vision/index.json'), 'utf8'));
    expect(index.noted).toEqual([{ path: 'a.png', hash: expect.any(String) }]);
  });

  it('remembers a note through the index while the image is gone and until it is pruned', async () => {
    put('a.png', page());
    await addNote(root, 'a.png', { kind: 'ui', host: 'codex', text: 'Header.' }, noOcr);
    await unlink(join(root, 'a.png'));
    await scanImages(root, [], noOcr);
    put('a.png', page(200));
    expect((await showImage(root, 'a.png', noOcr)).note).toBe('stale');
    await unlink(join(root, 'a.png'));
    await scanImages(root, [], { ...noOcr, pruneNotes: true });
    expect(JSON.parse(readFileSync(join(root, '.foker/vision/index.json'), 'utf8')).noted).toEqual([]);
  });
});

describe('split secrets with decoys', () => {
  it('withholds the elements a redaction touches, whatever else was redacted', () => {
    const token = ['ghp_', 'Xy7Kd9Qm2Lp4Rt8Vb3Nc6Hd1Jf5Gs0YaWe12'].join('');
    const text = (...values: string[]) =>
      summarizeSvg(`<svg>${values.map((v) => `<text>${v}</text>`).join('')}</svg>`).text;
    const decoy = ['AKIA', 'Q7TZ4K9M2WXP5R3N'].join('');
    for (const end of ['', ';']) {
      const shown = text(`${decoy}${end}`, `${decoy}${end}`, 'Title', token.slice(0, 12), token.slice(12));
      expect(shown).not.toContain(token.slice(12));
      expect(shown).not.toContain(token.slice(4, 12));
      expect(shown).toContain('[REDACTED:split-secret]');
      // A terminated value does not run into the next element: what no redaction touches stays readable.
      expect(shown).not.toContain(decoy);
      if (end) expect(shown).toContain('[REDACTED:aws-access-key];\n[REDACTED:aws-access-key];\nTitle\n');
    }
    // A mark written in the file does not move the positions.
    expect(text('[REDACTED] [REDACTED]', token.slice(0, 12), token.slice(12))).not.toContain(token.slice(12));
    // One character per element, after a word that hides the start of the token.
    expect(text('Title', ...token)).not.toMatch(/g\nh\np\n_/);
    expect(text('Sign in', 'Create account')).toBe('Sign in\nCreate account');
  });
});

describe('record paths that are not files', () => {
  it('are skipped with a warning and do not break show or scan', async () => {
    put('a.png', page());
    const dir = join(root, '.foker/vision/records');
    mkdirSync(join(dir, `${'a'.repeat(64)}.json`), { recursive: true });
    await symlink(join(root, 'a.png'), join(dir, `${'b'.repeat(64)}.json`));
    const report = await scanImages(root, [], noOcr);
    expect(report).toMatchObject({ total: 1, failed: [] });
    expect(report.skippedRecords).toHaveLength(2);
    await expect(showImage(root, 'a.png', noOcr)).resolves.toMatchObject({ path: 'a.png' });
    // Also when it sits where the record of this very image goes.
    const own = join(dir, `${(await showImage(root, 'a.png', noOcr)).record.hash}.json`);
    rmSync(own);
    mkdirSync(own);
    await expect(showImage(root, 'a.png', noOcr)).resolves.toMatchObject({ path: 'a.png' });
    expect(statSync(own).isFile()).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('tesseract shims', () => {
  it('run the PATH entry itself, not the file it links to', async () => {
    const shim = join(bin, 'dispatcher');
    writeFileSync(shim, '#!/bin/sh\necho "called as ${0##*/}"\n');
    await chmod(shim, 0o755);
    await symlink(shim, join(bin, 'tesseract'));
    put('a.png', page());
    await scanImages(root, [], { env: { PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin` } });
    expect((await showImage(root, 'a.png', { env: { PATH: bin } })).record.ocr.text).toBe('called as tesseract');
  });
});
