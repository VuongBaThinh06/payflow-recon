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

// Validates everything except idempotencyKey, with exactly the rules executeWithRetry applies (rule 6),
// so callers can reject bad config at startup instead of on every call. Throws TypeError/RangeError.
export function validateRetryOptions(options?: Omit<RetryOptions, 'idempotencyKey'>): void;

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
   - In both, different currency → **DISCREPANCY**, `reason: 'CURRENCY_MISMATCH'`, no `differenceCents`. **Unreachable in v1**: rule 12 requires a single currency across both batches, so a cross-batch currency difference throws before classification. The reason and branch are kept for when multi-currency batches are supported.
   - Ledger only → **MISSING_IN_GATEWAY**.
   - Gateway only → **MISSING_IN_LEDGER**.
4. `items` sorted by `transactionId` ascending (deterministic output regardless of input order).
5. `summary` contains all four statuses (zero when absent); counts sum to the number of distinct ids.
6. `totals` are integer sums of each batch; if a batch contains more than one currency, or the two batches use different currencies, throw rather than summing or comparing across currencies (rule 12).
7. Pure function: inputs are not mutated.
8. **Validation details** (refines rule 1):
   - Order: every ledger record in array order, then every gateway record in array order; for each record, field validation, then the duplicate check. The first failure in that order is the one thrown, so errors are deterministic.
   - Fields are read once, guarded: if reading any field throws (a throwing getter, a revoked `Proxy`), throw `TypeError` naming `${batch}[${index}]`; the getter's exception is discarded.
   - A record that is not a non-null object, or a field of the wrong JS type (`transactionId`/`currency` not a string, `amountCents` not a number) → `TypeError`. A field of the right type with an invalid value → `RangeError`: `transactionId` empty or whitespace-only, `amountCents` not a safe integer (`1.5`, `NaN`, `±Infinity`, > `MAX_SAFE_INTEGER`), `currency` not matching `/^[A-Z]{3}$/`. Negative amounts are valid (e.g. refunds). The batch arguments must be arrays (`TypeError`).
   - Messages name the batch (`ledger`/`gateway`), the field, and the `transactionId` formatted per rule 13. If the `transactionId` itself is invalid, they name the record's index instead. They never echo amounts or currencies.
   - IDs are compared exactly: case-sensitive and not trimmed. `"tx_1"` and `"tx_1 "` are different IDs.
9. **Integer-only arithmetic**: `differenceCents` and both `totals` are computed with `BigInt`. If a result is not a safe integer, throw `RangeError` naming the field (e.g. `totals.ledgerCents`, or `differenceCents` with the `transactionId`) rather than returning a rounded value.
10. **Item fields**: `ledgerAmountCents` is set whenever the ID is in the ledger, and `gatewayAmountCents` whenever it is in the gateway (including MATCHED and both DISCREPANCY reasons). `differenceCents` and `reason` are set only for DISCREPANCY as in rule 3. `-0` amounts are normalized to `0` in all outputs (and `-0` equals `0` for matching).
11. **Ordering**: `items` are sorted by `transactionId` in UTF-16 code-unit order (plain `<` comparison), never `localeCompare`, so output does not depend on the runtime's locale.
12. **Single shared currency; totals**: after both batches are validated (rule 8) and before classification:
   1. Each batch must be single-currency (ledger checked first); otherwise `Error` naming the batch.
   2. If both batches are non-empty, their currencies must be equal; otherwise `Error` stating that the ledger and gateway batches use different currencies. These messages echo no amounts and no currency codes.

   This guarantees `totals.ledgerCents` and `totals.gatewayCents` are always in the same currency and directly comparable. Each batch's total covers every record in that batch (matched or not). An empty batch totals `0` and imposes no currency. To reconcile several currencies, call `reconcileBatches` once per currency.
