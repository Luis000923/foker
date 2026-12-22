/**
 * FTIE-6.1 · Publicación de attestations en `refs/notes/foker-attest` con compare-and-swap (FPC-002).
 *
 * `git notes add` lee el árbol de notas, añade la nota y mueve la ref sin comprobar su valor anterior: dos
 * procesos concurrentes terminan con código 0 y el segundo borra la nota del primero. Aquí cada intento:
 *   1. lee el OID actual de la ref (o su ausencia) — vista consistente;
 *   2. copia ese OID a una ref temporal propia de la operación (`refs/notes/foker-tmp/<uuid>`);
 *   3. lee la nota del commit en esa vista: idéntica → ya publicada; distinta → conflicto tipado, nunca se
 *      sobrescribe; ausente → `git notes --ref=<temporal> add` (Git conserva el resto de notas, el fanout y
 *      el formato de objetos, SHA-1 o SHA-256);
 *   4. `git update-ref refs/notes/foker-attest <nuevo> <anterior>` (vacío si no existía): falla si otro
 *      proceso movió la ref entretanto;
 *   5. ante un conflicto CAS identificado, reintenta desde el paso 1 con la ref nueva (acotado). Cualquier
 *      otro error se propaga sin reintentar.
 * No toma locks de Foker: la exclusión la da el CAS de Git, igual en todos los worktrees del repositorio y en
 * Linux, macOS y Windows. La ref temporal se borra al terminar; si el proceso muere, queda una ref inocua
 * bajo `refs/notes/foker-tmp/` que nunca se lee como attestation.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthorizationError } from '../authz/model.js';
import { faultPoint } from '../tasks/storage.js';
import { gitOptional, gitRaw } from './git-io.js';

export const NOTES_REF = 'refs/notes/foker-attest';
const TEMP_PREFIX = 'refs/notes/foker-tmp/';
/** Intentos máximos ante conflictos CAS (contención entre procesos). */
export const NOTE_MAX_ATTEMPTS = 16;
/** Mensajes de Git sin traducir: la clasificación de errores no depende del idioma del usuario. */
const C_LOCALE = { LC_ALL: 'C', LANGUAGE: 'C' };

export interface NotePublication {
  outcome: 'published' | 'already_present';
  /** Intentos realizados (1 sin contención). */
  attempts: number;
  /** Conflictos CAS identificados y reconstruidos. */
  conflicts: number;
  /** OID de la ref de notas que contiene la nota. */
  notes_oid: string;
  duration_ms: number;
}

export interface PublishOptions {
  maxAttempts?: number;
  /** Prueba: se ejecuta tras construir el nuevo árbol de notas y antes del CAS (barreras deterministas). */
  beforeCas?: () => Promise<void>;
  /** Test hook: runs after a failed CAS and before the failure is classified (lets a test release a lock). */
  afterCasFailure?: () => Promise<void>;
}

