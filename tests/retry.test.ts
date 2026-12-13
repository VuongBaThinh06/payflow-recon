import { describe, expect, it, vi } from 'vitest';
import {
  MAX_ATTEMPTS_LIMIT,
  MAX_DELAY_MS_LIMIT,
  RETRYABLE_STATUS_CODES,
  computeBackoffMs,
  executeWithRetry,
  isRetryableError,
  type HttpError,
  type RetryOptions,
} from '../src/services/retryExecutor.js';

const KEY = 'idem_test_key';

function httpError(statusCode: number, message = `upstream ${statusCode}`): HttpError {
  return Object.assign(new Error(message), { statusCode });
}

/** Injected deps: records every sleep, never waits on real timers. */
function deps(randomValue = 0.5) {
  const sleeps: number[] = [];
  const sleep = vi.fn(async (ms: number) => {
    sleeps.push(ms);
  });
  const random = vi.fn(() => randomValue);
  return { sleeps, sleep, random };
}

/** Awaits a promise that must reject and returns the rejection as an Error. */
async function errorFrom(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected rejection');
}

/** fn that throws the given errors in order, then resolves `result`. */
function failThenSucceed<T>(errors: unknown[], result: T) {
  return vi.fn(async (attempt: number) => {
    if (attempt <= errors.length) throw errors[attempt - 1];
    return result;
  });
}

describe('success', () => {
  it('first attempt: 1 call, no sleep, no random', async () => {
    const { sleep, random } = deps();
    const fn = vi.fn(async () => 'ok');

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(1, KEY);
    expect(sleep).not.toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
  });
});

describe('(1) 4xx client errors fail immediately with zero retries', () => {
  it.each([400, 401, 403, 404, 405, 408, 409, 410, 413, 415, 422, 451, 499])(
    '%i → exactly 1 call, 0 sleeps, original error rethrown unchanged',
    async (status) => {
      const { sleep, random } = deps();
      const err = httpError(status);
      const fn = vi.fn(async () => {
        throw err;
      });

      await expect(executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 5, sleep, random })).rejects.toBe(err);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(random).not.toHaveBeenCalled();
    },
  );

  it('a 4xx after a transient error stops retrying immediately', async () => {
    const { sleeps, sleep, random } = deps();
    const fatal = httpError(422);
    const fn = failThenSucceed([httpError(503), fatal], 'never');

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 5, sleep, random })).rejects.toBe(fatal);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([50]); // only the sleep after the 503
  });
});

