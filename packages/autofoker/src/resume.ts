import {
  AuthorizationError,
  type AuthzChallenge,
  type AuthzOptions,
  canonicalDigest,
  consume,
  FokerError,
  type ItemSubject,
  issueChallenge,
  observeCaller,
  resolveAuthz,
  type SignedAuthorization,
  verifyAuthorization,
} from '@foker/engine';
import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { msg } from './messages.js';
import type { ItemStop } from './stop.js';
import { StateStore } from './store.js';

/**
 * Leaving a pause (ADR-070). Only a person decides it, and the decision is made here, in the only function that takes
 * an item out of `paused`: every entry point (command line, library, MCP) goes through it and none can vouch for its
 * caller.
 *
 * - With an authorization registry (ADR-048) a signature of that exact pause is the only proof (L2).
 * - Without one, Foker observes its own process: an agent session is refused, and so is anything that is not an
 *   interactive terminal, where the person must also confirm (L1). What cannot be told is refused.
 */
export type RefusalReason = 'agent' | 'not_a_terminal' | 'declined' | 'signature_required' | 'changed';

export class ResumeRefused extends FokerError {
  constructor(
    readonly reason: RefusalReason,
    message: string,
    readonly agentHost?: string,
  ) {
    super('FKR-POL-010', message);
  }
}

/** Test seam of this module; the package does not export it. */
export const caller = { observe: observeCaller };

export interface ResumeOptions {
  clock?: () => number;
  /** Asks the person. Not asked when the caller is refused anyway. */
  confirm?: (item: AutofokerItem) => Promise<boolean>;
  authorization?: SignedAuthorization;
  authz?: AuthzOptions;
}

const find = (state: AutofokerState, id: string) => {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id }));
  return item;
};

/** What is authorized: one pause of one item and its work. A later pause, or a plan that changes the work, has another digest. */
const subjectOf = (item: AutofokerItem): ItemSubject => ({
  kind: 'item',
  item_id: item.id,
  title: item.title,
  pause: canonicalDigest({
    id: item.id,
    paused_from: item.paused_from ?? null,
    attempts: item.attempts,
    work: { title: item.title, scope: item.scope, acceptance: item.acceptance, tests: item.tests },
    stop: item.stop
      ? { cause: item.stop.cause, actor: item.stop.actor, at: item.stop.at, task_id: item.stop.task_id ?? null }
      : null,
  }),
});

/** Throws unless a person at a terminal of their own runs this process. */
export async function requirePerson(id: string): Promise<void> {
  const who = await caller.observe();
  if (who.kind === 'agent') throw new ResumeRefused('agent', msg('resume.agent', { id, host: who.host }), who.host);
  if (who.kind !== 'terminal') throw new ResumeRefused('not_a_terminal', msg('resume.notTerminal', { id }));
}

export async function unpauseItem(root: string, id: string, options: ResumeOptions = {}) {
  const store = new StateStore(root, options.clock);
  const authz: AuthzOptions = { ...options.authz, ...(options.clock ? { now: options.clock } : {}) };
  const seen = find(await store.load(), id);
  if (seen.status !== 'paused') return { id, status: seen.status, changed: false };
  const signed = options.authorization;
  const unsigned = async () => {
    // A registry that cannot be read or verified throws: never taken for a project without one.
    if ((await resolveAuthz(root, authz)).mode === 'enforced')
      throw new ResumeRefused('signature_required', msg('resume.signature', { id }));
  };
  try {
    if (!signed) {
      await unsigned();
      await requirePerson(id);
      if (!(await options.confirm?.(seen))) throw new ResumeRefused('declined', msg('resume.declined', { id }));
    }
    return await store.update(async (state) => {
      const item = find(state, id);
      if (item.status !== 'paused') return { id, status: item.status, changed: false };
      const apply = async (by: { assurance: 'L1' | 'L2'; actor: string; challenge_digest?: string }) => {
        const { stop } = item;
        item.status = item.paused_from ?? 'pending';
        item.paused_from = null;
        item.next_action = null;
        if (item.status === 'pending') item.blocked_reason = null;
        delete item.stop;
        // The record goes first: a crash may leave a record of a pause that still holds, never a resume without one.
        await store.event('item.unpaused', { id, title: item.title, status: item.status, by, pause: stop ?? null });
        await store.save(state);
        return { id, status: item.status, changed: true };
      };
      if (!signed) {
        // The answer was about the pause that the person saw. Another one may have replaced it meanwhile.
        await unsigned();
        if (subjectOf(item).pause !== subjectOf(seen).pause)
          throw new ResumeRefused('changed', msg('resume.changed', { id }));
        return apply({ assurance: 'L1', actor: 'terminal' });
      }
      const mode = await resolveAuthz(root, authz);
      if (mode.mode !== 'enforced') throw new AuthorizationError('registry_missing', msg('resume.noRegistry'));
      const verified = await verifyAuthorization(
        mode,
        signed,
        { operation: 'item.resume', subject: subjectOf(item) },
        authz,
      );
      return consume(
        mode.commonDir,
        verified.challenge,
        verified.signature,
        verified.identity.id,
        () =>
          apply({ assurance: 'L2', actor: `id:${verified.identity.id}`, challenge_digest: verified.challenge_digest }),
        { applied: async () => find(await store.load(), id).status !== 'paused' },
      );
    });
  } catch (error) {
    const reason =
      error instanceof ResumeRefused || error instanceof AuthorizationError ? error.reason : (error as Error).name;
    const host = error instanceof ResumeRefused ? error.agentHost : undefined;
    await store.event('item.unpause_refused', { id, reason, ...(host ? { host } : {}) }).catch(() => {});
    throw error;
  }
}

/** The challenge that a person signs to resume this exact pause (`foker auth challenge item.resume`). */
export async function resumeChallenge(
  root: string,
  id: string,
  input: { authorizer: string; requester: string; ttlSeconds?: number },
  authz: AuthzOptions = {},
): Promise<{ challenge: AuthzChallenge; path: string }> {
  return issueChallenge(
    await resolveAuthz(root, authz),
    { operation: 'item.resume', subject: await resumeSubject(root, id), ...input },
    authz,
  );
}

export async function resumeSubject(root: string, id: string): Promise<ItemSubject> {
  const item = find(await new StateStore(root).load(), id);
  if (item.status !== 'paused')
    throw new AuthorizationError('state_mismatch', msg('resume.notPaused', { id, status: item.status }));
  return subjectOf(item);
}

/** The stop that a person asked for. */
export const pausedByPerson = (item: { status: string; stop?: ItemStop }) =>
  item.status === 'paused' && item.stop?.cause === 'person_request';
