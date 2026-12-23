/**
 * FTIE-3 · Trust Authorization (R7).
 *
 * - Legacy (sin registro): `TrustStore` como antes; la entrada dice quién la declaró, no lo prueba.
 * - Enforced: la entrada `foker.trust/2` guarda el desafío `trust.grant` y su firma. La verificación ocurre
 *   al **leer**: una entrada escrita por API sin firma, con firma de otra raíz o configuración, o de una
 *   identidad revocada, no concede confianza. Así no importa quién pueda escribir `trust.json`.
 * - Ligada a raíz real, repositorio, worktree, hash de comandos, digest de la configuración de validación
 *   y digest de la política efectiva: cambiar cualquier comando o la política invalida la confianza.
 */
import { realpath } from 'node:fs/promises';
import { type TrustEntry, TrustStore } from '@foker/policy';
import {
  assertBindingVerifiable,
  bindingSources,
  type CommandBinding,
  diffBindingSources,
  resolveCommandBinding,
} from '../command-binding.js';
import { loadConfig } from '../config.js';
import { canonicalDigest } from '../integrity/canonical.js';
import {
  type AuthzMode,
  type AuthzOptions,
  issueChallenge,
  refreshAuthz,
  resolveAuthz,
  type VerifiedAuthorization,
  verifyAuthorization,
} from './authority.js';
import { type AuthzChallenge, diffCanonical, type SignedAuthorization, type TrustSubject } from './challenge.js';
import { AuthorizationError } from './model.js';
import { identityUsable, verifyWithIdentity, withRegistryLock } from './registry.js';
import { consume } from './replay.js';

export const TRUST_SCHEMA_V2 = 'foker.trust/2';

export interface TrustEntryV2 extends TrustEntry {
  schema: typeof TRUST_SCHEMA_V2;
  repo_id: string;
  worktree_id: string;
  config_digest: string;
  policy_digest: string;
  identity: string;
  assurance: 'L2';
  variant: 'L2a' | 'L2b';
  authorization: { challenge: AuthzChallenge; signature: string };
}

/** Subject and binding of the current configuration (one config load, one binding resolution). */
export async function trustSubjectWithBinding(
  root: string,
  configPath?: string,
): Promise<{ subject: TrustSubject; binding: CommandBinding }> {
  const loaded = await loadConfig(root, configPath ? { configPath } : {});
  const binding = await resolveCommandBinding(root, loaded.config.validation);
  return {
    binding,
    subject: {
      kind: 'trust',
      root_realpath: await realpath(root),
      commands_hash: loaded.commandsHash,
      config_digest: canonicalDigest(loaded.config.validation),
      policy_digest: canonicalDigest(loaded.policy),
      commands: [
        ...Object.keys(loaded.config.validation.checks),
        ...Object.keys(loaded.config.validation.measures ?? {}).map((name) => `measure:${name}`),
      ].sort(),
      binding_digest: binding.digest,
    },
  };
}

export async function trustSubject(root: string, configPath?: string): Promise<TrustSubject> {
  return (await trustSubjectWithBinding(root, configPath)).subject;
}

export interface TrustOptions extends AuthzOptions {
  /** Base de `trust.json`; también de las anclas si no se da `baseDir`. */
  trustBaseDir?: string;
}
const withBase = (o: TrustOptions): TrustOptions => ({
  ...o,
  ...((o.baseDir ?? o.trustBaseDir) ? { baseDir: o.baseDir ?? o.trustBaseDir } : {}),
});

/** Emite el desafío `trust.grant` para la configuración actual. */
export async function trustChallenge(
  root: string,
  input: { authorizer: string; requester: string; ttlSeconds?: number },
  options: TrustOptions = {},
) {
  const mode = await resolveAuthz(root, withBase(options));
  const { subject, binding } = await trustSubjectWithBinding(root, options.configPath);
  assertBindingVerifiable(binding);
  return issueChallenge(mode, { operation: 'trust.grant', subject, ...input }, options);
}