describe('other non-retryable errors (conservative default)', () => {
  it.each([
    ['500', httpError(500)],
    ['501', httpError(501)],
    ['505', httpError(505)],
    ['3xx', httpError(302)],
    ['plain Error (no statusCode)', new Error('ECONNRESET')],
    ['string statusCode "503"', Object.assign(new Error('x'), { statusCode: '503' })],
    ['non-integer statusCode 503.5', Object.assign(new Error('x'), { statusCode: 503.5 })],
    ['NaN statusCode', Object.assign(new Error('x'), { statusCode: Number.NaN })],
    ['thrown string', 'boom'],
    ['thrown number 503', 503],
    ['thrown null', null],
    ['thrown undefined', undefined],
  ])('%s → not retried, rethrown as-is', async (_label, thrown) => {
    const { sleep, random } = deps();
    const fn = vi.fn(async () => {
      throw thrown;
    });

    const caught = await executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 5, sleep, random }).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e,
    );
    expect(caught).toBe(thrown);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a plain object with an integer statusCode is classified by it', async () => {
    const { sleep, random } = deps();
    const fn = failThenSucceed([{ statusCode: 503 }], 'ok');
    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('(2) transient 429/502/503/504: backoff with jitter and recovery', () => {
  it('exposes exactly {429, 502, 503, 504} as retryable', () => {
    expect([...RETRYABLE_STATUS_CODES].sort()).toEqual([429, 502, 503, 504]);
    for (const code of [429, 502, 503, 504]) expect(isRetryableError(httpError(code))).toBe(true);
    for (const code of [400, 408, 409, 500, 501]) expect(isRetryableError(httpError(code))).toBe(false);
  });

  it.each([429, 502, 503, 504])('%i is retried and the call recovers', async (status) => {
    const { sleeps, sleep, random } = deps();
    const fn = failThenSucceed([httpError(status)], { chargeId: 'ch_1' });

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random })).resolves.toEqual({ chargeId: 'ch_1' });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([50]);
  });

  it('503, 503, then success → 3 calls, 2 sleeps, result returned', async () => {
    const { sleeps, sleep, random } = deps();
    const fn = failThenSucceed([httpError(503), httpError(503)], 'ok');

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random })).resolves.toBe('ok');
    expect(fn.mock.calls).toEqual([
      [1, KEY],
      [2, KEY],
      [3, KEY],
    ]);
    expect(sleeps).toEqual([50, 100]);
  });

  it('mixed transient errors 429 → 502 → 504 → success on the 4th (default maxAttempts) attempt', async () => {
    const { sleeps, sleep, random } = deps();
    const fn = failThenSucceed([httpError(429), httpError(502), httpError(504)], 'ok');

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([50, 100, 200]);
  });

  it('backoff math: random 0.5, base 100 → sleeps 50, 100, 200 (exponential)', async () => {
    const { sleeps, sleep, random } = deps(0.5);
    const fn = failThenSucceed([httpError(503), httpError(503), httpError(503)], 'ok');

    await executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 4, baseDelayMs: 100, sleep, random });
    expect(sleeps).toEqual([50, 100, 200]);
    expect(random).toHaveBeenCalledTimes(3);
  });

  it('backoff is capped by maxDelayMs', async () => {
    const { sleeps, sleep, random } = deps(0.5);
    const errors = Array.from({ length: 6 }, () => httpError(503));
    const fn = failThenSucceed(errors, 'ok');

    await executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 7, baseDelayMs: 100, maxDelayMs: 300, sleep, random });
    // caps: 100, 200, 300, 300, 300, 300 → ×0.5
    expect(sleeps).toEqual([50, 100, 150, 150, 150, 150]);
  });

  it('full jitter: delay is floor(random() * cap) across the [0, 1) range', async () => {
    const values = [0, 0.999999, 0.25];
    const random = vi.fn(() => values.shift()!);
    const { sleeps, sleep } = deps();
    const fn = failThenSucceed([httpError(503), httpError(503), httpError(503)], 'ok');

    await executeWithRetry(fn, { idempotencyKey: KEY, baseDelayMs: 100, sleep, random });
    // caps 100, 200, 400 → floor(0*100)=0, floor(0.999999*200)=199, floor(0.25*400)=100
    expect(sleeps).toEqual([0, 199, 100]);
  });

  it('delays are always integers within [0, cap)', () => {
    for (let n = 1; n <= 20; n++) {
      for (const r of [0, 0.1, 0.333, 0.5, 0.999, 0.9999999999]) {
        const cap = Math.min(5000, 100 * 2 ** (n - 1));
        const d = computeBackoffMs(n, 100, 5000, () => r);
        expect(Number.isInteger(d)).toBe(true);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThan(cap);
      }
    }
  });

  it('huge attempt counts with baseDelayMs 0 never produce NaN', () => {
    expect(computeBackoffMs(2000, 0, 5000, () => 0.5)).toBe(0);
    expect(computeBackoffMs(2000, 100, 5000, () => 0.5)).toBe(2500);
  });

  it('does not sleep before the first attempt or after the final success', async () => {
    const events: string[] = [];
    const sleep = vi.fn(async (ms: number) => {
      events.push(`sleep:${ms}`);
    });
    const fn = vi.fn(async (attempt: number) => {
      events.push(`call:${attempt}`);
      if (attempt === 1) throw httpError(503);
      return 'ok';
    });

    await executeWithRetry(fn, { idempotencyKey: KEY, sleep, random: () => 0.5 });
    expect(events).toEqual(['call:1', 'sleep:50', 'call:2']);
  });
});

