import { describe, expect, it } from 'vitest';
import {
  MAX_ID_LENGTH_IN_ERRORS,
  formatIdForError,
  reconcileBatches,
  type TransactionRecord,
} from '../src/services/reconciler.js';

const MAX = Number.MAX_SAFE_INTEGER;
const MIN = Number.MIN_SAFE_INTEGER;

function tx(transactionId: string, amountCents: number, currency = 'USD'): TransactionRecord {
  return { transactionId, amountCents, currency };
}

const ZERO_SUMMARY = { MATCHED: 0, DISCREPANCY: 0, MISSING_IN_GATEWAY: 0, MISSING_IN_LEDGER: 0 };

/** Deep-freeze test inputs so any mutation by the reconciler throws. */
function frozen(records: TransactionRecord[]): TransactionRecord[] {
  return Object.freeze(records.map((r) => Object.freeze({ ...r }))) as TransactionRecord[];
}

function errorFrom(fn: () => unknown): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected function to throw');
}

describe('empty batches', () => {
  it('both empty → empty items, zero summary, zero totals', () => {
    expect(reconcileBatches([], [])).toEqual({
      items: [],
      summary: ZERO_SUMMARY,
      totals: { ledgerCents: 0, gatewayCents: 0 },
    });
  });
});

describe('(1) exact 1-to-1 matches', () => {
  it('all records matched with both amounts reported and no difference/reason', () => {
    const ledger = [tx('tx_1', 1999), tx('tx_2', 1), tx('tx_3', 0)];
    const gateway = [tx('tx_1', 1999), tx('tx_2', 1), tx('tx_3', 0)];

    const report = reconcileBatches(ledger, gateway);
    expect(report.items).toEqual([
      { transactionId: 'tx_1', status: 'MATCHED', ledgerAmountCents: 1999, gatewayAmountCents: 1999 },
      { transactionId: 'tx_2', status: 'MATCHED', ledgerAmountCents: 1, gatewayAmountCents: 1 },
      { transactionId: 'tx_3', status: 'MATCHED', ledgerAmountCents: 0, gatewayAmountCents: 0 },
    ]);
    for (const item of report.items) {
      expect(item).not.toHaveProperty('differenceCents');
      expect(item).not.toHaveProperty('reason');
    }
    expect(report.summary).toEqual({ ...ZERO_SUMMARY, MATCHED: 3 });
    expect(report.totals).toEqual({ ledgerCents: 2000, gatewayCents: 2000 });
  });

  it('matches negative amounts (refunds) and extreme safe values exactly', () => {
    const ledger = [tx('refund', -500), tx('max', MAX), tx('min', MIN)];
    const gateway = [tx('max', MAX), tx('min', MIN), tx('refund', -500)];
    const report = reconcileBatches(ledger, gateway);
    expect(report.summary).toEqual({ ...ZERO_SUMMARY, MATCHED: 3 });
  });

  it('matches in non-USD currencies', () => {
    const report = reconcileBatches([tx('tx_1', 100, 'JPY')], [tx('tx_1', 100, 'JPY')]);
    expect(report.items[0]!.status).toBe('MATCHED');
  });

  it('-0 and 0 match, and -0 is normalized to 0 in every output', () => {
    const report = reconcileBatches([tx('tx_1', -0)], [tx('tx_1', 0)]);
    const item = report.items[0]!;
    expect(item.status).toBe('MATCHED');
    expect(Object.is(item.ledgerAmountCents, 0)).toBe(true);
    expect(Object.is(report.totals.ledgerCents, 0)).toBe(true);

    const missing = reconcileBatches([tx('tx_2', -0)], []);
    expect(Object.is(missing.items[0]!.ledgerAmountCents, 0)).toBe(true);
  });
});

