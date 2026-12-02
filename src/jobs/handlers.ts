import type { Repositories, Subscription } from '../db/repositories.js';
import { isBackInStock } from '../domain/restock.js';
import { maskEmail, type Logger } from '../logger.js';
import type { Mailer } from '../notifications/mailer.js';
import { renderRestockEmail } from '../notifications/templates.js';
import type { Catalog } from '../shopify/catalog.js';
import type { Job, JobType, Queue } from './queue.js';

export type JobHandler = (job: Job, log: Logger) => Promise<void>;

export interface HandlerDeps {
  repos: Repositories;
  queue: Queue;
  catalog: Catalog;
  mailer: Mailer;
  now: () => number;
}

const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_PROXY_PREFIX = '/apps/restock';

export function createJobHandlers(deps: HandlerDeps): Record<JobType, JobHandler> {
  const { repos, queue, catalog, mailer, now } = deps;

  const isShopActive = (shop: string) => repos.shops.get(shop)?.status === 'active';

  /** Reads the current stock of the subscribed variants and queues one e-mail per subscriber. */
  async function queueNotificationsIfBackInStock(shop: string, subscriptions: Subscription[]): Promise<number> {
    const availability = await catalog.getAvailability(
      shop,
      subscriptions.map((s) => s.variantId),
    );
    let queued = 0;
    for (const subscription of subscriptions) {
      const variant = availability.get(subscription.variantId);
      if (!variant || !isBackInStock(variant)) continue;
      const added = queue.enqueue({
        type: 'notify.send',
        shop,
        payload: { subscriptionId: subscription.id },
        dedupeKey: `notify:${shop}:${subscription.id}`,
      });
      if (added) queued++;
    }
    return queued;
  }

  return {
    /** Triggered by inventory_levels/update. */
    'restock.check': async (job, log) => {
      if (!isShopActive(job.shop)) return log.info('shop is not active, skipping');
      const inventoryItemId = String(job.payload.inventoryItemId);
      const subscriptions = repos.subscriptions.listActiveByInventoryItem(job.shop, inventoryItemId);
      // Most inventory changes concern items nobody waits for: no Admin API call at all.
      if (subscriptions.length === 0) return log.debug({ inventoryItemId }, 'no subscriber for this item');
      const queued = await queueNotificationsIfBackInStock(job.shop, subscriptions);
      log.info({ inventoryItemId, subscribers: subscriptions.length, queued }, 'restock check done');
    },

    /**
     * Safety net for missed webhooks (app down for more than Shopify's 4-hour retry window,
     * deleted subscription, platform incident). Re-reads the stock of every waited-for variant.
     */
    'reconcile.shop': async (job, log) => {
      if (!isShopActive(job.shop)) return;
      const subscriptions = repos.subscriptions.listActive(job.shop);
      if (subscriptions.length === 0) return;
      const queued = await queueNotificationsIfBackInStock(job.shop, subscriptions);
      if (queued > 0) log.warn({ queued }, 'reconciliation found restocks that no webhook reported');
      else log.info({ checked: subscriptions.length }, 'reconciliation: nothing missed');
    },

    'notify.send': async (job, log) => {
      const subscriptionId = Number(job.payload.subscriptionId);
      const subscription = repos.subscriptions.get(job.shop, subscriptionId);
      if (!subscription || subscription.status === 'notified' || subscription.status === 'unsubscribed') {
        return log.info({ subscriptionId, status: subscription?.status ?? 'deleted' }, 'nothing to send');
      }
      // Claim first: a second job for the same subscription will see "notified" and stop.
      if (!repos.subscriptions.markNotifying(job.shop, subscriptionId)) return;

      const prefix = repos.shops.get(job.shop)?.proxyPathPrefix || DEFAULT_PROXY_PREFIX;
      const email = renderRestockEmail({
        productTitle: subscription.productTitle,
        variantTitle: subscription.variantTitle,
        productUrl: subscription.productUrl,
        unsubscribeUrl: `https://${job.shop}${prefix}/unsubscribe?token=${subscription.unsubscribeToken}`,
      });
      const sent = await mailer.send({
        to: subscription.email,
        ...email,
        idempotencyKey: `restock/${job.shop}/${subscription.id}/${subscription.activatedAt}`,
      });
      repos.subscriptions.markNotified(job.shop, subscriptionId);
      log.info({ subscriptionId, recipient: maskEmail(subscription.email), providerId: sent.id }, 'restock e-mail sent');
    },

    /** Mandatory privacy webhooks. */
    compliance: async (job, log) => {
      const topic = String(job.payload.topic);
      const customerEmail = String((job.payload.customer as { email?: string } | undefined)?.email ?? '')
        .trim()
        .toLowerCase();

      if (topic === 'customers/data_request') {
        const rows = customerEmail ? repos.subscriptions.listByEmail(job.shop, customerEmail) : [];
        repos.compliance.insert(job.shop, topic, {
          dataRequestId: (job.payload.data_request as { id?: number } | undefined)?.id ?? null,
          subscriptions: rows.map((s) => ({
            product: s.productTitle,
            variant: s.variantTitle,
            status: s.status,
            subscribedAt: new Date(s.createdAt).toISOString(),
          })),
        });
        return log.info({ found: rows.length }, 'customer data request compiled');
      }

      if (topic === 'customers/redact') {
        const deleted = customerEmail ? repos.subscriptions.deleteByEmail(job.shop, customerEmail) : 0;
        return log.info({ deleted }, 'customer data redacted');
      }

      if (topic === 'shop/redact') {
        // Sent 48 hours after uninstall: erase everything we hold for this shop.
        const deleted = {
          subscriptions: repos.subscriptions.deleteByShop(job.shop),
          webhookEvents: repos.webhookEvents.deleteByShop(job.shop),
          complianceRequests: repos.compliance.deleteByShop(job.shop),
        };
        repos.shops.delete(job.shop);
        queue.deleteByShop(job.shop);
        return log.info(deleted, 'shop data redacted');
      }

      log.warn({ topic }, 'unknown compliance topic');
    },

    'maintenance.cleanup': async (_job, log) => {
      const t = now();
      const purged = {
        webhookEvents: repos.webhookEvents.purgeOlderThan(t - 7 * DAY_MS),
        doneJobs: queue.purgeDoneOlderThan(t - 7 * DAY_MS),
        outbox: repos.outbox.purgeOlderThan(t - 30 * DAY_MS),
      };
      log.info(purged, 'cleanup done');
    },
  };
}
