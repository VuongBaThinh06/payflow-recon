import { describe, expect, it } from 'vitest';
import { calculateFeeSplit } from '../src/domain/money.js';

const MAX = Number.MAX_SAFE_INTEGER;

function expectInvariants(totalCents: number, platformFeeBps: number): void {
  const split = calculateFeeSplit(totalCents, platformFeeBps);
  expect(split.totalCents).toBe(totalCents);
  expect(split.merchantNetCents + split.platformFeeCents).toBe(totalCents);
  expect(split.platformFeeCents).toBeGreaterThanOrEqual(0);
  expect(split.platformFeeCents).toBeLessThanOrEqual(totalCents);
  expect(Number.isSafeInteger(split.platformFeeCents)).toBe(true);
  expect(Number.isSafeInteger(split.merchantNetCents)).toBe(true);
}

/** Independent reference: half-up via BigInt remainder comparison (no +5000 trick). */
function referenceFee(totalCents: number, bps: number): number {
  const product = BigInt(totalCents) * BigInt(bps);
  const quotient = product / 10_000n;
  const remainder = product % 10_000n;
  return Number(remainder * 2n >= 10_000n ? quotient + 1n : quotient);
}

describe('calculateFeeSplit — spec table', () => {
  it.each([
    // totalCents, bps, platformFeeCents, merchantNetCents, note
    [10000, 290, 290, 9710, 'exact'],
    [1, 5000, 1, 0, 'half rounds up'],
    [3, 5000, 2, 1, 'odd cent, half up'],
    [999, 250, 25, 974, '24.975 → 25'],
    [10001, 30, 30, 9971, '30.003 → 30'],
    [0, 290, 0, 0, 'zero total'],
    [12345, 0, 0, 12345, 'zero fee'],
    [12345, 10000, 12345, 0, '100% fee'],
    [MAX, 10000, MAX, 0, 'no overflow'],
  ])('%i cents @ %i bps → fee %i, net %i (%s)', (total, bps, fee, net) => {
    expect(calculateFeeSplit(total, bps)).toEqual({
      totalCents: total,
      platformFeeCents: fee,
      merchantNetCents: net,
    });
  });
});

describe('calculateFeeSplit — half-up rounding boundaries', () => {
  it.each([
    // exactly .5 rounds up
    [1, 5000, 1],
    [5, 1000, 1], // 0.5
    [15, 1000, 2], // 1.5
    [25, 1000, 3], // 2.5
    // just below .5 rounds down
    [4999, 1, 0], // 0.4999
    [49, 100, 0], // 0.49
    // just above .5 rounds up
    [5001, 1, 1], // 0.5001
    [51, 100, 1], // 0.51
    // smallest non-zero inputs
    [1, 1, 0], // 0.0001
    [1, 10000, 1],
  ])('%i cents @ %i bps → fee %i', (total, bps, fee) => {
    const split = calculateFeeSplit(total, bps);
    expect(split.platformFeeCents).toBe(fee);
    expect(split.merchantNetCents).toBe(total - fee);
  });

  it('handles products beyond MAX_SAFE_INTEGER precisely (BigInt path)', () => {
    // MAX * 2500 overflows double precision; exact answer is (MAX/4) rounded half-up.
    // MAX = 9007199254740991 = 4 * 2251799813685247 + 3 → 0.75 remainder rounds up.
    const split = calculateFeeSplit(MAX, 2500);
    expect(split.platformFeeCents).toBe(2251799813685248);
    expect(split.merchantNetCents).toBe(MAX - 2251799813685248);
    expectInvariants(MAX, 2500);
  });

  it('matches an independent BigInt reference near the safe-integer limit', () => {
    for (let offset = 0; offset < 50; offset++) {
      const total = MAX - offset;
      for (const bps of [1, 29, 250, 290, 4999, 5000, 5001, 9999]) {
        expect(calculateFeeSplit(total, bps).platformFeeCents).toBe(referenceFee(total, bps));
        expectInvariants(total, bps);
      }
    }
  });
});

describe('calculateFeeSplit — zero amounts', () => {
  it.each([0, 1, 290, 5000, 9999, 10000])('zero total @ %i bps → all zeros', (bps) => {
    expect(calculateFeeSplit(0, bps)).toEqual({ totalCents: 0, platformFeeCents: 0, merchantNetCents: 0 });
  });

  it.each([1, 3, 999, 10001, MAX])('zero bps on %i cents → merchant keeps everything', (total) => {
    expect(calculateFeeSplit(total, 0)).toEqual({ totalCents: total, platformFeeCents: 0, merchantNetCents: total });
  });

  it('normalizes negative zero to +0 in every output field', () => {
    const split = calculateFeeSplit(-0, 290);
    // toBe/toEqual use Object.is semantics, so -0 would fail these.
    expect(split).toEqual({ totalCents: 0, platformFeeCents: 0, merchantNetCents: 0 });
    expect(Object.is(split.totalCents, 0)).toBe(true);
    expect(Object.is(split.platformFeeCents, 0)).toBe(true);
    expect(Object.is(split.merchantNetCents, 0)).toBe(true);
  });
});

