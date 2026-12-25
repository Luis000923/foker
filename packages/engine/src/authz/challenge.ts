/**
 * FTIE-3 · Authorization Challenge Engine: contrato `foker.authz/1`.
 *
 * El mensaje firmado son los bytes exactos del archivo del desafío: JSON canónico (canonical.ts) más un
 * salto de línea. Separación de dominios en dos niveles: el namespace SSHSIG (`foker-authz-v1`) y el campo
 * `domain` del propio desafío. Cualquier campo distinto (operación, repositorio, intento, árbol, evidencia,
 * política, nonce…) produce otros bytes y, por tanto, otra firma.
 */
import { randomBytes } from 'node:crypto';
import { type CanonicalValue, canonicalJson, sha256 } from '../integrity/canonical.js';
import { AuthorizationError, type IdentityType, isOperation, type Operation, PROFILES, type Profile } from './model.js';

export const AUTHZ_PROTOCOL = 'foker.authz/1';
export const CHALLENGE_DOMAIN = 'foker.authz.challenge/1';
/** Vigencia por defecto y máxima de un desafío. */
export const DEFAULT_TTL_S = 900;
export const MAX_TTL_S = 3600;
/** Desfase de reloj tolerado al comprobar `issued_at`. */
export const CLOCK_SKEW_S = 60;

export interface TaskSubject {
  kind: 'task';
  task_id: string;
  attempt: number;
  state: string;
  /** Hash del último evento del ledger: liga la autorización a la versión exacta del estado. */
  state_version: string;
  evidence: null | {
    ref: string;
    /** `evidence_digest` sellado (v2) o null si la evidencia es legacy. */
    digest: string | null;
    ledger_hash: string | null;
    revision: number | null;
    mode: string | null;
    integrity: string;
  };
  candidate: null | { tree: string; manifest_digest: string };
  base_commit: string | null;
  policy_digest: string;
  config_digest: string;
  commands_hash: string;
  protected: { path: string; class: string }[];
}

/** A paused item of the backlog. `pause` is the digest of that exact pause: a later one needs another signature. */
export interface ItemSubject {
  kind: 'item';
  item_id: string;
  title: string;
  pause: string;
}

export interface TrustSubject {
  kind: 'trust';
  root_realpath: string;
  commands_hash: string;
  config_digest: string;
  policy_digest: string;
  commands: string[];
  /** ADR-056: digest of the command binding (effective definitions of the validation commands). */
  binding_digest: string;
}

export interface RegistrySubject {
  kind: 'registry';
  /** Digest de la última entrada del registro (null en el génesis). */
  registry_head: string | null;
  seq: number;
}

export interface PolicySubject {
  kind: 'policy';
  /** Interfaz para FTIE-4: árbol y manifiesto del cambio de política que se autoriza. */
  base_commit: string | null;
  tree: string;
  manifest_digest: string;
  paths: string[];
}

export type Subject = TaskSubject | ItemSubject | TrustSubject | RegistrySubject | PolicySubject;

export interface AuthzChallenge {
  protocol: typeof AUTHZ_PROTOCOL;
  domain: typeof CHALLENGE_DOMAIN;
  operation: Operation;
  profile: Profile;
  repo_id: string;
  worktree_id: string | null;
  subject: Subject;
  params: { [key: string]: CanonicalValue };
  /** Declarativo: quién pidió la operación. No prueba nada (L0). */
  requester: { actor: string; identity: string | null };
  /** Identidad registrada que debe firmar. */
  authorizer: { identity: string; type: IdentityType };
  nonce: string;
  issued_at: string;
  expires_at: string;
}

export interface SignedAuthorization {
  challenge: AuthzChallenge;
  /** Firma SSHSIG armada sobre `challengeBytes(challenge)`. */
  signature: string;
}

/** Bytes firmados: JSON canónico + LF. */
export function challengeBytes(challenge: AuthzChallenge): Buffer {
  return Buffer.from(`${canonicalJson(challenge)}\n`, 'utf8');
}

export function challengeDigest(challenge: AuthzChallenge): string {
  return sha256(challengeBytes(challenge));
}

/** 128 bits de `crypto.randomBytes` en base64url. */
export function newNonce(): string {
  return randomBytes(16).toString('base64url');
}

const isoSeconds = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

export function buildChallenge(input: {
  operation: Operation;
  profile: Profile;
  repo_id: string;
  worktree_id: string | null;
  subject: Subject;
  params?: { [key: string]: CanonicalValue };
  requester: { actor: string; identity?: string | null };
  authorizer: { identity: string; type: IdentityType };
  now: number;
  ttlSeconds?: number;
  nonce?: string;
}): AuthzChallenge {
  const ttl = input.ttlSeconds ?? DEFAULT_TTL_S;
  if (!Number.isSafeInteger(ttl) || ttl < 30 || ttl > MAX_TTL_S)
    throw new AuthorizationError('ttl_invalid', `La vigencia debe estar entre 30 y ${MAX_TTL_S} s`);
  return {
    protocol: AUTHZ_PROTOCOL,
    domain: CHALLENGE_DOMAIN,
    operation: input.operation,
    profile: input.profile,
    repo_id: input.repo_id,
    worktree_id: input.worktree_id,
    subject: input.subject,
    params: input.params ?? {},
    requester: { actor: input.requester.actor, identity: input.requester.identity ?? null },
    authorizer: input.authorizer,
    nonce: input.nonce ?? newNonce(),
    issued_at: isoSeconds(input.now),
    expires_at: isoSeconds(input.now + ttl * 1000),
  };
}

