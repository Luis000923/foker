/**
 * FTIE-3 · Protección contra replay: emisión, consumo único e invalidación de desafíos.
 *
 * Capas, de más a menos fuerte:
 * 1. Vinculación al estado: el desafío de tarea fija `state_version` (hash del último evento) e intento; el de
 *    registro, `registry_head`. Tras aplicar la operación esos valores cambian y la misma firma deja de
 *    corresponder, aunque alguien borre los marcadores locales.
 * 2. Marcador de consumo creado con `O_EXCL` y fsync antes de aplicar la transición: dos procesos nunca
 *    consumen el mismo desafío; el segundo recibe `replay`.
 * 3. Caducidad (`expires_at`) y nonce de 128 bits emitido por Foker (`pending/`).
 *
 * Interrupciones: el marcador se escribe en estado `consuming` antes de la transición y pasa a `applied` o
 * `aborted` después (si la operación falla, según lo que diga `applied`, nunca a ciegas). Un corte entre ambos deja `consuming`: la autorización queda gastada (falla cerrado) y
 * nunca puede reutilizarse, porque la existencia del marcador bloquea el consumo. FTIE-5: `settleMarker`
 * corrige el estado informativo del marcador a partir del ledger de la tarea (fuente de verdad), bajo su
 * lock; si no puede determinarse, queda `consuming` y se informa para intervención humana.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, sha256 } from '../integrity/canonical.js';
import { fsyncDir, writeDurable } from '../integrity/evidence.js';
import { faultPoint } from '../tasks/storage.js';
import { type AuthzChallenge, challengeBytes, challengeDigest } from './challenge.js';
import { AuthorizationError } from './model.js';
import { authzDir, replaceDurable } from './registry.js';

export const CONSUMED_SCHEMA = 'foker.authz-consumed/1';

export interface ConsumedMarker {
  schema: typeof CONSUMED_SCHEMA;
  status: 'consuming' | 'applied' | 'aborted' | 'invalidated';
  challenge_digest: string;
  operation: string;
  signer: string | null;
  signature_digest: string | null;
  at: string;
  reason: string | null;
}

const hex = (digest: string) => digest.replace(/^sha256:/, '');
const pendingPath = (commonDir: string, digest: string) => join(authzDir(commonDir), 'pending', `${hex(digest)}.json`);
const consumedPath = (commonDir: string, digest: string) =>
  join(authzDir(commonDir), 'consumed', `${hex(digest)}.json`);

/** Guarda el desafío emitido (nonce pendiente). Nunca sobrescribe. */
export async function recordPending(commonDir: string, challenge: AuthzChallenge): Promise<string> {
  const digest = challengeDigest(challenge);
  const path = pendingPath(commonDir, digest);
  await mkdir(join(authzDir(commonDir), 'pending'), { recursive: true, mode: 0o700 });
  await writeDurable(path, challengeBytes(challenge).toString('utf8'));
  return path;
}

export async function isPending(commonDir: string, challenge: AuthzChallenge): Promise<boolean> {
  const bytes = await readFile(pendingPath(commonDir, challengeDigest(challenge))).catch(() => null);
  return bytes?.equals(challengeBytes(challenge)) === true;
}

/** Existe un marcador (aunque otro proceso lo esté escribiendo todavía): basta para bloquear el consumo. */
async function markerExists(commonDir: string, digest: string): Promise<boolean> {
  return lstat(consumedPath(commonDir, digest)).then(
    () => true,
    () => false,
  );
}

export async function readMarker(commonDir: string, digest: string): Promise<ConsumedMarker | null> {
  const text = await readFile(consumedPath(commonDir, digest), 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    return JSON.parse(text) as ConsumedMarker;
  } catch {
    return null; // Marcador a medio escribir o ilegible: no es un estado que pueda corregirse aquí.
  }
}

