/**
 * FTIE-3 · Cambios del registro: génesis (bootstrap), alta, actualización, revocación y perfil.
 *
 * Bootstrap (ftie-3.md §6):
 * - El primer policy_admin lo crea quien ejecuta el génesis firmándolo con su propia clave (confianza en el
 *   primer uso). Foker no puede distinguir a una persona de un agente en ese momento: la CLI exige TTY y la
 *   guía pide hacerlo fuera de la sesión del agente, pero la API no puede probarlo.
 * - Tras el génesis se fija el ancla local y se propone a la persona fijar `authorization.anchor` en
 *   `foker.config.yaml` (ruta protegida y versionada). Con ese ancla, un registro alternativo creado por un
 *   agente no coincide y falla cerrado.
 * - Añadir aprobadores, revocar o cambiar el perfil exige la firma de un policy_admin del registro vigente,
 *   cumpliendo el perfil vigente (bajar de high a standard exige la credencial FIDO2 con UV que exige high).
 */
import {
  type AuthzMode,
  type AuthzOptions,
  issueChallenge,
  locate,
  resolveAuthz,
  verifyAuthorization,
} from './authority.js';
import { type AuthzChallenge, buildChallenge, checkFreshness, type SignedAuthorization } from './challenge.js';
import { AuthorizationError, type Profile } from './model.js';
import {
  type AuthzIdentity,
  applyChange,
  CHANGE_OPERATION,
  entryDigest,
  identityUsable,
  pinAnchor,
  REGISTRY_SCHEMA,
  type RegistryChange,
  type RegistryDoc,
  readRegistry,
  replayRegistry,
  validateIdentity,
  verifyWithIdentity,
  withRegistryLock,
  writeRegistry,
} from './registry.js';
import { consume, recordPending } from './replay.js';

/** Desafío de génesis. Solo si el repositorio aún no tiene registro. */
export async function genesisChallenge(
  root: string,
  input: { identities: unknown[]; profile: Profile; authorizer: string; requester: string; ttlSeconds?: number },
  options: AuthzOptions = {},
): Promise<{ challenge: AuthzChallenge; path: string }> {
  const where = await locate(root);
  if (await readRegistry(where.commonDir))
    throw new AuthorizationError('registry_exists', 'El repositorio ya tiene registro de autorización');
  if (input.profile === 'legacy') throw new AuthorizationError('profile_invalid', 'El génesis fija standard o high');
  const identities = input.identities.map(validateIdentity);
  const signer = identities.find((i) => i.id === input.authorizer);
  if (signer?.type !== 'policy_admin')
    throw new AuthorizationError('identity_invalid', 'El firmante del génesis debe ser un policy_admin incluido');
  const now = (options.now ?? Date.now)();
  const unusable = identityUsable(signer, 'registry.genesis', where.repo_id, now);
  if (unusable) throw new AuthorizationError(unusable, 'El firmante no puede crear el registro');
  const change: RegistryChange = { op: 'genesis', profile: input.profile, identities };
  const challenge = buildChallenge({
    operation: 'registry.genesis',
    profile: input.profile,
    repo_id: where.repo_id,
    worktree_id: null,
    subject: { kind: 'registry', registry_head: null, seq: 0 },
    params: { change: change as unknown as AuthzChallenge['params'][string] },
    requester: { actor: input.requester },
    authorizer: { identity: signer.id, type: signer.type },
    now,
    ...(input.ttlSeconds ? { ttlSeconds: input.ttlSeconds } : {}),
  });
  return { challenge, path: await recordPending(where.commonDir, challenge) };
}

/** Desafío de cambio para el registro vigente. Valida el cambio en seco antes de emitirlo. */
export async function registryChallenge(
  root: string,
  input: { change: RegistryChange; authorizer: string; requester: string; ttlSeconds?: number },
  options: AuthzOptions = {},
): Promise<{ challenge: AuthzChallenge; path: string; mode: AuthzMode }> {
  const mode = await resolveAuthz(root, options);
  if (mode.mode !== 'enforced')
    throw new AuthorizationError('registry_missing', 'Sin registro: empieza por el génesis');
  if (input.change.op === 'genesis') throw new AuthorizationError('registry_exists', 'El registro ya existe');
  const change = normalizeChange(input.change);
  applyChange(mode.state, change, input.authorizer, new Date().toISOString());
  const issued = await issueChallenge(
    mode,
    {
      operation: CHANGE_OPERATION[change.op],
      subject: { kind: 'registry', registry_head: mode.state.head, seq: mode.state.seq },
      params: { change },
      authorizer: input.authorizer,
      requester: input.requester,
      worktree: false,
      selfService: change.op === 'revoke' && change.identity_id === input.authorizer,
      ...(input.ttlSeconds ? { ttlSeconds: input.ttlSeconds } : {}),
    },
    options,
  );
  return { ...issued, mode };
}

