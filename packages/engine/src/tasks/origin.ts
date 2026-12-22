/**
 * Who asked for a pause or a cancellation, as far as the command line can tell. It is declarative (L0): it never
 * authorizes anything and only keeps Foker from reporting an agent's decision as the person's.
 *
 * - `agent`: an agent session marker is set (Claude Code, Codex or FOKER_HOST_SESSION), or the call came through MCP.
 * - `terminal`: an interactive terminal (stdin and stdout are TTYs) outside any agent session and outside CI: the same
 *   test the installer uses before it offers the trust flow to a person. It is only a candidate: the command line
 *   records the person after an explicit confirmation (see the CLI's decision-origin), else unconfirmed.
 * - `unconfirmed`: anything else (a script, a pipe, CI, an unknown host). Never reported as the person.
 */
export type ActionOrigin = { kind: 'agent'; host: string } | { kind: 'terminal' } | { kind: 'unconfirmed' };

const AGENT_MARKERS: [string, string][] = [
  ['FOKER_HOST_SESSION', 'host'],
  ['CLAUDE_CODE_SESSION_ID', 'claude-code'],
  ['CLAUDECODE', 'claude-code'],
  ['CODEX_THREAD_ID', 'codex'],
];

export function actionOrigin(
  env: Record<string, string | undefined> = process.env,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
): ActionOrigin {
  const marker = AGENT_MARKERS.find(([name]) => Boolean(env[name]));
  if (marker) return { kind: 'agent', host: marker[1] };
  if (env['CI']) return { kind: 'unconfirmed' };
  return interactive ? { kind: 'terminal' } : { kind: 'unconfirmed' };
}

/** Reason recorded in the task ledger for an action: `cancel:agent:<host>`, `cancel:terminal` or the bare action. */
export function originReason(action: string, origin: ActionOrigin): string {
  if (origin.kind === 'agent') return `${action}:agent:${origin.host}`;
  if (origin.kind === 'terminal') return `${action}:terminal`;
  return action;
}

/**
 * The origin of a recorded ledger event. A reason that records an agent is an agent whatever the actor. Otherwise
 * `foker` (an automatic transition) is `system` and `mcp:` is an agent. Any other actor (a signed identity included:
 * it names a credential, not who decided) is the person only with a recorded terminal origin; a bare reason (older
 * records, scripts) stays unconfirmed.
 */
export function eventOrigin(actor: string, reason: string | null): ActionOrigin | { kind: 'system' } {
  // A recorded agent origin wins over any actor (foker and signed identities included): an agent's decision is
  // never the person's nor reported as an interruption.
  const agent = /:agent:([a-z0-9._-]{1,64})$/.exec(reason ?? '');
  if (agent?.[1]) return { kind: 'agent', host: agent[1] };
  if (actor === 'foker') return { kind: 'system' };
  if (actor.startsWith('mcp:')) return { kind: 'agent', host: actor.slice(4) || 'mcp' };
  if ((reason ?? '').endsWith(':terminal')) return { kind: 'terminal' };
  return { kind: 'unconfirmed' };
}
