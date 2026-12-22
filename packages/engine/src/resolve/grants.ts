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
import { loadConfig } from '../config.js';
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
  /** Bundle identifier (`bndl_…`): grants created together in one human confirmation share it. */
  bundle?: string;
  /** Globs excluded from `paths` (the grant never covers a path matching any of them). */
  exclusions?: string[];
  /** Risks the person accepted, shown in `approvals list` and in the confirmation summary. */
  risks?: string;
  /** Validation commands hash at creation: the grant stops applying when the commands change (ADR-056). Always set on new grants. */
  commands_hash?: string;
  /**
   * Planned work this grant is reserved for: only the task begun for that item, with the same description and
   * scope, may use it. Any other task is ignored by the grant, even one changing exactly the same paths.
   */
  item?: GrantItem;
  /** BLAKE3 canónico de las condiciones (todo salvo `uses`, `revoked_at` y el propio digest). */
  digest: string;
}

/** Binding of a grant to one planned item: its id and the hashes of its task description and scope. */
export interface GrantItem {
  id: string;
  /** Hash of the description its task is begun with. */
  work: string;
  /** Hash of its task scope (sorted paths). */
  scope: string;
}

/** The work a task was begun for, as {@link GrantItem} binds it. */
export function itemBinding(work: { item_id: string; description: string; scope: string[] }): GrantItem {
  return {
    id: work.item_id,
    work: hashCanonicalJson(JSON.stringify(work.description)),
    scope: hashCanonicalJson(JSON.stringify([...work.scope].sort())),
  };
}

/**
 * Whether `task` may use `grant`. A grant without item binding applies to any task (ADR-051); one reserved for
 * a planned item applies only to the task begun for that item, unchanged (same description and scope).
 */
export function grantAppliesTo(
  grant: ApprovalGrant,
  task: { item_id?: string | null; description: string; scope: { paths: string[] } },
): boolean {
  if (!grant.item) return true;
  if (!task.item_id || task.item_id !== grant.item.id) return false;
  const bound = itemBinding({ item_id: task.item_id, description: task.description, scope: task.scope.paths });
  return bound.work === grant.item.work && bound.scope === grant.item.scope;
}

const isGrantItem = (value: unknown): value is GrantItem => {
  const i = value as GrantItem;
  return !!i && typeof i.id === 'string' && !!i.id && typeof i.work === 'string' && typeof i.scope === 'string';
};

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
    (g.bundle === undefined || typeof g.bundle === 'string') &&
    (g.risks === undefined || typeof g.risks === 'string') &&
    (g.commands_hash === undefined || typeof g.commands_hash === 'string') &&
    (g.item === undefined || isGrantItem(g.item)) &&
    (g.exclusions === undefined || (Array.isArray(g.exclusions) && g.exclusions.every((p) => typeof p === 'string'))) &&
    typeof g.digest === 'string'
  );
}

/** Motivo por el que una preautorización no es aplicable ahora (null si lo es). */
export function grantInvalidity(
  grant: ApprovalGrant,
  context: { repo: string; policyHash: string; now: number; commandsHash?: string },
): string | null {
  if (grantDigest(grant) !== grant.digest) return 'tampered';
  if (grant.revoked_at) return 'revoked';
  if (!sameRepo(grant.repo, context.repo)) return 'other_repo';
  if (grant.policy_hash !== context.policyHash) return 'policy_changed';
  // Fail closed (ADR-056): a grant is only valid while the validation commands it was granted under are
  // unchanged. Grants created before the binding existed have no hash and can no longer be proven safe.
  if (grant.commands_hash === undefined) return 'commands_unbound';
  if (grant.commands_hash !== context.commandsHash) return 'commands_changed';
  const expires = Date.parse(grant.expires_at);
  if (!Number.isFinite(expires) || expires <= context.now) return 'expired';
  const created = Date.parse(grant.created_at);
  if (!Number.isFinite(created) || created > context.now + 60_000) return 'future';
  if (expires - created > MAX_GRANT_TTL_MS) return 'ttl_exceeded';
  if (grant.max_uses !== null && grant.uses >= grant.max_uses) return 'exhausted';
  return null;
}

