/**
 * FTIE-3 · Authorization Registry: identidades y credenciales públicas como cadena de entradas firmadas.
 *
 * - Cada entrada es un desafío `foker.authz/1` (sujeto `registry`) más su firma. Encadenada por
 *   `prev = digest(entrada anterior)`; el desafío fija ese mismo `registry_head`, así que una entrada no se
 *   puede mover, reordenar ni reutilizar.
 * - El génesis lo firma la propia identidad policy_admin que crea (prueba de posesión). Su digest es el
 *   ancla. Fuentes del ancla: archivo del usuario (`~/.config/foker/authz-anchors.json`, conveniencia
 *   local) y `authorization.anchor` en `foker.config.yaml` (ruta protegida y versionada: raíz de confianza
 *   que viaja con el repositorio y que un verificador externo puede leer de una rama protegida).
 * - Un agente que solo edita archivos locales no puede añadirse como aprobador: necesita una firma de un
 *   policy_admin. Sí puede borrar o sustituir el registro y el ancla local (mismo usuario): por eso, con
 *   ancla en la configuración, la ausencia o el cambio del registro falla cerrado, y la garantía frente a
 *   un proceso del mismo usuario la da un verificador externo (ftie.md §3).
 */
import { constants } from 'node:fs';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalDigest, canonicalJson } from '../integrity/canonical.js';
import { fsyncDir, writeDurable } from '../integrity/evidence.js';
import { renameReplacing, withLock } from '../tasks/storage.js';
import { type AuthzChallenge, challengeBytes } from './challenge.js';
import {
  AuthorizationError,
  HUMAN_TYPES,
  IDENTITY_TYPES,
  type IdentityType,
  IMPLIED_BY,
  isOperation,
  OPERATION_SPECS,
  type Operation,
  PROFILES,
  type Profile,
  requirement,
  TYPE_OPERATIONS,
} from './model.js';
import { parsePublicKey, type VerifiedSignature, verifySignature } from './sshsig.js';

export const REGISTRY_SCHEMA = 'foker.authz-registry/1';

export interface AuthzIdentity {
  id: string;
  type: IdentityType;
  /** Clave pública OpenSSH `tipo base64` (sin comentario). */
  public_key: string;
  fingerprint: string;
  operations: Operation[];
  /** `repo_id` admitidos o `*`. */
  scope: { repos: string[] };
  /** Nivel máximo que esta credencial puede aportar. */
  assurance: 'L2' | 'L3';
  key_options: { verify_required: boolean };
  status: 'active' | 'suspended' | 'revoked';
  valid_from: string;
  valid_until: string | null;
  revocation: null | { at: string; reason: string; by: string };
}

export type RegistryChange =
  | { op: 'genesis'; profile: Profile; identities: AuthzIdentity[] }
  | { op: 'add'; identity: AuthzIdentity }
  | { op: 'update'; identity: AuthzIdentity }
  | { op: 'revoke'; identity_id: string; reason: string }
  | { op: 'profile'; profile: Profile };

export const CHANGE_OPERATION: Record<RegistryChange['op'], Operation> = {
  genesis: 'registry.genesis',
  add: 'registry.add',
  update: 'registry.update',
  revoke: 'registry.revoke',
  profile: 'security.level',
};

export interface RegistryEntry {
  seq: number;
  prev: string | null;
  challenge: AuthzChallenge;
  signature: string;
}

export interface RegistryDoc {
  schema: typeof REGISTRY_SCHEMA;
  repo_id: string;
  entries: RegistryEntry[];
}

export interface RegistryState {
  repo_id: string;
  profile: Profile;
  identities: Map<string, AuthzIdentity>;
  /** Digest de la última entrada. */
  head: string | null;
  genesis: string | null;
  seq: number;
}

export interface VerifyOptions {
  sshKeygen?: string;
}

export const entryDigest = (entry: RegistryEntry) => canonicalDigest(entry);

