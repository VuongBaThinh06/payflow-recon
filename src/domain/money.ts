/**
 * Section 1 — integer-only money math. See specs/reconciliation-spec.md §1.
 */
import type { FeeSplit } from './types.js';

export type { FeeSplit } from './types.js';

/** 10 000 bps = 100%. */
export const BPS_DENOMINATOR = 10_000;

const BPS_DENOMINATOR_BIG = 10_000n;
const HALF_BPS_DENOMINATOR_BIG = 5_000n;

/**
 * Split `totalCents` into a platform fee (rounded half-up) and the merchant net.
 *
 * The fee is computed with BigInt so `totalCents * platformFeeBps` cannot lose
 * precision; the net is derived by subtraction so the two parts always sum to
 * `totalCents` exactly.
 *
 * @throws RangeError if `totalCents` is not a non-negative safe integer, or
 *   `platformFeeBps` is not an integer in `0..10000`. Messages name only the
 *   offending parameter and never echo input values.
 */
export function calculateFeeSplit(totalCents: number, platformFeeBps: number): FeeSplit {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
    throw new RangeError('totalCents must be a non-negative safe integer');
  }
  if (!Number.isInteger(platformFeeBps) || platformFeeBps < 0 || platformFeeBps > BPS_DENOMINATOR) {
    throw new RangeError(`platformFeeBps must be an integer between 0 and ${BPS_DENOMINATOR}`);
  }

  // Normalize -0 to +0 (it passes validation but would leak into outputs).
  const normalizedTotalCents = totalCents === 0 ? 0 : totalCents;

  // Half-up rounding in pure integer arithmetic: floor((a * b + d/2) / d).
  // Operands are non-negative, so BigInt truncating division == floor.
  const platformFeeCents = Number(
    (BigInt(normalizedTotalCents) * BigInt(platformFeeBps) + HALF_BPS_DENOMINATOR_BIG) / BPS_DENOMINATOR_BIG,
  );
  const merchantNetCents = normalizedTotalCents - platformFeeCents;

  return { totalCents: normalizedTotalCents, platformFeeCents, merchantNetCents };
}
