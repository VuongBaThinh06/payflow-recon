# payflow-recon

A payment webhook and reconciliation service in TypeScript, built around the failure modes that cost real money: floating-point rounding, double-processing of duplicate events, unsafe retries, and forged webhooks.

It runs on **Node's built-in `node:http` and `node:crypto` only**, with no web framework and no runtime dependencies. Every behavior is defined in a written spec (`specs/reconciliation-spec.md`) and covered by unit and real-HTTP integration tests.

---

## Architecture

```
                    ┌────────────────────────────── src/api/webhookHandler.ts ──────────────────────────────┐
 POST /webhooks/    │ 1. read raw body (1 MiB cap)                                                           │
 payment  ────────▶ │ 2. HMAC-SHA256 verify (timingSafeEqual, raw bytes)          ──▶ 401                    │
 X-Webhook-         │ 3. parse + validate payload (names fields, never values)    ──▶ 422                    │
 Signature          │ 4. calculateFeeSplit(amountCents, server-side feeBps)        (src/domain/money.ts)     │
                    │ 5. IdempotencyStore.executeIdempotent(eventId, key ⇒          (src/services/…Store.ts)  │
                    │        executeWithRetry((attempt, key) ⇒                      (src/services/retry….ts)  │
                    │            recorder.recordPayment(payment, key)))  ◀── key forwarded on every attempt  │
                    │    200 · 200 replay · 409 in-flight · 502 upstream · 500 unrecoverable                 │
                    └────────────────────────────────────────────────────────────────────────────────────────┘
 POST /reconcile ─▶  Bearer auth (timing-safe) ──▶ reconcileBatches(ledger, gateway)  (src/services/reconciler.ts)
                     ──▶ 200 report · 422 rejected (sanitized message)
```

| Module | Responsibility |
|---|---|
| `src/domain/money.ts` | Fee split in integer cents with BigInt half-up rounding |
| `src/services/idempotencyStore.ts` | At-most-once processing per key, with a 409 for in-flight duplicates |
| `src/services/retryExecutor.ts` | Bounded exponential backoff with full jitter, retrying 429/502/503/504 only |
| `src/services/reconciler.ts` | Pure ledger-vs-gateway join with exact integer totals and differences |
| `src/api/webhookHandler.ts` | HTTP layer: signature verification, validation, error mapping |
| `src/index.ts` | Entrypoint: env config and server startup |

All collaborators (clock, store, sleep, random, upstream recorder) are injected, so every module is deterministic under test, including the HTTP layer.

---

## Fintech invariants

### 1. Money is integers, never floats
- Every amount is an integer number of minor units named `*Cents`, and rates are integer basis points (`*Bps`). The code contains no `parseFloat`, no `/ 100` and no `Math.round` on money.
- The fee is computed with BigInt and rounded half-up: `(total × bps + 5000) / 10000`. The merchant's share is then derived by subtraction, so **`platformFeeCents + merchantNetCents === totalCents` holds for every input**. The tests cover odd totals (1, 3, 999, 10 001), every rate from 0 to 10 000 bps, and `Number.MAX_SAFE_INTEGER`.
- Reconciliation differences and totals are added up in BigInt and **throw rather than round** when a result leaves the safe-integer range.

### 2. Idempotency state machine
```
(absent) ──claim──▶ PROCESSING ──success──▶ COMPLETED            (replay returns stored result)
                        ├──success, result not storable──▶ UNRECOVERABLE   (terminal, never re-run)
                        └──throw──▶ FAILED ──retry──▶ PROCESSING
```
- **Atomic claim.** The key is looked up and set to `PROCESSING` with no `await` in between, so concurrent duplicates get **409** and the operation runs once.
- **Replays return deep copies** (`structuredClone`) of the stored result, so a caller can't change the cached response.
- **`UNRECOVERABLE`** exists because the side effect (a charge) has already happened. Running it again would double-charge, so the key is locked and needs manual reconciliation.
- Stored error messages are sanitized and never contain the original error text, which could carry card data or keys.

### 3. Bounded retry with idempotency-key forwarding
- Only **429/502/503/504** are retried. Every other 4xx, any 500, and errors with no status fail immediately.
- The backoff is `floor(random() × min(maxDelay, base × 2^(n-1)))`: exponential with full jitter, capped at 20 attempts and at Node's `setTimeout` limit.
- **`idempotencyKey` is a required option, passed to every attempt.** A 504 can arrive *after* the gateway charged, so a retry is only safe because the gateway deduplicates on the same key. The integration test "processed-then-504" demonstrates exactly that.

### 4. Webhook authenticity: HMAC with a timing-safe compare
- `X-Webhook-Signature: sha256=<hex>` is verified as HMAC-SHA256 over the **raw request bytes, before JSON parsing**. Re-serialized JSON would not match.
- The digests are compared with **`crypto.timingSafeEqual`**. A strict format check guarantees equal-length buffers first.
- Missing, malformed, wrong-secret and tampered signatures all return the same **401**, and responses never include the secret or any signature.
- `/reconcile` uses a bearer token, compared timing-safely via SHA-256 digests, so the token's length is hidden too.