const ID = /^[a-z0-9][a-z0-9._-]{1,62}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** Normaliza y valida una identidad. Rechaza combinaciones tipo/operación no permitidas. */
export function validateIdentity(raw: unknown): AuthzIdentity {
  const i = raw as Partial<AuthzIdentity>;
  const fail = (m: string) => {
    throw new AuthorizationError('identity_invalid', m);
  };
  if (!i || typeof i !== 'object') return fail('Identidad no es un objeto');
  if (typeof i.id !== 'string' || !ID.test(i.id)) fail('id estable inválido (a-z0-9._-, 2-63)');
  if (!(IDENTITY_TYPES as readonly string[]).includes(i.type as string)) fail(`Tipo desconocido: ${String(i.type)}`);
  const type = i.type as IdentityType;
  const key = parsePublicKey(String(i.public_key ?? ''));
  const ops = Array.isArray(i.operations) ? i.operations : fail('operations debe ser una lista');
  for (const op of ops as unknown[]) {
    if (!isOperation(op)) fail(`Operación desconocida: ${String(op)}`);
    if (!TYPE_OPERATIONS[type].includes(op as Operation)) fail(`El tipo ${type} no puede tener ${String(op)}`);
    if (OPERATION_SPECS[op as Operation].humanOnly && !HUMAN_TYPES.includes(type))
      fail(`${String(op)} está reservada a identidades humanas`);
  }
  const repos = i.scope?.repos;
  if (!Array.isArray(repos) || !repos.length || !repos.every((r) => r === '*' || /^sha256:[0-9a-f]{64}$/.test(r)))
    fail('scope.repos debe listar repo_id o *');
  if (i.assurance !== 'L2' && i.assurance !== 'L3') fail('assurance debe ser L2 o L3');
  if (i.assurance === 'L3') fail('L3 requiere un verificador externo que FTIE-3 no implementa');
  const verifyRequired = Boolean(i.key_options?.verify_required);
  if (verifyRequired && !key.fido2) fail('verify_required solo aplica a claves FIDO2 (sk-*)');
  if (!['active', 'suspended', 'revoked'].includes(i.status as string)) fail('status inválido');
  if (typeof i.valid_from !== 'string' || !ISO.test(i.valid_from)) fail('valid_from debe ser ISO-8601 UTC');
  if (i.valid_until !== null && (typeof i.valid_until !== 'string' || !ISO.test(i.valid_until)))
    fail('valid_until debe ser ISO-8601 UTC o null');
  if (i.fingerprint !== undefined && i.fingerprint !== key.fingerprint) fail('fingerprint no corresponde a la clave');
  return {
    id: i.id as string,
    type,
    public_key: key.line,
    fingerprint: key.fingerprint,
    operations: [...new Set(ops as Operation[])].sort(),
    scope: { repos: [...new Set(repos as string[])].sort() },
    assurance: 'L2',
    key_options: { verify_required: verifyRequired },
    status: i.status as AuthzIdentity['status'],
    valid_from: i.valid_from as string,
    valid_until: (i.valid_until ?? null) as string | null,
    revocation: (i.revocation ?? null) as AuthzIdentity['revocation'],
  };
}

/** ¿Puede esta identidad autorizar `operation` en `repoId` en el instante `at`? */
export function identityUsable(
  identity: AuthzIdentity,
  operation: Operation,
  repoId: string,
  at: number,
): string | null {
  if (identity.status !== 'active') return `identity_${identity.status}`;
  if (at < Date.parse(identity.valid_from)) return 'identity_not_yet_valid';
  if (identity.valid_until && at >= Date.parse(identity.valid_until)) return 'identity_expired';
  if (!identity.operations.includes(IMPLIED_BY[operation] ?? operation)) return 'operation_not_allowed';
  if (!identity.scope.repos.includes('*') && !identity.scope.repos.includes(repoId)) return 'repo_out_of_scope';
  if (OPERATION_SPECS[operation].humanOnly && !HUMAN_TYPES.includes(identity.type)) return 'human_only';
  return null;
}

/** Verifica la firma de un desafío con la credencial de una identidad y los requisitos del perfil. */
export async function verifyWithIdentity(
  challenge: AuthzChallenge,
  signature: string,
  identity: AuthzIdentity,
  profile: Profile,
  options: VerifyOptions = {},
): Promise<VerifiedSignature> {
  const req = requirement(profile, challenge.operation);
  const key = parsePublicKey(identity.public_key);
  if (req.fido2 !== 'none' && !key.fido2)
    throw new AuthorizationError(
      'fido2_required',
      `El perfil ${profile} exige credencial FIDO2 para ${challenge.operation}`,
    );
  if (req.fido2 === 'verification' && !identity.key_options.verify_required)
    throw new AuthorizationError('fido2_required', `El perfil ${profile} exige verify-required (UV)`);
  return verifySignature({
    message: challengeBytes(challenge),
    signature,
    principal: identity.id,
    publicKey: identity.public_key,
    verifyRequired: identity.key_options.verify_required,
    ...(options.sshKeygen ? { sshKeygen: options.sshKeygen } : {}),
  });
}

