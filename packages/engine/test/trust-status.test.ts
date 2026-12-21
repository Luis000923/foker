import { describe, expect, it } from 'vitest';
import {
  hasRunChecks,
  isPositiveTrust,
  type TrustState,
  type TrustStatus,
  trustDenialMessage,
  trustStatus,
} from '../src/authz/trust.js';

const denied = (reason: string | null, extra: Partial<TrustState> = {}): TrustState => ({
  trusted: false,
  mode: 'legacy',
  assurance: null,
  identity: null,
  reason,
  ...extra,
});

describe('trustStatus', () => {
  const table: [string, TrustStatus][] = [
    ['untrusted', 'missing'],
    ['identity_revoked', 'revoked'],
    ['binding_changed', 'binding_changed'],
    ['binding_missing', 'binding_missing'],
    ['binding_unverifiable', 'binding_unverifiable'],
    ['signature_invalid', 'invalid_signature'],
    ['signer_mismatch', 'invalid_signature'],
    ['key_invalid', 'invalid_signature'],
    ['trust_unsigned', 'invalid_signature'],
    ['algorithm_not_allowed', 'invalid_signature'],
    ['namespace_mismatch', 'invalid_signature'],
    ['commands_changed', 'commands_changed'],
    ['config_changed', 'commands_changed'],
    ['trust_foreign', 'invalid'],
    ['identity_unknown', 'invalid'],
    ['identity_suspended', 'invalid'],
    ['registry_missing', 'invalid'],
    ['registry_invalid', 'invalid'],
    ['trust_invalid', 'invalid'],
    ['anything_else', 'invalid'],
    [null as unknown as string, 'invalid'],
  ];
  it.each(table)('maps the real reason %s to %s', (reason, status) => {
    expect(trustStatus(denied(reason), true)).toBe(status);
  });

  it('maps trusted, not applicable and a check that could not run', () => {
    expect(trustStatus({ ...denied(null), trusted: true, assurance: 'L1' }, true)).toBe('trusted');
    expect(trustStatus(denied('untrusted'), false)).toBe('not_applicable');
    expect(trustStatus(null, false)).toBe('not_applicable');
    expect(trustStatus(null, true)).toBe('invalid');
  });

  it('only trusted and not_applicable are positive', () => {
    for (const [, status] of table) expect(isPositiveTrust(status)).toBe(false);
    expect(isPositiveTrust('trusted')).toBe(true);
    expect(isPositiveTrust('not_applicable')).toBe(true);
  });

  it('detects commands with run, ignoring builtin-only configurations', () => {
    expect(hasRunChecks({ checks: { a: { builtin: 'secret-scan' } } })).toBe(false);
    expect(hasRunChecks({ checks: {} })).toBe(false);
    expect(hasRunChecks({})).toBe(false);
    expect(hasRunChecks({ checks: { a: { builtin: 'secret-scan' }, b: { run: ['npm', 'test'] } } })).toBe(true);
  });

  it('explains revoked, invalid signature and changed commands, with the renewal path', () => {
    expect(trustDenialMessage(denied('identity_revoked'))).toMatch(/revocada/);
    expect(trustDenialMessage(denied('signature_invalid', { mode: 'enforced' }))).toMatch(/firma.*no es válida/);
    expect(trustDenialMessage(denied('commands_changed'))).toMatch(/cambiaron los comandos/);
    expect(trustDenialMessage(denied('commands_changed'))).toContain('foker trust');
  });
});
