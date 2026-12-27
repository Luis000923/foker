import { caller, unpauseItem } from '../src/resume.js';

/** Runs `body` as if this process were a person at a terminal: the tests may run inside an agent session or in CI. */
export const asPerson = <T>(body: () => Promise<T>): Promise<T> => observedAs({ kind: 'terminal' }, body);

/** Runs `body` as if this process were inside an agent session. */
export const asAgent = <T>(body: () => Promise<T>): Promise<T> =>
  observedAs({ kind: 'agent', host: 'claude-code' }, body);

async function observedAs<T>(who: Awaited<ReturnType<typeof caller.observe>>, body: () => Promise<T>): Promise<T> {
  const observe = caller.observe;
  caller.observe = async () => who;
  try {
    return await body();
  } finally {
    caller.observe = observe;
  }
}

/** The person resumes `id` and confirms it. */
export const personResumes = (root: string, id: string) =>
  asPerson(() => unpauseItem(root, id, { confirm: async () => true }));