/**
 * Lee un desafío desde los bytes de su archivo. Debe estar exactamente en forma canónica: así lo que se
 * firmó y lo que se verifica son los mismos bytes, sin reinterpretaciones.
 */
export function parseChallenge(text: string): AuthzChallenge {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AuthorizationError('challenge_invalid', 'El desafío no es JSON');
  }
  const c = value as AuthzChallenge;
  if (
    !c ||
    typeof c !== 'object' ||
    c.protocol !== AUTHZ_PROTOCOL ||
    c.domain !== CHALLENGE_DOMAIN ||
    !isOperation(c.operation) ||
    !(PROFILES as readonly string[]).includes(c.profile) ||
    typeof c.repo_id !== 'string' ||
    typeof c.nonce !== 'string' ||
    !/^[A-Za-z0-9_-]{22}$/.test(c.nonce) ||
    typeof c.issued_at !== 'string' ||
    typeof c.expires_at !== 'string' ||
    !c.subject ||
    !c.authorizer ||
    typeof c.authorizer.identity !== 'string'
  )
    throw new AuthorizationError('challenge_invalid', 'El desafío no cumple foker.authz/1');
  let canonical: string;
  try {
    canonical = `${canonicalJson(c)}\n`;
  } catch {
    throw new AuthorizationError('challenge_invalid', 'El desafío contiene valores no canónicos');
  }
  if (canonical !== text)
    throw new AuthorizationError('challenge_noncanonical', 'El desafío no está en forma canónica');
  return c;
}

/** Comprueba la ventana temporal. */
export function checkFreshness(challenge: AuthzChallenge, now: number): void {
  const issued = Date.parse(challenge.issued_at);
  const expires = Date.parse(challenge.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued)
    throw new AuthorizationError('challenge_invalid', 'Ventana temporal inválida');
  if (expires - issued > MAX_TTL_S * 1000) throw new AuthorizationError('ttl_invalid', 'Vigencia superior a la máxima');
  if (issued > now + CLOCK_SKEW_S * 1000)
    throw new AuthorizationError('challenge_future', 'Desafío emitido en el futuro');
  if (now >= expires) throw new AuthorizationError('challenge_expired', 'Desafío caducado');
}

/** Lista de campos (ruta JSON) en los que dos valores canónicos difieren. */
export function diffCanonical(a: unknown, b: unknown, path = ''): string[] {
  if (canonicalJson(a ?? null) === canonicalJson(b ?? null)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys]
      .sort()
      .flatMap((k) =>
        diffCanonical((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k),
      );
  }
  return [path || '(raíz)'];
}

/** Resumen legible de lo que se autoriza. La persona lo lee antes de firmar. */
export function describeChallenge(challenge: AuthzChallenge, extra: string[] = []): string {
  const s = challenge.subject;
  const lines = [
    `Operación:   ${challenge.operation}  (perfil ${challenge.profile})`,
    `Firmante:    ${challenge.authorizer.identity} (${challenge.authorizer.type})`,
    `Solicitante: ${challenge.requester.actor} (declarativo)`,
    `Repositorio: ${challenge.repo_id}`,
    `Worktree:    ${challenge.worktree_id ?? '-'}`,
  ];
  if (s.kind === 'task') {
    lines.push(
      `Tarea:       ${s.task_id}  intento ${s.attempt}  estado ${s.state}`,
      `Árbol:       ${s.candidate?.tree ?? '(sin evidencia sellada)'}`,
      `Manifiesto:  ${s.candidate?.manifest_digest ?? '-'}`,
      `Evidencia:   ${s.evidence ? `${s.evidence.ref} (${s.evidence.integrity}, ${s.evidence.mode ?? 'legacy'})` : '-'}`,
      `Base:        ${s.base_commit ?? '-'}`,
    );
    for (const p of s.protected) lines.push(`Protegido:   ${p.path} [${p.class}]`);
  } else if (s.kind === 'item') {
    lines.push(`Elemento:    ${s.item_id}  ${s.title}`, `Pausa:       ${s.pause}`);
  } else if (s.kind === 'trust') {
    lines.push(
      `Raíz:        ${s.root_realpath}`,
      `Comandos:    ${s.commands.join(', ') || '(ninguno)'}`,
      `Hash:        ${s.commands_hash}`,
    );
  } else if (s.kind === 'registry') {
    lines.push(`Registro:    cabeza ${s.registry_head ?? '(génesis)'}  entrada ${s.seq}`);
  } else {
    lines.push(`Política:    árbol ${s.tree}`, ...s.paths.map((p) => `  ${p}`));
  }
  if (Object.keys(challenge.params).length) lines.push(`Parámetros:  ${canonicalJson(challenge.params)}`);
  lines.push(...extra, `Caduca:      ${challenge.expires_at}`, `SHA-256:     ${challengeDigest(challenge)}`);
  return `${lines.join('\n')}\n`;
}
