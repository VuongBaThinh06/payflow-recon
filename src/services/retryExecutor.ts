/**
 * Section 3 — retry executor. See specs/reconciliation-spec.md §3.
 *
 * Retries only transient upstream failures (429/502/503/504) with capped
 * exponential backoff and full jitter. Everything else fails immediately.
 *
 * A non-empty `idempotencyKey` is REQUIRED and is passed unchanged to `fn` on
 * every attempt. `fn` must send it upstream (e.g. `Idempotency-Key` header) so
 * a retry after a 504 the gateway actually processed cannot double-charge.
 *
 * Never logs anything (no request bodies, headers, keys, or credentials).
 */
import type { RetryOptions } from '../domain/types.js';

export type { HttpError, RetryOptions } from '../domain/types.js';

/** Upper bound on total attempts, to prevent retry storms. */
export const MAX_ATTEMPTS_LIMIT = 20;
/** Node's setTimeout maximum; larger delays fire after ~1 ms. */
export const MAX_DELAY_MS_LIMIT = 2_147_483_647;

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_MAX_DELAY_MS = 5_000;

/** Private source of truth for classification; never exported. */
const RETRYABLE = new Set([429, 502, 503, 504]);

function immutableSet<T>(values: Iterable<T>): ReadonlySet<T> {
  const set = new Set(values);
  const reject = (): never => {
    throw new TypeError('RETRYABLE_STATUS_CODES is immutable');
  };
  for (const method of ['add', 'delete', 'clear'] as const) {
    Object.defineProperty(set, method, { value: reject, writable: false, configurable: false, enumerable: false });
  }
  return Object.freeze(set);
}

/**
 * Informational, immutable copy of the retryable codes: {429, 502, 503, 504}.
 * Classification uses a private set, so even `Set.prototype.add.call(...)` on
 * this object cannot change what is retried.
 */
export const RETRYABLE_STATUS_CODES: ReadonlySet<number> = immutableSet(RETRYABLE);

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The error's status code if it is a non-null object with an integer
 * `statusCode`. A throwing getter or revoked Proxy counts as "no status".
 */
function statusCodeOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  let code: unknown;
  try {
    code = (err as { statusCode?: unknown }).statusCode;
  } catch {
    return undefined;
  }
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
}

/** True only for 429/502/503/504. Every other status, or none, is not retried. */
export function isRetryableError(err: unknown): boolean {
  const code = statusCodeOf(err);
  return code !== undefined && RETRYABLE.has(code);
}

/**
 * Full-jitter delay before attempt `n + 1`, after failed attempt `n` (1-based):
 * `floor(random() * min(maxDelayMs, baseDelayMs * 2 ** (n - 1)))`.
 *
 * @param cause The upstream error that triggered the retry; attached as `cause`
 *   if `random()` misbehaves, so it is not lost.
 */
export function computeBackoffMs(
  failedAttempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
  cause?: unknown,
): number {
  // Exponent capped at 53: with baseDelayMs >= 1 that already exceeds any valid
  // maxDelayMs, and it avoids 0 * Infinity = NaN for huge attempt counts.
  const growth = 2 ** Math.min(failedAttempt - 1, 53);
  const cap = Math.min(maxDelayMs, baseDelayMs * growth);
  const r = random();
  if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r >= 1) {
    const message = 'random must return a finite number in [0, 1)';
    throw cause === undefined ? new RangeError(message) : new RangeError(message, { cause });
  }
  return Math.floor(r * cap);
}

function requireSafeIntegerInRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a safe integer between ${min} and ${max}`);
  }
}

function requireFunction(name: string, value: unknown): void {
  if (typeof value !== 'function') {
    throw new TypeError(`${name} must be a function`);
  }
}

interface ResolvedRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  random: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Apply defaults and validate everything except idempotencyKey (spec §3 rule 6). */
function resolveRetryOptions(options: Omit<RetryOptions, 'idempotencyKey'>): ResolvedRetryOptions {
  const resolved: ResolvedRetryOptions = {
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    baseDelayMs: options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    maxDelayMs: options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    random: options.random ?? Math.random,
    sleep: options.sleep ?? defaultSleep,
  };
  requireSafeIntegerInRange('maxAttempts', resolved.maxAttempts, 1, MAX_ATTEMPTS_LIMIT);
  requireSafeIntegerInRange('baseDelayMs', resolved.baseDelayMs, 0, Number.MAX_SAFE_INTEGER);
  requireSafeIntegerInRange('maxDelayMs', resolved.maxDelayMs, 0, MAX_DELAY_MS_LIMIT);
  requireFunction('random', resolved.random);
  requireFunction('sleep', resolved.sleep);
  return resolved;
}

/**
 * Validate retry options (everything except idempotencyKey) with exactly the
 * rules executeWithRetry applies, so callers can reject bad config at startup
 * instead of failing every call. `undefined` (all defaults) is valid.
 *
 * @throws TypeError / RangeError naming the option; never echoes values.
 */
export function validateRetryOptions(options?: Omit<RetryOptions, 'idempotencyKey'>): void {
  if (options === undefined) return;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('retry options must be an object');
  }
  resolveRetryOptions(options);
}

/**
 * Run `fn(attempt, idempotencyKey)` (attempt starts at 1), retrying transient
 * failures. The same `idempotencyKey` is passed on every attempt.
 *
 * - Success → return immediately.
 * - 429/502/503/504 → sleep with full jitter, retry while attempts remain.
 * - Any other status, or no integer `statusCode` → rethrow immediately.
 * - Attempts exhausted → rethrow the last error unchanged.
 *
 * @throws TypeError / RangeError for invalid options, before `fn` is ever called.
 */
export async function executeWithRetry<T>(
  fn: (attempt: number, idempotencyKey: string) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('options with an idempotencyKey are required');
  }
  const { idempotencyKey } = options;
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
    throw new TypeError('idempotencyKey must be a non-empty string'); // never echo the key
  }
  const { maxAttempts, baseDelayMs, maxDelayMs, random, sleep } = resolveRetryOptions(options);

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt, idempotencyKey);
    } catch (err) {
      if (!isRetryableError(err) || attempt >= maxAttempts) {
        throw err; // unchanged: non-retryable, or the last error after exhaustion
      }
      await sleep(computeBackoffMs(attempt, baseDelayMs, maxDelayMs, random, err));
    }
  }
}
