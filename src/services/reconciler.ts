/**
 * Section 4 — batch reconciler. See specs/reconciliation-spec.md §4.
 *
 * Pure function: joins ledger and gateway batches by transactionId and
 * classifies each id. All money arithmetic (differences, totals) uses BigInt
 * and throws rather than returning a value that is not a safe integer.
 * Error messages name the batch, field, and transactionId (or index) only,
 * never amounts or currencies.
 */
import type {
  ReconciliationItem,
  ReconciliationReport,
  ReconciliationStatus,
  TransactionRecord,
} from '../domain/types.js';

export type {
  DiscrepancyReason,
  ReconciliationItem,
  ReconciliationReport,
  ReconciliationStatus,
  TransactionRecord,
} from '../domain/types.js';

type BatchName = 'ledger' | 'gateway';

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** Normalize -0 to 0 (spec §4 rule 10). */
const normalizeCents = (cents: number): number => (cents === 0 ? 0 : cents);

/** Convert an exact BigInt result to a number, or throw if it is not a safe integer. */
function toSafeCents(value: bigint, field: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError(`${field} is outside the safe integer range`);
  }
  return normalizeCents(Number(value));
}

/** Max UTF-16 code units of a transactionId shown in an error message. */
export const MAX_ID_LENGTH_IN_ERRORS = 64;

/**
 * A maximal run of 13+ digits, optionally separated by single spaces or
 * hyphens: covers 13–19-digit PANs in plain, spaced, or dashed form. Longer
 * runs are matched too, since they may contain a PAN.
 */
const PAN_LIKE_RUN = /\d(?:[ -]?\d){12,}/g;

/**
 * Format a transactionId for an error message (spec §4 rule 13):
 * mask PAN-like digit runs to `****` + last 4, THEN truncate to 64 code units
 * (masking first, so truncation can never expose a partial PAN), then quote.
 * Never used for report output: report IDs are returned unaltered.
 */
export function formatIdForError(transactionId: string): string {
  const masked = transactionId.replace(PAN_LIKE_RUN, (run) => `****${run.replace(/\D/g, '').slice(-4)}`);
  let shown = masked;
  if (masked.length > MAX_ID_LENGTH_IN_ERRORS) {
    let end = MAX_ID_LENGTH_IN_ERRORS;
    const last = masked.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1; // don't split a surrogate pair
    shown = `${masked.slice(0, end)}…`;
  }
  return JSON.stringify(shown);
}

function validateRecord(batch: BatchName, record: unknown, index: number): TransactionRecord {
  const at = `${batch}[${index}]`;
  if (typeof record !== 'object' || record === null) {
    throw new TypeError(`${at} must be a transaction record object`);
  }

  // Read each field exactly once, guarded: a throwing getter or revoked Proxy
  // becomes a TypeError naming the record's position (its own error is dropped).
  let transactionId: unknown;
  let amountCents: unknown;
  let currency: unknown;
  try {
    ({ transactionId, amountCents, currency } = record as Record<string, unknown>);
  } catch {
    throw new TypeError(`${at} could not be read as a transaction record`);
  }

  if (typeof transactionId !== 'string') {
    throw new TypeError(`${at}.transactionId must be a string`);
  }
  if (transactionId.trim() === '') {
    throw new RangeError(`${at}.transactionId must be non-empty`);
  }
  const ref = `${batch} transaction ${formatIdForError(transactionId)}`;

  if (typeof amountCents !== 'number') {
    throw new TypeError(`amountCents must be a number (${ref})`);
  }
  if (!Number.isSafeInteger(amountCents)) {
    throw new RangeError(`amountCents must be a safe integer (${ref})`);
  }
  if (typeof currency !== 'string') {
    throw new TypeError(`currency must be a string (${ref})`);
  }
  if (!CURRENCY_PATTERN.test(currency)) {
    throw new RangeError(`currency must be 3 uppercase letters (${ref})`);
  }

  // Copy: the returned value is ours, never the caller's object.
  return { transactionId, amountCents: normalizeCents(amountCents), currency };
}

/** Validate a batch and index it by transactionId; throws on duplicates. */
function indexBatch(batch: BatchName, records: unknown): Map<string, TransactionRecord> {
  if (!Array.isArray(records)) {
    throw new TypeError(`${batch} must be an array`);
  }
  const byId = new Map<string, TransactionRecord>();
  // Index loop, not forEach: forEach skips holes in sparse arrays, which would
  // silently drop records. A hole reads as `undefined` and is rejected.
  for (let index = 0; index < records.length; index++) {
    const record = validateRecord(batch, records[index], index);
    if (byId.has(record.transactionId)) {
      throw new Error(`Duplicate transactionId in ${batch} batch: ${formatIdForError(record.transactionId)}`);
    }
    byId.set(record.transactionId, record);
  }
  return byId;
}