describe('(3) maxAttempts exhausted', () => {
  it('always 504 with maxAttempts 3 → 3 calls, 2 sleeps, LAST error rethrown unchanged', async () => {
    const { sleeps, sleep, random } = deps();
    const errors = [httpError(504, 'first'), httpError(504, 'second'), httpError(504, 'third')];
    const fn = vi.fn(async (attempt: number) => {
      throw errors[attempt - 1];
    });

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 3, sleep, random })).rejects.toBe(errors[2]);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([50, 100]); // no sleep after the final attempt
  });

  it('rethrows the last error even when earlier errors had different retryable codes', async () => {
    const { sleep, random } = deps();
    const last = httpError(429, 'rate limited');
    const fn = failThenSucceed([httpError(502), httpError(503), last], 'never');

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 3, sleep, random })).rejects.toBe(last);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('maxAttempts 1 → single call, no retry even on 503', async () => {
    const { sleep, random } = deps();
    const err = httpError(503);
    const fn = vi.fn(async () => {
      throw err;
    });

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 1, sleep, random })).rejects.toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('default maxAttempts is 4', async () => {
    const { sleeps, sleep, random } = deps();
    const fn = vi.fn(async () => {
      throw httpError(503);
    });

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random })).rejects.toMatchObject({ statusCode: 503 });
    expect(fn).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([50, 100, 200]);
  });

  it('succeeding on exactly the last allowed attempt returns the result', async () => {
    const { sleep, random } = deps();
    const fn = failThenSucceed([httpError(503), httpError(503)], 'just in time');
    await expect(executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 3, sleep, random })).resolves.toBe('just in time');
  });
});

describe('option validation (before fn is ever called)', () => {
  it.each([
    ['maxAttempts', { maxAttempts: 0 }],
    ['maxAttempts', { maxAttempts: -1 }],
    ['maxAttempts', { maxAttempts: 1.5 }],
    ['maxAttempts', { maxAttempts: Number.NaN }],
    ['maxAttempts', { maxAttempts: Number.POSITIVE_INFINITY }],
    ['baseDelayMs', { baseDelayMs: -1 }],
    ['baseDelayMs', { baseDelayMs: 10.5 }],
    ['baseDelayMs', { baseDelayMs: Number.MAX_SAFE_INTEGER + 1 }],
    ['maxDelayMs', { maxDelayMs: -100 }],
    ['maxDelayMs', { maxDelayMs: Number.NaN }],
  ])('rejects invalid %s with RangeError naming it', async (name, opts) => {
    const fn = vi.fn(async () => 'ok');
    const err = await errorFrom(executeWithRetry(fn, { idempotencyKey: KEY, ...opts }));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain(name);
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    ['random', { random: 0.5 as unknown as () => number }],
    ['sleep', { sleep: 'later' as unknown as (ms: number) => Promise<void> }],
  ])('rejects non-function %s with TypeError', async (name, opts) => {
    const fn = vi.fn(async () => 'ok');
    const err = await errorFrom(executeWithRetry(fn, { idempotencyKey: KEY, ...opts }));
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain(name);
    expect(fn).not.toHaveBeenCalled();
  });

  it('accepts zero delays (retries without waiting)', async () => {
    const { sleeps, sleep, random } = deps();
    const fn = failThenSucceed([httpError(503)], 'ok');
    await expect(executeWithRetry(fn, { idempotencyKey: KEY, baseDelayMs: 0, maxDelayMs: 0, sleep, random })).resolves.toBe('ok');
    expect(sleeps).toEqual([0]);
  });

  it('validation messages do not echo option values', async () => {
    const err = await errorFrom(executeWithRetry(async () => 1, { idempotencyKey: KEY, maxAttempts: -424242 }));
    expect(err.message).not.toContain('424242');
  });
});