describe('(2) discrepancies with exact integer-cent deltas', () => {
  it.each([
    // ledger, gateway, differenceCents (gateway - ledger)
    [1000, 1001, 1], // gateway over by one cent
    [1001, 1000, -1], // gateway under by one cent
    [1999, 999, -1000],
    [0, 1, 1],
    [1, 0, -1],
    [-500, 500, 1000], // refund recorded as charge
    [500, -500, -1000],
    [3, 1, -2], // odd cents
    [10001, 9999, -2],
  ])('ledger %i vs gateway %i → AMOUNT_MISMATCH, differenceCents %i', (l, g, diff) => {
    const report = reconcileBatches([tx('tx_1', l)], [tx('tx_1', g)]);
    expect(report.items).toEqual([
      {
        transactionId: 'tx_1',
        status: 'DISCREPANCY',
        ledgerAmountCents: l,
        gatewayAmountCents: g,
        differenceCents: diff,
        reason: 'AMOUNT_MISMATCH',
      },
    ]);
    expect(Number.isSafeInteger(report.items[0]!.differenceCents)).toBe(true);
    expect(report.summary).toEqual({ ...ZERO_SUMMARY, DISCREPANCY: 1 });
  });

  it('differences near MAX_SAFE_INTEGER are exact (no float rounding)', () => {
    // As doubles, MAX - 1 and MAX are both exactly representable; check exact deltas around them.
    const r1 = reconcileBatches([tx('a', MAX - 1)], [tx('a', MAX)]);
    expect(r1.items[0]!.differenceCents).toBe(1);

    const r2 = reconcileBatches([tx('a', 0)], [tx('a', MAX)]);
    expect(r2.items[0]!.differenceCents).toBe(MAX);

    const r3 = reconcileBatches([tx('a', MAX)], [tx('a', 0)]);
    expect(r3.items[0]!.differenceCents).toBe(-MAX);
  });

  it('a difference outside the safe range throws RangeError instead of rounding', () => {
    const err = errorFrom(() => reconcileBatches([tx('tx_big', MIN)], [tx('tx_big', MAX)]));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('differenceCents');
    expect(err.message).toContain('tx_big');
    expect(err.message).not.toContain(String(MAX));
  });

});

describe('single shared currency across batches (rule 12)', () => {
  it.each([
    ['same id, same amount', [tx('tx_1', 1050, 'USD')], [tx('tx_1', 1050, 'EUR')]],
    ['same id, different amount', [tx('tx_1', 1000, 'USD')], [tx('tx_1', 900, 'EUR')]],
    ['no shared ids (totals would look balanced)', [tx('l', 1050, 'USD')], [tx('g', 1050, 'EUR')]],
    ['multi-record batches', [tx('a', 1, 'GBP'), tx('b', 2, 'GBP')], [tx('a', 1, 'JPY'), tx('c', 3, 'JPY')]],
  ])('ledger and gateway in different currencies throw — %s', (_label, ledger, gateway) => {
    const err = errorFrom(() => reconcileBatches(ledger, gateway));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/ledger and gateway batches use different currencies/);
    // No amounts and no currency codes echoed.
    expect(err.message).not.toMatch(/\d/);
    expect(err.message).not.toMatch(/USD|EUR|GBP|JPY/);
  });

  it('the currency check runs before classification: no cross-currency differenceCents is ever computed', () => {
    // A cross-currency pair whose "difference" would also overflow: the currency error must win.
    const err = errorFrom(() => reconcileBatches([tx('a', Number.MIN_SAFE_INTEGER, 'USD')], [tx('a', MAX, 'EUR')]));
    expect(err).not.toBeInstanceOf(RangeError);
    expect(err.message).toMatch(/different currencies/);
  });

  it('same-currency non-USD batches reconcile and totals are comparable', () => {
    const report = reconcileBatches([tx('a', 500, 'EUR'), tx('b', 1, 'EUR')], [tx('a', 500, 'EUR'), tx('c', 2, 'EUR')]);
    expect(report.summary).toEqual({ MATCHED: 1, DISCREPANCY: 0, MISSING_IN_GATEWAY: 1, MISSING_IN_LEDGER: 1 });
    expect(report.totals).toEqual({ ledgerCents: 501, gatewayCents: 502 });
  });

  it.each([
    ['empty ledger', [], [tx('g', 7, 'EUR')]],
    ['empty gateway', [tx('l', 5, 'JPY')], []],
  ])('an empty batch imposes no currency — %s', (_label, ledger, gateway) => {
    expect(() => reconcileBatches(ledger, gateway)).not.toThrow();
  });

  it('a mixed-currency ledger is reported before a cross-batch mismatch', () => {
    const err = errorFrom(() => reconcileBatches([tx('a', 1, 'USD'), tx('b', 1, 'EUR')], [tx('c', 1, 'GBP')]));
    expect(err.message).toMatch(/ledger batch contains more than one currency/);
  });

  it('CURRENCY_MISMATCH is no longer produced through the public API', () => {
    // Every cross-currency input throws; same-currency inputs never yield the reason.
    const report = reconcileBatches([tx('a', 1), tx('b', 2)], [tx('a', 1), tx('b', 3)]);
    expect(report.items.some((i) => i.reason === 'CURRENCY_MISMATCH')).toBe(false);
  });
});

