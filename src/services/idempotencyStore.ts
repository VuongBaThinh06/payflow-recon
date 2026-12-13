/**
 * Section 2 — idempotency store. See specs/reconciliation-spec.md §2.
 *
 * In-memory implementation. Claiming a key (lookup + transition to PROCESSING)
 * happens synchronously with no `await` in between, so two concurrent calls
 * with the same key cannot both claim it. A persistent backend would replace
 * this with an atomic compare-and-set.
 */
import type { IdempotencyRecord } from '../domain/types.js';

export type { IdempotencyRecord, IdempotencyStatus } from '../domain/types.js';

/** Thrown when a request arrives for a key that is still PROCESSING (HTTP 409). */
export class IdempotencyConflictError extends Error {
  readonly statusCode = 409;

  constructor() {
    // Deliberately does not echo the key.
    super('A request with this idempotency key is already in progress');
    this.name = 'IdempotencyConflictError';
  }
}

/**
 * Thrown when a key is UNRECOVERABLE: the operation SUCCEEDED (its side effect
 * happened) but its result could not be stored for replay. The operation is
 * never run again for this key (HTTP 500, not retried by executeWithRetry).
 */
export class IdempotencyUnrecoverableError extends Error {
  readonly statusCode = 500;

  constructor() {
    // Deliberately does not echo the key or the result.
    super(
      'The operation for this idempotency key completed, but its result could not be stored; ' +
        'it will not be re-run. Do not retry with a new key; reconcile manually.',
    );
    this.name = 'IdempotencyUnrecoverableError';
  }
}

const UNRECOVERABLE_MESSAGE = 'Operation succeeded but its result could not be stored';

/** Letters/underscores only (no digits), ending in `Error`. See spec §2.5. */
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z_]{0,58}Error$/;

const GENERIC_FAILURE_MESSAGE = 'Operation failed';

/**
 * Build a stored error message that never includes the original error's
 * message, stack, or properties (they may carry PAN, secrets, or request data).
 * Never throws, even if `err.name` is a throwing getter.
 */
function sanitizeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error) {
      const name: unknown = err.name;
      if (typeof name === 'string' && SAFE_ERROR_NAME.test(name)) {
        return `${GENERIC_FAILURE_MESSAGE} (${name})`;
      }
    }
  } catch {
    // Fall through to the generic message.
  }
  return GENERIC_FAILURE_MESSAGE;
}

export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord<unknown>>();
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * Returns a copy of the record for `key`, or `undefined` if none exists.
   * The `result` is deep-cloned so callers cannot corrupt the cached value.
   */
  get<T>(key: string): IdempotencyRecord<T> | undefined {
    const record = this.records.get(key);
    if (!record) return undefined;
    const copy = { ...record } as IdempotencyRecord<T>;
    if ('result' in record) {
      copy.result = structuredClone(record.result) as T;
    }
    return copy;
  }

  /**
   * Run `operation` at most once per successful `key`.
   *
   * - absent / FAILED → claim as PROCESSING and run `operation`.
   * - PROCESSING      → reject with {@link IdempotencyConflictError} (409).
   * - COMPLETED       → resolve with a clone of the stored result; `operation` is not run.
   * - UNRECOVERABLE   → reject with {@link IdempotencyUnrecoverableError} (500); `operation` is not run.
   *
   * `operation` is called with the exact `key`. It MUST forward that key to the
   * upstream gateway's idempotency mechanism (e.g. an `Idempotency-Key` header):
   * a thrown error (such as a 504 after the gateway charged) does not prove the
   * side effect didn't happen, so a retry after FAILED is only safe because the
   * gateway deduplicates on the same key.
   *
   * On success the record becomes COMPLETED (storing a clone of the result) and
   * every caller, the first included, receives a fresh clone. On throw it becomes
   * FAILED with a sanitized message and the original error is rethrown.
   * `operation` must resolve to a structured-cloneable value: if it succeeds but
   * the clone fails, the key becomes UNRECOVERABLE (terminal) so the operation's
   * side effect can never be repeated.
   *
   * v1 is in-memory: records are lost on restart. A persistent store is required
   * before production use.
   */
  async executeIdempotent<T>(key: string, operation: (idempotencyKey: string) => Promise<T>): Promise<T> {
    if (typeof key !== 'string' || key.trim() === '') {
      throw new TypeError('key must be a non-empty string');
    }

    // --- Atomic claim: no `await` between lookup and set. ---
    const existing = this.records.get(key);
    if (existing?.status === 'PROCESSING') {
      throw new IdempotencyConflictError();
    }
    if (existing?.status === 'UNRECOVERABLE') {
      throw new IdempotencyUnrecoverableError();
    }
    if (existing?.status === 'COMPLETED') {
      return structuredClone(existing.result) as T;
    }
    const claimedAt = this.now(); // If this throws, nothing has been claimed.
    this.records.set(key, { key, status: 'PROCESSING', updatedAt: claimedAt });
    // --- End atomic claim. ---

    let result: T;
    try {
      result = await operation(key);
    } catch (err) {
      this.records.set(key, {
        key,
        status: 'FAILED',
        errorMessage: sanitizeErrorMessage(err),
        updatedAt: this.settledAt(claimedAt),
      });
      throw err;
    }

    // The operation has SUCCEEDED past this point: its side effect happened, so
    // the key must never become retryable again.
    let storedResult: T;
    try {
      storedResult = structuredClone(result);
    } catch {
      // The clone error is deliberately dropped: its message can echo the value.
      this.records.set(key, {
        key,
        status: 'UNRECOVERABLE',
        errorMessage: UNRECOVERABLE_MESSAGE,
        updatedAt: this.settledAt(claimedAt),
      });
      throw new IdempotencyUnrecoverableError();
    }

    this.records.set(key, {
      key,
      status: 'COMPLETED',
      result: storedResult,
      updatedAt: this.settledAt(claimedAt),
    });
    // Same plain-data copy as every replay, so all callers see an identical shape.
    return structuredClone(storedResult);
  }

  /** Timestamp for a settled record; falls back to the claim time if the clock throws. */
  private settledAt(claimedAt: number): number {
    try {
      return this.now();
    } catch {
      return claimedAt;
    }
  }
}
