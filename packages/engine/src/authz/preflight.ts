/**
 * Read-only trust preflight (FKR-POL-010). It answers "will validation block at submit because the workspace is
 * not trusted?" before an agent edits files. It reuses `trustState` and the effective-command binding (ADR-056):
 * it never grants, renews or prompts, and `trustPreflight` itself writes nothing. Granting stays a human act
 * (ADR-050/051). `noticeOnce` stores only a non-authoritative fingerprint so the same warning is not repeated.
 */
import { resolveCommandBinding } from '../command-binding.js';
import { loadConfig } from '../config.js';
import { sha256 } from '../integrity/canonical.js';
import { resolveAuthz } from './authority.js';
import { hasRunChecks, trustState, trustStatus } from './trust.js';

export type PreflightState = 'trusted' | 'missing' | 'stale' | 'not_needed';

export interface TrustPreflight {
  state: PreflightState;
  /** Shared trust classification (same value as doctor and the installer status). */
  trust_status: string;
  reason: string;
  /** Effective-command locators that changed since trust was granted (ADR-056). */
  renewal_needed_for: string[];
  /** Exact command the PERSON runs in a terminal. Empty when nothing is pending. */
  fix: string;
  human_required: boolean;
  /** Stable hash of state, status, changed commands and the commands hash. */
  fingerprint: string;
}

export interface PreflightOptions {
  trustBaseDir?: string | undefined;
  configPath?: string | undefined;
}

const FIX_LEGACY = 'foker trust';
const FIX_ENFORCED =
  'foker auth challenge trust.grant --identity <id> (then: foker trust --authorization <file> --signature <file>)';

/** Never throws and never writes: an unreadable config or record reads as pending. */
export async function trustPreflight(root: string, options: PreflightOptions = {}): Promise<TrustPreflight> {
  const build = (
    state: PreflightState,
    status: string,
    reason: string,
    moved: string[],
    fix: string,
    seed: string,
  ): TrustPreflight => ({
    state,
    trust_status: status,
    reason,
    renewal_needed_for: moved,
    fix,
    human_required: state === 'missing' || state === 'stale',
    fingerprint: sha256(JSON.stringify([state, status, moved, seed])),
  });
  try {
    const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
    // The effective-command digest (ADR-056) is part of the fingerprint, so a changed script warns again even
    // when there is no trust record to diff against.
    const digest = await resolveCommandBinding(root, loaded.config.validation)
      .then((b) => b.digest)
      .catch(() => 'unreadable');
    const seed = `${loaded.commandsHash}:${digest}`;
    const base = {
      ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
    };
    const state = await trustState(root, loaded.commandsHash, base).catch(() => null);
    const status = trustStatus(state, true);
    // `submit` asks for trust also when every check is built in. The preflight says what will happen, so it only
    // reports `not_needed` once a person has trusted a configuration that runs no command.
    if (status === 'trusted')
      return hasRunChecks(loaded.config.validation)
        ? build('trusted', status, 'trusted', [], '', seed)
        : build('not_needed', 'not_applicable', 'trusted, and no validation command runs', [], '', seed);
    const moved = [
      ...(state?.binding?.changed ?? []),
      ...(state?.binding?.added ?? []),
      ...(state?.binding?.removed ?? []),
      ...(state?.unverifiable ?? []),
    ];
    const mode = await resolveAuthz(root, options.trustBaseDir ? { baseDir: options.trustBaseDir } : {}).catch(
      () => null,
    );
    const fix = mode?.mode === 'enforced' ? FIX_ENFORCED : FIX_LEGACY;
    // `missing` is a first grant (nothing recorded, or revoked); every other cause is a renewal of a stale record.
    const kind: PreflightState = status === 'missing' || status === 'revoked' ? 'missing' : 'stale';
    return build(kind, status, state?.reason ?? status, moved, fix, seed);
  } catch (error) {
    return build(
      'missing',
      'invalid',
      `trust could not be determined: ${(error as Error).message}`,
      [],
      FIX_LEGACY,
      '',
    );
  }
}

const NOTICE = {
  es: {
    missing: 'Confianza pendiente: una persona debe ejecutar `{fix}` en un terminal antes de validar',
    stale: 'Confianza caducada: una persona debe renovarla con `{fix}` en un terminal antes de validar',
    tail: 'El trabajo que requiera validación quedará BLOQUEADO al enviar (FKR-POL-010) y solo una persona puede desbloquearlo',
    changed: 'Comandos cambiados',
  },
  en: {
    missing: 'Trust pending: the person must run `{fix}` in a terminal before validation',
    stale: 'Trust is stale: the person must renew it with `{fix}` in a terminal before validation',
    tail: 'Work that needs validation will be BLOCKED at submit (FKR-POL-010) and only a person can unblock it',
    changed: 'Changed commands',
  },
} as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control and bidi characters are removed on purpose.
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * A binding locator for display. Locators derive from repository paths and keys (untrusted): control and bidi
 * characters become spaces and the length is capped, so they cannot rewrite a terminal line or a warning.
 */
export function displayLocator(locator: string): string {
  return locator.replace(UNSAFE_DISPLAY, ' ').slice(0, 120);
}

/** One-line warning for a pending preflight, in the framework language; empty when nothing is pending. */
export function trustPreflightText(pre: TrustPreflight, language: 'es' | 'en' = 'en'): string {
  if (!pre.human_required) return '';
  const t = NOTICE[language];
  const head = (pre.state === 'stale' ? t.stale : t.missing).replace('{fix}', pre.fix);
  const moved = pre.renewal_needed_for.length
    ? ` ${t.changed}: ${pre.renewal_needed_for.slice(0, 4).map(displayLocator).join(', ')}.`
    : '';
  return `${head}.${moved} ${t.tail}.`;
}

export interface PreflightNotice extends TrustPreflight {
  /** Warning text; `null` when no person needs to act. */
  notice: string | null;
}

/**
 * Preflight plus its human text for begin/claim, the moment before an agent edits. The text is returned every
 * time a person must act: a dedupe marker would be shared by every session and host in the worktree, so a notice
 * shown to one agent (or to a run that aborted) would hide it from the next one.
 */
export async function trustPreflightNotice(
  root: string,
  options: PreflightOptions & { language?: 'es' | 'en' } = {},
): Promise<PreflightNotice> {
  const pre = await trustPreflight(root, options);
  return { ...pre, notice: pre.human_required ? trustPreflightText(pre, options.language) : null };
}
