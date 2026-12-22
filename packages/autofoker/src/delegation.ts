import { claudeDelegation, type Delegation } from '@foker/integrations';
import { parse } from 'yaml';
import type { HostTarget, RouteDecision } from './router.js';
import { readInside } from './store.js';

/** `model` that the generated Claude Code agent file declares, or `null` (no file, no field, unreadable). */
export async function declaredAgentModel(root: string, agent: string): Promise<string | null> {
  if (!/^foker-[a-z0-9-]+$/.test(agent)) return null;
  try {
    const text = await readInside(root, `.claude/agents/${agent}.md`, 256 * 1024);
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text ?? '')?.[1];
    const data = frontmatter ? (parse(frontmatter, { maxAliasCount: 0 }) as { model?: unknown } | null) : null;
    return typeof data?.model === 'string' ? data.model : null;
  } catch {
    return null;
  }
}

export interface BoundDecision {
  decision: RouteDecision;
  delegation?: Delegation;
}

/**
 * How the host must launch the routed agent (ADR-057). Only Claude Code needs it: its Agent tool accepts a family
 * alias, not the full id in `host_model`. Reads the real agent file, so a missing or stale `foker sync` is noticed.
 * A model that cannot be selected blocks the decision before any task or reservation exists.
 */
export async function bindDelegation(
  root: string,
  agent: string,
  decision: RouteDecision,
  host: HostTarget | undefined,
): Promise<BoundDecision> {
  if (host !== 'claude-code' || decision.blocked) return { decision };
  const delegation = claudeDelegation(agent, decision.host_model, await declaredAgentModel(root, agent));
  if (delegation.via !== 'unbound') return { decision, delegation };
  return {
    decision: {
      ...decision,
      blocked: 'no-eligible',
      reasons: [
        ...decision.reasons,
        `${agent} no fija ${decision.host_model} y la llamada no admite ese id: se ejecutaría otro modelo. Ejecuta foker sync o corrige foker/config/models.yaml`,
      ],
    },
  };
}

/** Step for the brief. Empty for `frontmatter` and `inherit`: nothing special to do, no tokens spent. */
export function delegationSteps(delegation: Delegation | undefined, hostModel: string | null): string[] {
  if (delegation?.via === 'parameter')
    return [
      `Delega en ${delegation.agent} con el parámetro model: "${delegation.model}" (alias de ${hostModel}; el agente generado no fija ese modelo).${delegation.exact ? '' : ' El alias puede ejecutar otra versión de esa familia: indícalo en el informe.'}`,
    ];
  if (delegation?.via === 'declared')
    return [
      `El catálogo no asigna modelo a ${delegation.agent}, pero su archivo declara uno y se usará ese. Si no es intencionado, ejecuta foker sync.`,
    ];
  return [];
}
