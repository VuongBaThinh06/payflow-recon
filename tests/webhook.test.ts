/**
 * Integration tests for the HTTP layer (spec §5): real node:http server on an
 * ephemeral port, real fetch, injected recorder/sleep/random (no real timers).
 */
import { createServer, request, type ClientRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BODY_BYTES,
  createApp,
  signPayload,
  verifySignature,
  type AppConfig,
  type FailureEvent,
  type PaymentRecorder,
} from '../src/api/webhookHandler.js';
import { createInMemoryRecorder, formatFailureEvent, loadConfigFromEnv } from '../src/index.js';
import { IdempotencyStore } from '../src/services/idempotencyStore.js';

// Obviously fake test credentials (never real secrets).
const SECRET = `whsec_test_${'a'.repeat(40)}`;
const TOKEN = `recon_test_${'b'.repeat(40)}`;
const FEE_BPS = 290;

type RecordPayment = PaymentRecorder['recordPayment'];

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

interface TestApp {
  base: string;
  recorder: ReturnType<typeof vi.fn<RecordPayment>>;
  sleeps: number[];
  store: IdempotencyStore;
  /** Every onEvent telemetry call, in order. */
  events: FailureEvent[];
}

async function startApp(
  options: { recordPayment?: RecordPayment; config?: Partial<AppConfig> } = {},
): Promise<TestApp> {
  const sleeps: number[] = [];
  const recorder = vi.fn<RecordPayment>(
    options.recordPayment ?? (async (_payment, key) => ({ recordId: `rec_${key}` })),
  );
  const store = new IdempotencyStore();
  const events: FailureEvent[] = [];
  const handler = createApp({
    onEvent: (event) => events.push(event),
    webhookSecret: SECRET,
    reconcileApiToken: TOKEN,
    platformFeeBps: FEE_BPS,
    recorder: { recordPayment: recorder },
    store,
    retry: {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
    },
    ...options.config,
  });
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, recorder, sleeps, store, events };
}

/**
 * Low-level POST via node:http, for cases fetch can't express (a declared
 * Content-Length with no body, chunked streaming). Resolves on the response.
 */
function rawPost(
  url: string,
  headers: Record<string, string | number>,
  write: (req: ClientRequest) => void,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode!, headers: res.headers, body });
        req.destroy();
      });
    });
    req.on('error', reject); // no-op if the response already resolved
    write(req);
  });
}

function paymentEvent(overrides: { eventId?: string; type?: string; data?: Record<string, unknown> } = {}) {
  return {
    eventId: overrides.eventId ?? 'evt_1',
    type: overrides.type ?? 'payment.succeeded',
    data: { transactionId: 'tx_1', amountCents: 10_000, currency: 'USD', ...overrides.data },
  };
}

/** POST a webhook. `signature: undefined` → sign raw body correctly; `null` → omit header. */
async function postWebhook(
  base: string,
  body: unknown,
  opts: { signature?: string | null; raw?: string } = {},
): Promise<Response> {
  const raw = opts.raw ?? JSON.stringify(body);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const signature = opts.signature === undefined ? signPayload(SECRET, raw) : opts.signature;
  if (signature !== null) headers['X-Webhook-Signature'] = signature;
  return fetch(`${base}/webhooks/payment`, { method: 'POST', headers, body: raw });
}

async function postReconcile(base: string, body: unknown, auth: string | null = `Bearer ${TOKEN}`): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth !== null) headers.Authorization = auth;
  return fetch(`${base}/reconcile`, { method: 'POST', headers, body: JSON.stringify(body) });
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const httpError = (statusCode: number, message = `upstream ${statusCode}`) =>
  Object.assign(new Error(message), { statusCode });

const EXPECTED_RESULT = {
  eventId: 'evt_1',
  transactionId: 'tx_1',
  currency: 'USD',
  totalCents: 10_000,
  platformFeeCents: 290,
  merchantNetCents: 9_710,
  platformFeeBps: FEE_BPS,
  recordId: 'rec_evt_1',
};

// ---------------------------------------------------------------------------

