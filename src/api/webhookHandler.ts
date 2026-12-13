/**
 * Section 5 — HTTP layer. See specs/reconciliation-spec.md §5.
 *
 * Built on node:http + node:crypto only. Every collaborator (store, upstream
 * recorder, retry sleep/random) is injected, so the whole stack is testable over
 * real HTTP without real timers or network.
 *
 * Security properties:
 * - Webhook signatures: HMAC-SHA256 over the RAW body bytes, compared with
 *   crypto.timingSafeEqual on fixed-length digests.
 * - /reconcile: bearer token compared via timingSafeEqual on SHA-256 digests
 *   (hides the token's length too).
 * - Responses never contain secrets, tokens, signatures, stacks, raw bodies, or
 *   payload values. This module does not log; it reports sanitized failure
 *   events through the optional onEvent callback (spec §5 rule 4).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { calculateFeeSplit } from '../domain/money.js';
import type {
  PaymentRecorder,
  RecordedPayment,
  RetryOptions,
  TransactionRecord,
  WebhookResult,
} from '../domain/types.js';
import {
  IdempotencyConflictError,
  IdempotencyStore,
  IdempotencyUnrecoverableError,
} from '../services/idempotencyStore.js';
import { reconcileBatches } from '../services/reconciler.js';
import { executeWithRetry, validateRetryOptions } from '../services/retryExecutor.js';

export type { PaymentRecorder, RecordedPayment, WebhookResult } from '../domain/types.js';

export const WEBHOOK_PATH = '/webhooks/payment';
export const RECONCILE_PATH = '/reconcile';
export const MAX_BODY_BYTES = 1024 * 1024;
export const MIN_SECRET_LENGTH = 32;
export const SUPPORTED_EVENT_TYPE = 'payment.succeeded';
const MAX_ID_LENGTH = 255;

export interface AppConfig {
  /** HMAC-SHA256 key for webhook signatures; at least 32 characters. */
  webhookSecret: string;
  /** Bearer token for POST /reconcile; at least 32 characters. */
  reconcileApiToken: string;
  /** Integer 0..10000. Server-side config: never taken from the payload. */
  platformFeeBps: number;
  recorder: PaymentRecorder;
  /** Default: a new in-memory store (not production-ready, see spec §2). */
  store?: IdempotencyStore;
  /** idempotencyKey is always the eventId, so it cannot be overridden here. Validated at startup. */
  retry?: Omit<RetryOptions, 'idempotencyKey'>;
  /**
   * Sanitized operator alerts for failures that need attention. Never receives
   * amounts, payload fields, secrets, or error messages. Default: no-op.
   */
  onEvent?: (event: FailureEvent) => void;
}

/** Telemetry event for webhook failures that need operator attention (spec §5 rule 4). */
export interface FailureEvent {
  code: 'unrecoverable' | 'internal_error' | 'upstream_failure';
  eventId: string;
  status: number;
}

// ---------------------------------------------------------------------------
// Signatures & auth
// ---------------------------------------------------------------------------

const SIGNATURE_HEADER_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;
const BEARER_PATTERN = /^Bearer (\S+)$/;