export function grantCovers(grant: ApprovalGrant, category: GrantCategory, path: string): boolean {
  return (
    grant.categories.includes(category) &&
    matchGlobs(path, grant.paths) &&
    !(grant.exclusions?.length && matchGlobs(path, grant.exclusions))
  );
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
  exclusions?: string[];
  risks?: string;
  commandsHash?: string;
  item?: GrantItem;
}

/** One entry of a bundle: every field is explicit (expiry and risks are mandatory). */
export interface BundleEntryInput {
  categories: GrantCategory[];
  paths: string[];
  exclusions?: string[];
  reason: string;
  risks: string;
  ttlMs: number;
  maxUses: number | null;
  /** Reserves the entry for one planned item (see {@link ApprovalGrant.item}); exactly one use. */
  item?: GrantItem;
}
export interface CreateBundleInput {
  root: string;
  entries: BundleEntryInput[];
  createdBy: string;
  policy: GrantPolicy;
  origin: 'cli' | 'mcp' | 'api';
  commandsHash: string;
  now?: number;
}
/** Upper bound of entries in one confirmation: a longer list is not something a person can review. */
export const MAX_BUNDLE_ENTRIES = 8;

/** Rejects globs that are not specific enough to be authorized (see {@link BROAD}). */
export function assertGrantablePath(path: string, policy: GrantPolicy): void {
  // A literal first segment is required (`docs/**`, `package.json`): `**/*.json`, `*/**` or `src*/**`
  // would authorize paths the person did not name.
  if (
    BROAD.test(path) ||
    path.startsWith('/') ||
    path.split('/').includes('..') ||
    /[*?[{]/.test(path.split('/')[0] ?? '')
  )
    throw new FokerError('FKR-INP-001', `Ruta demasiado amplia o fuera del repositorio: ${path}`);
  if (matchGlobs(path, policy.protected_paths) || matchGlobs(path, policy.secret_globs))
    throw new FokerError('FKR-POL-010', `Ruta protegida o de secretos: no se puede preautorizar (${path})`);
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
  /** Validates one grant request and builds the signed-by-digest record (no I/O besides `realpath`). */
  private async build(
    input: Omit<CreateGrantInput, 'maxUses'> & { maxUses?: number | null; bundle?: string },
  ): Promise<ApprovalGrant> {
    if (input.origin === 'mcp') throw new FokerError('FKR-POL-010', 'MCP nunca puede crear preautorizaciones');
    if (!/^cli:.+/.test(input.createdBy))
      throw new FokerError('FKR-INP-001', 'Una preautorización exige actor humano cli:<usuario>');
    const categories = [...new Set(input.categories)].sort() as GrantCategory[];
    if (!categories.length || !categories.every((c) => (GRANT_CATEGORIES as readonly string[]).includes(c)))
      throw new FokerError('FKR-INP-001', `Categorías admitidas: ${GRANT_CATEGORIES.join(', ')}`);
    const clean = (list: string[]) => [...new Set(list.map((p) => p.trim()).filter(Boolean))].sort();
    const paths = clean(input.paths);
    if (!paths.length) throw new FokerError('FKR-INP-001', 'Indica las rutas autorizadas (--paths)');
    for (const path of paths) assertGrantablePath(path, input.policy);
    const exclusions = clean(input.exclusions ?? []);
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0 || input.ttlMs > MAX_GRANT_TTL_MS)
      throw new FokerError('FKR-INP-001', 'La caducidad debe estar entre 1 minuto y 30 días');
    const maxUses = input.maxUses ?? null;
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1))
      throw new FokerError('FKR-INP-001', '--max-uses debe ser un entero positivo');
    const reason = input.reason.trim();
    if (!reason) throw new FokerError('FKR-INP-001', 'Indica el motivo (--reason)');
    const risks = input.risks?.trim();
    if (input.item !== undefined) {
      if (!isGrantItem(input.item)) throw new FokerError('FKR-INP-001', 'Elemento de la preautorización mal formado');
      // A grant reserved for one item serves exactly one approval: the task begun for it.
      if (maxUses !== 1) throw new FokerError('FKR-INP-001', 'Una preautorización de un elemento admite un solo uso');
    }
    if (input.bundle && !risks) throw new FokerError('FKR-INP-001', 'Cada entrada del bundle declara sus riesgos');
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
      ...(input.bundle ? { bundle: input.bundle } : {}),
      ...(exclusions.length ? { exclusions } : {}),
      ...(risks ? { risks } : {}),
      ...(input.item ? { item: { id: input.item.id, work: input.item.work, scope: input.item.scope } } : {}),
      commands_hash: input.commandsHash ?? (await loadConfig(input.root)).commandsHash,
    };
    return { ...body, digest: grantDigest(body) };
  }
  async create(input: CreateGrantInput): Promise<ApprovalGrant> {
    const grant = await this.build(input);
    await this.locked(async () => this.write([...(await this.entries()), grant]));
    return grant;
  }
  /**
   * Creates several compatible grants in one confirmation. All entries are validated before anything is
   * written, then appended in a single atomic write: either the whole bundle exists or none of it does.
   */
  async createBundle(input: CreateBundleInput): Promise<ApprovalGrant[]> {
    if (input.origin === 'mcp') throw new FokerError('FKR-POL-010', 'MCP nunca puede crear preautorizaciones');
    if (!input.entries.length || input.entries.length > MAX_BUNDLE_ENTRIES)
      throw new FokerError('FKR-INP-001', `Un bundle admite entre 1 y ${MAX_BUNDLE_ENTRIES} entradas`);
    const bundle = `bndl_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const grants: ApprovalGrant[] = [];
    for (const entry of input.entries)
      grants.push(
        await this.build({
          root: input.root,
          categories: entry.categories,
          paths: entry.paths,
          exclusions: entry.exclusions ?? [],
          reason: entry.reason,
          risks: entry.risks,
          ttlMs: entry.ttlMs,
          maxUses: entry.maxUses,
          createdBy: input.createdBy,
          policy: input.policy,
          origin: input.origin,
          commandsHash: input.commandsHash,
          ...(entry.item ? { item: entry.item } : {}),
          bundle,
          ...(input.now !== undefined ? { now: input.now } : {}),
        }),
      );
    await this.locked(async () => this.write([...(await this.entries()), ...grants]));
    return grants;
  }
  /** Revocar solo reduce permisos: cualquier punto de entrada puede hacerlo. Idempotente. */
  async revoke(id: string, now = Date.now()): Promise<ApprovalGrant> {
    return (await this.revokeAll(id, now))[0] as ApprovalGrant;
  }
  /** Revokes a grant (`grt_…`) or every grant of a bundle (`bndl_…`) in one write. Idempotent. */
  async revokeAll(id: string, now = Date.now()): Promise<ApprovalGrant[]> {
    return this.locked(async () => {
      const entries = await this.entries();
      const hits = entries.filter((g) => (id.startsWith('bndl_') ? g.bundle === id : g.id === id));
      if (!hits.length) throw new FokerError('FKR-INP-001', `Preautorización desconocida: ${id}`);
      for (const grant of hits) grant.revoked_at ??= new Date(now).toISOString();
      await this.write(entries);
      return hits;
    });
  }
  /**
   * Consume un uso de cada preautorización indicada si sigue siendo válida bajo el lock del almacén.
   * Devuelve false (sin escribir nada) si alguna dejó de valer entretanto.
   */
  async consume(
    ids: string[],
    context: { repo: string; policyHash: string; now: number; commandsHash?: string },
    task?: Parameters<typeof grantAppliesTo>[1],
  ): Promise<boolean> {
    return this.locked(async () => {
      const entries = await this.entries();
      const used = ids.map((id) => entries.find((g) => g.id === id));
      // Re-checked under the lock: a grant reserved for another item is never consumed by this task.
      if (
        used.some((g) => !g || grantInvalidity(g, context) !== null || (g.item && (!task || !grantAppliesTo(g, task))))
      )
        return false;
      for (const g of used as ApprovalGrant[]) g.uses += 1;
      await this.write(entries);
      return true;
    });
  }
}