13. **ID formatting in error messages** (PCI): a `transactionId` is formatted for messages by a single helper. It applies these steps in this order:
   1. **Mask** every maximal run of 13 or more digits, optionally separated by single spaces or hyphens (e.g. `4111111111111111`, `4111 1111 1111 1111`, `4111-1111-1111-1111`), to `****` followed by its last 4 digits. This covers 13–19-digit card numbers, including card numbers that land in an ID column of a shifted CSV. Longer runs are masked too, since they may contain a card number.
   2. **Truncate** to at most 64 UTF-16 code units, followed by `…`, without splitting a surrogate pair. Masking happens first, so truncation can never expose a partial card number.
   3. **Quote** with `JSON.stringify`, so control characters are escaped.

   IDs in the returned report are never altered; this applies only to error messages.

### Required tests

- All matched; empty batches (both empty → empty report, zero summary).
- One of each status in a single run, verifying `differenceCents` sign (gateway − ledger).
- Batches in different currencies throw (rule 12); same-currency non-USD batches reconcile; an empty batch imposes no currency.
- Duplicate id in ledger and in gateway each throw.
- Card-number-like IDs are masked to their last 4 digits, and long IDs are truncated in error messages (rule 13).
- A throwing getter or revoked `Proxy` record → `TypeError` naming `${batch}[${index}]`.
- Output order independent of input order; inputs unmutated.
- Invalid amounts (`1.5`, `NaN`) rejected.
- Totals and differences near `MAX_SAFE_INTEGER` are exact, and overflow throws (rule 9).
- Mixed-currency batch throws; sorting is code-unit order (rule 11).

---

## Section 5 — `src/api/webhookHandler.ts` + `src/index.ts` (HTTP layer)

Built on `node:http` and `node:crypto` only; no framework dependencies. All collaborators (store, upstream recorder, retry `sleep`/`random`) are injected so the layer is testable over real HTTP without real timers or network.

### API

```ts
export interface PaymentRecorder {
  // Side-effecting upstream call (e.g. ledger/gateway write). MUST forward idempotencyKey upstream (§2 rule 3a).
  recordPayment(payment: RecordedPayment, idempotencyKey: string): Promise<{ recordId: string }>;
}

export interface RecordedPayment {
  eventId: string;
  transactionId: string;
  currency: string;
  totalCents: number;
  platformFeeCents: number;
  merchantNetCents: number;
}

export interface AppConfig {
  webhookSecret: string;      // HMAC-SHA256 key for webhooks; >= 32 characters
  reconcileApiToken: string;  // bearer token for POST /reconcile; >= 32 characters
  platformFeeBps: number;     // integer 0..10000, server-side config (never taken from the payload)
  recorder: PaymentRecorder;
  store?: IdempotencyStore;   // default: new in-memory store
  retry?: Omit<RetryOptions, 'idempotencyKey'>; // idempotencyKey is always the eventId
  onEvent?: (event: FailureEvent) => void;      // sanitized operator alerts; default no-op
}

export interface FailureEvent {
  code: 'unrecoverable' | 'internal_error' | 'upstream_failure';
  eventId: string;  // the validated webhook eventId
  status: number;   // the HTTP status returned (500 or 502)
}

export function createApp(config: AppConfig): (req: IncomingMessage, res: ServerResponse) => void;
```

`createApp` validates the whole config **at startup** and throws (`TypeError`/`RangeError`, naming the option, never echoing values) on:

- a missing or short secret or token, an invalid `platformFeeBps`, or a missing recorder;
- a `retry` value that `validateRetryOptions` (§3) rejects, e.g. `maxAttempts: 50` or a non-function `sleep`. A bad retry config must fail the deploy, not every request;
- an `onEvent` that is present but not a function.

### Routes

| Method & path | Auth | Purpose |
|---|---|---|
| `POST /webhooks/payment` | `X-Webhook-Signature` HMAC | Process one payment event |
| `POST /reconcile` | `Authorization: Bearer <reconcileApiToken>` | Run `reconcileBatches` |

Any other path → 404. A known path with a method other than POST → 405 (with `Allow: POST`).

### Common request/response rules