/** `sha256=<hex>` signature for a body; used by clients and tests. */
export function signPayload(secret: string, rawBody: Buffer | string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

/**
 * Timing-safe check of an `X-Webhook-Signature` header against the raw body.
 * The format check guarantees a 32-byte digest, so the two buffers always have
 * equal length and timingSafeEqual never throws.
 */
export function verifySignature(secret: string, rawBody: Buffer, header: string | string[] | undefined): boolean {
  if (typeof header !== 'string') return false;
  const match = SIGNATURE_HEADER_PATTERN.exec(header);
  if (!match) return false;
  const received = Buffer.from(match[1]!, 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/** Timing-safe bearer check: compares SHA-256 digests, so length is not leaked. */
function verifyBearer(expectedTokenDigest: Buffer, header: string | undefined): boolean {
  if (typeof header !== 'string') return false;
  const match = BEARER_PATTERN.exec(header);
  if (!match) return false;
  return timingSafeEqual(sha256(match[1]!), expectedTokenDigest);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/** A client-facing error: status + stable code + sanitized message. */
class HttpProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpProblem';
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendProblem(res: ServerResponse, problem: HttpProblem, headers: Record<string, string> = {}): void {
  sendJson(res, problem.status, { error: { code: problem.code, message: problem.message } }, headers);
}

const payloadTooLarge = () =>
  new HttpProblem(413, 'payload_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes`);

/**
 * Read the raw body, capped at MAX_BODY_BYTES (spec §5 common rule 1):
 * - early: a declared Content-Length over the cap is rejected without reading;
 * - streaming: reading stops the moment the running total passes the cap, and
 *   nothing past the cap is buffered.
 * Either way the caller answers 413 followed by a bounded lingering close,
 * destroying the request stream if the upload exceeds it (see `respond413`).
 */
function readCappedBody(req: IncomingMessage): Promise<Buffer> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
    return Promise.reject(payloadTooLarge());
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.off('data', onData);
        req.pause();
        chunks.length = 0;
        reject(payloadTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Upper bounds on the lingering close after a 413 (spec §5 common rule 1). */
export const LINGER_MAX_MS = 1_000;
export const LINGER_MAX_BYTES = 8 * MAX_BODY_BYTES;

/**
 * 413, then a bounded "lingering close": once the response is flushed, keep
 * reading and DISCARDING upload bytes for at most LINGER_MAX_MS /
 * LINGER_MAX_BYTES.
 * - Upload finishes within the bound → cleanup only; the client got a clean
 *   413 and the connection stays usable.
 * - Bound exceeded → destroy the request stream (abusive upload cut off).
 *
 * Why not `Connection: close` + immediate destroy: Node then calls
 * socket.destroySoon() as soon as the response is written, closing the socket
 * with unread upload bytes in the kernel buffer. TCP answers that with a RST,
 * and the client sees ECONNRESET instead of the 413 (observed with Node's
 * fetch). Nothing is ever buffered while lingering.
 */
function respond413(req: IncomingMessage, res: ServerResponse, problem: HttpProblem): void {
  res.on('finish', () => {
    let drained = 0;
    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', cleanup);
    };
    const cutOff = () => {
      cleanup();
      req.destroy();
    };
    const onData = (chunk: Buffer) => {
      drained += chunk.length;
      if (drained > LINGER_MAX_BYTES) cutOff();
    };
    const timer = setTimeout(cutOff, LINGER_MAX_MS);
    timer.unref();
    req.on('data', onData);
    req.once('end', cleanup);
    req.resume();
  });
  sendProblem(res, problem);
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpProblem(422, 'invalid_payload', 'Request body must be valid JSON');
  }
}

// ---------------------------------------------------------------------------
// Webhook payload validation (spec §5 step 4) — names fields, never values
// ---------------------------------------------------------------------------

interface PaymentEvent {
  eventId: string;
  transactionId: string;
  amountCents: number;
  currency: string;
}

const invalid = (message: string) => new HttpProblem(422, 'invalid_payload', message);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireId(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_ID_LENGTH) {
    throw invalid(`${field} must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);
  }
  return value;
}

export function parsePaymentEvent(body: unknown): PaymentEvent {
  if (!isPlainObject(body)) throw invalid('Body must be a JSON object');
  const eventId = requireId('eventId', body.eventId);
  if (body.type !== SUPPORTED_EVENT_TYPE) {
    if (typeof body.type !== 'string') throw invalid('type must be a string');
    throw new HttpProblem(422, 'unsupported_event_type', `Only ${SUPPORTED_EVENT_TYPE} events are supported`);
  }
  const data = body.data;
  if (!isPlainObject(data)) throw invalid('data must be a JSON object');
  const transactionId = requireId('data.transactionId', data.transactionId);
  const { amountCents, currency } = data;
  if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw invalid('data.amountCents must be a non-negative safe integer (minor units)');
  }
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw invalid('data.currency must be a 3-letter uppercase ISO 4217 code');
  }
  return { eventId, transactionId, amountCents: amountCents === 0 ? 0 : amountCents, currency };
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

function validateConfig(config: AppConfig): void {
  if (typeof config !== 'object' || config === null) throw new TypeError('config is required');
  for (const name of ['webhookSecret', 'reconcileApiToken'] as const) {
    const value: unknown = config[name];
    if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
    if (value.length < MIN_SECRET_LENGTH) {
      throw new RangeError(`${name} must be at least ${MIN_SECRET_LENGTH} characters`);
    }
  }
  if (/\s/.test(config.reconcileApiToken)) {
    throw new RangeError('reconcileApiToken must not contain whitespace');
  }
  if (!Number.isInteger(config.platformFeeBps) || config.platformFeeBps < 0 || config.platformFeeBps > 10_000) {
    throw new RangeError('platformFeeBps must be an integer between 0 and 10000');
  }
  if (typeof config.recorder?.recordPayment !== 'function') {
    throw new TypeError('recorder.recordPayment must be a function');
  }
  // Same rules executeWithRetry applies per call: a bad retry config must fail
  // the deploy, not every webhook (spec §5).
  validateRetryOptions(config.retry);
  if (config.onEvent !== undefined && typeof config.onEvent !== 'function') {
    throw new TypeError('onEvent must be a function');
  }
}

/** Distinguishes "no recorder error seen" from a recorder that threw `undefined`. */
const NO_RECORDER_ERROR: unique symbol = Symbol('no recorder error');

/**
 * Build the request listener for `http.createServer`.
 * @throws TypeError / RangeError on invalid config (names the option, never values).
 */
export function createApp(config: AppConfig): (req: IncomingMessage, res: ServerResponse) => void {
  validateConfig(config);
  const { webhookSecret, platformFeeBps, recorder } = config;
  const store = config.store ?? new IdempotencyStore();
  const retry = config.retry ?? {};
  const reconcileTokenDigest = sha256(config.reconcileApiToken);
  const onEvent = config.onEvent;

  /** Sanitized telemetry; a throwing callback can never change the response. */
  function notify(code: FailureEvent['code'], eventId: string, status: number): void {
    if (!onEvent) return;
    try {
      onEvent({ code, eventId, status });
    } catch {
      // Swallowed by design (spec §5 rule 4).
    }
  }

  async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readCappedBody(req);
    // Signature BEFORE parsing: it is verified over the exact raw bytes.
    if (!verifySignature(webhookSecret, raw, req.headers['x-webhook-signature'])) {
      throw new HttpProblem(401, 'invalid_signature', 'Missing or invalid webhook signature');
    }
    const event = parsePaymentEvent(parseJson(raw));

    // Server-side fee rate; payload validation guarantees valid inputs here.
    const split = calculateFeeSplit(event.amountCents, platformFeeBps);
    const payment: RecordedPayment = {
      eventId: event.eventId,
      transactionId: event.transactionId,
      currency: event.currency,
      ...split,
    };

    // The last error thrown BY the recorder itself. executeWithRetry and
    // executeIdempotent rethrow it unchanged, so identity tells a recorder
    // failure (502) apart from anything else (500) — spec §5.
    let lastRecorderError: unknown = NO_RECORDER_ERROR;
    const callRecorder = async (_attempt: number, idempotencyKey: string): Promise<{ recordId: string }> => {
      try {
        return await recorder.recordPayment(payment, idempotencyKey);
      } catch (err) {
        lastRecorderError = err;
        throw err;
      }
    };

    let replayed: boolean;
    let result: WebhookResult;
    try {
      // Same synchronous tick as the claim inside executeIdempotent: cannot race.
      replayed = store.get(event.eventId)?.status === 'COMPLETED';
      result = await store.executeIdempotent(event.eventId, async (key): Promise<WebhookResult> => {
        const receipt = await executeWithRetry(callRecorder, { ...retry, idempotencyKey: key });
        return { ...payment, platformFeeBps, recordId: receipt.recordId };
      });
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        throw new HttpProblem(409, 'conflict', 'This event is already being processed');
      }
      if (err instanceof IdempotencyUnrecoverableError) {
        notify('unrecoverable', event.eventId, 500);
        throw new HttpProblem(
          500,
          'unrecoverable',
          'The payment was processed but its result could not be stored. Do not retry; reconcile manually.',
        );
      }
      if (lastRecorderError !== NO_RECORDER_ERROR && err === lastRecorderError) {
        // The recorder failed (after retries, or non-retryable). The key is FAILED and retryable.
        notify('upstream_failure', event.eventId, 502);
        throw new HttpProblem(502, 'upstream_failure', 'The payment could not be recorded upstream; retry later');
      }
      // Anything else is our bug or misconfiguration, not the upstream's.
      notify('internal_error', event.eventId, 500);
      throw new HttpProblem(500, 'internal_error', 'Internal server error');
    }
    sendJson(res, 200, result, replayed ? { 'Idempotent-Replayed': 'true' } : {});
  }

  async function handleReconcile(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readCappedBody(req);
    if (!verifyBearer(reconcileTokenDigest, req.headers.authorization)) {
      throw new HttpProblem(401, 'unauthorized', 'Missing or invalid bearer token');
    }
    const body = parseJson(raw);
    if (!isPlainObject(body)) throw invalid('Body must be a JSON object with ledger and gateway arrays');
    let report;
    try {
      report = reconcileBatches(body.ledger as TransactionRecord[], body.gateway as TransactionRecord[]);
    } catch (err) {
      // Reconciler messages are sanitized by design (spec §4 rules 8 and 13).
      const message = err instanceof Error ? err.message : 'Reconciliation input was rejected';
      throw new HttpProblem(422, 'reconciliation_rejected', message);
    }
    sendJson(res, 200, report);
  }

  const routes: Record<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>> = {
    [WEBHOOK_PATH]: handleWebhook,
    [RECONCILE_PATH]: handleReconcile,
  };

  return (req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;

    const run = async (): Promise<void> => {
      if (!route) {
        req.resume();
        throw new HttpProblem(404, 'not_found', 'Not found');
      }
      if (req.method !== 'POST') {
        req.resume();
        throw new HttpProblem(405, 'method_not_allowed', 'Use POST');
      }
      await route(req, res);
    };

    run().catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpProblem && err.status === 413) {
        respond413(req, res, err);
        return;
      }
      if (err instanceof HttpProblem) {
        sendProblem(res, err, err.status === 405 ? { Allow: 'POST' } : {});
        return;
      }
      // Never echo unexpected errors: they may carry upstream or payload data.
      sendProblem(res, new HttpProblem(500, 'internal_error', 'Internal server error'));
    });
  };
}
