# payflow-recon

Payment reconciliation service (TypeScript, ESM, Vitest).

## Commands

- `npm run typecheck` — type-check with `tsc --noEmit` (also runs automatically after every Edit/Write via a hook)
- `npm test` — run the unit test suite once (`vitest run`)
- `npm run build` — compile to `dist/` with `tsc`

## PCI & Financial Guardrails (non-negotiable)

1. **Never read `.env`, `.env.*`, or anything under `secrets/`.** Use `.env.example` to learn variable names. These reads are also denied in `.claude/settings.json`.
2. **Never log raw secrets or cardholder data**: no API keys, webhook secrets, full PAN, CVV/CVC, or expiry dates in logs, errors, test snapshots, or fixtures. If an identifier must appear, mask it (e.g. last 4 digits only).
3. **Zero floating-point math for money.** All monetary values are integers in minor units named `*Cents` (e.g. `amountCents`, `totalCents`). No `number` dollars, no `parseFloat`, no `/ 100` in business logic, no `Math.round` on fractional money. Rates are expressed in integer basis points (`*Bps`).
4. **Deterministic rounding.** Any split must satisfy `merchantNetCents + platformFeeCents === totalCents` for every input. Compute one side with integer arithmetic and derive the other by subtraction; never round both sides independently.

## Workflow

- **Spec-first.** `specs/reconciliation-spec.md` is the source of truth. Read the relevant section before implementing; if behavior is ambiguous or the spec needs to change, update the spec first and call it out.
- **Small, reviewable diffs.** Implement one module at a time (in spec section order). Don't touch unrelated modules in the same change.
- **Mandatory unit tests** (in `tests/`), at minimum:
  - **Duplicate requests** — same idempotency key replays the stored result; concurrent duplicate while `PROCESSING` returns 409.
  - **4xx vs 5xx retries** — 429/502/503/504 are retried with backoff; other 4xx fail immediately with no retry.
  - **Odd-cent rounding** — splits of odd totals (e.g. 1, 3, 999, 10001 cents) still sum exactly to `totalCents`.
- Run `npm run typecheck` and `npm test` before considering a module done. Use `/review-fintech` to audit uncommitted changes.
