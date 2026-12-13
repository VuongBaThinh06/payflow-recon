# Payflow Reconciliation — Module Specification

Status: Draft v1 · Source of truth for `src/` implementation (see `CLAUDE.md`).

Global rules for every module:

- Money is always an integer number of minor units, named `*Cents`. Rates are integer basis points, named `*Bps` (1 bps = 0.01%, 10 000 bps = 100%).
- No floating-point arithmetic on money. Intermediate products that could exceed `Number.MAX_SAFE_INTEGER` must use `BigInt`.
- Modules are pure or depend only on injected collaborators (clock, sleep, random, store) so they are deterministic under test.
- No secrets, PAN, or CVV in logs, error messages, or return values.
- Implement in section order, one module per change, each with its own test file under `tests/`.

---

## Section 1 — `src/domain/money.ts`

### API

```ts
export interface FeeSplit {
  totalCents: number;
  platformFeeCents: number;
  merchantNetCents: number;
}

export function calculateFeeSplit(totalCents: number, platformFeeBps: number): FeeSplit;
```

### Validation

Throw `RangeError` (message names the offending parameter, never echoes other data) when:

- `totalCents` is not a safe integer (`Number.isSafeInteger`) or is negative.
- `platformFeeBps` is not an integer or is outside `0..10000` inclusive.

### Calculation

1. `platformFeeCents = roundHalfUp(totalCents * platformFeeBps / 10000)`, computed with integer arithmetic only:
   `platformFeeCents = Number((BigInt(totalCents) * BigInt(platformFeeBps) + 5000n) / 10000n)`.
2. `merchantNetCents = totalCents - platformFeeCents` (derived by subtraction — never rounded independently).

### Invariants (must hold for every valid input)

- `merchantNetCents + platformFeeCents === totalCents`
- `0 <= platformFeeCents <= totalCents`
- All three fields are safe integers.
- Same inputs always produce the same output.

### Required tests

| totalCents | platformFeeBps | platformFeeCents | merchantNetCents | Note |
|---|---|---|---|---|
| 10000 | 290 | 290 | 9710 | exact |
| 1 | 5000 | 1 | 0 | half rounds up |
| 3 | 5000 | 2 | 1 | odd cent, half up |
| 999 | 250 | 25 | 974 | 24.975 → 25 |
| 10001 | 30 | 30 | 9971 | 30.003 → 30 |
| 0 | 290 | 0 | 0 | zero total |
| 12345 | 0 | 0 | 12345 | zero fee |
| 12345 | 10000 | 12345 | 0 | 100% fee |
| `Number.MAX_SAFE_INTEGER` | 10000 | `MAX_SAFE_INTEGER` | 0 | no overflow |

- Property-style loop over many odd totals × bps values asserting the sum invariant.
- Rejection tests: `-1`, `1.5`, `NaN`, `Infinity`, bps `-1`, `10001`, `2.5`.

---

## Section 2 — `src/services/idempotencyStore.ts`

### API

```ts
export type IdempotencyStatus = 'PROCESSING' | 'COMPLETED' | 'FAILED';

export interface IdempotencyRecord<T> {
  key: string;
  status: IdempotencyStatus;
  result?: T;          // set when COMPLETED
  errorMessage?: string; // set when FAILED (sanitized, no secrets)
  updatedAt: number;   // epoch ms from injected clock
}

export class IdempotencyConflictError extends Error {
  readonly statusCode = 409;
}

export class IdempotencyStore {
  constructor(options?: { now?: () => number });
  get<T>(key: string): IdempotencyRecord<T> | undefined;
  executeIdempotent<T>(key: string, operation: () => Promise<T>): Promise<T>;
}
```

Initial implementation is in-memory (`Map`). The interface must not preclude a later persistent backend with an atomic compare-and-set.

### State machine

```
(absent) ──claim──▶ PROCESSING ──success──▶ COMPLETED
                        │
                        └──throw──▶ FAILED ──claim (retry)──▶ PROCESSING
```

### Behavior of `executeIdempotent(key, operation)`

1. Reject an empty/whitespace `key` with `TypeError`.
2. **Claim atomically**: the lookup and the transition to `PROCESSING` must happen synchronously, with no `await` between them, so two concurrent calls with the same key cannot both claim it.
3. Based on the existing record:
   - **absent** → set `PROCESSING`, run `operation`.
   - **PROCESSING** → throw `IdempotencyConflictError` (HTTP 409). Do not run `operation`.
   - **COMPLETED** → return the stored `result` without running `operation`.
   - **FAILED** → treat as retryable: set `PROCESSING` and run `operation` again.
4. On success → store `COMPLETED` with `result`, return it.
5. On throw → store `FAILED` with a sanitized `errorMessage`, then rethrow the original error. A key must never remain stuck in `PROCESSING` after `operation` settles.

### Required tests

- First call runs the operation once and returns its result.
- **Duplicate request** after completion returns the cached result; operation call count stays 1.
- **Concurrent duplicate**: start two calls with the same key without awaiting the first; the second rejects with `IdempotencyConflictError` (`statusCode === 409`) and the operation ran once.
- Different keys run independently and concurrently.
- Failure: record becomes `FAILED`, error is rethrown; a subsequent call with the same key re-runs the operation and can reach `COMPLETED`.
- Empty key is rejected.

---

## Section 3 — `src/services/retryExecutor.ts`

### API