describe('HMAC signature verification', () => {
  it('valid signature → 200 with the integer-cent fee split; recorder gets the eventId as idempotency key', async () => {
    const app = await startApp();
    const res = await postWebhook(app.base, paymentEvent());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('idempotent-replayed')).toBeNull();
    const body = await res.json();
    expect(body).toEqual(EXPECTED_RESULT);
    expect(body.platformFeeCents + body.merchantNetCents).toBe(body.totalCents);
    expect(app.recorder).toHaveBeenCalledTimes(1);
    expect(app.recorder).toHaveBeenCalledWith(
      {
        eventId: 'evt_1',
        transactionId: 'tx_1',
        currency: 'USD',
        totalCents: 10_000,
        platformFeeCents: 290,
        merchantNetCents: 9_710,
      },
      'evt_1',
    );
  });

  it('accepts uppercase hex in the signature', async () => {
    const app = await startApp();
    const raw = JSON.stringify(paymentEvent());
    const sig = `sha256=${signPayload(SECRET, raw).slice('sha256='.length).toUpperCase()}`;
    expect((await postWebhook(app.base, null, { raw, signature: sig })).status).toBe(200);
  });

  it.each([
    ['missing header', null],
    ['empty header', ''],
    ['no scheme prefix', 'a'.repeat(64)],
    ['wrong scheme', `sha1=${'a'.repeat(40)}`],
    ['uppercase scheme', `SHA256=${'a'.repeat(64)}`],
    ['63 hex chars', `sha256=${'a'.repeat(63)}`],
    ['65 hex chars', `sha256=${'a'.repeat(65)}`],
    ['non-hex chars', `sha256=${'z'.repeat(64)}`],
    ['well-formed but wrong digest', `sha256=${'0'.repeat(64)}`],
    ['two signatures', `sha256=${'0'.repeat(64)}, sha256=${'1'.repeat(64)}`],
  ])('%s → 401, recorder never called', async (_label, signature) => {
    const app = await startApp();
    const res = await postWebhook(app.base, paymentEvent(), { signature });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { code: 'invalid_signature', message: 'Missing or invalid webhook signature' },
    });
    expect(app.recorder).not.toHaveBeenCalled();
  });

  it('signature made with the wrong secret → 401', async () => {
    const app = await startApp();
    const raw = JSON.stringify(paymentEvent());
    const res = await postWebhook(app.base, null, { raw, signature: signPayload(`whsec_other_${'c'.repeat(40)}`, raw) });
    expect(res.status).toBe(401);
  });

  it('tampered body (amount changed after signing) → 401, nothing recorded', async () => {
    const app = await startApp();
    const original = JSON.stringify(paymentEvent());
    const tampered = JSON.stringify(paymentEvent({ data: { amountCents: 1 } }));
    const res = await postWebhook(app.base, null, { raw: tampered, signature: signPayload(SECRET, original) });
    expect(res.status).toBe(401);
    expect(app.recorder).not.toHaveBeenCalled();
    expect(app.store.get('evt_1')).toBeUndefined();
  });

  it('verifies the RAW bytes: semantically equal but re-serialized JSON → 401', async () => {
    const app = await startApp();
    const event = paymentEvent();
    const res = await postWebhook(app.base, null, {
      raw: JSON.stringify(event, null, 2),
      signature: signPayload(SECRET, JSON.stringify(event)),
    });
    expect(res.status).toBe(401);
  });

  it('401 responses never contain the secret or any signature', async () => {
    const app = await startApp();
    const raw = JSON.stringify(paymentEvent());
    const wrongSig = `sha256=${'0'.repeat(64)}`;
    const res = await postWebhook(app.base, null, { raw, signature: wrongSig });
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(signPayload(SECRET, raw).slice(7));
    expect(text).not.toContain('0'.repeat(64));
  });

  it('signature is checked before JSON parsing: bad signature + bad JSON → 401, not 422', async () => {
    const app = await startApp();
    const res = await postWebhook(app.base, null, { raw: '{not json', signature: `sha256=${'0'.repeat(64)}` });
    expect(res.status).toBe(401);
  });

  it('verifySignature never throws on odd header values', () => {
    const body = Buffer.from('{}');
    for (const header of [undefined, '', 'sha256=', ['a', 'b'], `sha256=${'é'.repeat(64)}`]) {
      expect(verifySignature(SECRET, body, header as string | undefined)).toBe(false);
    }
    expect(verifySignature(SECRET, body, signPayload(SECRET, body))).toBe(true);
  });
});