describe('misbehaving injected dependencies', () => {
  it.each([
    ['1', 1],
    ['-0.1', -0.1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('random() returning %s → RangeError, no sleep, fn not called again', async (_label, value) => {
    const { sleep } = deps();
    const fn = vi.fn(async () => {
      throw httpError(503);
    });

    const err = await errorFrom(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random: () => value }));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('random');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a rejecting sleep propagates unchanged and fn is not called again', async () => {
    const aborted = new Error('aborted');
    const sleep = vi.fn(async () => {
      throw aborted;
    });
    const fn = vi.fn(async () => {
      throw httpError(503);
    });

    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random: () => 0.5 })).rejects.toBe(aborted);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('idempotency key forwarding', () => {
  it('passes the exact idempotencyKey to fn on every attempt, with the attempt number', async () => {
    const { sleep, random } = deps();
    const fn = vi.fn(async (attempt: number, _key: string) => {
      if (attempt < 4) throw httpError([429, 502, 503][attempt - 1]!);
      return 'ok';
    });

    await expect(executeWithRetry(fn, { idempotencyKey: 'evt_pay_1', sleep, random })).resolves.toBe('ok');
    expect(fn.mock.calls).toEqual([
      [1, 'evt_pay_1'],
      [2, 'evt_pay_1'],
      [3, 'evt_pay_1'],
      [4, 'evt_pay_1'],
    ]);
  });

  it.each([
    ['surrounding whitespace is not trimmed', '  evt_1  '],
    ['unicode and punctuation', 'tenant-42:évt/1?x=y'],
  ])('forwards the key unaltered — %s', async (_label, key) => {
    const { sleep, random } = deps();
    const fn = vi.fn(async (attempt: number, _key: string) => {
      if (attempt === 1) throw httpError(503);
      return 'ok';
    });

    await executeWithRetry(fn, { idempotencyKey: key, sleep, random });
    expect(fn.mock.calls.map((c) => c[1])).toEqual([key, key]);
    for (const call of fn.mock.calls) expect(call[1]).toBe(key);
  });

  it('a gateway deduplicating on the forwarded key charges once despite 504s after processing', async () => {
    const { sleep, random } = deps();
    const gatewayCharges = new Map<string, string>();

    const fn = vi.fn(async (attempt: number, idempotencyKey: string) => {
      if (!gatewayCharges.has(idempotencyKey)) gatewayCharges.set(idempotencyKey, `ch_${gatewayCharges.size + 1}`);
      if (attempt < 3) throw httpError(504); // processed by gateway, response lost
      return gatewayCharges.get(idempotencyKey)!;
    });

    await expect(executeWithRetry(fn, { idempotencyKey: 'evt_pay_1', sleep, random })).resolves.toBe('ch_1');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(gatewayCharges.size).toBe(1);
  });

  it.each([
    ['missing options', undefined],
    ['null options', null],
    ['options without idempotencyKey', {}],
    ['empty key', { idempotencyKey: '' }],
    ['whitespace key', { idempotencyKey: ' \t\n' }],
    ['non-string key', { idempotencyKey: 42 }],
  ])('rejects %s with TypeError before fn is called', async (_label, opts) => {
    const fn = vi.fn(async () => 'ok');
    const err = await errorFrom(executeWithRetry(fn, opts as unknown as RetryOptions));
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain('idempotencyKey');
    expect(fn).not.toHaveBeenCalled();
  });

  it('key validation message never echoes a key-like value', async () => {
    const err = await errorFrom(
      executeWithRetry(async () => 1, { idempotencyKey: 42 as unknown as string, maxAttempts: 2 }),
    );
    expect(err.message).not.toContain('42');
  });
});

describe('throwing statusCode getter', () => {
  it.each([
    [
      'getter that throws',
      () => {
        const e = new Error('sdk error');
        Object.defineProperty(e, 'statusCode', {
          get() {
            throw new TypeError("Cannot read properties of undefined (reading 'status')");
          },
        });
        return e;
      },
    ],
    [
      'revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable(new Error('proxied'), {});
        revoke();
        return proxy;
      },
    ],
  ])('%s → original error rethrown unchanged, not retried', async (_label, makeError) => {
    const { sleep, random } = deps();
    const original = makeError();
    const fn = vi.fn(async () => {
      throw original;
    });

    // Capture via a holder: resolving a promise WITH a revoked Proxy would make the
    // promise machinery read `proxy.then`, which throws (a test artifact).
    const holder: { caught?: unknown; rejected: boolean } = { rejected: false };
    try {
      await executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: 5, sleep, random });
    } catch (e) {
      holder.caught = e;
      holder.rejected = true;
    }
    expect(holder.rejected).toBe(true);
    expect(holder.caught === original).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(isRetryableError(original)).toBe(false);
  });
});

