/**
 * FTIE-3 · Modelo de autorización: operaciones protegidas, tipos de identidad, perfiles de seguridad y
 * niveles de garantía (ADR-048, docs/fsde/ftie-3.md).
 *
 * Nada de este archivo prueba identidad por sí mismo: describe qué exige cada operación. La prueba es una
 * firma SSHSIG verificada contra el registro (sshsig.ts, registry.ts).
 */
import { FokerError } from '@foker/core';

/** Niveles de garantía. L0 y L1 no distinguen a una persona de un agente bajo la misma cuenta. */
export type AssuranceLevel = 'L0' | 'L1' | 'L2' | 'L3';

export const LEVELS: Record<AssuranceLevel, { mechanism: string; guarantees: string; not: string }> = {
  L0: {
    mechanism: 'Identidad declarativa (actor cli:<usuario>, API)',
    guarantees: 'Registro de quién dice ser el actor',
    not: 'Nada sobre identidad, presencia ni intención; cualquier proceso la declara',
  },
  L1: {
    mechanism: 'Confirmación interactiva (TTY) e integridad local',
    guarantees: 'Evita errores accidentales de un agente cooperativo',
    not: 'No distingue persona de agente: un pseudo-terminal o la API la satisfacen (R3c, R4)',
  },
  L2: {
    mechanism: 'Firma SSHSIG de un desafío con una credencial registrada (L2a software, L2b FIDO2)',
    guarantees: 'Que el poseedor de la credencial firmó exactamente ese desafío; con FIDO2, presencia (UP) y PIN (UV)',
    not: 'Intervención humana si la clave es accesible al agente (sin passphrase o en ssh-agent sin confirmación); comprensión del contenido',
  },
  L3: {
    mechanism: 'Credencial aislada, verificación de usuario y verificador externo confiable',
    guarantees: 'Pantalla y verificador fuera del alcance de un proceso del mismo usuario',
    not: 'No implementado en FTIE-3: solo el contrato. Exigirlo falla cerrado',
  },
};

export const IDENTITY_TYPES = ['developer', 'approver', 'policy_admin', 'agent', 'ci', 'external_verifier'] as const;
export type IdentityType = (typeof IDENTITY_TYPES)[number];
/** Tipos que representan a una persona. Una identidad CI o de agente nunca se presenta como humana. */
export const HUMAN_TYPES: readonly IdentityType[] = ['developer', 'approver', 'policy_admin'];

export const OPERATIONS = [
  'task.approve',
  'task.reject',
  'task.unblock',
  'task.scope_expand',
  'item.resume',
  'trust.grant',
  'trust.revoke',
  'policy.change',
  'registry.genesis',
  'registry.add',
  'registry.update',
  'registry.revoke',
  'security.level',
] as const;
export type Operation = (typeof OPERATIONS)[number];

export type SubjectKind = 'task' | 'item' | 'trust' | 'registry' | 'policy';

export interface OperationSpec {
  subject: SubjectKind;
  /** Solo una identidad humana (developer, approver, policy_admin) puede autorizarla. */
  humanOnly: boolean;
  /** Estado de tarea exigido (operaciones de tarea). */
  state?: 'AWAITING_APPROVAL' | 'BLOCKED';
}

export const OPERATION_SPECS: Record<Operation, OperationSpec> = {
  'task.approve': { subject: 'task', humanOnly: true, state: 'AWAITING_APPROVAL' },
  'task.reject': { subject: 'task', humanOnly: false, state: 'AWAITING_APPROVAL' },
  'task.unblock': { subject: 'task', humanOnly: true, state: 'BLOCKED' },
  'task.scope_expand': { subject: 'task', humanOnly: true, state: 'BLOCKED' },
  // Leaving a pause of the backlog. It is not assigned on its own: see `IMPLIED_BY`.
  'item.resume': { subject: 'item', humanOnly: true },
  'trust.grant': { subject: 'trust', humanOnly: false },
  'trust.revoke': { subject: 'trust', humanOnly: false },
  // Interfaz para FTIE-4: aprobar cambios de política o configuración protegida.
  'policy.change': { subject: 'policy', humanOnly: true },
  'registry.genesis': { subject: 'registry', humanOnly: true },
  'registry.add': { subject: 'registry', humanOnly: true },
  'registry.update': { subject: 'registry', humanOnly: true },
  // La auto-revocación (la propia credencial se retira) se admite aunque el firmante no sea admin.
  'registry.revoke': { subject: 'registry', humanOnly: false },
  'security.level': { subject: 'registry', humanOnly: true },
};

/**
 * Operations that no identity lists: they belong to whoever holds another one. Who may unblock a task may resume a
 * paused item, so registries signed before `item.resume` existed need no change.
 */
export const IMPLIED_BY: Partial<Record<Operation, Operation>> = { 'item.resume': 'task.unblock' };

/** Operaciones que cada tipo de identidad puede tener asignadas. */
export const TYPE_OPERATIONS: Record<IdentityType, readonly Operation[]> = {
  approver: ['task.approve', 'task.reject', 'task.unblock', 'task.scope_expand'],
  developer: ['task.reject', 'trust.grant', 'trust.revoke', 'registry.revoke'],
  policy_admin: [
    'policy.change',
    'registry.genesis',
    'registry.add',
    'registry.update',
    'registry.revoke',
    'security.level',
    'trust.grant',
    'trust.revoke',
  ],
  // CI: automatización con permisos delimitados; nunca operaciones reservadas a personas.
  ci: ['trust.grant', 'task.reject', 'registry.revoke'],
  // El agente se identifica (solicitante), pero no autoriza nada protegido.
  agent: [],
  // Atesta L3 en etapas posteriores; no autoriza operaciones.
  external_verifier: [],
};

/**
 * Perfiles de seguridad. `legacy` = sin registro (L0/L1, compatibilidad). `standard` y `high` exigen
 * firma para las operaciones protegidas y snapshot para aprobar.
 */
export const PROFILES = ['legacy', 'standard', 'high'] as const;
export type Profile = (typeof PROFILES)[number];
export const PROFILE_RANK: Record<Profile, number> = { legacy: 0, standard: 1, high: 2 };

export interface ProfileRequirement {
  level: AssuranceLevel;
  /** Exige credencial FIDO2 (`sk-*`) con verificación de usuario (UV) en operaciones humanas. */
  fido2: 'none' | 'presence' | 'verification';
  /** Aislamiento mínimo de la evidencia que respalda la operación. */
  isolation: 'any' | 'snapshot';
}

export function requirement(profile: Profile, operation: Operation): ProfileRequirement {
  if (profile === 'legacy') return { level: 'L1', fido2: 'none', isolation: 'any' };
  const spec = OPERATION_SPECS[operation];
  const low = profile === 'standard' && operation === 'task.reject';
  return {
    level: low ? 'L1' : 'L2',
    fido2: profile === 'high' && spec.humanOnly ? 'verification' : 'none',
    isolation: operation === 'task.approve' ? 'snapshot' : 'any',
  };
}

/** Rechazo de autorización con motivo estable (`reason`) para JSON y pruebas. */
export class AuthorizationError extends FokerError {
  readonly reason: string;
  readonly details: string[];
  constructor(reason: string, message: string, details: string[] = []) {
    super('FKR-POL-010', `authz/${reason}: ${message}`);
    this.name = 'AuthorizationError';
    this.reason = reason;
    this.details = details;
  }
}

export function isOperation(value: unknown): value is Operation {
  return typeof value === 'string' && (OPERATIONS as readonly string[]).includes(value);
}
