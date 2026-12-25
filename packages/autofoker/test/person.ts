import { caller, unpauseItem } from '../src/resume.js';

/** Runs `body` as if this process were a person at a terminal: the tests may run inside an agent session or in CI. */
export async function asPerson<T>(body: () => Promise<T>): Promise<T> {
  const observe = caller.observe;
  caller.observe = async () => ({ kind: 'terminal' });
  try {
    return await body();
  } finally {
    caller.observe = observe;
  }
}

/** The person resumes `id` and confirms it. */
export const personResumes = (root: string, id: string) =>
  asPerson(() => unpauseItem(root, id, { confirm: async () => true }));
