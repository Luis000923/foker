/**
 * Optional local OCR with an installed `tesseract`, through the shared check runner (no shell, minimal
 * environment, timeout). It reads a private copy of the bytes already vetted, outside the project.
 */
import { constants } from 'node:fs';
import { access, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { runCheck } from '@foker/policy';
import type { VisionOcr } from '@foker/schemas';
import { isInside } from '../security.js';
import { cleanText, type Redactor } from './text.js';

export const OCR_TIMEOUT_MS = 20_000;
const MAX_OCR_BYTES = 256 * 1024;

export const noOcr = (status: 'unavailable' | 'skipped' | 'failed'): VisionOcr => ({
  status,
  text: '',
  truncated: false,
  redacted: false,
  untrusted: true,
});

/**
 * `tesseract` on PATH. Relative entries are ignored, and so is any binary that lives inside the project or in a
 * directory of it, however it is reached (links are resolved before the comparison). The PATH entry itself is
 * returned, not its target: version managers install links that decide what to run from the name used.
 */
export async function findTesseract(root: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const path = env['PATH'] ?? env['Path'] ?? '';
  const name = process.platform === 'win32' ? 'tesseract.exe' : 'tesseract';
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try {
      const candidate = join(dir, name);
      const project = await realpath(root);
      if (isInside(project, await realpath(dir)) || isInside(project, await realpath(candidate))) continue;
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      /* next entry */
    }
  }
  return undefined;
}

export async function runOcr(
  executable: string,
  bytes: Buffer,
  format: string,
  env: NodeJS.ProcessEnv,
  redact?: Redactor,
  timeoutMs = OCR_TIMEOUT_MS,
): Promise<VisionOcr> {
  const dir = await mkdtemp(join(tmpdir(), 'foker-ocr-'));
  try {
    const file = join(dir, `image.${format}`);
    await writeFile(file, bytes, { mode: 0o600 });
    const chunks: Buffer[] = [];
    let size = 0;
    const result = await runCheck(
      { name: 'ocr', run: [executable, file, 'stdout'] },
      {
        root: dir,
        env,
        envAllowlist: ['PATH', 'TESSDATA_PREFIX', 'SystemRoot', 'LANG'],
        timeoutMs,
        onChunk: (stream, chunk) => {
          if (stream !== 'stdout' || size >= MAX_OCR_BYTES) return;
          chunks.push(chunk);
          size += chunk.length;
        },
      },
    );
    if (result.status !== 'pass') return noOcr('failed');
    const clean = cleanText(Buffer.concat(chunks).toString('utf8'), 4000, redact);
    return { status: clean.text ? 'ok' : 'empty', ...clean, untrusted: true };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