/** Concede confianza con una autorización firmada (modo enforced). */
export async function grantTrust(
  root: string,
  auth: SignedAuthorization,
  options: TrustOptions = {},
): Promise<{ entry: TrustEntryV2; verified: VerifiedAuthorization }> {
  const first = await resolveAuthz(root, withBase(options));
  if (first.mode !== 'enforced')
    throw new AuthorizationError('registry_missing', 'Sin registro: usa «foker trust» interactivo (L1)');
  // FTIE-7.1: lectura de confianza, verificación y consumo bajo registry.lock (linealizados con la revocación).
  return withRegistryLock(first.commonDir, async () => {
    const mode = await refreshAuthz(root, first, withBase(options));
    if (mode.mode !== 'enforced')
      throw new AuthorizationError('registry_missing', 'El registro desapareció antes de consumir');
    const { subject, binding } = await trustSubjectWithBinding(root, options.configPath);
    assertBindingVerifiable(binding);
    const verified = await verifyAuthorization(mode, auth, { operation: 'trust.grant', subject }, options);
    const entry: TrustEntryV2 = {
      schema: TRUST_SCHEMA_V2,
      root_realpath: subject.root_realpath,
      commands_hash: subject.commands_hash,
      approved_at: new Date((options.now ?? Date.now)()).toISOString(),
      approved_by: `id:${verified.identity.id}`,
      repo_id: mode.repo_id,
      worktree_id: mode.worktree_id,
      config_digest: subject.config_digest,
      policy_digest: subject.policy_digest,
      binding_digest: binding.digest,
      binding_sources: bindingSources(binding),
      identity: verified.identity.id,
      assurance: 'L2',
      variant: verified.variant,
      authorization: { challenge: verified.challenge, signature: verified.signature },
    };
    await consume(mode.commonDir, verified.challenge, verified.signature, verified.identity.id, () =>
      new TrustStore(options.trustBaseDir).put(entry),
    );
    return { entry, verified };
  });
}

export interface BindingDiff {
  changed: string[];
  added: string[];
  removed: string[];
}
export interface TrustState {
  trusted: boolean;
  mode: AuthzMode['mode'];
  assurance: 'L1' | 'L2' | null;
  identity: string | null;
  reason: string | null;
  /** Locators that differ from the recorded binding (only when a previous binding was recorded). */
  binding?: BindingDiff;
  /** Locators that could not be read (reason `binding_unverifiable`). */
  unverifiable?: string[];
}

const noBindingDiff = { changed: [], added: [], removed: [] };

/**
 * What a person should read about the trust of a workspace. The single classification that every surface
 * (gates, exec, doctor, installer status, Autofoker continuity, MCP status) presents. Only `trusted` and
 * `not_applicable` are positive. Legacy `foker trust --revoke` deletes the record, so it reads as `missing`.
 */
export type TrustStatus =
  | 'trusted'
  | 'missing'
  | 'revoked'
  | 'binding_changed'
  | 'binding_missing'
  | 'binding_unverifiable'
  | 'invalid_signature'
  | 'commands_changed'
  | 'not_applicable'
  | 'invalid';

const SIGNATURE_REASONS = new Set([
  'signature_invalid',
  'signer_mismatch',
  'key_invalid',
  'trust_unsigned',
  'algorithm_not_allowed',
  'namespace_mismatch',
]);

/** Maps the real state of a trust check to its status. `null` means the check itself could not run. */
export function trustStatus(state: TrustState | null, hasRunChecks: boolean): TrustStatus {
  if (!hasRunChecks) return 'not_applicable';
  if (!state) return 'invalid';
  if (state.trusted) return 'trusted';
  const reason = state.reason ?? '';
  if (reason === 'untrusted') return 'missing';
  if (reason === 'identity_revoked') return 'revoked';
  if (reason === 'binding_changed' || reason === 'binding_missing' || reason === 'binding_unverifiable') return reason;
  if (SIGNATURE_REASONS.has(reason)) return 'invalid_signature';
  if (reason === 'commands_changed' || reason === 'config_changed') return 'commands_changed';
  return 'invalid';
}
/** Does the validation config contain commands (`run`) whose trust matters? Builtin-only configs have none. */
export const hasRunChecks = (validation: {
  checks?: Record<string, unknown>;
  measures?: Record<string, unknown>;
}): boolean =>
  [...Object.values(validation.checks ?? {}), ...Object.values(validation.measures ?? {})].some(
    (c) => Boolean(c) && typeof c === 'object' && 'run' in (c as object),
  );
export const isPositiveTrust = (status: TrustStatus): boolean => status === 'trusted' || status === 'not_applicable';