describe('payload validation (422) and limits (413)', () => {
  it('invalid JSON with a valid signature → 422 invalid_payload', async () => {
    const app = await startApp();
    const res = await postWebhook(app.base, null, { raw: '{"eventId": ' });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('invalid_payload');
    expect(app.recorder).not.toHaveBeenCalled();
  });

  it.each([
    ['array body', [], 'Body'],
    ['null body', null, 'Body'],
    ['missing eventId', { ...paymentEvent(), eventId: undefined }, 'eventId'],
    ['whitespace eventId', paymentEvent({ eventId: '   ' }), 'eventId'],
    ['256-char eventId', paymentEvent({ eventId: 'e'.repeat(256) }), 'eventId'],
    ['missing type', { ...paymentEvent(), type: undefined }, 'type'],
    ['missing data', { eventId: 'evt_1', type: 'payment.succeeded' }, 'data'],
    ['missing transactionId', paymentEvent({ data: { transactionId: undefined } }), 'data.transactionId'],
    ['float dollars amount', paymentEvent({ data: { amountCents: 19.99 } }), 'data.amountCents'],
    ['negative amount', paymentEvent({ data: { amountCents: -1 } }), 'data.amountCents'],
    ['string amount', paymentEvent({ data: { amountCents: '10000' } }), 'data.amountCents'],
    ['unsafe integer amount', paymentEvent({ data: { amountCents: 2 ** 53 } }), 'data.amountCents'],
    ['lowercase currency', paymentEvent({ data: { currency: 'usd' } }), 'data.currency'],
    ['numeric currency', paymentEvent({ data: { currency: 840 } }), 'data.currency'],
  ])('%s → 422 naming the field, value not echoed, nothing claimed', async (_label, body, field) => {
    const app = await startApp();
    const res = await postWebhook(app.base, body);
    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error.code).toBe('invalid_payload');
    expect(error.message).toContain(field);
    expect(error.message).not.toMatch(/19\.99|10000|usd|840|eeeee/);
    expect(app.recorder).not.toHaveBeenCalled();
    expect(app.store.get('evt_1')).toBeUndefined();
  });

  it('unsupported event type → 422 unsupported_event_type', async () => {
    const app = await startApp();
    const res = await postWebhook(app.base, paymentEvent({ type: 'payment.refunded' }));
    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error.code).toBe('unsupported_event_type');
    expect(error.message).not.toContain('refunded');
  });

  it('a rejected payload does not occupy the eventId: a valid event with the same id then succeeds', async () => {
    const app = await startApp();
    expect((await postWebhook(app.base, paymentEvent({ data: { amountCents: 1.5 } }))).status).toBe(422);
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(200);
  });

  it('the fee rate comes from server config; a payload-supplied fee is ignored', async () => {
    const app = await startApp();
    const res = await postWebhook(app.base, paymentEvent({ data: { platformFeeBps: 0, platformFeeCents: 0 } }));
    const body = await res.json();
    expect(body.platformFeeBps).toBe(FEE_BPS);
    expect(body.platformFeeCents).toBe(290);
  });

  it('unknown payload fields (e.g. card data) are never echoed or forwarded', async () => {
    const app = await startApp();
    const res = await postWebhook(app.base, paymentEvent({ data: { pan: '4111111111111111', cvv: '123' } }));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toMatch(/4111|cvv|pan/);
    expect(JSON.stringify(app.recorder.mock.calls)).not.toMatch(/4111|cvv|pan/);
  });

  it.each([
    [1, 0, 1], // 0.029¢ fee rounds half-up to 0
    [3, 0, 3], // 0.087¢ → 0
    [999, 29, 970],
    [10_001, 290, 9_711],
  ])('odd-cent total %i → fee %i + net %i sums exactly over HTTP', async (amountCents, fee, net) => {
    const app = await startApp();
    const body = await (await postWebhook(app.base, paymentEvent({ data: { amountCents } }))).json();
    expect(body.platformFeeCents).toBe(fee);
    expect(body.merchantNetCents).toBe(net);
    expect(body.platformFeeCents + body.merchantNetCents).toBe(amountCents);
  });

  it('body over 1 MiB → 413 before signature verification, nothing recorded', async () => {
    const app = await startApp();
    const raw = JSON.stringify({ ...paymentEvent(), padding: 'x'.repeat(MAX_BODY_BYTES) });
    const res = await postWebhook(app.base, null, { raw });
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe('payload_too_large');
    expect(app.recorder).not.toHaveBeenCalled();
  });
});

describe('idempotency over HTTP', () => {
  it('replayed event → 200 with an identical body, Idempotent-Replayed header, recorder called once', async () => {
    const app = await startApp();
    const first = await postWebhook(app.base, paymentEvent());
    const second = await postWebhook(app.base, paymentEvent());

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(await second.json()).toEqual(await first.json());
    expect(app.recorder).toHaveBeenCalledTimes(1);
  });

  it('a replayed eventId with a different payload returns the ORIGINAL result (v1 open question)', async () => {
    const app = await startApp();
    await postWebhook(app.base, paymentEvent());
    const res = await postWebhook(app.base, paymentEvent({ data: { amountCents: 50_000 } }));
    expect(res.status).toBe(200);
    expect((await res.json()).totalCents).toBe(10_000);
    expect(app.recorder).toHaveBeenCalledTimes(1);
  });

  it('concurrent duplicate while in flight → 409; the first then completes 200; later → replay', async () => {
    const entered = deferred();
    const release = deferred();
    const app = await startApp({
      recordPayment: async (_p, key) => {
        entered.resolve();
        await release.promise;
        return { recordId: `rec_${key}` };
      },
    });

    const first = postWebhook(app.base, paymentEvent());
    await entered.promise; // the first request now holds the key in PROCESSING

    const dup = await postWebhook(app.base, paymentEvent());
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: { code: 'conflict', message: 'This event is already being processed' } });

    release.resolve();
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual(EXPECTED_RESULT);

    const later = await postWebhook(app.base, paymentEvent());
    expect(later.status).toBe(200);
    expect(later.headers.get('idempotent-replayed')).toBe('true');
    expect(app.recorder).toHaveBeenCalledTimes(1);
  });

  it('different eventIds are processed independently', async () => {
    const app = await startApp();
    const [a, b] = await Promise.all([
      postWebhook(app.base, paymentEvent({ eventId: 'evt_a' })),
      postWebhook(app.base, paymentEvent({ eventId: 'evt_b' })),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(app.recorder).toHaveBeenCalledTimes(2);
  });
});