### 5. PCI hygiene
- Error messages name fields, never values. Unknown payload fields are dropped, never echoed or forwarded.
- Transaction IDs in errors have card-number-like digit runs masked to the last 4 (`****1111`, including spaced or dashed forms) and are truncated to 64 characters.
- The service does not log request data. Failures that need an operator (`unrecoverable`, `upstream_failure`, `internal_error`) are reported through an `onEvent` callback carrying only `{ code, eventId, status }`. The entrypoint writes that as one structured JSON line on stderr.
- Bad retry configuration fails at startup, not on every request. Only errors actually thrown by the upstream recorder are reported as `502`; our own bugs are `500`.

---

## HTTP API

| Endpoint | Auth | Responses |
|---|---|---|
| `POST /webhooks/payment` | `X-Webhook-Signature: sha256=<hex HMAC of raw body>` | `200` processed / replayed (`Idempotent-Replayed: true`) · `401` · `409` · `413` · `422` · `500` · `502` |
| `POST /reconcile` | `Authorization: Bearer <token>` | `200` report · `401` · `413` · `422` |

Webhook payload (the platform fee rate is server configuration and is never taken from the payload):

```json
{ "eventId": "evt_123", "type": "payment.succeeded",
  "data": { "transactionId": "tx_1", "amountCents": 999, "currency": "USD" } }
```

The full contract, including validation rules and error codes, is in [`specs/reconciliation-spec.md`](specs/reconciliation-spec.md) §5.

---

## Running it

Requires Node 18+ (developed on Node 24).

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest run: unit + real-HTTP integration tests
npm run build       # compile to dist/
```

Start the server (use your own long random values; both secrets must be at least 32 characters):

```bash
export WEBHOOK_SECRET='<random, >= 32 chars>'
export RECONCILE_API_TOKEN='<random, >= 32 chars, no spaces>'
export PLATFORM_FEE_BPS=290        # 2.90%
export PORT=3000                   # optional
npm start
```

Send a signed webhook:

```bash
BODY='{"eventId":"evt_1","type":"payment.succeeded","data":{"transactionId":"tx_1","amountCents":999,"currency":"USD"}}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.*= //')"
curl -s -X POST localhost:3000/webhooks/payment -H "X-Webhook-Signature: $SIG" -d "$BODY"
# {"eventId":"evt_1",...,"totalCents":999,"platformFeeCents":29,"merchantNetCents":970,...}
```

### Tests

| Suite | Focus |
|---|---|
| `tests/money.test.ts` | Spec table, half-up boundaries, exhaustive odd-cent sums, rejection of float or negative inputs |
| `tests/idempotency.test.ts` | Replay, concurrent 409, FAILED recovery, UNRECOVERABLE, result isolation, sanitization |
| `tests/retry.test.ts` | 4xx fail-fast, 429/502/503/504 backoff and recovery, exhaustion, key forwarding, limits |
| `tests/reconciler.test.ts` | Matches, exact differences, missing records, duplicates, totals, ordering, masking |
| `tests/webhook.test.ts` | Real HTTP: signatures, tampering, replays, concurrency, 503 recovery, `/reconcile` |

Retry tests inject `sleep` and `random`, so the suite uses no real timers and runs in about two seconds.

---

## Spec-driven workflow with Claude Code

This project was built with [Claude Code](https://claude.com/claude-code), following a deliberately constrained workflow:

1. **Guardrails in `CLAUDE.md`.**
   - Non-negotiable rules: integer cents only, deterministic rounding, no secrets or card data in logs or errors, and never reading `.env` or `secrets/`.
   - Those reads are also blocked in `.claude/settings.json`, and a hook runs `tsc --noEmit` after every edit.
2. **Spec first.**
   - `specs/reconciliation-spec.md` is the source of truth. Each module was implemented in section order, one module per change.
   - When behavior was ambiguous (overflow handling, sanitization rules, error types), the spec was updated *before* the code, and unresolved choices go into its "Open questions" list.
3. **Mandatory tests** for duplicates, 4xx vs 5xx retries, and odd-cent rounding, as required by `CLAUDE.md`.
4. **Audit loop.**
   - A custom `/review-fintech` command audits each uncommitted change for float leaks, idempotency races, retry bugs and PCI exposure, ranked by severity.
   - Findings were fixed through the spec, then the code and tests. Several design decisions came out of this loop: the `UNRECOVERABLE` state, the required idempotency key on retries, and requiring both reconciliation batches to share one currency.

---

## Known limitations (by design for v1)

- **In-memory state.** The idempotency store and the default recorder in `src/index.ts` are in-memory placeholders. A restart forgets processed events, so production needs a persistent, shared store with atomic compare-and-set and a real ledger or gateway client.
- **No signed timestamp on webhooks.** Duplicate `eventId`s are answered from the store, but there is no replay-window check (listed as an open question).
- **A replayed `eventId` with a different payload** returns the original result rather than being rejected (no payload fingerprinting yet).
- **Reconciliation compares amount and currency only.** Transaction status (refunded, voided) is an open question in the spec.
