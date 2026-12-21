import { FokerError } from '@foker/engine';

/**
 * Exact decimal money. Amounts are bigint counts of 1e-15 currency units, so a price with up to
 * nine decimals per million tokens times an integer token count is exact (no float drift).
 * Amounts are serialized as plain decimal strings ("0.000123").
 */
export const MONEY_SCALE_DIGITS = 15;
const SCALE = 10n ** BigInt(MONEY_SCALE_DIGITS);
const DECIMAL = /^(\d{1,15})(?:\.(\d{1,15}))?$/;

/** Parses a non-negative decimal string or finite number into scaled units. */
export function parseMoney(value: string | number, name = 'amount'): bigint {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new FokerError('FKR-INP-001', `${name}: invalid amount`);
    // Shortest round-trip representation; exponents are expanded below.
    text = value.toString();
    if (/e/i.test(text)) text = value.toFixed(MONEY_SCALE_DIGITS).replace(/0+$/, '').replace(/\.$/, '');
  } else text = value.trim();
  const match = DECIMAL.exec(text);
  if (!match) throw new FokerError('FKR-INP-001', `${name}: invalid amount "${String(value).slice(0, 40)}"`);
  const whole = BigInt(match[1] ?? '0');
  const fraction = BigInt((match[2] ?? '').padEnd(MONEY_SCALE_DIGITS, '0'));
  return whole * SCALE + fraction;
}

/** Renders scaled units as a decimal string without trailing zeros. */
export function formatMoney(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / SCALE;
  const fraction = (abs % SCALE).toString().padStart(MONEY_SCALE_DIGITS, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Cost of `tokens` at `pricePerMillion` (decimal), exact. */
export function costOfTokens(tokens: number, pricePerMillion: string | number): bigint {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new FokerError('FKR-INP-001', 'tokens: invalid count');
  const price = parseMoney(pricePerMillion, 'price');
  const product = BigInt(tokens) * price;
  // price has 15 decimals per 1e6 tokens: divide by 1e6. Remainders below 1e-15 are kept by rounding half up.
  const quotient = product / 1_000_000n;
  const remainder = product % 1_000_000n;
  return remainder * 2n >= 1_000_000n ? quotient + 1n : quotient;
}

/** Applies a decimal ratio (0..1000) to an amount, rounding half up. */
export function scaleMoney(units: bigint, ratio: string | number): bigint {
  const r = parseMoney(ratio, 'ratio');
  const product = units * r;
  const quotient = product / SCALE;
  return (product % SCALE) * 2n >= SCALE ? quotient + 1n : quotient;
}

export function sumMoney(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const v of values) total += v;
  return total;
}