```ts
export interface HttpError extends Error {
  statusCode: number;
}

export interface RetryOptions {
  maxAttempts?: number;   // total attempts including the first; default 4, must be >= 1
  baseDelayMs?: number;   // default 100
  maxDelayMs?: number;    // default 5000
  random?: () => number;  // [0, 1), default Math.random — injectable for tests
  sleep?: (ms: number) => Promise<void>; // default setTimeout-based — injectable for tests
}

export const RETRYABLE_STATUS_CODES: ReadonlySet<number>; // {429, 502, 503, 504}

export function executeWithRetry<T>(fn: (attempt: number) => Promise<T>, options?: RetryOptions): Promise<T>;
```

### Behavior

1. Call `fn(attempt)` with `attempt` starting at 1.
2. On success, return the result immediately.
3. On error, classify by `error.statusCode`:
   - **Retryable**: `429`, `502`, `503`, `504` → retry if attempts remain.
   - **Non-retryable**: every other 4xx (400, 401, 403, 404, 409, 422, …) → rethrow **immediately**, no sleep, no further attempts.
   - Any other status (including `500`) or an error with no numeric `statusCode` → rethrow immediately (conservative default; revisit in a later spec version).
4. Backoff before attempt `n + 1` (after failed attempt `n`), **full jitter**:
   `cap = min(maxDelayMs, baseDelayMs * 2 ** (n - 1))`
   `delayMs = Math.floor(random() * cap)`
   (Delays are durations, not money — float `random()` is permitted here.)
5. When `maxAttempts` is exhausted, rethrow the **last** error unchanged.
6. Validate options: `maxAttempts` integer ≥ 1, delays non-negative integers; otherwise `RangeError`.
7. Never log request bodies, headers, or credentials.

### Required tests (use injected `sleep`/`random`, no real timers)

- Success on first attempt: 1 call, no sleep.
- **5xx retry**: 503, 503, then success → 3 calls, returns result, 2 sleeps.
- Each of 429/502/503/504 is retried.
- **4xx immediate fail**: 400, 401, 404, 409, 422 → exactly 1 call, 0 sleeps, original error rethrown.
- 500 and status-less errors → not retried.
- Exhaustion: always 504 with `maxAttempts: 3` → 3 calls, last error rethrown.
- Backoff math: with `random = () => 0.5`, base 100 → sleeps 50, 100, 200; capped by `maxDelayMs`.

---

## Section 4 — `src/services/reconciler.ts`

### API

```ts
export interface TransactionRecord {
  transactionId: string;
  amountCents: number;
  currency: string; // ISO 4217, e.g. "USD"
}

export type ReconciliationStatus = 'MATCHED' | 'DISCREPANCY' | 'MISSING_IN_GATEWAY' | 'MISSING_IN_LEDGER';

export interface ReconciliationItem {
  transactionId: string;
  status: ReconciliationStatus;
  ledgerAmountCents?: number;
  gatewayAmountCents?: number;
  differenceCents?: number; // gatewayAmountCents - ledgerAmountCents, only for DISCREPANCY with same currency
  reason?: 'AMOUNT_MISMATCH' | 'CURRENCY_MISMATCH';
}

export interface ReconciliationReport {
  items: ReconciliationItem[];
  summary: Record<ReconciliationStatus, number>;
  totals: { ledgerCents: number; gatewayCents: number }; // single-currency batches only, see below
}

export function reconcileBatches(ledger: TransactionRecord[], gateway: TransactionRecord[]): ReconciliationReport;
```

### Behavior

1. Validate every record: non-empty `transactionId`, `amountCents` is a safe integer, `currency` is 3 uppercase letters. Invalid → `TypeError`/`RangeError` naming the field and `transactionId` only.
2. A duplicate `transactionId` within the same batch → throw (`Error` naming the batch and id). Do not silently merge.
3. Join by `transactionId`:
   - In both, same `amountCents` and `currency` → **MATCHED**.
   - In both, same currency, different amount → **DISCREPANCY**, `reason: 'AMOUNT_MISMATCH'`, with `differenceCents`.
   - In both, different currency → **DISCREPANCY**, `reason: 'CURRENCY_MISMATCH'`, no `differenceCents`.
   - Ledger only → **MISSING_IN_GATEWAY**.
   - Gateway only → **MISSING_IN_LEDGER**.
4. `items` sorted by `transactionId` ascending (deterministic output regardless of input order).
5. `summary` contains all four statuses (zero when absent); counts sum to the number of distinct ids.
6. `totals` are integer sums of each batch; if a batch contains more than one currency, throw rather than summing across currencies.
7. Pure function: inputs are not mutated.

### Required tests

- All matched; empty batches (both empty → empty report, zero summary).
- One of each status in a single run, verifying `differenceCents` sign (gateway − ledger).
- Currency mismatch classified as DISCREPANCY without `differenceCents`.
- Duplicate id in ledger and in gateway each throw.
- Output order independent of input order; inputs unmutated.
- Invalid amounts (`1.5`, `NaN`) rejected.

---

## Open questions (resolve by updating this spec before implementing)

- Should `executeWithRetry` retry network errors with no status code (e.g. `ECONNRESET`)? v1: no.
- Should `IdempotencyStore` detect a reused key with a different request payload (fingerprint → 422)? v1: no.
- Should `Retry-After` headers on 429/503 override computed backoff? v1: no.
