/**
 * Issue #24 · Preautorizaciones humanas (ADR-051).
 *
 * Una preautorización es una decisión humana previa y acotada: «las tareas de este repositorio pueden
 * cambiar estas rutas por este motivo hasta esta fecha sin volver a preguntarme». El motor de resolución
 * (resolve.ts) la aplica de forma determinista; nunca la crea ni la amplía.
 *
 * Límites deliberados:
 * - Solo categorías reversibles y de riesgo medio (`dependency_change`, `approval_path`). Borrados fuera de
 *   alcance, cambios previos a begin, rutas protegidas, secretos y baselines alteradas siempre son humanos.
 * - Vinculada a la raíz real del repositorio y al hash de la política vigente (`approval_required`,
 *   `protected_paths`, `secret_globs`): si cambia la política, deja de valer.
 * - Caducidad obligatoria (máximo 30 días) y número de usos opcional.
 * - Se guarda fuera del workspace (como `trust.json`). Igual que el resto de garantías L0/L1 locales, no
 *   resiste a un proceso del mismo usuario que reescriba el archivo de forma coordinada: el digest detecta
 *   ediciones parciales, no falsificaciones (T13/T17). En modo `enforced` (registro de autorización) el
 *   motor no aplica preautorizaciones: `task.approve` exige un desafío firmado.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { FokerError, hashCanonicalJson, matchGlobs } from '@foker/core';
import { withLock } from '../tasks/storage.js';

export const GRANT_CATEGORIES = ['dependency_change', 'approval_path'] as const;
export type GrantCategory = (typeof GRANT_CATEGORIES)[number];
/** Caducidad máxima de una preautorización. */
export const MAX_GRANT_TTL_MS = 30 * 24 * 3600_000;

export interface ApprovalGrant {
  schema: 'foker.grant/1';
  id: string;
  repo: string;
  categories: GrantCategory[];
  paths: string[];
  policy_hash: string;
  reason: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  max_uses: number | null;
  uses: number;
  revoked_at: string | null;
  /** BLAKE3 canónico de las condiciones (todo salvo `uses`, `revoked_at` y el propio digest). */
  digest: string;
}

export interface GrantPolicy {
  approval_required: { paths: string[]; dependency_changes: boolean; file_deletions_outside_scope: boolean };
  protected_paths: string[];
  secret_globs: string[];
}

const hash = (value: unknown) => hashCanonicalJson(JSON.stringify(value));

/** Hash de la parte de la política que decide qué exige aprobación y qué no puede tocarse nunca. */
export function policyHash(policy: GrantPolicy): string {
  return hash({
    approval_required: {
      paths: [...policy.approval_required.paths].sort(),
      dependency_changes: policy.approval_required.dependency_changes,
      file_deletions_outside_scope: policy.approval_required.file_deletions_outside_scope,
    },
    protected_paths: [...policy.protected_paths].sort(),
    secret_globs: [...policy.secret_globs].sort(),
  });
}

function conditions(grant: Omit<ApprovalGrant, 'digest'> & { digest?: string }) {
  const { uses: _u, revoked_at: _r, digest: _d, ...rest } = grant;
  return rest;
}
export function grantDigest(grant: Omit<ApprovalGrant, 'digest'> & { digest?: string }): string {
  return hash(conditions(grant));
}

function isGrant(value: unknown): value is ApprovalGrant {
  const g = value as ApprovalGrant;
  return (
    !!g &&
    g.schema === 'foker.grant/1' &&
    typeof g.id === 'string' &&
    typeof g.repo === 'string' &&
    Array.isArray(g.categories) &&
    g.categories.every((c) => (GRANT_CATEGORIES as readonly string[]).includes(c)) &&
    Array.isArray(g.paths) &&
    g.paths.every((p) => typeof p === 'string') &&
    typeof g.policy_hash === 'string' &&
    typeof g.expires_at === 'string' &&
    typeof g.uses === 'number' &&
    (g.max_uses === null || typeof g.max_uses === 'number') &&
    typeof g.digest === 'string'
  );
}

/** Motivo por el que una preautorización no es aplicable ahora (null si lo es). */
export function grantInvalidity(
  grant: ApprovalGrant,
  context: { repo: string; policyHash: string; now: number },
): string | null {
  if (grantDigest(grant) !== grant.digest) return 'tampered';
  if (grant.revoked_at) return 'revoked';
  if (!sameRepo(grant.repo, context.repo)) return 'other_repo';
  if (grant.policy_hash !== context.policyHash) return 'policy_changed';
  const expires = Date.parse(grant.expires_at);
  if (!Number.isFinite(expires) || expires <= context.now) return 'expired';
  const created = Date.parse(grant.created_at);
  if (!Number.isFinite(created) || created > context.now + 60_000) return 'future';
  if (expires - created > MAX_GRANT_TTL_MS) return 'ttl_exceeded';
  if (grant.max_uses !== null && grant.uses >= grant.max_uses) return 'exhausted';
  return null;
}

export function grantCovers(grant: ApprovalGrant, category: GrantCategory, path: string): boolean {
  return grant.categories.includes(category) && matchGlobs(path, grant.paths);
}

export interface CreateGrantInput {
  root: string;
  categories: GrantCategory[];
  paths: string[];
  reason: string;
  ttlMs: number;
  maxUses?: number | null;
  createdBy: string;
  policy: GrantPolicy;
  /** Punto de entrada: MCP nunca crea preautorizaciones. */
  origin: 'cli' | 'mcp' | 'api';
  now?: number;
}

