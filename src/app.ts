import express from 'express';
import type { Db } from './db/database.js';
import type { Repositories } from './db/repositories.js';
import { errorHandler, requestContext } from './http.js';
import type { Queue } from './jobs/queue.js';
import type { Logger } from './logger.js';
import type { RateLimiter } from './security/rate-limit.js';
import type { Catalog } from './shopify/catalog.js';
import type { TokenService } from './shopify/tokens.js';
import { createAdminRouter } from './routes/admin.js';
import { createProxyRouter } from './routes/proxy.js';
import { createWebhookRouter } from './routes/webhooks.js';

export interface AppDeps {
  apiKey: string;
  apiSecret: string;
  db: Db;
  repos: Repositories;
  queue: Queue;
  catalog: Catalog;
  tokens: TokenService;
  limiter: RateLimiter;
  logger: Logger;
  now: () => number;
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestContext(deps.logger));

  app.get('/healthz', (_req, res) => {
    deps.db.prepare('SELECT 1').get();
    res.json({ ok: true, jobs: deps.queue.countsByStatus() });
  });

  // Webhooks first: they need the raw body, before any JSON parser touches it.
  app.use('/webhooks', createWebhookRouter(deps));
  app.use('/proxy', createProxyRouter(deps));
  app.use(createAdminRouter(deps));

  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: 'not_found' });
  });
  app.use(errorHandler);
  return app;
}