describe('RETRYABLE_STATUS_CODES immutability', () => {
  it.each(['add', 'delete', 'clear'] as const)('%s throws TypeError', (method) => {
    const set = RETRYABLE_STATUS_CODES as Set<number>;
    expect(() => (set[method] as (v?: number) => unknown)(409)).toThrow(TypeError);
    expect([...RETRYABLE_STATUS_CODES].sort()).toEqual([429, 502, 503, 504]);
  });

  it('cannot replace its methods', () => {
    const set = RETRYABLE_STATUS_CODES as Set<number>;
    expect(() => {
      (set as unknown as { add: unknown }).add = () => set;
    }).toThrow(TypeError);
  });

  it('even Set.prototype mutation of the export does not change classification', async () => {
    const set = RETRYABLE_STATUS_CODES as Set<number>;
    // Bypasses the overridden methods; the object is frozen but Set internals are not.
    try {
      Set.prototype.add.call(set, 409);
      Set.prototype.delete.call(set, 503);
    } catch {
      // Either outcome is fine; what matters is classification below.
    }

    expect(isRetryableError(httpError(409))).toBe(false);
    expect(isRetryableError(httpError(503))).toBe(true);

    const { sleep, random } = deps();
    const conflict = httpError(409);
    const fn = vi.fn(async () => {
      throw conflict;
    });
    await expect(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random })).rejects.toBe(conflict);
    expect(fn).toHaveBeenCalledTimes(1);

    // Restore the informational copy for other tests.
    Set.prototype.delete.call(set, 409);
    Set.prototype.add.call(set, 503);
  });
});

describe('upper bounds', () => {
  it('maxAttempts: 20 is accepted and runs exactly 20 attempts', async () => {
    const { sleeps, sleep, random } = deps();
    const fn = vi.fn(async () => {
      throw httpError(503);
    });

    await expect(
      executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: MAX_ATTEMPTS_LIMIT, sleep, random }),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(MAX_ATTEMPTS_LIMIT).toBe(20);
    expect(fn).toHaveBeenCalledTimes(20);
    expect(sleeps).toHaveLength(19);
  });

  it.each([21, 100, 1_000_000, Number.MAX_SAFE_INTEGER])('maxAttempts %i → RangeError, fn not called', async (n) => {
    const fn = vi.fn(async () => 'ok');
    const err = await errorFrom(executeWithRetry(fn, { idempotencyKey: KEY, maxAttempts: n }));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('maxAttempts');
    expect(fn).not.toHaveBeenCalled();
  });

  it('maxDelayMs at the setTimeout limit (2_147_483_647) is accepted and caps the delay', async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const fn = failThenSucceed([httpError(503), httpError(503)], 'ok');

    await executeWithRetry(fn, {
      idempotencyKey: KEY,
      baseDelayMs: Number.MAX_SAFE_INTEGER,
      maxDelayMs: MAX_DELAY_MS_LIMIT,
      sleep,
      random: () => 0.999999,
    });
    expect(MAX_DELAY_MS_LIMIT).toBe(2_147_483_647);
    for (const ms of sleeps) {
      expect(ms).toBeLessThanOrEqual(MAX_DELAY_MS_LIMIT);
      expect(ms).toBeGreaterThan(1);
    }
  });

  it.each([2_147_483_648, 3e9, Number.MAX_SAFE_INTEGER])('maxDelayMs %i → RangeError, fn not called', async (ms) => {
    const fn = vi.fn(async () => 'ok');
    const err = await errorFrom(executeWithRetry(fn, { idempotencyKey: KEY, maxDelayMs: ms }));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.message).toContain('maxDelayMs');
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('random() RangeError carries the upstream error as cause', () => {
  it('cause is the exact upstream error that triggered the retry', async () => {
    const { sleep } = deps();
    const upstream = httpError(503, 'service unavailable');
    const fn = vi.fn(async () => {
      throw upstream;
    });

    const err = await errorFrom(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random: () => 1 }));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.cause).toBe(upstream);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('cause is the latest upstream error when random misbehaves on a later retry', async () => {
    const { sleep } = deps();
    const values = [0.5, Number.NaN];
    const second = httpError(502, 'second');
    const fn = failThenSucceed([httpError(503, 'first'), second], 'never');

    const err = await errorFrom(executeWithRetry(fn, { idempotencyKey: KEY, sleep, random: () => values.shift()! }));
    expect(err).toBeInstanceOf(RangeError);
    expect(err.cause).toBe(second);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('computeBackoffMs without a cause throws a RangeError with no cause', () => {
    try {
      computeBackoffMs(1, 100, 5000, () => -1);
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(RangeError);
      expect((e as Error).cause).toBeUndefined();
    }
  });
});

describe('default sleep', () => {
  it('uses setTimeout with the computed delay when no sleep is injected', async () => {
    vi.useFakeTimers();
    try {
      const fn = failThenSucceed([httpError(503)], 'ok');
      const p = executeWithRetry(fn, { idempotencyKey: KEY, random: () => 0.5 });

      await vi.advanceTimersByTimeAsync(49);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(p).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
