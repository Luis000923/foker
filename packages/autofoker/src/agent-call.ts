import { claudeModelAlias } from '@foker/integrations';
import { declaredAgentModel } from './delegation.js';
import { readClaimedModel } from './workflow.js';

/**
 * The model of a delegation (ADR-073): what Foker chose, what the call asks for and why they differ. A host runs the
 * model that the call names, so without this check the choice of the router is only advice, and the substitution shows
 * up in the bill. What cannot be known is `UNKNOWN`, never assumed.
 */

export interface AgentCall {
  agent: string;
  item: string | null;
  expected: string | 'UNKNOWN';
  requested: string | 'UNKNOWN';
  /** Where the requested model comes from, in the order of precedence of Claude Code. */
  source: 'forced by the environment' | 'parameter' | 'agent file' | 'environment' | 'session';
  /** The expected and the requested model are of different families; null when one of them is unknown. */
  differs: boolean | null;
}

const family = (model: string) => claudeModelAlias(model);

export async function agentCall(
  root: string,
  call: { agent: string; model?: string },
  env: NodeJS.ProcessEnv = {},
): Promise<AgentCall> {
  const claimed = await readClaimedModel(root, call.agent);
  const declared = await declaredAgentModel(root, call.agent);
  const fromEnv = env['CLAUDE_CODE_SUBAGENT_MODEL'];
  const [source, asked]: [AgentCall['source'], string | undefined] =
    env['CLAUDE_CODE_SUBAGENT_MODEL_FORCE'] === '1' && fromEnv
      ? ['forced by the environment', fromEnv]
      : call.model
        ? ['parameter', call.model]
        : declared
          ? ['agent file', declared]
          : fromEnv
            ? ['environment', fromEnv]
            : ['session', undefined];
  const requested = asked && asked !== 'inherit' ? asked : 'UNKNOWN';
  const expected = claimed?.model ?? 'UNKNOWN';
  const [a, b] = [family(expected), family(requested)];
  return {
    agent: call.agent,
    item: claimed?.item ?? null,
    expected,
    requested,
    source,
    differs: a && b ? a !== b : null,
  };
}

/** Why a call is refused, or null. Only a known difference that the call itself can correct is refused. */
export function refuseAgentCall(call: AgentCall, language: 'es' | 'en'): string | null {
  if (!call.differs || call.source !== 'parameter') return null;
  const alias = family(call.expected);
  return language === 'es'
    ? `${call.item} está asignada a ${call.expected} y la llamada pide ${call.requested}. Repite la llamada con model: "${alias}", o sin model si el archivo del agente ya lo fija. Para usar otro modelo, una persona cambia foker/config/models.yaml.`
    : `${call.item} is assigned to ${call.expected} and the call asks for ${call.requested}. Repeat it with model: "${alias}", or without model when the agent file already sets it. To use another model, a person changes foker/config/models.yaml.`;
}