/** El texto de la nota del commit en una ref de notas concreta, o `null` si no hay. */
async function noteIn(root: string, notesRef: string, commit: string): Promise<string | null> {
  const run = await gitRaw(root, ['notes', `--ref=${notesRef}`, 'show', commit], { allow: [1], env: C_LOCALE });
  if (run.code !== 0) return null;
  try {
    return STRICT_UTF8.decode(run.stdout);
  } catch {
    // UTF-8 inválido nunca es una attestation canónica: un marcador que no puede igualar ningún texto
    // evita que `U+FFFD` haga parecer iguales dos notas con bytes distintos.
    return `\u0000invalid-utf8:${run.stdout.toString('hex')}`;
  }
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Nota publicada del commit en la ref oficial (lectura actual), o `null`. */
export async function publishedNote(root: string, commit: string): Promise<string | null> {
  return noteIn(root, NOTES_REF, commit);
}

async function refOid(root: string, ref: string): Promise<string | null> {
  return gitOptional(root, ['rev-parse', '--verify', '-q', ref]);
}

/** Lock de la ref de notas presente ahora (files o reftable): contención transitoria, no un fallo de permisos. */
async function refLocked(root: string): Promise<boolean> {
  const common = await gitOptional(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return false;
  for (const lock of [`${NOTES_REF}.lock`, 'packed-refs.lock', 'reftable/tables.list.lock']) {
    if (
      await stat(join(common, lock)).then(
        () => true,
        () => false,
      )
    )
      return true;
  }
  return false;
}

const CAS_FAILURE = /but expected|reference already exists|cannot lock ref|unable to create .*\.lock|file exists/i;

/**
 * Git names the lock it could not take. A held lock of the notes ref (or of packed-refs/reftable) is contention
 * by itself: the holder may release it before `refLocked` looks, without moving the ref when its own CAS failed.
 */
const HELD_LOCK =
  /unable to create '[^']*(?:refs\/notes\/foker-attest\.lock|packed-refs\.lock|reftable\/tables\.list\.lock)': file exists/i;

/** True when a failed `update-ref` message shows that another process held the ref's lock at that moment. */
export function heldLockMessage(message: string): boolean {
  return HELD_LOCK.test(message.replaceAll('\\', '/'));
}

/**
 * Publica `text` como nota de `commit` en `refs/notes/foker-attest` con compare-and-swap. Idempotente: si la
 * misma nota ya está, no cambia nada. Nunca sobrescribe una nota distinta.
 * @throws {AuthorizationError} `attestation_conflict` (nota distinta ya publicada; `details` = texto existente)
 *   o `notes_contention` (reintentos agotados).
 */
export async function publishNote(
  root: string,
  commit: string,
  text: string,
  options: PublishOptions = {},
): Promise<NotePublication> {
  const started = performance.now();
  const max = options.maxAttempts ?? NOTE_MAX_ATTEMPTS;
  // Solo commits existentes: `git notes add` acepta un OID hexadecimal completo aunque el objeto no exista.
  if ((await gitOptional(root, ['cat-file', '-t', commit])) !== 'commit')
    throw new AuthorizationError('notes_publication_failed', `${commit} no es un commit de este repositorio`);
  let conflicts = 0;
  for (let attempt = 1; ; attempt++) {
    const old = await refOid(root, NOTES_REF);
    const temp = `${TEMP_PREFIX}${randomUUID()}`;
    try {
      if (old) await gitRaw(root, ['update-ref', temp, old, ''], { env: C_LOCALE });
      const existing = old ? await noteIn(root, temp, commit) : null;
      const done = (outcome: NotePublication['outcome'], notes_oid: string): NotePublication => ({
        outcome,
        attempts: attempt,
        conflicts,
        notes_oid,
        duration_ms: Math.round(performance.now() - started),
      });
      if (existing !== null) {
        if (existing === text && old) return done('already_present', old);
        throw new AuthorizationError(
          'attestation_conflict',
          `Ya existe una attestation distinta para ${commit} en ${NOTES_REF}: no se sobrescribe`,
          [existing],
        );
      }
      await gitRaw(root, ['notes', `--ref=${temp}`, 'add', '-F', '-', commit], { input: text, env: C_LOCALE });
      const next = await refOid(root, temp);
      if (!next) throw new AuthorizationError('notes_publication_failed', `La ref temporal ${temp} no existe`);
      await options.beforeCas?.();
      faultPoint('notes.before-cas');
      try {
        await gitRaw(root, ['update-ref', '-m', `foker: attestation ${commit}`, NOTES_REF, next, old ?? ''], {
          env: C_LOCALE,
        });
      } catch (error) {
        await options.afterCasFailure?.();
        const moved = (await refOid(root, NOTES_REF)) !== old;
        const message = (error as Error).message;
        const identified = moved || heldLockMessage(message) || (CAS_FAILURE.test(message) && (await refLocked(root)));
        if (!identified) throw error;
        conflicts++;
        if (attempt >= max)
          throw new AuthorizationError(
            'notes_contention',
            `${NOTES_REF}: ${conflicts} conflictos CAS en ${attempt} intentos; la attestation no se publicó`,
          );
        // Espera breve con jitter: evita que los mismos procesos choquen en bucle (no es un timeout).
        await delay(randomInt(1, Math.min(2 ** attempt, 64) + 1));
        continue;
      }
      faultPoint('notes.after-cas');
      return done('published', next);
    } finally {
      // Limpieza con reintentos acotados (lock transitorio). Una ref temporal residual es inocua: no la lee
      // ningún verificador y la siguiente publicación usa otro nombre.
      for (let i = 0; i < 3; i++) {
        const removed = await gitRaw(root, ['update-ref', '-d', temp], { allow: [1, 128], env: C_LOCALE }).then(
          async () => !(await refOid(root, temp)),
          () => false,
        );
        if (removed) break;
        await delay(5 * (i + 1));
      }
    }
  }
}