describe('upstream retries over HTTP', () => {
  it('transient 503, 503, then success → 200; every attempt forwards the same key; backoff 50, 100', async () => {
    let calls = 0;
    const app = await startApp({
      recordPayment: async (_p, key) => {
        calls += 1;
        if (calls <= 2) throw httpError(503);
        return { recordId: `rec_${key}` };
      },
    });

    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(EXPECTED_RESULT);
    expect(app.recorder.mock.calls.map((c) => c[1])).toEqual(['evt_1', 'evt_1', 'evt_1']);
    expect(app.sleeps).toEqual([50, 100]);
  });

  it.each([429, 502, 504])('transient %i is retried and recovers', async (status) => {
    let calls = 0;
    const app = await startApp({
      recordPayment: async (_p, key) => {
        calls += 1;
        if (calls === 1) throw httpError(status);
        return { recordId: `rec_${key}` };
      },
    });
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(200);
    expect(app.recorder).toHaveBeenCalledTimes(2);
  });

  it('a gateway that processed the charge but returned 504 is not double-charged (key forwarding)', async () => {
    const gateway = createInMemoryRecorder();
    let firstAttempt = true;
    const app = await startApp({
      recordPayment: async (payment, key) => {
        const receipt = await gateway.recordPayment(payment, key); // charge happens here
        if (firstAttempt) {
          firstAttempt = false;
          throw httpError(504); // ...but the response is lost
        }
        return receipt;
      },
    });

    const body = await (await postWebhook(app.base, paymentEvent())).json();
    expect(body.recordId).toBe('rec_1'); // same receipt: deduplicated by key, charged once
    // A second, distinct event gets a new record, proving the gateway counted only one charge before.
    const other = await (await postWebhook(app.base, paymentEvent({ eventId: 'evt_2' }))).json();
    expect(other.recordId).toBe('rec_2');
  });

  it('retries exhausted → 502 upstream_failure without upstream details; a resend later recovers', async () => {
    let healthy = false;
    const app = await startApp({
      recordPayment: async (_p, key) => {
        if (!healthy) throw httpError(503, 'gateway down: api_key=sk_test_abc');
        return { recordId: `rec_${key}` };
      },
    });

    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text).error.code).toBe('upstream_failure');
    expect(text).not.toMatch(/sk_test|gateway down/);
    expect(app.recorder).toHaveBeenCalledTimes(4); // default maxAttempts
    expect(app.store.get('evt_1')!.status).toBe('FAILED');

    healthy = true;
    const retry = await postWebhook(app.base, paymentEvent());
    expect(retry.status).toBe(200);
    expect(retry.headers.get('idempotent-replayed')).toBeNull();
    expect(await retry.json()).toEqual(EXPECTED_RESULT);
  });

  it('non-retryable upstream 400 → 502 after exactly one call', async () => {
    const app = await startApp({
      recordPayment: async () => {
        throw httpError(400);
      },
    });
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(502);
    expect(app.recorder).toHaveBeenCalledTimes(1);
    expect(app.sleeps).toEqual([]);
  });

  it('UNRECOVERABLE (processed, result not storable) → 500 on every attempt; recorder runs once', async () => {
    const app = await startApp({
      // A buggy recorder returning a non-cloneable recordId: the payment happened but can't be replayed.
      recordPayment: async () => ({ recordId: Symbol('not cloneable') as unknown as string }),
    });

    for (let i = 0; i < 3; i++) {
      const res = await postWebhook(app.base, paymentEvent());
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe('unrecoverable');
    }
    expect(app.recorder).toHaveBeenCalledTimes(1);
    expect(app.store.get('evt_1')!.status).toBe('UNRECOVERABLE');
  });
});

