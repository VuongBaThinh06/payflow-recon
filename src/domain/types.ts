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

/**
 * Lifecycle of an idempotency key (spec §2).
 * COMPLETED and UNRECOVERABLE are terminal: the operation never runs again.
 * UNRECOVERABLE = the operation succeeded but its result could not be stored.
 */
export type IdempotencyStatus = 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'UNRECOVERABLE';

export interface IdempotencyRecord<T> {
  key: string;
  status: IdempotencyStatus;
  /** Set when COMPLETED. */
  result?: T;
  /** Set when FAILED or UNRECOVERABLE. Sanitized: never contains the original error's message. */
  errorMessage?: string;
  /** Epoch ms from the injected clock. */
  updatedAt: number;
}
