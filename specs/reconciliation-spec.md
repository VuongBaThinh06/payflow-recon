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
export type IdempotencyStatus = 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'UNRECOVERABLE';

export interface IdempotencyRecord<T> {
  key: string;
  status: IdempotencyStatus;
  result?: T;          // set when COMPLETED
  errorMessage?: string; // set when FAILED or UNRECOVERABLE (sanitized, no secrets)
  updatedAt: number;   // epoch ms from injected clock
}

export class IdempotencyConflictError extends Error {
  readonly statusCode = 409;
}

export class IdempotencyUnrecoverableError extends Error {
  readonly statusCode = 500;
}

export class IdempotencyStore {
  constructor(options?: { now?: () => number });
  get<T>(key: string): IdempotencyRecord<T> | undefined;
  executeIdempotent<T>(key: string, operation: (idempotencyKey: string) => Promise<T>): Promise<T>;
}
```

Initial implementation is in-memory (`Map`). The interface must not preclude a later persistent backend with an atomic compare-and-set.

> **Not production-ready (v1):** the in-memory store loses every record (including `COMPLETED` and `UNRECOVERABLE`) on process restart or across instances, after which a duplicate request would run `operation` again. A persistent, shared store with atomic compare-and-set is **required** before production use.

### State machine

```
(absent) ──claim──▶ PROCESSING ──success──▶ COMPLETED
                        │
                        ├──success, result not cloneable──▶ UNRECOVERABLE   (terminal)
                        │
                        └──throw──▶ FAILED ──claim (retry)──▶ PROCESSING
```

`COMPLETED` and `UNRECOVERABLE` are terminal: `operation` never runs again for that key. `UNRECOVERABLE` means `operation` **succeeded** (its side effect, e.g. a charge, happened) but its result could not be stored for replay. Re-running it would duplicate the side effect, so the key is never retried; recovery is a manual/operational action outside this store.

### Behavior of `executeIdempotent(key, operation)`

1. Reject an empty/whitespace `key` with `TypeError`.
2. **Claim atomically**: the lookup and the transition to `PROCESSING` must happen synchronously, with no `await` between them, so two concurrent calls with the same key cannot both claim it.
3. Based on the existing record:
   - **absent** → set `PROCESSING`, run `operation`.
   - **PROCESSING** → throw `IdempotencyConflictError` (HTTP 409). Do not run `operation`.
   - **COMPLETED** → return the stored `result` without running `operation`.
   - **FAILED** → treat as retryable: set `PROCESSING` and run `operation` again. This is only safe because of rule 3a.
   - **UNRECOVERABLE** → throw `IdempotencyUnrecoverableError` (HTTP 500). Do not run `operation`.
3a. **Key forwarding (caller contract)**: `operation` is invoked as `operation(key)` with the exact validated `key` string (not trimmed or otherwise altered), on the first run and on every retry after `FAILED`. `operation` **must** forward this key to the upstream gateway's idempotency mechanism (e.g. an `Idempotency-Key` header) for every side-effecting call.
   - Why: a thrown error does not prove the side effect didn't happen (e.g. a 504 after the gateway charged). Re-running `operation` after `FAILED` is safe only because the gateway deduplicates on the same key and returns the original outcome instead of charging again.
   - An upstream that offers no idempotency mechanism must not be wrapped by `executeIdempotent` as-is; the store alone cannot make its retries safe.
4. On success → store `COMPLETED` with `result`, return it.
   - **Result isolation**: the stored `result` is a `structuredClone` of the operation's value. The first caller, every COMPLETED replay, and every `get()` each receive a fresh `structuredClone` of the stored value, so every caller gets an identical plain-data copy (class instances become plain objects on every call, not just replays) and no caller can mutate the cached result.
   - `operation` must resolve to a structured-cloneable value (no functions, symbols, or DOM nodes; class instances come back as plain objects). If cloning fails after `operation` succeeded, the record is stored as **`UNRECOVERABLE`** (no `result`; `errorMessage` is the fixed string `Operation succeeded but its result could not be stored`) and the call rejects with `IdempotencyUnrecoverableError`, including for the first caller, so the programming error surfaces immediately. The clone error is not attached or stored: its message can echo the value being cloned.
   - `IdempotencyUnrecoverableError`'s message states that the operation completed and must not be retried, and must not echo the key or the result. A 500 is not retried by `executeWithRetry` (§3).
5. On throw → store `FAILED` with a sanitized `errorMessage`, then rethrow the original error. A key must never remain stuck in `PROCESSING` after `operation` settles.
   - **Sanitized** means the stored message never includes the thrown error's `message`, `stack`, or other properties (they may carry PAN, secrets, or request data). It is `Operation failed (<ErrorName>)` when the thrown value is an `Error` whose `name` is a string matching `/^[A-Za-z][A-Za-z_]{0,58}Error$/` (letters and underscores only, no digits, ending in `Error`, e.g. `TypeError`, `GatewayTimeoutError`). In every other case, including plain `Error`, non-`Error` throws, and names containing digits or key-like text, it is exactly `Operation failed`. The caller still receives the original error via the rethrow.
6. `IdempotencyConflictError`'s message must not echo the idempotency key.
7. **Timestamps**: the COMPLETED/FAILED/UNRECOVERABLE `updatedAt` is read from the injected clock; if the clock throws, it falls back to the claim's `updatedAt`. A throwing clock must never leave a key in `PROCESSING` or replace the operation's result/error. (If the clock throws while claiming, nothing is claimed and the call rejects with the clock's error.)

### Required tests

- First call runs the operation once and returns its result.
- **Duplicate request** after completion returns the cached result; operation call count stays 1.
- **Concurrent duplicate**: start two calls with the same key without awaiting the first; the second rejects with `IdempotencyConflictError` (`statusCode === 409`) and the operation ran once.
- Different keys run independently and concurrently.
- Failure: record becomes `FAILED`, error is rethrown; a subsequent call with the same key re-runs the operation and can reach `COMPLETED`.
- `operation` receives the exact `key` argument, on the first run and on a retry after `FAILED`.
- The first caller and replays receive equal, distinct copies of the result.
- Non-cloneable result: record becomes `UNRECOVERABLE`, first and every later call reject with `IdempotencyUnrecoverableError` (500), and the operation ran exactly once.
- Empty key is rejected.

---

## Section 3 — `src/services/retryExecutor.ts`

### API

```ts
export interface HttpError extends Error {
  statusCode: number;
}

