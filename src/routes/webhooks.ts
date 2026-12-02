import express, { Router, type Request } from 'express';
import { transaction, type Db } from '../db/database.js';
import type { Repositories } from '../db/repositories.js';
import { toGid } from '../domain/restock.js';
import type { Queue } from '../jobs/queue.js';
import type { Logger } from '../logger.js';
import { isValidShopDomain, verifyWebhookHmac } from '../shopify/verify.js';

/**
 * POST /webhooks - one endpoint for every topic (declared in shopify.app.toml).
 *
 * 1. Verify the HMAC on the raw body                  -> 401 if it does not match
 * 2. Record X-Shopify-Webhook-Id in the inbox table   -> already there? 200, do nothing
 * 3. Enqueue the work, in the SAME transaction as 2   -> no "recorded but never processed" state
 * 4. Answer 200 in a few milliseconds                 -> well inside Shopify's 5-second limit
 *
 * If step 2 or 3 fails, we answer 500 and Shopify retries (8 times over 4 hours).
 */

const header = (req: Request, name: string): string | undefined => {
  const value = req.get(name);
  return value && value.length > 0 ? value : undefined;
};

export function createWebhookRouter(deps: { db: Db; repos: Repositories; queue: Queue; apiSecret: string; logger: Logger }) {
  const { db, repos, queue, apiSecret } = deps;
  const router = Router();

  router.post('/', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
    const log = req.log ?? deps.logger;
    const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    if (!verifyWebhookHmac(rawBody, header(req, 'X-Shopify-Hmac-Sha256'), apiSecret)) {
      log.warn({ topic: header(req, 'X-Shopify-Topic') }, 'webhook rejected: invalid HMAC');
      return res.status(401).json({ error: 'invalid_hmac' });
    }

    const topic = header(req, 'X-Shopify-Topic');
    const shop = header(req, 'X-Shopify-Shop-Domain');
    const webhookId = header(req, 'X-Shopify-Webhook-Id');
    if (!topic || !shop || !webhookId || !isValidShopDomain(shop)) {
      return res.status(400).json({ error: 'missing_headers' });
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      return res.status(400).json({ error: 'invalid_json' });
    }

    const wlog = log.child({ topic, shop, webhookId, eventId: header(req, 'X-Shopify-Event-Id') });

    const outcome = transaction(db, () => {
      const isNew = repos.webhookEvents.record({
        webhookId,
        shop,
        topic,
        eventId: header(req, 'X-Shopify-Event-Id') ?? null,
        triggeredAt: header(req, 'X-Shopify-Triggered-At') ?? null,
      });
      if (!isNew) return 'duplicate';
      return route(topic, shop, payload);
    });

    wlog.info({ outcome }, 'webhook received');
    return res.status(200).json({ ok: true, outcome });
  });

  function route(topic: string, shop: string, payload: Record<string, unknown>): string {
    switch (topic) {
      case 'inventory_levels/update': {
        // A payload we cannot use will not get better with retries: acknowledge and log it.
        if (!/^\d+$/.test(String(payload.inventory_item_id))) return 'ignored_invalid_payload';
        const inventoryItemId = toGid('InventoryItem', String(payload.inventory_item_id));
        // Ten stock movements on one item in a second become ONE pending check.
        const queued = queue.enqueue({
          type: 'restock.check',
          shop,
          payload: { inventoryItemId },
          dedupeKey: `restock:${shop}:${inventoryItemId}`,
        });
        return queued ? 'queued' : 'coalesced';
      }
      case 'app/uninstalled':
        repos.shops.markUninstalled(shop);
        return 'uninstalled';
      case 'app/scopes_update': {
        const current = payload.current;
        if (Array.isArray(current)) repos.shops.updateScope(shop, current.join(','));
        return 'scopes_updated';
      }
      case 'customers/data_request':
      case 'customers/redact':
      case 'shop/redact':
        queue.enqueue({ type: 'compliance', shop, payload: { ...payload, topic } });
        return 'queued';
      default:
        // Answer 200 anyway: a non-2xx would make Shopify retry something we will never handle.
        return 'ignored';
    }
  }

  return router;
}
