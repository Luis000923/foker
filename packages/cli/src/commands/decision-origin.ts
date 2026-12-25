import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  type ActionOrigin,
  actionOrigin,
  describeChallenge,
  FokerError,
  observeCaller,
  parseChallenge,
  type SignedAuthorization,
} from '@foker/engine';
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
  env?: Record<string, string | undefined>,
  interactive?: boolean,
): Promise<ActionOrigin> {
  const origin = env ? actionOrigin(env, interactive) : await observeCaller();
  if (origin.kind !== 'terminal') return origin;
  if (ctx.nonInteractive || !ctx.confirm) return { kind: 'unconfirmed' };
  return (await ctx.confirm(question)) ? origin : { kind: 'unconfirmed' };
}

/** The signed challenge given with `--authorization` and `--signature`, shown before it is used; null without them. */
export async function signedAuthorization(
  ctx: Pick<Context, 'cwd' | 'flags' | 'nonInteractive' | 'display'>,
): Promise<SignedAuthorization | null> {
  const authPath = ctx.flags['authorization'] ? String(ctx.flags['authorization']) : '';
  const sigPath = ctx.flags['signature'] ? String(ctx.flags['signature']) : '';
  if (!authPath && !sigPath) return null;
  if (!authPath || !sigPath) throw new FokerError('FKR-INP-001', '--authorization y --signature van juntos');
  const challenge = parseChallenge(await readFile(resolve(ctx.cwd, authPath), 'utf8'));
  const signature = await readFile(resolve(ctx.cwd, sigPath), 'utf8');
  if (!ctx.nonInteractive) ctx.display(describeChallenge(challenge));
  return { challenge, signature };
}