export interface RetryOptions {
  idempotencyKey: string; // REQUIRED, non-empty; forwarded to fn on every attempt
  maxAttempts?: number;   // total attempts including the first; default 4, must be 1..20
  baseDelayMs?: number;   // default 100
  maxDelayMs?: number;    // default 5000, must be <= 2_147_483_647 (Node setTimeout limit)
  random?: () => number;  // [0, 1), default Math.random — injectable for tests
  sleep?: (ms: number) => Promise<void>; // default setTimeout-based — injectable for tests
}

export const RETRYABLE_STATUS_CODES: ReadonlySet<number>; // {429, 502, 503, 504}, immutable at runtime

export function executeWithRetry<T>(
  fn: (attempt: number, idempotencyKey: string) => Promise<T>,
  options: RetryOptions,
): Promise<T>;
```

### Behavior

1. Call `fn(attempt, idempotencyKey)` with `attempt` starting at 1 and the exact `options.idempotencyKey` string (not trimmed or altered) on **every** attempt. `fn` must send that key to the upstream's idempotency mechanism (e.g. an `Idempotency-Key` header) on each side-effecting call, so a retry after a 502/503/504 that the upstream actually processed is deduplicated instead of charging again. Making the key a required option, not a convention, means a retry cannot be configured without one.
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
   - All three must be safe integers (`Number.isSafeInteger`). Upper bounds: `maxAttempts <= 20` (prevents unbounded retry storms against a rate-limiting upstream) and `maxDelayMs <= 2_147_483_647` (Node's `setTimeout` maximum; larger values fire after ~1 ms). `random` and `sleep`, if given, must be functions; otherwise `TypeError`. `options` and `idempotencyKey` are required: a missing `options`, or an `idempotencyKey` that is not a string or is empty/whitespace, is a `TypeError`. Validation happens before the first call to `fn`, so an invalid option never runs `fn`. Messages name the option only and never echo values (in particular, never the key).
7. Never log request bodies, headers, or credentials. (The executor does not log at all.)
8. **Classification details**: `statusCode` counts only if the thrown value is a non-null object whose `statusCode` is an integer (`Number.isInteger`). A string such as `"503"`, a non-integer, or a thrown primitive counts as "no numeric `statusCode`" and is not retried. If reading `statusCode` itself throws (a throwing getter, a revoked `Proxy`), the error is treated as having no status: it is rethrown unchanged and not retried; the getter's exception is discarded.
   - Classification uses a private set. `RETRYABLE_STATUS_CODES` is an immutable, informational copy: its `add`/`delete`/`clear` throw `TypeError`, and no mutation of it (even via `Set.prototype` methods) can change what is retried.
9. **Injected dependency misbehavior**:
   - If `random()` returns a value that is not a finite number in `[0, 1)`, throw `RangeError` (naming `random`) instead of sleeping, with `cause` set to the upstream error that triggered the retry (the same error the caller would otherwise have received). This is a misconfiguration, and failing loudly beats sleeping for `NaN`, negative, or over-cap durations. `fn` is not called again.
   - If `sleep` rejects, that rejection propagates unchanged and `fn` is not called again.
10. **Idempotency**: `executeWithRetry` re-runs `fn`, always with the same `idempotencyKey` (rule 1). The executor guarantees the key reaches `fn`; `fn` remains responsible for sending it upstream (see §2 rule 3a). When composed with `IdempotencyStore`, use the store's key as `idempotencyKey`.

### Required tests (use injected `sleep`/`random`, no real timers)

- Success on first attempt: 1 call, no sleep.
- **5xx retry**: 503, 503, then success → 3 calls, returns result, 2 sleeps.
- Each of 429/502/503/504 is retried.
- **4xx immediate fail**: 400, 401, 404, 409, 422 → exactly 1 call, 0 sleeps, original error rethrown.
- 500 and status-less errors → not retried.
- Exhaustion: always 504 with `maxAttempts: 3` → 3 calls, last error rethrown.
- Backoff math: with `random = () => 0.5`, base 100 → sleeps 50, 100, 200; capped by `maxDelayMs`.
- Invalid options and misbehaving `random`/`sleep` are rejected per rules 6 and 9, including `maxAttempts > 20`, `maxDelayMs > 2_147_483_647`, and a missing/empty `idempotencyKey`.
- `fn` receives the exact same `idempotencyKey` on every attempt.
- A throwing `statusCode` getter → original error rethrown, not retried.
- `RETRYABLE_STATUS_CODES` cannot be mutated, and attempts to do so don't change classification.
- `random()` misbehavior `RangeError` carries the upstream error as `cause`.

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