function normalizeChange(change: RegistryChange): RegistryChange {
  if (change.op === 'add' || change.op === 'update')
    return { op: change.op, identity: validateIdentity(change.identity) };
  if (change.op === 'revoke')
    return { op: 'revoke', identity_id: String(change.identity_id), reason: String(change.reason ?? '') };
  return change;
}

/**
 * Aplica un cambio firmado: verifica contra el registro vigente bajo lock, consume el desafío y escribe la
 * nueva cadena de forma durable. El génesis además fija el ancla local.
 */
export async function applyRegistryChange(
  root: string,
  auth: SignedAuthorization,
  options: AuthzOptions = {},
): Promise<{ registry: RegistryDoc; head: string; genesis: string; identities: AuthzIdentity[] }> {
  const where = await locate(root);
  return withRegistryLock(where.commonDir, async () => {
    const c = auth.challenge;
    const change = c.params['change'] as unknown as RegistryChange;
    if (!change || CHANGE_OPERATION[change.op] !== c.operation)
      throw new AuthorizationError('registry_invalid', 'El desafío no describe un cambio de registro');
    let doc: RegistryDoc;
    let signer: string;
    if (change.op === 'genesis') {
      if (await readRegistry(where.commonDir)) throw new AuthorizationError('registry_exists', 'El registro ya existe');
      if (c.repo_id !== where.repo_id) throw new AuthorizationError('repo_mismatch', 'Génesis de otro repositorio');
      const now = (options.now ?? Date.now)();
      checkFreshness(c, now);
      const identities = change.identities.map(validateIdentity);
      const admin = identities.find((i) => i.id === c.authorizer.identity);
      if (admin?.type !== 'policy_admin') throw new AuthorizationError('identity_invalid', 'Firmante no incluido');
      await verifyWithIdentity(c, auth.signature, admin, change.profile, options);
      signer = admin.id;
      doc = {
        schema: REGISTRY_SCHEMA,
        repo_id: where.repo_id,
        entries: [{ seq: 0, prev: null, challenge: c, signature: auth.signature.trim() }],
      };
    } else {
      const mode = await resolveAuthz(root, options);
      if (mode.mode !== 'enforced') throw new AuthorizationError('registry_missing', 'Sin registro');
      const verified = await verifyAuthorization(
        mode,
        auth,
        {
          operation: CHANGE_OPERATION[change.op],
          subject: { kind: 'registry', registry_head: mode.state.head, seq: mode.state.seq },
          worktree: false,
          selfService: change.op === 'revoke' && change.identity_id === c.authorizer.identity,
        },
        options,
      );
      signer = verified.identity.id;
      const current = (await readRegistry(where.commonDir)) as RegistryDoc;
      doc = {
        ...current,
        entries: [
          ...current.entries,
          { seq: mode.state.seq, prev: mode.state.head, challenge: c, signature: verified.signature },
        ],
      };
    }
    // Comprobación final de toda la cadena antes de escribir: nunca se persiste un registro inválido.
    const state = await replayRegistry(doc, options.sshKeygen ? { sshKeygen: options.sshKeygen } : {});
    const written = async () => {
      const last = (await readRegistry(where.commonDir))?.entries.at(-1);
      return last !== undefined && entryDigest(last) === entryDigest(doc.entries.at(-1) as RegistryDoc['entries'][0]);
    };
    await consume(
      where.commonDir,
      c,
      auth.signature,
      signer,
      async () => {
        await writeRegistry(where.commonDir, doc);
        if (change.op === 'genesis')
          await pinAnchor(where.repo_id, entryDigest(doc.entries[0] as RegistryDoc['entries'][0]), options.baseDir);
      },
      { applied: written },
    );
    return {
      registry: doc,
      head: state.head as string,
      genesis: state.genesis as string,
      identities: [...state.identities.values()],
    };
  });
}