async function createMarker(commonDir: string, marker: ConsumedMarker): Promise<void> {
  await mkdir(join(authzDir(commonDir), 'consumed'), { recursive: true, mode: 0o700 });
  try {
    await writeDurable(consumedPath(commonDir, marker.challenge_digest), `${canonicalJson(marker)}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new AuthorizationError('replay', 'Desafío ya consumido o invalidado');
    throw error;
  }
}

/**
 * Consume un desafío y aplica la operación. `apply` debe ejecutarse bajo el lock del recurso (tarea, trust o
 * registro) para que la comprobación del estado y la transición no se separen.
 */
export async function consume<T>(
  commonDir: string,
  challenge: AuthzChallenge,
  signature: string,
  signer: string,
  apply: () => Promise<T>,
  options: {
    now?: number;
    /**
     * Whether the operation reached its commit point, asked when `apply` fails: a write can fail after it. A probe
     * that throws means "not known": the marker stays `consuming`, spent, and `foker recover` settles it.
     */
    applied?: () => Promise<boolean>;
  } = {},
): Promise<T> {
  const digest = challengeDigest(challenge);
  // Existencia, no contenido: un marcador a medio escribir por el ganador no debe leerse como JSON aquí.
  if (await markerExists(commonDir, digest))
    throw new AuthorizationError('replay', 'Desafío ya consumido o invalidado');
  if (!(await isPending(commonDir, challenge))) {
    // Otro proceso pudo consumirlo y retirar el pendiente entre las dos comprobaciones: eso es un replay.
    if (await markerExists(commonDir, digest))
      throw new AuthorizationError('replay', 'Desafío ya consumido o invalidado');
    throw new AuthorizationError('challenge_not_issued', 'Desafío no emitido por este repositorio o ya retirado');
  }
  const base: ConsumedMarker = {
    schema: CONSUMED_SCHEMA,
    status: 'consuming',
    challenge_digest: digest,
    operation: challenge.operation,
    signer,
    signature_digest: sha256(signature.trim()),
    at: new Date(options.now ?? Date.now()).toISOString(),
    reason: null,
  };
  await createMarker(commonDir, base);
  faultPoint('authz.after-marker');
  let result: T;
  try {
    result = await apply();
    faultPoint('authz.after-apply');
  } catch (error) {
    const applied = options.applied ? await options.applied().catch(() => null) : false;
    if (applied !== null)
      await replaceDurable(
        consumedPath(commonDir, digest),
        `${canonicalJson({ ...base, status: applied ? 'applied' : 'aborted', reason: (error as Error).message.slice(0, 200) })}\n`,
      );
    throw error;
  }
  await replaceDurable(consumedPath(commonDir, digest), `${canonicalJson({ ...base, status: 'applied' })}\n`);
  await unlink(pendingPath(commonDir, digest)).catch(() => {});
  await fsyncDir(join(authzDir(commonDir), 'pending')).catch(() => {});
  return result;
}

/** Invalida un desafío pendiente: no podrá consumirse aunque su firma sea válida. */
export async function invalidate(commonDir: string, digest: string, reason: string, now = Date.now()): Promise<void> {
  await createMarker(commonDir, {
    schema: CONSUMED_SCHEMA,
    status: 'invalidated',
    challenge_digest: digest,
    operation: 'unknown',
    signer: null,
    signature_digest: null,
    at: new Date(now).toISOString(),
    reason,
  });
  await unlink(pendingPath(commonDir, digest)).catch(() => {});
}

export async function listReplayState(commonDir: string): Promise<{
  pending: { digest: string; operation: string; expires_at: string }[];
  consumed: { digest: string; status: ConsumedMarker['status']; operation: string }[];
}> {
  const read = async (sub: string) =>
    (await readdir(join(authzDir(commonDir), sub)).catch(() => [] as string[])).sort();
  const pending = [];
  for (const name of await read('pending')) {
    if (!name.endsWith('.json')) continue;
    const c = await readFile(join(authzDir(commonDir), 'pending', name), 'utf8')
      .then((t) => JSON.parse(t) as AuthzChallenge)
      .catch(() => null);
    if (c) pending.push({ digest: `sha256:${name.slice(0, -5)}`, operation: c.operation, expires_at: c.expires_at });
  }
  const consumed = [];
  for (const name of await read('consumed')) {
    const handle = await open(
      join(authzDir(commonDir), 'consumed', name),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    ).catch(() => null);
    if (!handle) continue;
    try {
      const m = JSON.parse(await handle.readFile('utf8')) as ConsumedMarker;
      consumed.push({ digest: m.challenge_digest, status: m.status, operation: m.operation });
    } catch {
      // Marcador ilegible: se ignora en el listado; el consumo sigue bloqueado por su existencia.
    } finally {
      await handle.close();
    }
  }
  return { pending, consumed };
}

/** FTIE-5: marcadores `consuming` (consumo interrumpido o en curso) con el desafío pendiente, si existe. */
export async function listConsuming(
  commonDir: string,
): Promise<{ marker: ConsumedMarker; challenge: AuthzChallenge | null }[]> {
  const out = [];
  for (const name of (await readdir(join(authzDir(commonDir), 'consumed')).catch(() => [] as string[])).sort()) {
    if (!name.endsWith('.json')) continue;
    const marker = await readFile(join(authzDir(commonDir), 'consumed', name), 'utf8')
      .then((t) => JSON.parse(t) as ConsumedMarker)
      .catch(() => null);
    if (marker?.status !== 'consuming') continue;
    const challenge = await readFile(pendingPath(commonDir, marker.challenge_digest), 'utf8')
      .then((t) => JSON.parse(t) as AuthzChallenge)
      .catch(() => null);
    out.push({ marker, challenge });
  }
  return out;
}

/** FTIE-5: cierra un marcador `consuming` como `applied` o `aborted`. Nunca lo borra: el desafío sigue gastado. */
export async function settleMarker(
  commonDir: string,
  marker: ConsumedMarker,
  status: 'applied' | 'aborted',
  reason: string,
): Promise<void> {
  const current = await readMarker(commonDir, marker.challenge_digest);
  if (current?.status !== 'consuming') return;
  await replaceDurable(
    consumedPath(commonDir, marker.challenge_digest),
    `${canonicalJson({ ...current, status, reason })}\n`,
  );
  if (status === 'applied') {
    await unlink(pendingPath(commonDir, marker.challenge_digest)).catch(() => {});
    await fsyncDir(join(authzDir(commonDir), 'pending')).catch(() => {});
  }
}