/** Message for people when trust is not valid, with the renewal command. Never grants anything. */
export function trustDenialMessage(state: TrustState, prefix = 'Workspace no confiado'): string {
  const renew =
    state.mode === 'enforced'
      ? 'renueva con una autorización firmada («foker auth challenge trust.grant --identity <id>» y «foker trust --authorization <desafío> --signature <firma>»)'
      : 'una persona debe ejecutar «foker trust» en un terminal para renovarla';
  if (state.reason === 'binding_missing')
    return `${prefix}: la confianza se concedió antes de ligarla a la definición efectiva de los comandos (scripts, gestor de paquetes y configuración); ${renew}.`;
  if (state.reason === 'identity_revoked')
    return `${prefix}: la identidad que concedió la confianza fue revocada; ${renew}.`;
  if (trustStatus(state, true) === 'invalid_signature')
    return `${prefix}: la firma de la confianza no es válida (${state.reason}); ${renew}.`;
  if (trustStatus(state, true) === 'commands_changed')
    return `${prefix}: cambiaron los comandos o la configuración de validación desde que se concedió la confianza; ${renew}.`;
  if (state.reason === 'binding_unverifiable')
    return `${prefix}: no se puede comprobar la definición efectiva de los comandos porque no se pudo leer ${(state.unverifiable ?? []).slice(0, 4).join(', ') || 'una entrada'}; corrige los permisos o el error de lectura (no se concede ni se conserva confianza sin poder verificarla).`;
  if (state.reason === 'binding_changed') {
    const b = state.binding;
    const list = b ? [...b.changed, ...b.added, ...b.removed] : [];
    const shown = list.slice(0, 6).join(', ') + (list.length > 6 ? `, … (+${list.length - 6})` : '');
    return `${prefix}: cambió la definición efectiva de los comandos autorizados${shown ? ` (${shown})` : ''}; ${renew}.`;
  }
  return prefix;
}

/**
 * ¿Está confiado el workspace para estos comandos? En enforced verifica la firma de la entrada y que la
 * identidad siga activa (una revocación retira la confianza). ADR-056: la entrada debe llevar, además, el
 * binding de los comandos efectivos y coincidir con el actual. `bindingRoot` es el árbol donde se ejecutan los
 * comandos si difiere de la raíz cuya confianza se consulta (gates sobre un snapshot).
 */
