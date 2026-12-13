/**
 * Shared domain types.
 *
 * Money is always an integer number of minor units (`*Cents`); rates are
 * integer basis points (`*Bps`, 10 000 bps = 100%). See specs/reconciliation-spec.md.
 */

/** Result of splitting a total between the platform and the merchant. */
export interface FeeSplit {
  totalCents: number;
  platformFeeCents: number;
  merchantNetCents: number;
}