/**
 * Wildcards equivalent to "everything" (only `*` and `/`, starting with `*`): a grant must name what it
 * authorizes. A single character class keeps the match linear (no nested quantifiers, CodeQL js/redos).
 */
const BROAD = /^\*[*/]*$/;
/** En Windows el sistema de archivos no distingue mayúsculas: `realpath` no normaliza el caso. */
const sameRepo = (a: string, b: string) =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export class GrantStore {
  readonly path: string;
  constructor(
    baseDir = process.platform === 'win32'
      ? (process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'))
      : (process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config')),
  ) {
    this.path = join(baseDir, 'foker', 'approval-grants.json');
  }
  /** Entradas bien formadas; las ilegibles se ignoran (falla cerrado: sin preautorización). */
  async entries(): Promise<ApprovalGrant[]> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      return Array.isArray(raw) ? raw.filter(isGrant) : [];
    } catch {
      return [];
    }
  }
  async forRepo(root: string): Promise<ApprovalGrant[]> {
    const repo = await realpath(root);
    return (await this.entries()).filter((g) => sameRepo(g.repo, repo));
  }
  private locked<T>(body: () => Promise<T>): Promise<T> {
    return withLock(`${this.path}.lock`, body, { waitMs: 5_000, busy: 'Almacén de preautorizaciones ocupado' });
  }
  private async write(entries: ApprovalGrant[]) {
    await mkdir(join(this.path, '..'), { recursive: true });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temp, this.path);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  async create(input: CreateGrantInput): Promise<ApprovalGrant> {
    if (input.origin === 'mcp') throw new FokerError('FKR-POL-010', 'MCP nunca puede crear preautorizaciones');
    if (!/^cli:.+/.test(input.createdBy))
      throw new FokerError('FKR-INP-001', 'Una preautorización exige actor humano cli:<usuario>');
    const categories = [...new Set(input.categories)].sort() as GrantCategory[];
    if (!categories.length || !categories.every((c) => (GRANT_CATEGORIES as readonly string[]).includes(c)))
      throw new FokerError('FKR-INP-001', `Categorías admitidas: ${GRANT_CATEGORIES.join(', ')}`);
    const paths = [...new Set(input.paths.map((p) => p.trim()).filter(Boolean))].sort();
    if (!paths.length) throw new FokerError('FKR-INP-001', 'Indica las rutas autorizadas (--paths)');
    for (const path of paths) {
      // Exige un primer segmento literal (`docs/**`, `package.json`): `**/*.json`, `*/**` o `src*/**`
      // autorizarían rutas que la persona no ha nombrado.
      if (
        BROAD.test(path) ||
        path.startsWith('/') ||
        path.split('/').includes('..') ||
        /[*?[{]/.test(path.split('/')[0] ?? '')
      )
        throw new FokerError('FKR-INP-001', `Ruta demasiado amplia o fuera del repositorio: ${path}`);
      if (matchGlobs(path, input.policy.protected_paths) || matchGlobs(path, input.policy.secret_globs))
        throw new FokerError('FKR-POL-010', `Ruta protegida o de secretos: no se puede preautorizar (${path})`);
    }
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0 || input.ttlMs > MAX_GRANT_TTL_MS)
      throw new FokerError('FKR-INP-001', 'La caducidad debe estar entre 1 minuto y 30 días');
    const maxUses = input.maxUses ?? null;
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1))
      throw new FokerError('FKR-INP-001', '--max-uses debe ser un entero positivo');
    const reason = input.reason.trim();
    if (!reason) throw new FokerError('FKR-INP-001', 'Indica el motivo (--reason)');
    const now = input.now ?? Date.now();
    const body: Omit<ApprovalGrant, 'digest'> = {
      schema: 'foker.grant/1',
      id: `grt_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
      repo: await realpath(input.root),
      categories,
      paths,
      policy_hash: policyHash(input.policy),
      reason,
      created_by: input.createdBy,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + input.ttlMs).toISOString(),
      max_uses: maxUses,
      uses: 0,
      revoked_at: null,
    };
    const grant: ApprovalGrant = { ...body, digest: grantDigest(body) };
    await this.locked(async () => this.write([...(await this.entries()), grant]));
    return grant;
  }
  /** Revocar solo reduce permisos: cualquier punto de entrada puede hacerlo. Idempotente. */
  async revoke(id: string, now = Date.now()): Promise<ApprovalGrant> {
    return this.locked(async () => {
      const entries = await this.entries();
      const grant = entries.find((g) => g.id === id);
      if (!grant) throw new FokerError('FKR-INP-001', `Preautorización desconocida: ${id}`);
      grant.revoked_at ??= new Date(now).toISOString();
      await this.write(entries);
      return grant;
    });
  }
  /**
   * Consume un uso de cada preautorización indicada si sigue siendo válida bajo el lock del almacén.
   * Devuelve false (sin escribir nada) si alguna dejó de valer entretanto.
   */
  async consume(ids: string[], context: { repo: string; policyHash: string; now: number }): Promise<boolean> {
    return this.locked(async () => {
      const entries = await this.entries();
      const used = ids.map((id) => entries.find((g) => g.id === id));
      if (used.some((g) => !g || grantInvalidity(g, context) !== null)) return false;
      for (const g of used as ApprovalGrant[]) g.uses += 1;
      await this.write(entries);
      return true;
    });
  }
}
