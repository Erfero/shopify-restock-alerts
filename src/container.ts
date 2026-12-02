import { createApp } from './app.js';
import type { Config } from './config.js';
import { openDatabase } from './db/database.js';
import { createRepositories } from './db/repositories.js';
import { createJobHandlers } from './jobs/handlers.js';
import { createQueue } from './jobs/queue.js';
import { createWorker } from './jobs/worker.js';
import { createLogger, type Logger } from './logger.js';
import { createOutboxMailer, createResendMailer, type Mailer } from './notifications/mailer.js';
import { createTokenCipher } from './security/crypto.js';
import { createRateLimiter } from './security/rate-limit.js';
import { createAdminClient } from './shopify/admin-graphql.js';
import { createCatalog } from './shopify/catalog.js';
import { createTokenService } from './shopify/tokens.js';

/**
 * Builds the whole object graph from the config. Time, randomness, sleep and fetch are
 * injected, which is what lets the tests replay "the provider fails twice, then recovers"
 * or "the token expires in one hour" deterministically, without a real Shopify store.
 */
export interface Runtime {
  fetch: typeof fetch;
  now: () => number;
  random: () => number;
  sleep: (ms: number) => Promise<void>;
}

export function createContainer(config: Config, runtime: Partial<Runtime> = {}, overrides: { mailer?: Mailer; logger?: Logger } = {}) {
  const rt: Runtime = {
    fetch: globalThis.fetch,
    now: Date.now,
    random: Math.random,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ...runtime,
  };

  const logger = overrides.logger ?? createLogger(config.LOG_LEVEL);
  const db = openDatabase(config.DATABASE_PATH);
  const repos = createRepositories(db, rt.now);
  const cipher = createTokenCipher(config.TOKEN_ENCRYPTION_KEY);
  const tokens = createTokenService({
    apiKey: config.SHOPIFY_API_KEY,
    apiSecret: config.SHOPIFY_API_SECRET,
    repos,
    cipher,
    fetch: rt.fetch,
    now: rt.now,
    logger,
  });
  const adminGraphql = createAdminClient({ apiVersion: config.SHOPIFY_API_VERSION, tokens, fetch: rt.fetch, logger, sleep: rt.sleep });
  const catalog = createCatalog(adminGraphql);
  const mailer =
    overrides.mailer ??
    (config.MAIL_PROVIDER === 'resend'
      ? createResendMailer({ apiKey: config.RESEND_API_KEY!, from: config.MAIL_FROM, fetch: rt.fetch })
      : createOutboxMailer(repos));
  const queue = createQueue(db, { now: rt.now, random: rt.random });
  const handlers = createJobHandlers({ repos, queue, catalog, mailer, now: rt.now });
  const worker = createWorker({ queue, handlers, logger, pollMs: config.WORKER_POLL_MS });
  const limiter = createRateLimiter({ limit: 10, windowMs: 60_000, now: rt.now });

  const app = createApp({
    apiKey: config.SHOPIFY_API_KEY,
    apiSecret: config.SHOPIFY_API_SECRET,
    db,
    repos,
    queue,
    catalog,
    tokens,
    limiter,
    logger,
    now: rt.now,
  });

  /** Recurring work, enqueued (not run) so it gets the same retries and logs as everything else. */
  const schedule = {
    reconcileAllShops(): number {
      let queued = 0;
      for (const shop of repos.shops.listActiveWithSubscriptions()) {
        if (queue.enqueue({ type: 'reconcile.shop', shop, dedupeKey: `reconcile:${shop}` })) queued++;
      }
      return queued;
    },
    cleanup(): void {
      queue.enqueue({ type: 'maintenance.cleanup', shop: '*', dedupeKey: 'maintenance.cleanup' });
    },
  };

  return { config, runtime: rt, logger, db, repos, cipher, tokens, catalog, mailer, queue, worker, app, schedule };
}

export type Container = ReturnType<typeof createContainer>;