function changeOf(challenge: AuthzChallenge): RegistryChange {
  const change = challenge.params['change'] as unknown as RegistryChange | undefined;
  if (!change || typeof change !== 'object' || !(change.op in CHANGE_OPERATION))
    throw new AuthorizationError('registry_invalid', 'Entrada sin cambio reconocible');
  if (CHANGE_OPERATION[change.op] !== challenge.operation)
    throw new AuthorizationError('registry_invalid', 'La operación no corresponde al cambio');
  return change;
}

/** Aplica un cambio a un estado (sin verificar firmas). Devuelve el nuevo estado. */
export function applyChange(state: RegistryState, change: RegistryChange, signer: string, at: string): RegistryState {
  const identities = new Map(state.identities);
  switch (change.op) {
    case 'genesis':
      throw new AuthorizationError('registry_invalid', 'Génesis duplicado');
    case 'add': {
      const identity = validateIdentity(change.identity);
      if (identities.has(identity.id)) throw new AuthorizationError('identity_exists', `Ya existe ${identity.id}`);
      if (identity.status !== 'active' || identity.revocation)
        throw new AuthorizationError('identity_invalid', 'Una identidad nueva entra activa');
      identities.set(identity.id, identity);
      break;
    }
    case 'update': {
      const identity = validateIdentity(change.identity);
      const old = identities.get(identity.id);
      if (!old) throw new AuthorizationError('identity_unknown', `No existe ${identity.id}`);
      if (old.status === 'revoked')
        throw new AuthorizationError('identity_revoked', 'Una identidad revocada no se reactiva');
      if (identity.status === 'revoked')
        throw new AuthorizationError('registry_invalid', 'Revocar usa registry.revoke');
      identities.set(identity.id, identity);
      break;
    }
    case 'revoke': {
      const old = identities.get(change.identity_id);
      if (!old) throw new AuthorizationError('identity_unknown', `No existe ${change.identity_id}`);
      if (old.status === 'revoked') throw new AuthorizationError('identity_revoked', 'Ya estaba revocada');
      identities.set(old.id, {
        ...old,
        status: 'revoked',
        revocation: { at, reason: String(change.reason), by: signer },
      });
      break;
    }
    case 'profile': {
      if (!(PROFILES as readonly string[]).includes(change.profile) || change.profile === 'legacy')
        throw new AuthorizationError('profile_invalid', 'Un registro solo admite los perfiles standard o high');
      return { ...state, identities, profile: change.profile };
    }
  }
  const admins = [...identities.values()].filter((i) => i.status === 'active' && i.operations.includes('registry.add'));
  if (!admins.length)
    throw new AuthorizationError('registry_lockout', 'El cambio dejaría el registro sin administrador activo');
  return { ...state, identities };
}

/**
 * Reproduce la cadena desde el génesis verificando enlaces, sujetos y firmas. Cualquier fallo invalida el
 * registro entero (falla cerrado).
 */