describe('(3) missing records', () => {
  it('ledger only → MISSING_IN_GATEWAY with ledgerAmountCents only', () => {
    const report = reconcileBatches([tx('tx_1', 1999)], []);
    expect(report.items).toEqual([{ transactionId: 'tx_1', status: 'MISSING_IN_GATEWAY', ledgerAmountCents: 1999 }]);
    expect(report.summary).toEqual({ ...ZERO_SUMMARY, MISSING_IN_GATEWAY: 1 });
    expect(report.totals).toEqual({ ledgerCents: 1999, gatewayCents: 0 });
  });

  it('gateway only → MISSING_IN_LEDGER with gatewayAmountCents only', () => {
    const report = reconcileBatches([], [tx('tx_1', 1999)]);
    expect(report.items).toEqual([{ transactionId: 'tx_1', status: 'MISSING_IN_LEDGER', gatewayAmountCents: 1999 }]);
    expect(report.summary).toEqual({ ...ZERO_SUMMARY, MISSING_IN_LEDGER: 1 });
    expect(report.totals).toEqual({ ledgerCents: 0, gatewayCents: 1999 });
  });

  it('one of each status in a single run, sorted, with correct sign and summary', () => {
    // All four statuses; CURRENCY_MISMATCH is unreachable in v1 (rule 12).
    const ledger = [tx('d_amount', 1000), tx('a_match', 500), tx('c_missing_gw', 250), tx('e_match', 100)];
    const gateway = [tx('e_match', 100), tx('b_missing_ledger', 75), tx('a_match', 500), tx('d_amount', 1003)];
    const report = reconcileBatches(ledger, gateway);

    expect(report.items).toEqual([
      { transactionId: 'a_match', status: 'MATCHED', ledgerAmountCents: 500, gatewayAmountCents: 500 },
      { transactionId: 'b_missing_ledger', status: 'MISSING_IN_LEDGER', gatewayAmountCents: 75 },
      { transactionId: 'c_missing_gw', status: 'MISSING_IN_GATEWAY', ledgerAmountCents: 250 },
      {
        transactionId: 'd_amount',
        status: 'DISCREPANCY',
        ledgerAmountCents: 1000,
        gatewayAmountCents: 1003,
        differenceCents: 3, // gateway - ledger: positive means gateway has more
        reason: 'AMOUNT_MISMATCH',
      },
      { transactionId: 'e_match', status: 'MATCHED', ledgerAmountCents: 100, gatewayAmountCents: 100 },
    ]);
    expect(report.summary).toEqual({ MATCHED: 2, DISCREPANCY: 1, MISSING_IN_GATEWAY: 1, MISSING_IN_LEDGER: 1 });
    expect(report.totals).toEqual({ ledgerCents: 1850, gatewayCents: 1678 });
  });
});

