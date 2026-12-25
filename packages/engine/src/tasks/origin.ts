import { readFile } from 'node:fs/promises';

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

/**
 * The agent session that started this process, read from the processes above it (Linux only; null when none is found
 * or it cannot be read). A command can drop the markers of its own environment, but not those of its parents. Only
 * the names of the markers are looked for: no value of an environment is kept or reported.
 */
export async function agentAncestor(pid = process.ppid): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  for (let depth = 0; pid > 1 && depth < 64; depth++) {
    try {
      const names = new Set((await readFile(`/proc/${pid}/environ`, 'latin1')).split('\0').flatMap(setName));
      const marker = AGENT_MARKERS.find(([name]) => names.has(name));
      if (marker) return marker[1];
    } catch {
      // The process of another user, or one that has just ended: go on with its parent.
    }
    try {
      // The name of the program may contain spaces and parentheses: the fields start after the last one.
      const stat = await readFile(`/proc/${pid}/stat`, 'latin1');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      return null;
    }
  }
  return null;
}
const setName = (line: string) => {
  const at = line.indexOf('=');
  return at > 0 && at < line.length - 1 ? [line.slice(0, at)] : [];
};

/**
 * Who runs this process, observed by Foker itself and never taken from an argument: its own environment and terminal,
 * and the processes above it. It is evidence, not authentication (L0): a program of the same user that detaches from
 * its session and opens a pseudo-terminal still looks like a person. Only a signature (ADR-048, L2) tells them apart.
 */
export async function observeCaller(): Promise<ActionOrigin> {
  const own = actionOrigin();
  if (own.kind !== 'terminal') return own;
  const host = await agentAncestor();
  return host ? { kind: 'agent', host } : own;
}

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
