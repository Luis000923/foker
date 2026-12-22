import { describe, expect, it } from 'vitest';
import { decisionOrigin } from '../src/commands/decision-origin.js';

describe('decisionOrigin: the person only after an explicit confirmation', () => {
  const asked: string[] = [];
  const answer = (yes: boolean) => ({
    nonInteractive: false,
    confirm: async (q: string) => {
      asked.push(q);
      return yes;
    },
  });

  it('an agent session is the agent, without asking', async () => {
    asked.length = 0;
    expect(await decisionOrigin(answer(true), 'q', { CODEX_THREAD_ID: 'x' }, true)).toEqual({
      kind: 'agent',
      host: 'codex',
    });
    expect(asked).toEqual([]);
  });

  it('an interactive terminal is the person only when it confirms', async () => {
    expect(await decisionOrigin(answer(true), 'mine?', {}, true)).toEqual({ kind: 'terminal' });
    expect(await decisionOrigin(answer(false), 'mine?', {}, true)).toEqual({ kind: 'unconfirmed' });
  });

  it('no terminal, CI or a non-interactive run is unconfirmed', async () => {
    expect(await decisionOrigin(answer(true), 'q', {}, false)).toEqual({ kind: 'unconfirmed' });
    expect(await decisionOrigin(answer(true), 'q', { CI: 'true' }, true)).toEqual({ kind: 'unconfirmed' });
    expect(await decisionOrigin({ nonInteractive: true }, 'q', {}, true)).toEqual({ kind: 'unconfirmed' });
    expect(await decisionOrigin({ nonInteractive: false }, 'q', {}, true)).toEqual({ kind: 'unconfirmed' });
  });
});
