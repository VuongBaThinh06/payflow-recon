import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IdempotencyConflictError,
  IdempotencyStore,
  IdempotencyUnrecoverableError,
} from '../src/services/idempotencyStore.js';

/** A promise whose settlement the test controls. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let clock: number;
let store: IdempotencyStore;

beforeEach(() => {
  clock = 1_000;
  store = new IdempotencyStore({ now: () => clock });
});

describe('first request', () => {
  it('runs the operation once, returns its result, and records COMPLETED', async () => {
    const op = vi.fn(async () => ({ paymentId: 'pay_1', amountCents: 1999 }));

    await expect(store.executeIdempotent('evt_1', op)).resolves.toEqual({ paymentId: 'pay_1', amountCents: 1999 });
    expect(op).toHaveBeenCalledTimes(1);
    expect(store.get('evt_1')).toEqual({
      key: 'evt_1',
      status: 'COMPLETED',
      result: { paymentId: 'pay_1', amountCents: 1999 },
      updatedAt: 1_000,
    });
  });

  it('get() returns undefined for an unknown key', () => {
    expect(store.get('nope')).toBeUndefined();
  });

  it('get() returns a copy: mutating it does not change stored state', async () => {
    await store.executeIdempotent('evt_1', async () => 1);
    const record = store.get<number>('evt_1')!;
    record.status = 'FAILED';
    expect(store.get('evt_1')!.status).toBe('COMPLETED');
  });
});

describe('(1) duplicate request after COMPLETED', () => {
  it('replays the stored result without re-running the handler', async () => {
    const op = vi.fn(async () => ({ paymentId: 'pay_1' }));

    const first = await store.executeIdempotent('evt_1', op);
    const second = await store.executeIdempotent('evt_1', op);
    const third = await store.executeIdempotent('evt_1', vi.fn(async () => ({ paymentId: 'DIFFERENT' })));

    expect(op).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
  });

  it('does not invoke a different handler supplied on replay', async () => {
    await store.executeIdempotent('evt_1', async () => 'original');
    const replayOp = vi.fn(async () => 'should not run');

    await expect(store.executeIdempotent('evt_1', replayOp)).resolves.toBe('original');
    expect(replayOp).not.toHaveBeenCalled();
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['0', 0],
    ['false', false],
    ['empty string', ''],
  ])('caches a falsy result (%s) instead of re-running', async (_label, value) => {
    const op = vi.fn(async () => value);
    await store.executeIdempotent('evt_falsy', op);
    await expect(store.executeIdempotent('evt_falsy', op)).resolves.toBe(value);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('does not update the record timestamp on replay', async () => {
    await store.executeIdempotent('evt_1', async () => 1);
    clock = 9_999;
    await store.executeIdempotent('evt_1', async () => 2);
    expect(store.get('evt_1')!.updatedAt).toBe(1_000);
  });
});

describe('(2) concurrent duplicate while PROCESSING', () => {
  it('rejects the second call with IdempotencyConflictError (409) and runs the handler once', async () => {
    const gate = deferred<string>();
    const op = vi.fn(() => gate.promise);

    const first = store.executeIdempotent('evt_1', op); // not awaited
    expect(store.get('evt_1')!.status).toBe('PROCESSING');

    const second = store.executeIdempotent('evt_1', op);
    await expect(second).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(second).rejects.toMatchObject({ statusCode: 409 });
    expect(op).toHaveBeenCalledTimes(1);

    gate.resolve('done');
    await expect(first).resolves.toBe('done');
    expect(store.get('evt_1')!.status).toBe('COMPLETED');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('claims synchronously: many simultaneous calls yield exactly one run and N-1 conflicts', async () => {
    const gate = deferred<number>();
    const op = vi.fn(() => gate.promise);

    const calls = Array.from({ length: 10 }, () => store.executeIdempotent('evt_burst', op));
    gate.resolve(42);
    const results = await Promise.allSettled(calls);

    expect(op).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(9);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(IdempotencyConflictError);
      expect(r.reason.statusCode).toBe(409);
    }
  });

  it('a duplicate after the in-flight request completes gets the cached result, not 409', async () => {
    const gate = deferred<string>();
    const op = vi.fn(() => gate.promise);

    const first = store.executeIdempotent('evt_1', op);
    gate.resolve('done');
    await first;

    await expect(store.executeIdempotent('evt_1', op)).resolves.toBe('done');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('conflict error message does not echo the key', async () => {
    const secretishKey = 'idem_4111111111111111_tenant42';
    const gate = deferred<void>();
    const first = store.executeIdempotent(secretishKey, () => gate.promise);

    const err = await store.executeIdempotent(secretishKey, async () => undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdempotencyConflictError);
    expect((err as Error).message).not.toContain(secretishKey);
    expect((err as Error).message).not.toContain('4111');

    gate.resolve();
    await first;
  });

  it('different keys run independently and concurrently', async () => {
    const gateA = deferred<string>();
    const gateB = deferred<string>();
    const opA = vi.fn(() => gateA.promise);
    const opB = vi.fn(() => gateB.promise);

    const a = store.executeIdempotent('evt_A', opA);
    const b = store.executeIdempotent('evt_B', opB);
    expect(opA).toHaveBeenCalledTimes(1);
    expect(opB).toHaveBeenCalledTimes(1);

    gateB.resolve('B');
    gateA.resolve('A');
    await expect(Promise.all([a, b])).resolves.toEqual(['A', 'B']);
  });
});

describe('(3) FAILED state and retry recovery', () => {
  it('records FAILED, rethrows the original error, and never stays PROCESSING', async () => {
    const original = new Error('gateway exploded');
    const op = vi.fn(async () => {
      throw original;
    });

    clock = 2_000;
    await expect(store.executeIdempotent('evt_1', op)).rejects.toBe(original);
    expect(store.get('evt_1')).toEqual({
      key: 'evt_1',
      status: 'FAILED',
      errorMessage: 'Operation failed',
      updatedAt: 2_000,
    });
  });

  it('a retry after FAILED re-runs the handler and can reach COMPLETED', async () => {
    const op = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce('ok');

    await expect(store.executeIdempotent('evt_1', op)).rejects.toThrow('transient');
    expect(store.get('evt_1')!.status).toBe('FAILED');

    clock = 3_000;
    await expect(store.executeIdempotent('evt_1', op)).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(2);
    expect(store.get('evt_1')).toEqual({ key: 'evt_1', status: 'COMPLETED', result: 'ok', updatedAt: 3_000 });

    // ...and after recovery, duplicates replay without running again.
    await expect(store.executeIdempotent('evt_1', op)).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('a retry clears the stale errorMessage', async () => {
    await store.executeIdempotent('evt_1', async () => {
      throw new Error('x');
    }).catch(() => undefined);
    await store.executeIdempotent('evt_1', async () => 'ok');
    expect(store.get('evt_1')).not.toHaveProperty('errorMessage');
  });

  it('a retry of a FAILED key is itself protected: concurrent retry gets 409', async () => {
    await store.executeIdempotent('evt_1', async () => {
      throw new Error('first try');
    }).catch(() => undefined);

    const gate = deferred<string>();
    const op = vi.fn(() => gate.promise);
    const retry = store.executeIdempotent('evt_1', op);
    expect(store.get('evt_1')!.status).toBe('PROCESSING');

    await expect(store.executeIdempotent('evt_1', op)).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(op).toHaveBeenCalledTimes(1);

    gate.resolve('recovered');
    await expect(retry).resolves.toBe('recovered');
  });

  it('a synchronously-throwing handler also ends FAILED, not stuck PROCESSING', async () => {
    const original = new TypeError('sync boom');
    const op = (() => {
      throw original;
    }) as unknown as () => Promise<never>;

    await expect(store.executeIdempotent('evt_sync', op)).rejects.toBe(original);
    expect(store.get('evt_sync')!.status).toBe('FAILED');
    expect(store.get('evt_sync')!.errorMessage).toBe('Operation failed (TypeError)');
  });

  it('a retry can fail again and remains retryable', async () => {
    const op = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('1'))
      .mockRejectedValueOnce(new Error('2'))
      .mockResolvedValueOnce('third time');

    await expect(store.executeIdempotent('evt_1', op)).rejects.toThrow('1');
    await expect(store.executeIdempotent('evt_1', op)).rejects.toThrow('2');
    await expect(store.executeIdempotent('evt_1', op)).resolves.toBe('third time');
    expect(op).toHaveBeenCalledTimes(3);
  });
});

describe('errorMessage sanitization (PCI)', () => {
  it('never stores the original error message, stack, or properties', async () => {
    const pan = '4111111111111111';
    const err = Object.assign(new Error(`card ${pan} cvv 123 declined, key sk_test_abc`), {
      apiKey: 'sk_test_abc',
    });

    await store.executeIdempotent('evt_pci', async () => {
      throw err;
    }).catch(() => undefined);

    const stored = JSON.stringify(store.get('evt_pci'));
    expect(stored).not.toContain(pan);
    expect(stored).not.toContain('cvv');
    expect(stored).not.toContain('sk_test_abc');
    expect(store.get('evt_pci')!.errorMessage).toBe('Operation failed');
  });

  it('keeps a well-formed custom error name', async () => {
    class GatewayTimeoutError extends Error {
      override name = 'GatewayTimeoutError';
    }
    await store.executeIdempotent('evt_named', async () => {
      throw new GatewayTimeoutError('details');
    }).catch(() => undefined);
    expect(store.get('evt_named')!.errorMessage).toBe('Operation failed (GatewayTimeoutError)');
  });

  it.each(['TypeError', 'RangeError', 'Gateway_TimeoutError', 'AError'])('preserves safe name %s', async (name) => {
    await store.executeIdempotent('evt_safe', async () => {
      throw Object.assign(new Error('details 4111111111111111'), { name });
    }).catch(() => undefined);
    expect(store.get('evt_safe')!.errorMessage).toBe(`Operation failed (${name})`);
  });

  it.each([
    ['plain Error', new Error('x')],
    ['name with spaces and PAN', Object.assign(new Error('x'), { name: 'Declined 4111111111111111' })],
    ['PAN glued into name', Object.assign(new Error('x'), { name: 'Declined4111111111111111' })],
    ['PAN glued into Error-suffixed name', Object.assign(new Error('x'), { name: 'Card4111111111111111Error' })],
    ['digit-bearing name', Object.assign(new Error('x'), { name: 'Http2Error' })],
    ['live-key-like name', Object.assign(new Error('x'), { name: 'sk_live_abc123' })],
    ['test-key-like name without digits', Object.assign(new Error('x'), { name: 'sk_test_abc' })],
    ['name not ending in Error', Object.assign(new Error('x'), { name: 'GatewayTimeout' })],
    ['bare "Error" name', Object.assign(new Error('x'), { name: 'Error' })],
    ['over-long name', Object.assign(new Error('x'), { name: `${'A'.repeat(60)}Error` })],
    ['non-string name', Object.assign(new Error('x'), { name: 42 as unknown as string })],
    ['non-Error string', 'card 4111111111111111'],
    ['non-Error object with Error-like name', { name: 'TypeError', message: 'card 4111111111111111' }],
    ['undefined', undefined],
  ])('falls back to exactly "Operation failed" for %s', async (_label, thrown) => {
    await store.executeIdempotent('evt_odd', async () => {
      throw thrown;
    }).catch(() => undefined);
    const stored = store.get('evt_odd')!;
    expect(stored.status).toBe('FAILED');
    expect(stored.errorMessage).toBe('Operation failed');
    expect(JSON.stringify(stored)).not.toMatch(/4111|sk_/);
  });

  it('a throwing name getter still yields FAILED with the generic message and rethrows the original', async () => {
    const original = new Error('x');
    Object.defineProperty(original, 'name', {
      get() {
        throw new Error('getter boom');
      },
    });

    await expect(
      store.executeIdempotent('evt_getter', async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    expect(store.get('evt_getter')).toMatchObject({ status: 'FAILED', errorMessage: 'Operation failed' });
  });
});

describe('result isolation (structuredClone)', () => {
  it('mutating the first caller’s result does not change cached replays', async () => {
    const original = { paymentId: 'pay_1', amountCents: 1999, lines: [{ amountCents: 1999 }] };
    const first = await store.executeIdempotent('evt_1', async () => original);

    // First caller gets an equal copy, not the operation's own object.
    expect(first).not.toBe(original);
    expect(first).toEqual(original);
    first.amountCents = 0;
    first.lines[0]!.amountCents = 0;
    first.lines.push({ amountCents: 1 });

    const replay = await store.executeIdempotent('evt_1', async () => ({ paymentId: 'x', amountCents: -1, lines: [] }));
    expect(replay).toEqual({ paymentId: 'pay_1', amountCents: 1999, lines: [{ amountCents: 1999 }] });
  });

  it('first caller and replays get identical plain-data copies, even for class instances', async () => {
    class PaymentReceipt {
      constructor(
        readonly paymentId: string,
        readonly amountCents: number,
      ) {}
      format(): string {
        return `${this.paymentId}`;
      }
    }
    const original = new PaymentReceipt('pay_1', 1999);

    const first = await store.executeIdempotent('evt_cls', async () => original);
    const replay = await store.executeIdempotent('evt_cls', async () => new PaymentReceipt('x', 0));

    for (const copy of [first, replay]) {
      expect(copy).not.toBe(original);
      expect(copy).not.toBeInstanceOf(PaymentReceipt);
      expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
      expect(copy).toStrictEqual({ paymentId: 'pay_1', amountCents: 1999 });
    }
    expect(first).not.toBe(replay);
  });

  it('mutating the operation’s own object after it returns does not change the cache', async () => {
    const original = { amountCents: 1999 };
    await store.executeIdempotent('evt_own', async () => original);
    original.amountCents = 0;
    await expect(store.executeIdempotent('evt_own', async () => ({ amountCents: -1 }))).resolves.toEqual({
      amountCents: 1999,
    });
  });
});

describe('key forwarding to operation (gateway idempotency contract)', () => {
  it.each([
    ['simple', 'evt_1'],
    ['surrounding whitespace is not trimmed', '  evt_1  '],
    ['unicode and punctuation', 'tenant-42:évt/1?x=y'],
  ])('passes the exact key argument to operation(key) — %s', async (_label, key) => {
    const op = vi.fn(async (idempotencyKey: string) => `charged:${idempotencyKey}`);

    await expect(store.executeIdempotent(key, op)).resolves.toBe(`charged:${key}`);
    expect(op).toHaveBeenCalledTimes(1);
    expect(op).toHaveBeenCalledWith(key);
    expect(op.mock.calls[0]![0]).toBe(key);
    expect(op.mock.calls[0]).toHaveLength(1);
  });

  it('forwards the same key on a retry after FAILED, so the gateway can deduplicate a 504-after-charge', async () => {
    // Simulated gateway that deduplicates on Idempotency-Key.
    const gatewayCharges = new Map<string, { chargeId: string }>();
    let timeoutOnce = true;
    const op = vi.fn(async (idempotencyKey: string) => {
      const charge = gatewayCharges.get(idempotencyKey) ?? { chargeId: `ch_${gatewayCharges.size + 1}` };
      gatewayCharges.set(idempotencyKey, charge);
      if (timeoutOnce) {
        timeoutOnce = false;
        throw Object.assign(new Error('gateway timeout'), { name: 'GatewayTimeoutError', statusCode: 504 });
      }
      return charge;
    });

    await expect(store.executeIdempotent('evt_pay', op)).rejects.toMatchObject({ statusCode: 504 });
    expect(store.get('evt_pay')!.status).toBe('FAILED');

    await expect(store.executeIdempotent('evt_pay', op)).resolves.toEqual({ chargeId: 'ch_1' });
    expect(op.mock.calls).toEqual([['evt_pay'], ['evt_pay']]);
    expect(gatewayCharges.size).toBe(1); // charged once despite the retry
  });

  it('does not call operation on a COMPLETED replay', async () => {
    const op = vi.fn(async (k: string) => k);
    await store.executeIdempotent('evt_1', op);
    await store.executeIdempotent('evt_1', op);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('mutating a replayed result does not affect later replays', async () => {
    type Receipt = { amountCents: number; tags: string[] };
    const never = async (): Promise<Receipt> => ({ amountCents: 0, tags: [] });
    await store.executeIdempotent<Receipt>('evt_1', async () => ({ amountCents: 1999, tags: ['a'] }));

    const replay1 = await store.executeIdempotent('evt_1', never);
    replay1.amountCents = 0;
    replay1.tags.push('evil');

    const replay2 = await store.executeIdempotent('evt_1', never);
    expect(replay2).toEqual({ amountCents: 1999, tags: ['a'] });
    expect(replay2).not.toBe(replay1);
  });

  it('mutating get().result does not affect the cache', async () => {
    await store.executeIdempotent('evt_1', async () => ({ amountCents: 1999 }));

    const record = store.get<{ amountCents: number }>('evt_1')!;
    record.result!.amountCents = 0;

    expect(store.get<{ amountCents: number }>('evt_1')!.result).toEqual({ amountCents: 1999 });
    await expect(store.executeIdempotent('evt_1', async () => ({ amountCents: 0 }))).resolves.toEqual({
      amountCents: 1999,
    });
  });

  it('get() on PROCESSING/FAILED records has no result property', async () => {
    await store.executeIdempotent('evt_f', async () => {
      throw new TypeError('x');
    }).catch(() => undefined);
    expect(store.get('evt_f')).not.toHaveProperty('result');
  });

});

describe('UNRECOVERABLE: operation succeeded but result is not cloneable', () => {
  /** Simulates a charge whose result can't be cloned; counts side effects. */
  function nonCloneableCharge() {
    const charges: string[] = [];
    const op = vi.fn(async () => {
      charges.push('charged'); // the payment side effect
      return { paymentId: 'pay_1', amountCents: 1999, onRefund: () => 'not cloneable' };
    });
    return { op, charges };
  }

  it('records UNRECOVERABLE and rejects the first caller with IdempotencyUnrecoverableError (500)', async () => {
    const { op, charges } = nonCloneableCharge();
    clock = 4_000;

    const err = await store.executeIdempotent('evt_fn', op).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdempotencyUnrecoverableError);
    expect((err as IdempotencyUnrecoverableError).statusCode).toBe(500);
    expect(store.get('evt_fn')).toEqual({
      key: 'evt_fn',
      status: 'UNRECOVERABLE',
      errorMessage: 'Operation succeeded but its result could not be stored',
      updatedAt: 4_000,
    });
    expect(op).toHaveBeenCalledTimes(1);
    expect(charges).toEqual(['charged']);
  });

  it('NEVER re-runs the operation: every later call rejects with 500, even with a cloneable handler', async () => {
    const { op, charges } = nonCloneableCharge();
    await store.executeIdempotent('evt_fn', op).catch(() => undefined);

    const healthyOp = vi.fn(async () => ({ paymentId: 'pay_2', amountCents: 1999 }));
    for (let i = 0; i < 5; i++) {
      await expect(store.executeIdempotent('evt_fn', op)).rejects.toBeInstanceOf(IdempotencyUnrecoverableError);
      await expect(store.executeIdempotent('evt_fn', healthyOp)).rejects.toMatchObject({ statusCode: 500 });
    }

    expect(op).toHaveBeenCalledTimes(1);
    expect(healthyOp).not.toHaveBeenCalled();
    expect(charges).toEqual(['charged']); // exactly one charge
    expect(store.get('evt_fn')!.status).toBe('UNRECOVERABLE');
  });

  it('concurrent duplicates while the first is in flight get 409, then 500 after it settles; one charge total', async () => {
    const gate = deferred<{ fn: () => void }>();
    const op = vi.fn(() => gate.promise);

    const first = store.executeIdempotent('evt_fn', op);
    await expect(store.executeIdempotent('evt_fn', op)).rejects.toBeInstanceOf(IdempotencyConflictError);

    gate.resolve({ fn: () => undefined });
    await expect(first).rejects.toBeInstanceOf(IdempotencyUnrecoverableError);
    await expect(store.executeIdempotent('evt_fn', op)).rejects.toBeInstanceOf(IdempotencyUnrecoverableError);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('does not leak the result, the key, or the clone error in the error or the stored record', async () => {
    const key = 'idem_4111111111111111';
    const op = async () => ({ pan: '4111111111111111', apiKey: 'sk_test_abc', fn: () => 'secret-fn-body' });

    const rejectionOf = async (p: Promise<unknown>): Promise<Error> => {
      try {
        await p;
      } catch (e) {
        expect(e).toBeInstanceOf(IdempotencyUnrecoverableError);
        return e as Error;
      }
      throw new Error('expected rejection');
    };
    const first = await rejectionOf(store.executeIdempotent(key, op));
    const replay = await rejectionOf(store.executeIdempotent(key, op));

    for (const err of [first, replay]) {
      expect(err.message).not.toMatch(/4111|sk_test|secret-fn-body|DataCloneError|could not be cloned/);
      expect(err.cause).toBeUndefined();
    }
    expect(store.get(key)).not.toHaveProperty('result');
    expect(JSON.stringify(store.get(key))).not.toMatch(/sk_test|secret-fn-body/);
  });

  it('a throwing clock still settles to UNRECOVERABLE (claim timestamp), not stuck PROCESSING', async () => {
    let calls = 0;
    const s = new IdempotencyStore({
      now: () => {
        calls += 1;
        if (calls > 1) throw new Error('clock unavailable');
        return 8_000;
      },
    });
    const op = vi.fn(async () => ({ fn: () => undefined }));

    await expect(s.executeIdempotent('evt_fn', op)).rejects.toBeInstanceOf(IdempotencyUnrecoverableError);
    expect(s.get('evt_fn')).toMatchObject({ status: 'UNRECOVERABLE', updatedAt: 8_000 });
    await expect(s.executeIdempotent('evt_fn', op)).rejects.toBeInstanceOf(IdempotencyUnrecoverableError);
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('does not affect other keys', async () => {
    await store.executeIdempotent('evt_bad', async () => ({ fn: () => undefined })).catch(() => undefined);
    await expect(store.executeIdempotent('evt_good', async () => 'ok')).resolves.toBe('ok');
  });

  it('an operation that THROWS is FAILED and retryable (safe via gateway key dedupe), not UNRECOVERABLE', async () => {
    const op = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new TypeError('declined'))
      .mockResolvedValueOnce('ok');

    await expect(store.executeIdempotent('evt_1', op)).rejects.toThrow('declined');
    expect(store.get('evt_1')!.status).toBe('FAILED');
    await expect(store.executeIdempotent('evt_1', op)).resolves.toBe('ok');
  });
});

describe('throwing clock', () => {
  /** Clock that returns `claimTime` on its first call and throws on every later call. */
  function clockThatFailsAfterClaim(claimTime: number) {
    let calls = 0;
    return () => {
      calls += 1;
      if (calls > 1) throw new Error('clock unavailable');
      return claimTime;
    };
  }

  it('on completion: record is COMPLETED with the claim timestamp and the result is returned', async () => {
    const s = new IdempotencyStore({ now: clockThatFailsAfterClaim(5_000) });
    const op = vi.fn(async () => 'charged');

    await expect(s.executeIdempotent('evt_1', op)).resolves.toBe('charged');
    expect(s.get('evt_1')).toEqual({ key: 'evt_1', status: 'COMPLETED', result: 'charged', updatedAt: 5_000 });

    // Not stuck: a duplicate replays instead of getting 409, and does not re-run.
    await expect(s.executeIdempotent('evt_1', op)).resolves.toBe('charged');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('on failure: record is FAILED with the claim timestamp and the ORIGINAL error is rethrown', async () => {
    const s = new IdempotencyStore({ now: clockThatFailsAfterClaim(6_000) });
    const original = new TypeError('declined');

    await expect(
      s.executeIdempotent('evt_1', async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    expect(s.get('evt_1')).toEqual({
      key: 'evt_1',
      status: 'FAILED',
      errorMessage: 'Operation failed (TypeError)',
      updatedAt: 6_000,
    });
  });

  it('on failure the key is retryable (not stuck PROCESSING)', async () => {
    let fail = false;
    const s = new IdempotencyStore({
      now: () => {
        if (fail) throw new Error('clock unavailable');
        return 7_000;
      },
    });
    const gate = deferred<string>();
    const pending = s.executeIdempotent('evt_1', () => gate.promise);
    fail = true;
    gate.reject(new Error('transient'));
    await expect(pending).rejects.toThrow('transient');
    expect(s.get('evt_1')!.status).toBe('FAILED');

    fail = false;
    await expect(s.executeIdempotent('evt_1', async () => 'ok')).resolves.toBe('ok');
  });

  it('if the clock throws while claiming, nothing is claimed and the operation does not run', async () => {
    const clockErr = new Error('clock unavailable');
    const s = new IdempotencyStore({
      now: () => {
        throw clockErr;
      },
    });
    const op = vi.fn(async () => 'x');

    await expect(s.executeIdempotent('evt_1', op)).rejects.toBe(clockErr);
    expect(op).not.toHaveBeenCalled();
    expect(s.get('evt_1')).toBeUndefined();
  });
});

describe('key validation', () => {
  it.each([
    ['empty', ''],
    ['spaces', '   '],
    ['tabs/newlines', '\t\n'],
  ])('rejects %s key with TypeError and does not run the handler', async (_label, key) => {
    const op = vi.fn(async () => 1);
    await expect(store.executeIdempotent(key, op)).rejects.toBeInstanceOf(TypeError);
    expect(op).not.toHaveBeenCalled();
    expect(store.get(key)).toBeUndefined();
  });

  it('rejects a non-string key smuggled past the type system', async () => {
    const op = vi.fn(async () => 1);
    await expect(store.executeIdempotent(undefined as unknown as string, op)).rejects.toBeInstanceOf(TypeError);
    expect(op).not.toHaveBeenCalled();
  });
});

describe('default clock', () => {
  it('uses Date.now when no clock is injected', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(123_456);
      const defaultStore = new IdempotencyStore();
      await defaultStore.executeIdempotent('evt_1', async () => 1);
      expect(defaultStore.get('evt_1')!.updatedAt).toBe(123_456);
    } finally {
      vi.useRealTimers();
    }
  });
});