describe('POST /reconcile', () => {
  const tx = (transactionId: string, amountCents: number, currency = 'USD') => ({
    transactionId,
    amountCents,
    currency,
  });

  it.each([
    ['missing Authorization', null],
    ['wrong token', `Bearer recon_test_${'x'.repeat(40)}`],
    ['token prefix only', `Bearer ${TOKEN.slice(0, 20)}`],
    ['token with suffix', `Bearer ${TOKEN}x`],
    ['wrong scheme', `Basic ${TOKEN}`],
    ['no scheme', TOKEN],
  ])('%s → 401 without leaking the token', async (_label, auth) => {
    const app = await startApp();
    const res = await postReconcile(app.base, { ledger: [], gateway: [] }, auth);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(JSON.parse(text).error.code).toBe('unauthorized');
    expect(text).not.toContain(TOKEN);
  });

  it('valid request → 200 with the reconciliation report (integer cents, sorted, summary, totals)', async () => {
    const app = await startApp();
    const res = await postReconcile(app.base, {
      ledger: [tx('b', 500), tx('a', 1000), tx('c', 250)],
      gateway: [tx('a', 1000), tx('b', 503), tx('d', 75)],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [
        { transactionId: 'a', status: 'MATCHED', ledgerAmountCents: 1000, gatewayAmountCents: 1000 },
        {
          transactionId: 'b',
          status: 'DISCREPANCY',
          ledgerAmountCents: 500,
          gatewayAmountCents: 503,
          differenceCents: 3,
          reason: 'AMOUNT_MISMATCH',
        },
        { transactionId: 'c', status: 'MISSING_IN_GATEWAY', ledgerAmountCents: 250 },
        { transactionId: 'd', status: 'MISSING_IN_LEDGER', gatewayAmountCents: 75 },
      ],
      summary: { MATCHED: 1, DISCREPANCY: 1, MISSING_IN_GATEWAY: 1, MISSING_IN_LEDGER: 1 },
      totals: { ledgerCents: 1750, gatewayCents: 1578 },
    });
  });

  it.each([
    ['float amount', { ledger: [tx('a', 19.99)], gateway: [] }, /amountCents/],
    ['cross-currency batches', { ledger: [tx('a', 1, 'USD')], gateway: [tx('a', 1, 'EUR')] }, /different currencies/],
    ['duplicate gateway id', { ledger: [], gateway: [tx('g', 1), tx('g', 1)] }, /Duplicate transactionId in gateway/],
    ['missing batches', {}, /ledger must be an array/],
  ])('%s → 422 reconciliation_rejected with a sanitized message', async (_label, body, pattern) => {
    const app = await startApp();
    const res = await postReconcile(app.base, body);
    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error.code).toBe('reconciliation_rejected');
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toMatch(/19\.99/);
  });

  it('a PAN-like transactionId in a rejection is masked (spec §4 rule 13)', async () => {
    const app = await startApp();
    const pan = '4111111111111111';
    const res = await postReconcile(app.base, { ledger: [tx(pan, 1), tx(pan, 1)], gateway: [] });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).toContain('****1111');
    expect(text).not.toContain(pan);
  });

  it.each([
    ['invalid JSON', '{nope'],
    ['array body', '[]'],
  ])('%s → 422 invalid_payload', async (_label, raw) => {
    const app = await startApp();
    const res = await fetch(`${app.base}/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: raw,
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('invalid_payload');
  });
});

describe('routing and robustness', () => {
  it('unknown path → 404', async () => {
    const app = await startApp();
    const res = await fetch(`${app.base}/nope`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });

  it.each(['/webhooks/payment', '/reconcile'])('GET %s → 405 with Allow: POST', async (path) => {
    const app = await startApp();
    const res = await fetch(`${app.base}${path}`);
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });

  it('a query string does not change routing', async () => {
    const app = await startApp();
    const raw = JSON.stringify(paymentEvent());
    const res = await fetch(`${app.base}/webhooks/payment?source=test`, {
      method: 'POST',
      headers: { 'X-Webhook-Signature': signPayload(SECRET, raw) },
      body: raw,
    });
    expect(res.status).toBe(200);
  });

  it('an unexpected internal error → 500 internal_error without echoing details', async () => {
    const brokenStore = {
      get() {
        throw new Error('db connection string postgres://user:hunter2@db');
      },
    } as unknown as IdempotencyStore;
    const app = await startApp({ config: { store: brokenStore } });
    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text).error.code).toBe('internal_error');
    expect(text).not.toMatch(/hunter2|postgres/);
  });
});

describe('configuration', () => {
  const base = (): AppConfig => ({
    webhookSecret: SECRET,
    reconcileApiToken: TOKEN,
    platformFeeBps: FEE_BPS,
    recorder: { recordPayment: async () => ({ recordId: 'r' }) },
  });

  it.each([
    ['short webhookSecret', { webhookSecret: 'short_secret_value' }, RangeError, 'webhookSecret'],
    ['missing webhookSecret', { webhookSecret: undefined }, TypeError, 'webhookSecret'],
    ['short reconcileApiToken', { reconcileApiToken: 'tok' }, RangeError, 'reconcileApiToken'],
    ['token with whitespace', { reconcileApiToken: `${'t'.repeat(32)} x` }, RangeError, 'reconcileApiToken'],
    ['fractional fee bps', { platformFeeBps: 2.5 }, RangeError, 'platformFeeBps'],
    ['fee bps over 100%', { platformFeeBps: 10_001 }, RangeError, 'platformFeeBps'],
    ['missing recorder', { recorder: undefined }, TypeError, 'recorder'],
  ])('createApp rejects %s, naming the option without echoing values', (_label, override, ErrorType, name) => {
    const config = { ...base(), ...override } as AppConfig;
    let error: Error | undefined;
    try {
      createApp(config);
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(ErrorType);
    expect(error!.message).toContain(name);
    expect(error!.message).not.toContain('short_secret_value');
  });

  it('loadConfigFromEnv reads required vars and defaults PORT to 3000', () => {
    expect(
      loadConfigFromEnv({ WEBHOOK_SECRET: SECRET, RECONCILE_API_TOKEN: TOKEN, PLATFORM_FEE_BPS: '290' }),
    ).toEqual({ webhookSecret: SECRET, reconcileApiToken: TOKEN, platformFeeBps: 290, port: 3000 });
  });

  it.each([
    ['missing WEBHOOK_SECRET', { RECONCILE_API_TOKEN: TOKEN, PLATFORM_FEE_BPS: '290' }, 'WEBHOOK_SECRET'],
    ['missing RECONCILE_API_TOKEN', { WEBHOOK_SECRET: SECRET, PLATFORM_FEE_BPS: '290' }, 'RECONCILE_API_TOKEN'],
    ['missing PLATFORM_FEE_BPS', { WEBHOOK_SECRET: SECRET, RECONCILE_API_TOKEN: TOKEN }, 'PLATFORM_FEE_BPS'],
    ['fractional PLATFORM_FEE_BPS', { WEBHOOK_SECRET: SECRET, RECONCILE_API_TOKEN: TOKEN, PLATFORM_FEE_BPS: '2.9' }, 'PLATFORM_FEE_BPS'],
    ['bad PORT', { WEBHOOK_SECRET: SECRET, RECONCILE_API_TOKEN: TOKEN, PLATFORM_FEE_BPS: '290', PORT: '99999' }, 'PORT'],
  ])('loadConfigFromEnv: %s → error naming the variable only', (_label, env, name) => {
    let error: Error | undefined;
    try {
      loadConfigFromEnv(env);
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(name);
    expect(error!.message).not.toContain(SECRET);
    expect(error!.message).not.toContain(TOKEN);
  });

  it('the in-memory recorder deduplicates by idempotency key', async () => {
    const recorder = createInMemoryRecorder();
    const payment = { eventId: 'e', transactionId: 't', currency: 'USD', totalCents: 1, platformFeeCents: 0, merchantNetCents: 1 };
    const a = await recorder.recordPayment(payment, 'k1');
    const b = await recorder.recordPayment(payment, 'k1');
    const c = await recorder.recordPayment(payment, 'k2');
    expect(a).toEqual(b);
    expect(c.recordId).not.toBe(a.recordId);
  });
});

describe('retry config is validated at startup (MEDIUM fix)', () => {
  const base = (): AppConfig => ({
    webhookSecret: SECRET,
    reconcileApiToken: TOKEN,
    platformFeeBps: FEE_BPS,
    recorder: { recordPayment: async () => ({ recordId: 'r' }) },
  });

  it.each([
    ['maxAttempts above the limit', { maxAttempts: 50 }, RangeError, 'maxAttempts'],
    ['maxAttempts 0', { maxAttempts: 0 }, RangeError, 'maxAttempts'],
    ['fractional baseDelayMs', { baseDelayMs: 10.5 }, RangeError, 'baseDelayMs'],
    ['maxDelayMs over the setTimeout limit', { maxDelayMs: 3e9 }, RangeError, 'maxDelayMs'],
    ['non-function sleep', { sleep: 'later' }, TypeError, 'sleep'],
    ['non-function random', { random: 0.5 }, TypeError, 'random'],
    ['null retry', null, TypeError, 'retry'],
    ['array retry', [], TypeError, 'retry'],
  ])('createApp throws immediately for %s, naming it', (_label, retry, ErrorType, name) => {
    const recordPayment = vi.fn(async () => ({ recordId: 'r' }));
    let error: Error | undefined;
    try {
      createApp({ ...base(), recorder: { recordPayment }, retry: retry as unknown as AppConfig['retry'] });
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(ErrorType);
    expect(error!.message).toContain(name);
    expect(recordPayment).not.toHaveBeenCalled();
  });

  it('valid and omitted retry configs are accepted', () => {
    expect(() => createApp(base())).not.toThrow();
    expect(() => createApp({ ...base(), retry: {} })).not.toThrow();
    expect(() => createApp({ ...base(), retry: { maxAttempts: 20, baseDelayMs: 0, maxDelayMs: 2_147_483_647 } })).not.toThrow();
  });

  it('a non-function onEvent is rejected at startup', () => {
    expect(() => createApp({ ...base(), onEvent: 'log' as unknown as AppConfig['onEvent'] })).toThrow(TypeError);
  });
});

describe('502 is reserved for recorder errors; everything else is 500 (MEDIUM fix)', () => {
  it('a recorder that resolves a malformed receipt → 500 internal_error, not 502', async () => {
    const app = await startApp({
      recordPayment: async () => undefined as unknown as { recordId: string },
    });
    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('internal_error');
    expect(app.events).toEqual([{ code: 'internal_error', eventId: 'evt_1', status: 500 }]);
  });

  it('a random() misbehavior during backoff → 500 internal_error even though its cause is a recorder 503', async () => {
    const app = await startApp({
      recordPayment: async () => {
        throw httpError(503);
      },
      config: { retry: { sleep: async () => undefined, random: () => 1 } }, // passes startup checks, misbehaves at runtime
    });
    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('internal_error');
    expect(app.recorder).toHaveBeenCalledTimes(1);
  });

  it('a clock that throws while claiming → 500 internal_error, recorder never called', async () => {
    const store = new IdempotencyStore({
      now: () => {
        throw new Error('clock unavailable');
      },
    });
    const app = await startApp({ config: { store } });
    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('internal_error');
    expect(app.recorder).not.toHaveBeenCalled();
  });

  it('a recorder that throws a non-Error value still maps to 502 (identity, not instanceof)', async () => {
    const app = await startApp({
      recordPayment: async () => {
        throw 'upstream exploded'; // eslint-disable-line no-throw-literal
      },
    });
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(502);
  });

  it('a recorder that throws synchronously (not a rejected promise) still maps to 502', async () => {
    const app = await startApp({
      recordPayment: (() => {
        throw httpError(400);
      }) as unknown as RecordPayment,
    });
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(502);
  });
});

describe('onEvent sanitized telemetry (MEDIUM fix)', () => {
  /** An event must have exactly these keys and no payload-derived values. */
  function expectSanitized(event: FailureEvent): void {
    expect(Object.keys(event).sort()).toEqual(['code', 'eventId', 'status']);
    const text = JSON.stringify(event);
    expect(text).not.toMatch(/10000|9710|290|tx_1|USD|sk_test|whsec|recon_test|rec_|Error|stack/i);
  }

  it('unrecoverable → exactly one event per failing request with { code, eventId, status }', async () => {
    const app = await startApp({
      recordPayment: async () => ({ recordId: Symbol('not cloneable') as unknown as string }),
    });
    await postWebhook(app.base, paymentEvent());
    expect(app.events).toEqual([{ code: 'unrecoverable', eventId: 'evt_1', status: 500 }]);
    expectSanitized(app.events[0]!);

    await postWebhook(app.base, paymentEvent()); // later attempts are still alerted
    expect(app.events).toHaveLength(2);
    expect(app.recorder).toHaveBeenCalledTimes(1);
  });

  it('upstream_failure → one event, without the upstream error text', async () => {
    const app = await startApp({
      recordPayment: async () => {
        throw httpError(503, 'gateway down: api_key=sk_test_abc');
      },
    });
    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(502);
    expect(app.events).toEqual([{ code: 'upstream_failure', eventId: 'evt_1', status: 502 }]);
    expectSanitized(app.events[0]!);
  });

  it('internal_error → one event, without the internal error text', async () => {
    const brokenStore = {
      get() {
        throw new Error('db connection string postgres://user:hunter2@db');
      },
    } as unknown as IdempotencyStore;
    const app = await startApp({ config: { store: brokenStore } });
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(500);
    expect(app.events).toEqual([{ code: 'internal_error', eventId: 'evt_1', status: 500 }]);
    expect(JSON.stringify(app.events)).not.toMatch(/hunter2|postgres/);
  });

  it('no events for success, replay, 409, 401, 413, or 422', async () => {
    const entered = deferred();
    const release = deferred();
    const app = await startApp({
      recordPayment: async (_p, key) => {
        entered.resolve();
        await release.promise;
        return { recordId: `rec_${key}` };
      },
    });
    const first = postWebhook(app.base, paymentEvent());
    await entered.promise;
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(409);
    release.resolve();
    expect((await first).status).toBe(200);
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(200); // replay
    expect((await postWebhook(app.base, paymentEvent(), { signature: null })).status).toBe(401);
    expect((await postWebhook(app.base, paymentEvent({ data: { amountCents: 1.5 } }))).status).toBe(422);
    const big = JSON.stringify({ ...paymentEvent(), padding: 'x'.repeat(MAX_BODY_BYTES) });
    expect((await postWebhook(app.base, null, { raw: big })).status).toBe(413);
    expect(app.events).toEqual([]);
  });

  it('a throwing onEvent never changes the HTTP response', async () => {
    const app = await startApp({
      recordPayment: async () => {
        throw httpError(503);
      },
      config: {
        onEvent: () => {
          throw new Error('telemetry backend down');
        },
      },
    });
    const res = await postWebhook(app.base, paymentEvent());
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe('upstream_failure');
  });

  it('formatFailureEvent writes one JSON line with only the sanitized fields; control chars are escaped', () => {
    const line = formatFailureEvent({ code: 'unrecoverable', eventId: 'evt_1\n{"forged":true}', status: 500 });
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      level: 'error',
      event: 'unrecoverable',
      eventId: 'evt_1\n{"forged":true}',
      status: 500,
    });
  });
});

describe('413 payload_too_large: early Content-Length rejection and streaming cap', () => {
  it('a declared Content-Length over the cap → 413 immediately, before any body byte is sent', async () => {
    const app = await startApp();
    const res = await rawPost(
      `${app.base}/webhooks/payment`,
      { 'Content-Length': MAX_BODY_BYTES + 1, 'X-Webhook-Signature': `sha256=${'0'.repeat(64)}` },
      // Send the headers only (no body byte): the server must answer from the header alone.
      // (node:http buffers headers until the first write, so flush them explicitly.)
      (req) => req.flushHeaders(),
    );
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body).error.code).toBe('payload_too_large');
    expect(app.recorder).not.toHaveBeenCalled();
  });

  it('early rejection also applies to /reconcile, before authentication', async () => {
    const app = await startApp();
    const res = await rawPost(`${app.base}/reconcile`, { 'Content-Length': MAX_BODY_BYTES + 1 }, (req) =>
      req.flushHeaders(),
    );
    expect(res.status).toBe(413);
  });

  it('a chunked upload (no Content-Length) is cut off once it passes the cap → 413', async () => {
    const app = await startApp();
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const res = await rawPost(`${app.base}/webhooks/payment`, { 'Transfer-Encoding': 'chunked' }, (req) => {
      for (let sent = 0; sent <= MAX_BODY_BYTES; sent += chunk.length) req.write(chunk);
      req.end();
    });
    expect(res.status).toBe(413);
    expect(app.recorder).not.toHaveBeenCalled();
  });

  it('a body of exactly MAX_BODY_BYTES is accepted (the cap is inclusive)', async () => {
    const app = await startApp();
    const json = JSON.stringify(paymentEvent());
    const raw = json + ' '.repeat(MAX_BODY_BYTES - Buffer.byteLength(json)); // trailing whitespace is valid JSON
    expect(Buffer.byteLength(raw)).toBe(MAX_BODY_BYTES);
    const res = await postWebhook(app.base, null, { raw });
    expect(res.status).toBe(200);
  });

  it('a fetch client uploading an oversize body reliably receives the 413 (lingering close, not ECONNRESET)', async () => {
    const app = await startApp();
    // Repeated on purpose: with `Connection: close` + immediate destroy this failed intermittently.
    const raw = JSON.stringify({ ...paymentEvent(), padding: 'x'.repeat(MAX_BODY_BYTES) });
    for (let i = 0; i < 20; i++) {
      const res = await postWebhook(app.base, null, { raw });
      expect(res.status).toBe(413);
    }
    // The connection stays healthy after a 413 whose upload completed in time.
    expect((await postWebhook(app.base, paymentEvent())).status).toBe(200);
  });

  it('an upload that never completes is cut off: the server destroys the connection after the linger bound', async () => {
    const app = await startApp();
    const closed = new Promise<{ status: number; closedAfterMs: number }>((resolve, reject) => {
      const started = Date.now();
      let status = 0;
      const req = request(`${app.base}/webhooks/payment`, {
        method: 'POST',
        headers: { 'Content-Length': MAX_BODY_BYTES + 1 },
      });
      req.on('response', (res) => {
        status = res.statusCode!;
        res.resume();
      });
      // The client never sends the body; the server must not wait for it forever.
      req.on('close', () => resolve({ status, closedAfterMs: Date.now() - started }));
      req.on('error', () => undefined); // a reset after the 413 is expected here
      req.flushHeaders();
      setTimeout(() => reject(new Error('server never closed the stalled upload')), 4_000).unref();
    });

    const { status, closedAfterMs } = await closed;
    expect(status).toBe(413);
    expect(closedAfterMs).toBeLessThan(4_000); // cut off by the 1 s linger bound, not a 300 s request timeout
  });
});
