/**
 * HTTP server entrypoint (spec §5). Starts only when run directly:
 *   npm run build && npm start
 *
 * Required env: WEBHOOK_SECRET, RECONCILE_API_TOKEN, PLATFORM_FEE_BPS. Optional: PORT (default 3000).
 * Config errors name the variable only and never echo values.
 *
 * NOT production-ready as wired here: the idempotency store and the default
 * recorder are in-memory placeholders (spec §2, §5).
 */
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createApp, type FailureEvent, type PaymentRecorder } from './api/webhookHandler.js';

export interface ServerConfig {
  webhookSecret: string;
  reconcileApiToken: string;
  platformFeeBps: number;
  port: number;
}

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function parseIntegerEnv(name: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** Read and validate server config from an env object (testable; no side effects). */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv): ServerConfig {
  const webhookSecret = requireEnv(env, 'WEBHOOK_SECRET');
  const reconcileApiToken = requireEnv(env, 'RECONCILE_API_TOKEN');
  const platformFeeBps = parseIntegerEnv('PLATFORM_FEE_BPS', requireEnv(env, 'PLATFORM_FEE_BPS'), 0, 10_000);
  const port = env.PORT === undefined || env.PORT === '' ? 3000 : parseIntegerEnv('PORT', env.PORT, 0, 65_535);
  return { webhookSecret, reconcileApiToken, platformFeeBps, port };
}

/**
 * In-memory placeholder recorder. It honors the idempotency contract (same key
 * → same receipt, recorded once), which a real ledger/gateway client must also do.
 */
export function createInMemoryRecorder(): PaymentRecorder {
  const receipts = new Map<string, { recordId: string }>();
  return {
    async recordPayment(_payment, idempotencyKey) {
      const existing = receipts.get(idempotencyKey);
      if (existing) return { ...existing };
      const receipt = { recordId: `rec_${receipts.size + 1}` };
      receipts.set(idempotencyKey, receipt);
      return { ...receipt };
    },
  };
}

/**
 * Format a failure event as one structured JSON line. Only the three sanitized
 * fields are written (never amounts, payloads, secrets, or error messages), and
 * JSON.stringify escapes control characters, so an eventId cannot forge log lines.
 */
export function formatFailureEvent(event: FailureEvent): string {
  return JSON.stringify({ level: 'error', event: event.code, eventId: event.eventId, status: event.status });
}

export function main(env: NodeJS.ProcessEnv = process.env): Server {
  const config = loadConfigFromEnv(env);
  const app = createApp({
    webhookSecret: config.webhookSecret,
    reconcileApiToken: config.reconcileApiToken,
    platformFeeBps: config.platformFeeBps,
    recorder: createInMemoryRecorder(),
    onEvent: (event) => console.error(formatFailureEvent(event)),
  });
  const server = createServer(app);
  server.listen(config.port, () => {
    console.log(`payflow-recon listening on port ${config.port}`);
  });
  return server;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    // Config errors name the variable only; never print values.
    console.error(err instanceof Error ? err.message : 'Failed to start');
    process.exit(1);
  }
}
