import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ENV_TEMPLATE_MAX_CHARS, ENV_TEMPLATE_NAME_RE, matchGlobs, realValues } from '@foker/engine';

/**
 * Whether a path that `secret_globs` protects can only be a template of environment variables. A glob that the project
 * added, or any other of the defaults, keeps the decision with a person: only the name that the default `.env.*` catches
 * on the way is read.
 */
export const isTemplate = (path: string, globs: string[]) =>
  ENV_TEMPLATE_NAME_RE.test(basename(path)) &&
  !matchGlobs(
    path,
    globs.filter((g) => g !== '.env.*'),
  );

/** Why a template in the working tree cannot be committed without a person, or null. A deleted one has nothing to show. */
export async function templateProblem(root: string, path: string): Promise<string | null> {
  let handle: FileHandle | undefined;
  try {
    // One descriptor for the checks and the content. A link is refused here, and on Windows by its staged content.
    handle = await open(
      join(root, path),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const info = await handle.stat();
    if (!info.isFile() || info.size > ENV_TEMPLATE_MAX_CHARS) return `${path}: not a small regular file`;
    const found = realValues(await handle.readFile('utf8'));
    return found.length ? `${path}: ${found.slice(0, 5).join(', ')}` : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : `${path}: cannot be read`;
  } finally {
    await handle?.close();
  }
}