export async function replayRegistry(doc: RegistryDoc, options: VerifyOptions = {}): Promise<RegistryState> {
  if (doc?.schema !== REGISTRY_SCHEMA || !Array.isArray(doc.entries) || !doc.entries.length)
    throw new AuthorizationError('registry_invalid', 'Registro vacío o con esquema desconocido');
  let state: RegistryState | null = null;
  let prev: string | null = null;
  for (const [seq, entry] of doc.entries.entries()) {
    const c = entry.challenge;
    if (entry.seq !== seq || entry.prev !== prev)
      throw new AuthorizationError('registry_invalid', `Cadena rota en la entrada ${seq}`);
    if (
      c.subject.kind !== 'registry' ||
      c.subject.registry_head !== prev ||
      c.subject.seq !== seq ||
      c.repo_id !== doc.repo_id
    )
      throw new AuthorizationError('registry_invalid', `Sujeto de la entrada ${seq} no corresponde a la cadena`);
    const change = changeOf(c);
    const at = Date.parse(c.issued_at);
    if (seq === 0) {
      if (change.op !== 'genesis')
        throw new AuthorizationError('registry_invalid', 'La primera entrada debe ser el génesis');
      const identities = new Map<string, AuthzIdentity>();
      for (const raw of change.identities) {
        const identity = validateIdentity(raw);
        if (identities.has(identity.id))
          throw new AuthorizationError('registry_invalid', `Identidad duplicada ${identity.id}`);
        identities.set(identity.id, identity);
      }
      if (
        !(PROFILES as readonly string[]).includes(change.profile) ||
        change.profile === 'legacy' ||
        c.profile !== change.profile
      )
        throw new AuthorizationError('profile_invalid', 'Perfil del génesis inválido');
      const signer = identities.get(c.authorizer.identity);
      if (signer?.type !== 'policy_admin' || c.authorizer.type !== signer.type)
        throw new AuthorizationError('registry_invalid', 'El génesis lo firma una identidad policy_admin que incluye');
      const unusable = identityUsable(signer, 'registry.genesis', doc.repo_id, at);
      if (unusable) throw new AuthorizationError(unusable, 'El firmante del génesis no puede crear el registro');
      await verifyWithIdentity(c, entry.signature, signer, change.profile, options);
      state = { repo_id: doc.repo_id, profile: change.profile, identities, head: null, genesis: null, seq: 0 };
    } else {
      if (!state) throw new AuthorizationError('registry_invalid', 'Falta el génesis');
      if (c.profile !== state.profile)
        throw new AuthorizationError('profile_mismatch', `Entrada ${seq} emitida bajo otro perfil`);
      const signer = state.identities.get(c.authorizer.identity);
      if (!signer || signer.type !== c.authorizer.type)
        throw new AuthorizationError('identity_unknown', `Firmante desconocido en la entrada ${seq}`);
      const selfRevoke = change.op === 'revoke' && change.identity_id === signer.id;
      const unusable = selfRevoke
        ? signer.status === 'active'
          ? null
          : `identity_${signer.status}`
        : identityUsable(signer, c.operation, doc.repo_id, at);
      if (unusable)
        throw new AuthorizationError(unusable, `El firmante de la entrada ${seq} no puede autorizar ${c.operation}`);
      await verifyWithIdentity(c, entry.signature, signer, state.profile, options);
      state = applyChange(state, change, signer.id, c.issued_at);
    }
    prev = entryDigest(entry);
    state = { ...state, head: prev, seq: seq + 1, genesis: state.genesis ?? prev };
  }
  return state as RegistryState;
}

// ── Almacenamiento ──────────────────────────────────────────────────────────

/**
 * FTIE-7.1 · Sección de linealización de confianza. Toda lectura del registro que decida un consumo L2 y toda
 * escritura del registro ocurren bajo `registry.lock` (común a todos los worktrees). Orden global:
 * `registry.lock` → lock de tarea; `withLock` rechaza la adquisición inversa y la reentrada.
 */
export function withRegistryLock<T>(
  commonDir: string,
  body: () => Promise<T>,
  options: { waitMs?: number } = {},
): Promise<T> {
  return withLock(join(authzDir(commonDir), 'registry.lock'), body, {
    ...options,
    order: 'registry',
    busy: 'Registro de autorización ocupado',
  });
}

export function authzDir(commonDir: string): string {
  return join(commonDir, 'foker', 'authz');
}
export function registryPath(commonDir: string): string {
  return join(authzDir(commonDir), 'registry.json');
}
export function defaultBaseDir(): string {
  return process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config');
}
export function anchorsPath(baseDir = defaultBaseDir()): string {
  return join(baseDir, 'foker', 'authz-anchors.json');
}

/** Sustitución atómica y durable: temporal exclusivo con fsync, rename y fsync del directorio. */
export async function replaceDurable(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeDurable(temp, data);
    await renameReplacing(temp, path);
    await fsyncDir(dirname(path));
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export async function readRegistry(commonDir: string): Promise<RegistryDoc | null> {
  try {
    const handle = await open(registryPath(commonDir), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return JSON.parse(await handle.readFile('utf8')) as RegistryDoc;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AuthorizationError('registry_invalid', 'Registro ilegible o enlazado');
  }
}

export async function writeRegistry(commonDir: string, doc: RegistryDoc): Promise<void> {
  await replaceDurable(registryPath(commonDir), `${canonicalJson(doc)}\n`);
}

export async function readAnchors(baseDir?: string): Promise<Record<string, { genesis: string; pinned_at: string }>> {
  try {
    const value = JSON.parse(await readFile(anchorsPath(baseDir), 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, { genesis: string; pinned_at: string }>)
      : {};
  } catch {
    return {};
  }
}

export async function pinAnchor(repoId: string, genesis: string, baseDir?: string, now = Date.now()): Promise<void> {
  const anchors = await readAnchors(baseDir);
  const existing = anchors[repoId];
  if (existing && existing.genesis !== genesis)
    throw new AuthorizationError('anchor_mismatch', 'Ya hay otro ancla para este repositorio; retírala a mano');
  anchors[repoId] = { genesis, pinned_at: new Date(now).toISOString() };
  await replaceDurable(anchorsPath(baseDir), `${canonicalJson(anchors)}\n`);
}
