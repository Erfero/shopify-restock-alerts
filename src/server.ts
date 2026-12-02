import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { createContainer } from './container.js';

// Local development reads .env; in production the platform injects the variables.
if (existsSync('.env')) process.loadEnvFile('.env');
const config = loadConfig();
const container = createContainer(config);
const { app, worker, queue, schedule, logger, db } = container;

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, apiVersion: config.SHOPIFY_API_VERSION }, 'restock-alerts listening');
});
// Shopify closes webhook connections after 5 s: keep-alive avoids a new TLS handshake per delivery.
server.keepAliveTimeout = 65_000;

worker.start();

const timers = [
  setInterval(() => schedule.reconcileAllShops(), config.RECONCILE_INTERVAL_MS),
  setInterval(() => schedule.cleanup(), 24 * 60 * 60_000),
  setInterval(() => {
    const released = queue.releaseStale(5 * 60_000);
    if (released > 0) logger.warn({ released }, 'released jobs left running by a stopped worker');
  }, 60_000),
];

/** On deploy: stop taking requests, let the current job finish, close the database. */
async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  timers.forEach(clearInterval);
  server.close();
  await worker.stop();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
