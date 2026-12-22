import { type ActionOrigin, actionOrigin } from '@foker/engine';
import type { Context } from '../types.js';

/**
 * Who decides a pause or a cancellation from the command line. An agent session marker is the agent. Without one, an
 * interactive terminal is the person only after an explicit confirmation, the same declarative test as other human
 * confirmations (trust, approve); a declined or impossible confirmation leaves the action unconfirmed, never the
 * person's. The action itself goes ahead either way: the origin is recorded, it authorizes nothing.
 */
export async function decisionOrigin(
  ctx: Pick<Context, 'nonInteractive' | 'confirm'>,
  question: string,
  env: Record<string, string | undefined> = process.env,
  interactive?: boolean,
): Promise<ActionOrigin> {
  const origin = interactive === undefined ? actionOrigin(env) : actionOrigin(env, interactive);
  if (origin.kind !== 'terminal') return origin;
  if (ctx.nonInteractive || !ctx.confirm) return { kind: 'unconfirmed' };
  return (await ctx.confirm(question)) ? origin : { kind: 'unconfirmed' };
}
