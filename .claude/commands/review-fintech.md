---
description: Audit uncommitted changes for money-math, idempotency, retry, and PCI/secret issues
allowed-tools: Bash(git diff:*), Bash(git status:*), Read, Grep, Glob
---

You are auditing the **uncommitted** changes in this repository as a fintech/PCI reviewer.

## Changes under review

!`git status --short`

!`git diff HEAD`

If the diff above is empty, also check untracked files listed by `git status` and read them directly. Do **not** read `.env`, `.env.*`, or `secrets/**` under any circumstances.

Use `CLAUDE.md` and `specs/reconciliation-spec.md` as the standard to check against.

## Audit checklist

### 1. Floating-point leaks
- Money held or computed as non-integer `number` (dollars, `0.1 + 0.2` style math).
- `parseFloat`, `toFixed`, `/ 100`, `* 0.01`, percentage floats, or `Math.round/floor/ceil` applied to fractional money.
- Fees computed from float rates instead of integer basis points.
- Splits where both sides are rounded independently, so `merchantNetCents + platformFeeCents !== totalCents` for some input (check odd cents, 1 cent, very large totals).
- Missing `Number.isSafeInteger` / input validation on `*Cents` and `*Bps` values.

### 2. Idempotency race conditions
- Check-then-set without atomicity (await between "key exists?" and "mark PROCESSING").
- Concurrent duplicate while `PROCESSING` not returning 409 conflict.
- `COMPLETED` replays re-executing the operation instead of returning the stored result.
- `FAILED` handling that differs from the spec, or keys stuck in `PROCESSING` after a thrown error.
- Same key reused with a different request payload not detected (if the spec requires it).

### 3. Retry bugs
- Retrying non-retryable 4xx (400, 401, 403, 404, 409, 422…). Only 429/502/503/504 are retryable per spec.
- Retrying non-idempotent operations without an idempotency key.
- Backoff not exponential, no jitter, no max-attempts cap, or off-by-one in attempt counting.
- Last error swallowed instead of rethrown; sleeps not injectable (tests become slow/flaky).

### 4. PCI / secret exposure
- Logging, throwing, or returning raw API keys, webhook secrets, PAN, CVV, expiry dates, or full request bodies/headers.
- Secrets hard-coded in source, tests, or fixtures; reads of `.env` outside a config boundary.
- Card numbers in test data that look real (use obvious test values and mask to last 4).

### 5. Test coverage (required by CLAUDE.md)
- Duplicate-request tests, 4xx-vs-5xx retry tests, and odd-cent rounding tests exist for any touched module.

## Output format

Report findings ranked by severity: **CRITICAL** (money loss, data exposure), **HIGH**, **MEDIUM**, **LOW**.
For each: `file:line`, the category, what is wrong, a concrete failing scenario (inputs → wrong outcome), and a suggested fix.
If nothing is found in a category, say so explicitly. Do not modify files — this is a read-only review.