1. The body is read as raw bytes with a hard cap of **1 MiB**. A larger body → 413 `payload_too_large`, enforced in two places, before any authentication:
   - **Early**: if `Content-Length` declares more than the cap, reject immediately without reading the body.
   - **Streaming** (chunked or understated length): as soon as the running total exceeds the cap, stop reading; nothing past the cap is buffered.

   A 413 is sent, then the server does a **bounded lingering close**: it reads and **discards** upload bytes for at most 1 s or 8 MiB, whichever comes first, and buffers nothing.
   - If the upload finishes within that bound, the client has a clean 413 and the connection stays usable.
   - If the bound is exceeded, the request stream is **destroyed**, so an abusive upload cannot keep the connection busy.
   - Destroying immediately (or sending `Connection: close`, which makes Node call `socket.destroySoon()` as soon as the response is written) is not an option: closing a socket that still has unread upload bytes in the kernel buffer makes TCP send a RST, and the client then sees `ECONNRESET` instead of the 413. This was observed intermittently with Node's `fetch`.

   Body bytes are verified and parsed exactly once.
2. Every response is JSON with `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. An error body is `{ "error": { "code": string, "message": string } }`.
3. Responses and error messages never contain secrets, tokens, signatures (expected or received), stack traces, raw request bodies, or payload values. Validation messages name the field only. Reconciler messages pass through, since they are already sanitized per §4 rule 13.
4. **Telemetry, not logging**: the layer writes no logs itself. On the three webhook failure paths that need operator attention (`unrecoverable`, `internal_error`, `upstream_failure`), it calls `onEvent({ code, eventId, status })`, and nothing else.
   - The event never contains amounts, payload fields, secrets, signatures, or error messages.
   - It fires only once the `eventId` is known (after signature and payload validation). Earlier failures, and `/reconcile` failures, have no `eventId` and are not reported.
   - `onEvent` is called before the response is sent. If it throws, the error is swallowed: telemetry can never change the HTTP response.
   - `src/index.ts` wires it to one structured JSON line on stderr.

### `POST /webhooks/payment`

**Order of checks** (first failure wins):

1. Body size → 413 `payload_too_large`.
2. **Signature** → 401 `invalid_signature` (same response for missing, malformed, and wrong):
   - The header format is `X-Webhook-Signature: sha256=<64 hex chars>` (hex is case-insensitive). Anything else is rejected before any comparison.
   - The expected value is `HMAC-SHA256(webhookSecret, rawBodyBytes)`. The comparison uses `crypto.timingSafeEqual` on the two 32-byte digests; the format check guarantees equal lengths, so `timingSafeEqual` never throws.
   - The signature is verified over the **raw bytes before JSON parsing**: a re-serialized body would not match.
3. **JSON parse** → 422 `invalid_payload`.
4. **Schema** → 422 `invalid_payload`, naming the first invalid field. The payload is `{ eventId, type, data: { transactionId, amountCents, currency } }`:
   - `eventId` and `data.transactionId` are non-empty strings, ≤ 255 characters, not whitespace-only.
   - `type` must be `"payment.succeeded"` (other types → 422 `unsupported_event_type`).
   - `data.amountCents` is a non-negative safe integer.
   - `data.currency` matches `/^[A-Z]{3}$/`.
   - Unknown fields are ignored and never echoed.
5. The fee split is `calculateFeeSplit(amountCents, platformFeeBps)` (§1), using the **server-configured** rate. Payload-supplied fees are not accepted.
6. **Idempotent processing** with key = `eventId`:
   `store.executeIdempotent(eventId, (key) => executeWithRetry((attempt, k) => recorder.recordPayment(payment, k), { ...retry, idempotencyKey: key }))`
   The result stored and returned is the response body below.

**Responses:**

| Outcome | Status | Body |
|---|---|---|
| Processed | 200 | `{ eventId, transactionId, currency, totalCents, platformFeeCents, merchantNetCents, platformFeeBps, recordId }` |
| Replay of a COMPLETED event | 200 | Identical body (from the store), plus header `Idempotent-Replayed: true` |
| Duplicate while PROCESSING | 409 | `conflict` |
| UNRECOVERABLE (§2) | 500 | `unrecoverable`: processed but not replayable; do not retry, reconcile manually |
| Recorder failed after retries (key is now FAILED, retryable) | 502 | `upstream_failure` (generic message; upstream error details not echoed) |
| Anything unexpected | 500 | `internal_error` |

**502 vs 500 is decided by error identity.** The handler wraps `recorder.recordPayment` and remembers the last error *it* threw. `executeWithRetry` and `executeIdempotent` both rethrow that error unchanged, so `upstream_failure` applies only when the error reaching the handler **is** that recorder error.

Everything else is `internal_error` (500):
- a clock failure while claiming;
- a `random()` misbehavior `RangeError` (even though its `cause` is a recorder error);
- a malformed recorder receipt;
- any other bug.

`onEvent` fires for `unrecoverable`, `upstream_failure`, and webhook `internal_error`.

`Idempotent-Replayed` is decided by `store.get(eventId)` immediately before `executeIdempotent`, in the same synchronous tick as the claim, so it cannot race.

### `POST /reconcile`

1. Body size → 413.
2. `Authorization: Bearer <token>` → 401 `unauthorized` if missing or wrong. The comparison is timing-safe: the SHA-256 digests of the presented and configured tokens are compared with `timingSafeEqual`, so the token length is not leaked either.
3. JSON parse → 422. The body must be an object `{ ledger, gateway }`.
4. `reconcileBatches(ledger, gateway)`: any error it throws → 422 `reconciliation_rejected` with its (sanitized) message. Success → 200 with the report.

### `src/index.ts`

Reads `WEBHOOK_SECRET`, `RECONCILE_API_TOKEN`, `PLATFORM_FEE_BPS` (required) and `PORT` (default `3000`) from the environment. A missing or invalid variable → exit with a message naming the variable only. `loadConfigFromEnv(env)` is exported for tests; the server starts only when the file is run directly. The default recorder is an **in-memory placeholder** that deduplicates by idempotency key; a real ledger/gateway client must replace it before production (as must the in-memory store, §2).

### Required tests (`tests/webhook.test.ts`, real HTTP on an ephemeral port)

- Valid signature → 200; missing, malformed, wrong-secret, and tampered-body signatures → 401 with no secret or signature in the response; bad signature + bad JSON → 401 (signature first).
- Invalid JSON / schema / unsupported type → 422 naming the field, without echoing values; oversize body → 413.
- Replayed event → 200 with identical body, `Idempotent-Replayed: true`, recorder called once.
- Concurrent duplicate while in flight → 409; the first then completes 200.
- Transient upstream 503s → retried with the same key → 200. Exhausted retries → 502, then a resend recovers.
- UNRECOVERABLE → 500 on first and every later attempt, recorder called once.
- `/reconcile`: 401 without/with a wrong token; 200 report; 422 for invalid or cross-currency batches.
- 404 / 405 routing; config validation, including invalid `retry` options and a non-function `onEvent` rejected at startup.
- `onEvent` fires exactly once with `{ code, eventId, status }` for `unrecoverable`, `internal_error`, and `upstream_failure`, containing no amounts, payload, secrets, or error text. A throwing `onEvent` doesn't change the response. Non-recorder errors map to 500, not 502.
- 413: an early `Content-Length` rejection without reading the body, and a streaming over-cap rejection; both received by the client.

---

## Open questions (resolve by updating this spec before implementing)

- Should webhooks carry a signed timestamp (e.g. `X-Webhook-Timestamp` included in the HMAC) with a tolerance window to reject captured-and-replayed requests? v1: no. A replayed `eventId` is answered from the store, but after a restart the in-memory store is empty (§2).
- Should a replayed `eventId` with a *different* payload be rejected (payload fingerprint)? v1: no (same as the §2 question).

- Should `executeWithRetry` retry network errors with no status code (e.g. `ECONNRESET`)? v1: no.
- Should `IdempotencyStore` detect a reused key with a different request payload (fingerprint → 422)? v1: no.
- Should `Retry-After` headers on 429/503 override computed backoff? v1: no.
- Should `TransactionRecord` carry a transaction status (e.g. `SUCCEEDED`/`REFUNDED`/`VOIDED`) so that a status mismatch between ledger and gateway is a third DISCREPANCY reason (`STATUS_MISMATCH`)? v1: no. Records have no status field, so only amount and currency are compared. Adding it requires defining the status values and how each pairing classifies.