/** The batch's single currency (undefined if empty); throws if it has more than one. */
function batchCurrency(batch: BatchName, byId: Map<string, TransactionRecord>): string | undefined {
  let currency: string | undefined;
  for (const record of byId.values()) {
    if (currency === undefined) {
      currency = record.currency;
    } else if (record.currency !== currency) {
      throw new Error(`${batch} batch contains more than one currency; reconcile each currency separately`);
    }
  }
  return currency;
}

/** Exact BigInt sum of a batch; throws if the result is not a safe integer. */
function totalCents(batch: BatchName, byId: Map<string, TransactionRecord>): number {
  let sum = 0n;
  for (const record of byId.values()) sum += BigInt(record.amountCents);
  return toSafeCents(sum, `totals.${batch}Cents`);
}

function classify(
  transactionId: string,
  ledger: TransactionRecord | undefined,
  gateway: TransactionRecord | undefined,
): ReconciliationItem {
  if (ledger && !gateway) {
    return { transactionId, status: 'MISSING_IN_GATEWAY', ledgerAmountCents: ledger.amountCents };
  }
  if (gateway && !ledger) {
    return { transactionId, status: 'MISSING_IN_LEDGER', gatewayAmountCents: gateway.amountCents };
  }
  // Both present (ids come from the union of the two maps).
  const l = ledger!;
  const g = gateway!;
  const amounts = { ledgerAmountCents: l.amountCents, gatewayAmountCents: g.amountCents };

  // Unreachable in v1 (rule 12 enforces one shared currency before we get here);
  // kept as a fail-safe so a future multi-currency path can never compute a
  // cross-currency differenceCents.
  if (l.currency !== g.currency) {
    return { transactionId, status: 'DISCREPANCY', ...amounts, reason: 'CURRENCY_MISMATCH' };
  }
  if (l.amountCents !== g.amountCents) {
    const differenceCents = toSafeCents(
      BigInt(g.amountCents) - BigInt(l.amountCents),
      `differenceCents (transaction ${formatIdForError(transactionId)})`,
    );
    return { transactionId, status: 'DISCREPANCY', ...amounts, differenceCents, reason: 'AMOUNT_MISMATCH' };
  }
  return { transactionId, status: 'MATCHED', ...amounts };
}

/** UTF-16 code-unit order; locale-independent. */
const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Reconcile a ledger batch against a gateway batch.
 *
 * @throws TypeError / RangeError for invalid records, Error for duplicate ids
 *   within a batch or a multi-currency batch, RangeError if a difference or
 *   total is not a safe integer. Inputs are never mutated.
 */
export function reconcileBatches(ledger: TransactionRecord[], gateway: TransactionRecord[]): ReconciliationReport {
  const ledgerById = indexBatch('ledger', ledger);
  const gatewayById = indexBatch('gateway', gateway);

  // Single shared currency (spec §4 rule 12), checked before classification so
  // totals are always directly comparable. Messages echo no amounts or codes.
  const ledgerCurrency = batchCurrency('ledger', ledgerById);
  const gatewayCurrency = batchCurrency('gateway', gatewayById);
  if (ledgerCurrency !== undefined && gatewayCurrency !== undefined && ledgerCurrency !== gatewayCurrency) {
    throw new Error(
      'ledger and gateway batches use different currencies; totals would not be comparable. ' +
        'Reconcile each currency separately.',
    );
  }

  const ids = [...new Set([...ledgerById.keys(), ...gatewayById.keys()])].sort(compareIds);
  const items = ids.map((id) => classify(id, ledgerById.get(id), gatewayById.get(id)));

  const summary: Record<ReconciliationStatus, number> = {
    MATCHED: 0,
    DISCREPANCY: 0,
    MISSING_IN_GATEWAY: 0,
    MISSING_IN_LEDGER: 0,
  };
  for (const item of items) summary[item.status] += 1;

  return {
    items,
    summary,
    totals: {
      ledgerCents: totalCents('ledger', ledgerById),
      gatewayCents: totalCents('gateway', gatewayById),
    },
  };
}