describe('(4) duplicate transaction ids', () => {
  it('duplicate id in the gateway batch throws, naming the batch and id', () => {
    const err = errorFrom(() =>
      reconcileBatches([tx('tx_1', 1000)], [tx('tx_1', 1000), tx('tx_2', 5), tx('tx_1', 1000)]),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('gateway');
    expect(err.message).toContain('tx_1');
    expect(err.message).not.toContain('1000');
  });

  it('duplicate id in the gateway throws even when the duplicates have different amounts (no silent merge)', () => {
    expect(() => reconcileBatches([], [tx('tx_1', 1000), tx('tx_1', 2000)])).toThrow(/gateway.*tx_1/);
  });

  it('duplicate id in the ledger batch throws, naming the ledger', () => {
    const err = errorFrom(() => reconcileBatches([tx('tx_1', 1), tx('tx_1', 1)], []));
    expect(err.message).toContain('ledger');
    expect(err.message).toContain('tx_1');
  });

  it('the same id once in each batch is NOT a duplicate', () => {
    expect(() => reconcileBatches([tx('tx_1', 1)], [tx('tx_1', 1)])).not.toThrow();
  });

  it('ids are exact: case and whitespace differences are distinct ids, not duplicates', () => {
    const report = reconcileBatches([], [tx('tx_1', 1), tx('TX_1', 2), tx('tx_1 ', 3)]);
    expect(report.items.map((i) => i.transactionId)).toEqual(['TX_1', 'tx_1', 'tx_1 ']);
    expect(report.summary.MISSING_IN_LEDGER).toBe(3);
  });

  it('ledger errors are reported before gateway errors (deterministic order)', () => {
    const err = errorFrom(() => reconcileBatches([tx('L', 1), tx('L', 1)], [tx('G', 1), tx('G', 1)]));
    expect(err.message).toContain('ledger');
  });
});

describe('(5) deterministic integer-cent summary totals', () => {
  it('summary counts always sum to the number of distinct ids', () => {
    const ledger = Array.from({ length: 50 }, (_, i) => tx(`id_${i}`, i * 3 + 1));
    const gateway = Array.from({ length: 50 }, (_, i) => tx(`id_${i + 25}`, (i + 25) * 3 + (i % 2)));
    const report = reconcileBatches(ledger, gateway);
    const distinct = new Set([...ledger, ...gateway].map((r) => r.transactionId)).size;

    const s = report.summary;
    expect(s.MATCHED + s.DISCREPANCY + s.MISSING_IN_GATEWAY + s.MISSING_IN_LEDGER).toBe(distinct);
    expect(report.items).toHaveLength(distinct);
  });

  it('totals are exact integer sums with no float drift (0.1 + 0.2 style)', () => {
    // 10 + 20 cents many times: float dollars (0.1 + 0.2) would drift; integer cents must not.
    const ledger = Array.from({ length: 1000 }, (_, i) => tx(`t${i}`, i % 2 === 0 ? 10 : 20));
    const report = reconcileBatches(ledger, ledger);
    expect(report.totals).toEqual({ ledgerCents: 15000, gatewayCents: 15000 });
    expect(Number.isSafeInteger(report.totals.ledgerCents)).toBe(true);
  });

  it('totals include every record in the batch (matched, discrepant, and missing)', () => {
    const report = reconcileBatches(
      [tx('m', 100), tx('d', 200), tx('mg', 300)],
      [tx('m', 100), tx('d', 250), tx('ml', 400)],
    );
    expect(report.totals).toEqual({ ledgerCents: 600, gatewayCents: 750 });
  });

  it('totals net refunds (negative amounts) exactly', () => {
    const report = reconcileBatches([tx('c', 1999), tx('r', -1999), tx('c2', 1)], []);
    expect(report.totals.ledgerCents).toBe(1);
  });

  it('totals exactly at MAX_SAFE_INTEGER are returned exactly', () => {
    // Distinct ids per batch, so no cross-batch difference is computed.
    const report = reconcileBatches([tx('l1', MAX - 10), tx('l2', 10)], [tx('g1', MIN + 10), tx('g2', -10)]);
    expect(report.totals).toEqual({ ledgerCents: MAX, gatewayCents: MIN });
  });

  it('a running sum that exceeds the safe range mid-way but ends safe is still exact (BigInt accumulation)', () => {
    // MAX + MAX - MAX: float accumulation would lose precision at the intermediate step.
    const report = reconcileBatches([tx('a', MAX), tx('b', MAX), tx('c', -MAX)], []);
    expect(report.totals.ledgerCents).toBe(MAX);
  });

  it.each([
    ['ledger', [tx('a', MAX), tx('b', 1)], []],
    ['gateway', [], [tx('a', MIN), tx('b', -1)]],
  ])('a %s total outside the safe range throws RangeError naming the field', (batch, ledger, gateway) => {
    const err = errorFrom(() => reconcileBatches(ledger as TransactionRecord[], gateway as TransactionRecord[]));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain(`totals.${batch}Cents`);
  });

  it.each([
    ['ledger', [tx('a', 1, 'USD'), tx('b', 1, 'EUR')], []],
    ['gateway', [], [tx('a', 1, 'USD'), tx('b', 1, 'GBP')]],
  ])('a multi-currency %s batch throws rather than summing across currencies', (batch, ledger, gateway) => {
    const err = errorFrom(() => reconcileBatches(ledger as TransactionRecord[], gateway as TransactionRecord[]));
    expect(err.message).toContain(batch);
    expect(err.message).toMatch(/more than one currency/);
  });

  it('output is identical regardless of input order (items, summary, totals)', () => {
    const ledger = [tx('c', 3), tx('a', 1), tx('e', 5), tx('b', 2)];
    const gateway = [tx('d', 4), tx('b', 20), tx('a', 1), tx('c', 3)];
    const expected = reconcileBatches(ledger, gateway);

    // Deterministic permutations (no Math.random).
    const rotations = (arr: TransactionRecord[]) => arr.map((_, k) => [...arr.slice(k), ...arr.slice(0, k)]);
    for (const l of rotations(ledger)) {
      for (const g of rotations(gateway)) {
        expect(reconcileBatches(l, g)).toEqual(expected);
        expect(reconcileBatches([...l].reverse(), [...g].reverse())).toEqual(expected);
      }
    }
    expect(expected.items.map((i) => i.transactionId)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('sorts by UTF-16 code unit, not locale (uppercase before lowercase, digits before letters)', () => {
    const ids = ['b', 'B', 'a', 'A', '10', '9', 'é', 'e', 'Z', '_'];
    const report = reconcileBatches(
      ids.map((id) => tx(id, 1)),
      [],
    );
    expect(report.items.map((i) => i.transactionId)).toEqual(['10', '9', 'A', 'B', 'Z', '_', 'a', 'b', 'e', 'é']);
  });

  it('is pure: frozen inputs are accepted and never mutated; outputs are fresh objects', () => {
    const ledger = frozen([tx('b', 2), tx('a', 1)]);
    const gateway = frozen([tx('a', 1), tx('c', 3)]);
    const snapshot = JSON.stringify([ledger, gateway]);

    const report = reconcileBatches(ledger, gateway);
    expect(JSON.stringify([ledger, gateway])).toBe(snapshot);
    expect(ledger.map((r) => r.transactionId)).toEqual(['b', 'a']); // input order untouched

    // Mutating the report does not touch inputs, and a second run is unaffected.
    report.items[0]!.ledgerAmountCents = 999;
    expect(reconcileBatches(ledger, gateway).items[0]!.ledgerAmountCents).toBe(1);
  });

  it('same inputs → deeply equal output on every run', () => {
    const ledger = [tx('x', 7), tx('y', 8)];
    const gateway = [tx('y', 9), tx('z', 10)];
    expect(reconcileBatches(ledger, gateway)).toEqual(reconcileBatches(ledger, gateway));
  });
});

describe('record validation', () => {
  it.each([
    ['1.5', 1.5],
    ['0.1', 0.1],
    ['19.99 (float dollars)', 19.99],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['MAX_SAFE_INTEGER + 1', MAX + 1],
  ])('amountCents %s → RangeError naming field and transactionId, not the amount', (_label, amount) => {
    const err = errorFrom(() => reconcileBatches([tx('tx_bad', amount)], []));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('amountCents');
    expect(err.message).toContain('tx_bad');
    expect(err.message).toContain('ledger');
    if (Number.isFinite(amount)) expect(err.message).not.toContain(String(amount));
  });

  it.each([
    ['string amount', { transactionId: 'tx_bad', amountCents: '1999', currency: 'USD' }, 'amountCents'],
    ['bigint amount', { transactionId: 'tx_bad', amountCents: 1999n, currency: 'USD' }, 'amountCents'],
    ['missing amount', { transactionId: 'tx_bad', currency: 'USD' }, 'amountCents'],
    ['number currency', { transactionId: 'tx_bad', amountCents: 1, currency: 840 }, 'currency'],
    ['number transactionId', { transactionId: 42, amountCents: 1, currency: 'USD' }, 'transactionId'],
  ])('%s → TypeError naming %s', (_label, record, field) => {
    const err = errorFrom(() => reconcileBatches([], [record as unknown as TransactionRecord]));
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain(field);
    expect(err.message).toContain('gateway');
  });

  it.each(['usd', 'US', 'USDD', 'U$D', '', ' USD', '840'])('currency %j → RangeError, value not echoed', (currency) => {
    const err = errorFrom(() => reconcileBatches([tx('tx_cur', 1, currency)], []));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('currency');
    expect(err.message).toContain('tx_cur');
    if (currency.trim() !== '') expect(err.message).not.toContain(currency);
  });

  it.each(['', '   ', '\t\n'])('empty/whitespace transactionId %j → RangeError naming the index', (id) => {
    const err = errorFrom(() => reconcileBatches([tx('ok', 1), tx(id, 1)], []));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('ledger[1].transactionId');
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['string', 'tx_1'],
    ['number', 1999],
  ])('a %s record → TypeError naming the index', (_label, record) => {
    const err = errorFrom(() => reconcileBatches([tx('ok', 1)], [tx('ok', 1), record as unknown as TransactionRecord]));
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain('gateway[1]');
  });

  it('a hole in a sparse array is rejected, not silently skipped', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [tx('a', 1), , tx('b', 2)] as TransactionRecord[];
    const err = errorFrom(() => reconcileBatches(sparse, []));
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain('ledger[1]');
  });

  it.each([
    ['ledger', null, []],
    ['gateway', [], { length: 0 }],
  ])('non-array %s batch → TypeError', (batch, ledger, gateway) => {
    const err = errorFrom(() =>
      reconcileBatches(ledger as unknown as TransactionRecord[], gateway as unknown as TransactionRecord[]),
    );
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain(batch);
  });

  it('extra fields on input records are ignored and never copied into the report', () => {
    const withExtras = { ...tx('tx_1', 1), pan: '4111111111111111', cvv: '123' } as TransactionRecord;
    const report = reconcileBatches([withExtras], [tx('tx_1', 1)]);
    expect(JSON.stringify(report)).not.toMatch(/4111|cvv|pan/);
  });
});

describe('PCI: PAN-like transactionIds are masked in error messages (rule 13)', () => {
  const PAN = '4111111111111111';

  it.each([
    ['plain 16-digit PAN', PAN, '"****1111"'],
    ['13-digit PAN', '4222222222222', '"****2222"'],
    ['19-digit PAN', '6011000990139424123', '"****4123"'],
    ['spaced PAN', '4111 1111 1111 1234', '"****1234"'],
    ['dashed PAN', '4111-1111-1111-5678', '"****5678"'],
    ['PAN embedded in text', `ch_${PAN}_x`, '"ch_****1111_x"'],
    ['20+ digit run (may contain a PAN)', `9${PAN}0000`, '"****0000"'],
    ['two PANs', `${PAN}/5555555555554444`, '"****1111/****4444"'],
    ['12-digit run is not PAN-length', '123456789012', '"123456789012"'],
    ['ordinary id', 'tx_2024_0001', '"tx_2024_0001"'],
  ])('formatIdForError: %s', (_label, id, expected) => {
    expect(formatIdForError(id)).toBe(expected);
  });

  it('a shifted-CSV PAN in a duplicate-id error is masked to the last 4', () => {
    const err = errorFrom(() => reconcileBatches([], [tx(PAN, 1), tx(PAN, 1)]));
    expect(err.message).toContain('gateway');
    expect(err.message).toContain('****1111');
    expect(err.message).not.toContain(PAN);
    expect(err.message).not.toMatch(/\d{5,}/); // no run of 5+ digits leaks
  });

  it('a PAN-like id in a field-validation error is masked', () => {
    const err = errorFrom(() => reconcileBatches([tx('4111 1111 1111 1111', 1.5)], []));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('****1111');
    expect(err.message).not.toMatch(/4111 1111/);
  });

  it('a PAN-like id in a differenceCents overflow error is masked', () => {
    const err = errorFrom(() => reconcileBatches([tx(PAN, Number.MIN_SAFE_INTEGER)], [tx(PAN, MAX)]));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('****1111');
    expect(err.message).not.toContain(PAN);
  });

  it('report output keeps the transactionId unaltered (masking is for errors only)', () => {
    const report = reconcileBatches([tx(PAN, 1)], [tx(PAN, 1)]);
    expect(report.items[0]!.transactionId).toBe(PAN);
  });
});

describe('PCI: long transactionIds are truncated in error messages (rule 13)', () => {
  it('ids over 64 code units are truncated with an ellipsis', () => {
    const id = 'x'.repeat(5_000_000);
    const err = errorFrom(() => reconcileBatches([tx(id, 1), tx(id, 1)], []));
    expect(err.message.length).toBeLessThan(200);
    expect(err.message).toContain(`"${'x'.repeat(MAX_ID_LENGTH_IN_ERRORS)}…"`);
  });

  it('an id of exactly 64 code units is not truncated', () => {
    const id = 'y'.repeat(MAX_ID_LENGTH_IN_ERRORS);
    expect(formatIdForError(id)).toBe(JSON.stringify(id));
  });

  it('masking happens before truncation: a PAN straddling the 64-char cut never leaks partially', () => {
    // PAN starts at index 56, so a truncate-first approach would show its first 8 digits.
    const id = `${'a'.repeat(56)}4111111111111111`;
    const formatted = formatIdForError(id);
    expect(formatted).not.toMatch(/41111111/);
    expect(formatted).toBe(JSON.stringify(`${'a'.repeat(56)}****1111`));
  });

  it('truncation never splits a surrogate pair', () => {
    const id = `${'a'.repeat(63)}😀tail`; // emoji's high surrogate sits at index 63
    const formatted = formatIdForError(id);
    expect(formatted).toBe(JSON.stringify(`${'a'.repeat(63)}…`));
    expect(formatted).not.toMatch(/\\ud83d/i);
  });

  it('control characters in ids are escaped (no log injection)', () => {
    expect(formatIdForError('tx_1\nFAKE LOG LINE')).toBe('"tx_1\\nFAKE LOG LINE"');
  });
});

describe('record getters that throw (rule 8)', () => {
  it.each([
    [
      'throwing transactionId getter',
      () => ({
        get transactionId(): string {
          throw new Error('getter boom 4111111111111111');
        },
        amountCents: 1,
        currency: 'USD',
      }),
    ],
    [
      'throwing amountCents getter',
      () => ({
        transactionId: 'tx_1',
        get amountCents(): number {
          throw new Error('getter boom');
        },
        currency: 'USD',
      }),
    ],
    [
      'revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable(tx('tx_1', 1), {});
        revoke();
        return proxy;
      },
    ],
  ])('%s → TypeError naming batch[index], getter error discarded', (_label, makeRecord) => {
    const record = makeRecord() as unknown as TransactionRecord;
    const err = errorFrom(() => reconcileBatches([tx('ok', 1)], [tx('ok', 1), tx('ok2', 2), record]));
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain('gateway[2]');
    expect(err.message).not.toMatch(/boom|4111|revoked/);
  });

  it('each field is read exactly once', () => {
    let reads = 0;
    const record = {
      get transactionId() {
        reads += 1;
        return 'tx_1';
      },
      amountCents: 1,
      currency: 'USD',
    };
    reconcileBatches([record as TransactionRecord], []);
    expect(reads).toBe(1);
  });
});