export async function trustState(
  root: string,
  commandsHash: string,
  options: TrustOptions & { mode?: AuthzMode; bindingRoot?: string } = {},
): Promise<TrustState> {
  const mode = options.mode ?? (await resolveAuthz(root, withBase(options)));
  const store = new TrustStore(options.trustBaseDir);
  const bindingRoot = options.bindingRoot ?? root;
  const currentBinding = async (): Promise<CommandBinding | null> => {
    try {
      const loaded = await loadConfig(bindingRoot, options.configPath ? { configPath: options.configPath } : {});
      return await resolveCommandBinding(bindingRoot, loaded.config.validation);
    } catch {
      return null;
    }
  };
  /** Compares a recorded binding with the current one; null when they match. */
  const bindingDenial = async (
    recorded: { binding_digest?: string; binding_sources?: Record<string, string> },
    current?: CommandBinding | null,
  ): Promise<{ reason: string; binding?: BindingDiff; unverifiable?: string[] } | null> => {
    if (typeof recorded.binding_digest !== 'string' || !recorded.binding_digest) return { reason: 'binding_missing' };
    const now = current === undefined ? await currentBinding() : current;
    if (now?.unverifiable?.length) return { reason: 'binding_unverifiable', unverifiable: now.unverifiable };
    if (now && now.digest === recorded.binding_digest) return null;
    const previous = recorded.binding_sources;
    return {
      reason: 'binding_changed',
      ...(previous && typeof previous === 'object'
        ? { binding: now ? diffBindingSources(previous, bindingSources(now)) : noBindingDiff }
        : {}),
    };
  };
  if (mode.mode === 'legacy') {
    const entry = await store.find(root);
    if (!entry || entry.commands_hash !== commandsHash)
      return { trusted: false, mode: 'legacy', assurance: null, identity: null, reason: 'untrusted' };
    const denial = await bindingDenial(entry);
    if (denial) return { trusted: false, mode: 'legacy', assurance: null, identity: null, ...denial };
    return { trusted: true, mode: 'legacy', assurance: 'L1', identity: null, reason: null };
  }
  const canonical = await realpath(root);
  const entry = (await store.entries()).find((e) => e.root_realpath === canonical) as Partial<TrustEntryV2> | undefined;
  const deny = (reason: string, binding?: BindingDiff, unverifiable?: string[]): TrustState => ({
    trusted: false,
    mode: 'enforced',
    assurance: null,
    identity: null,
    reason,
    ...(binding ? { binding } : {}),
    ...(unverifiable ? { unverifiable } : {}),
  });
  if (!entry) return deny('untrusted');
  if (entry.schema !== TRUST_SCHEMA_V2 || !entry.authorization) return deny('trust_unsigned');
  if (entry.commands_hash !== commandsHash) return deny('commands_changed');
  try {
    const c = entry.authorization.challenge;
    const { subject, binding } = await trustSubjectWithBinding(root, options.configPath);
    if (subject.commands_hash !== commandsHash) return deny('commands_changed');
    if (c.operation !== 'trust.grant' || c.repo_id !== mode.repo_id || c.worktree_id !== mode.worktree_id)
      return deny('trust_foreign');
    const signed = c.subject as Partial<TrustSubject>;
    if (typeof signed.binding_digest !== 'string' || !signed.binding_digest) return deny('binding_missing');
    // The binding is compared on its own so the reason says what changed; the rest of the subject as before.
    if (diffCanonical({ ...c.subject, binding_digest: null }, { ...subject, binding_digest: null }).length)
      return deny('config_changed');
    const identity = mode.state.identities.get(c.authorizer.identity);
    if (!identity) return deny('identity_unknown');
    const unusable = identityUsable(identity, 'trust.grant', mode.repo_id, (options.now ?? Date.now)());
    if (unusable) return deny(unusable);
    // La caducidad del desafío limita su consumo, no la vigencia de la confianza concedida.
    await verifyWithIdentity(c, entry.authorization.signature, identity, mode.profile, options);
    // `binding_sources` is unsigned explanatory metadata: it never decides anything.
    const denial = await bindingDenial(
      {
        binding_digest: signed.binding_digest,
        ...(entry.binding_sources ? { binding_sources: entry.binding_sources } : {}),
      },
      options.bindingRoot && options.bindingRoot !== root ? undefined : binding,
    );
    if (denial) return deny(denial.reason, denial.binding, denial.unverifiable);
    return { trusted: true, mode: 'enforced', assurance: 'L2', identity: identity.id, reason: null };
  } catch (error) {
    return deny(error instanceof AuthorizationError ? error.reason : 'trust_invalid');
  }
}

/** Opciones de trust a partir de las de un consumidor (gates, exec, MCP). */
export function trustOptions(
  o: { trustBaseDir?: string | undefined; configPath?: string | undefined },
  bindingRoot?: string,
): TrustOptions & { bindingRoot?: string } {
  return {
    ...(bindingRoot ? { bindingRoot } : {}),
    ...(o.trustBaseDir ? { trustBaseDir: o.trustBaseDir } : {}),
    ...(o.configPath ? { configPath: o.configPath } : {}),
  };
}

/** Sustituto de `TrustStore.isTrusted` para los consumidores (gates, exec, MCP). */
export async function isTrustedAuthorized(
  root: string,
  commandsHash: string,
  options: TrustOptions & { bindingRoot?: string } = {},
): Promise<boolean> {
  return (await trustState(root, commandsHash, options)).trusted;
}

/**
 * Legacy (L1) trust of the current commands with their binding. Programmatic equivalent of a confirmed
 * `foker trust`: it refuses `mcp` as origin and is never reachable from an agent tool.
 */
export async function approveLegacyTrust(
  root: string,
  options: { trustBaseDir?: string; configPath?: string; approvedBy?: string; origin?: string } = {},
): Promise<{ commandsHash: string; binding: CommandBinding }> {
  const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  const binding = await resolveCommandBinding(root, loaded.config.validation);
  assertBindingVerifiable(binding);
  await new TrustStore(options.trustBaseDir).approve(root, loaded.commandsHash, options.approvedBy, options.origin, {
    digest: binding.digest,
    sources: bindingSources(binding),
  });
  return { commandsHash: loaded.commandsHash, binding };
}