describe('calculateFeeSplit — invariants (property-style)', () => {
  const bpsValues = [0, 1, 2, 29, 30, 99, 250, 290, 333, 1234, 2500, 4999, 5000, 5001, 7777, 9999, 10000];

  it('sum invariant holds for odd totals 1..4001 × bps grid, and matches reference', () => {
    for (let total = 1; total <= 4001; total += 2) {
      for (const bps of bpsValues) {
        expectInvariants(total, bps);
        expect(calculateFeeSplit(total, bps).platformFeeCents).toBe(referenceFee(total, bps));
      }
    }
  });

  it('sum invariant holds for specific odd-cent totals across every bps 0..10000', () => {
    for (const total of [1, 3, 999, 10001]) {
      for (let bps = 0; bps <= 10000; bps++) {
        const { platformFeeCents, merchantNetCents } = calculateFeeSplit(total, bps);
        expect(platformFeeCents + merchantNetCents).toBe(total);
        expect(platformFeeCents).toBe(referenceFee(total, bps));
      }
    }
  });

  it('fee is monotonic non-decreasing in bps', () => {
    for (const total of [1, 3, 999, 10001, 123457]) {
      let prev = -1;
      for (let bps = 0; bps <= 10000; bps += 7) {
        const fee = calculateFeeSplit(total, bps).platformFeeCents;
        expect(fee).toBeGreaterThanOrEqual(prev);
        prev = fee;
      }
    }
  });

  it('is deterministic: same inputs → same output', () => {
    for (const [total, bps] of [[999, 250], [10001, 30], [MAX, 3333]] as const) {
      expect(calculateFeeSplit(total, bps)).toEqual(calculateFeeSplit(total, bps));
    }
  });
});

describe('calculateFeeSplit — invalid totalCents', () => {
  it.each([
    ['-1', -1],
    ['1.5', 1.5],
    ['0.1', 0.1],
    ['99.99 (float dollars)', 99.99],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['MAX_SAFE_INTEGER + 1', MAX + 1],
    ['-MAX_SAFE_INTEGER', -MAX],
  ])('rejects %s', (_label, total) => {
    expect(() => calculateFeeSplit(total, 290)).toThrow(RangeError);
    expect(() => calculateFeeSplit(total, 290)).toThrow(/totalCents/);
  });

  it('rejects non-number values smuggled past the type system', () => {
    expect(() => calculateFeeSplit('100' as unknown as number, 290)).toThrow(RangeError);
    expect(() => calculateFeeSplit(100n as unknown as number, 290)).toThrow(RangeError);
    expect(() => calculateFeeSplit(null as unknown as number, 290)).toThrow(RangeError);
  });
});

describe('calculateFeeSplit — invalid platformFeeBps', () => {
  it.each([
    ['-1', -1],
    ['10001', 10001],
    ['2.5', 2.5],
    ['0.029 (float rate)', 0.029],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('rejects %s', (_label, bps) => {
    expect(() => calculateFeeSplit(1000, bps)).toThrow(RangeError);
    expect(() => calculateFeeSplit(1000, bps)).toThrow(/platformFeeBps/);
  });

  it('accepts the inclusive bounds 0 and 10000', () => {
    expect(() => calculateFeeSplit(1000, 0)).not.toThrow();
    expect(() => calculateFeeSplit(1000, 10000)).not.toThrow();
  });
});

describe('calculateFeeSplit — error hygiene', () => {
  it('error messages name only the offending parameter and do not echo values', () => {
    const totalErr = captureError(() => calculateFeeSplit(-424242, 290));
    expect(totalErr.message).toContain('totalCents');
    expect(totalErr.message).not.toContain('424242');
    expect(totalErr.message).not.toContain('290');
    expect(totalErr.message).not.toContain('platformFeeBps');

    const bpsErr = captureError(() => calculateFeeSplit(424242, 12345));
    expect(bpsErr.message).toContain('platformFeeBps');
    expect(bpsErr.message).not.toContain('424242');
    expect(bpsErr.message).not.toContain('12345');
    expect(bpsErr.message).not.toContain('totalCents');
  });
});

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected function to throw');
}
