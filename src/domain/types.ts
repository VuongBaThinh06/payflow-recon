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

/** One transaction as recorded by the ledger or the payment gateway (spec §4). */
export interface TransactionRecord {
  transactionId: string;
  /** Safe integer, minor units. Negative allowed (e.g. refunds). */
  amountCents: number;
  /** ISO 4217 code, 3 uppercase letters, e.g. "USD". */
  currency: string;
}

export type ReconciliationStatus = 'MATCHED' | 'DISCREPANCY' | 'MISSING_IN_GATEWAY' | 'MISSING_IN_LEDGER';

export type DiscrepancyReason = 'AMOUNT_MISMATCH' | 'CURRENCY_MISMATCH';

export interface ReconciliationItem {
  transactionId: string;
  status: ReconciliationStatus;
  /** Set whenever the id is in the ledger. */
  ledgerAmountCents?: number;
  /** Set whenever the id is in the gateway. */
  gatewayAmountCents?: number;
  /** gatewayAmountCents - ledgerAmountCents; only for AMOUNT_MISMATCH. */
  differenceCents?: number;
  /** Only for DISCREPANCY. */
  reason?: DiscrepancyReason;
}

export interface ReconciliationReport {
  /** Sorted by transactionId in UTF-16 code-unit order. */
  items: ReconciliationItem[];
  /** All four statuses present; counts sum to the number of distinct ids. */
  summary: Record<ReconciliationStatus, number>;
  /** Integer sums of every record in each batch (single-currency batches only). */
  totals: { ledgerCents: number; gatewayCents: number };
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

/** A processed payment as handed to the upstream recorder (spec §5). */
export interface RecordedPayment {
  eventId: string;
  transactionId: string;
  currency: string;
  totalCents: number;
  platformFeeCents: number;
  merchantNetCents: number;
}

/**
 * Side-effecting upstream write (ledger/gateway). Implementations MUST forward
 * `idempotencyKey` upstream so retries cannot double-record (spec §2 rule 3a).
 */
export interface PaymentRecorder {
  recordPayment(payment: RecordedPayment, idempotencyKey: string): Promise<{ recordId: string }>;
}

/** 200 response body for POST /webhooks/payment (spec §5). */
export interface WebhookResult extends RecordedPayment {
  platformFeeBps: number;
  recordId: string;
}
