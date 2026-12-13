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

/** An error carrying an HTTP status code (spec §3). */
export interface HttpError extends Error {
  statusCode: number;
}

/** Options for executeWithRetry (spec §3). */
export interface RetryOptions {
  /**
   * REQUIRED, non-empty. Passed unchanged to `fn` on every attempt; `fn` must send
   * it upstream (e.g. `Idempotency-Key` header) so retries cannot double-charge.
   */
  idempotencyKey: string;
  /** Total attempts including the first; default 4, must be 1..20. */
  maxAttempts?: number;
  /** Default 100. */
  baseDelayMs?: number;
  /** Default 5000, must be <= 2_147_483_647 (Node setTimeout limit). */
  maxDelayMs?: number;
  /** Returns a value in [0, 1); default Math.random. Injectable for tests. */
  random?: () => number;
  /** Default setTimeout-based. Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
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
