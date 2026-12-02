import type { Db } from './database.js';

/**
 * Data access, one small object per table. All SQL lives here; the rest of the
 * app works with typed records. Every method that touches merchant data takes
 * `shop` and filters on it.
 */

type Row = Record<string, unknown>;
const str = (value: unknown): string => String(value);
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

// ---------------------------------------------------------------- shops

export type ShopStatus = 'active' | 'needs_reauth' | 'uninstalled';

export interface ShopRecord {
  shop: string;
  accessToken: string | null; // encrypted
  accessTokenExpiresAt: number | null;
  refreshToken: string | null; // encrypted
  refreshTokenExpiresAt: number | null;
  scope: string | null;
  status: ShopStatus;
  proxyPathPrefix: string | null;
}

export interface StoredTokens {
  accessToken: string; // encrypted
  accessTokenExpiresAt: number;
  refreshToken: string; // encrypted
  refreshTokenExpiresAt: number;
  scope: string;
}

function toShop(row: Row): ShopRecord {
  return {
    shop: str(row.shop),
    accessToken: strOrNull(row.access_token),
    accessTokenExpiresAt: numOrNull(row.access_token_expires_at),
    refreshToken: strOrNull(row.refresh_token),
    refreshTokenExpiresAt: numOrNull(row.refresh_token_expires_at),
    scope: strOrNull(row.scope),
    status: str(row.status) as ShopStatus,
    proxyPathPrefix: strOrNull(row.proxy_path_prefix),
  };
}

function shopRepository(db: Db, now: () => number) {
  return {
    get(shop: string): ShopRecord | null {
      const row = db.prepare('SELECT * FROM shops WHERE shop = ?').get(shop);
      return row ? toShop(row) : null;
    },

    /** Called after a token exchange or a refresh. Re-activates a shop that needed re-auth. */
    saveTokens(shop: string, tokens: StoredTokens): void {
      const t = now();
      db.prepare(
        `INSERT INTO shops (shop, access_token, access_token_expires_at, refresh_token, refresh_token_expires_at,
                            scope, status, installed_at, updated_at)
         VALUES (:shop, :at, :atExp, :rt, :rtExp, :scope, 'active', :t, :t)
         ON CONFLICT (shop) DO UPDATE SET
           access_token = :at, access_token_expires_at = :atExp,
           refresh_token = :rt, refresh_token_expires_at = :rtExp,
           scope = :scope, status = 'active', updated_at = :t`,
      ).run({
        shop,
        at: tokens.accessToken,
        atExp: tokens.accessTokenExpiresAt,
        rt: tokens.refreshToken,
        rtExp: tokens.refreshTokenExpiresAt,
        scope: tokens.scope,
        t,
      });
    },

    setStatus(shop: string, status: ShopStatus): void {
      db.prepare('UPDATE shops SET status = ?, updated_at = ? WHERE shop = ?').run(status, now(), shop);
    },

    /** app/uninstalled: tokens are dead anyway, so they are wiped right away. */
    markUninstalled(shop: string): void {
      db.prepare(
        `UPDATE shops SET status = 'uninstalled', access_token = NULL, access_token_expires_at = NULL,
                refresh_token = NULL, refresh_token_expires_at = NULL, updated_at = ? WHERE shop = ?`,
      ).run(now(), shop);
    },

    updateScope(shop: string, scope: string): void {
      db.prepare('UPDATE shops SET scope = ?, updated_at = ? WHERE shop = ?').run(scope, now(), shop);
    },

    setProxyPathPrefix(shop: string, prefix: string): void {
      db.prepare('UPDATE shops SET proxy_path_prefix = ? WHERE shop = ? AND (proxy_path_prefix IS NOT ?)').run(
        prefix,
        shop,
        prefix,
      );
    },

    /** Shops that are installed and still have someone waiting for a restock. */
    listActiveWithSubscriptions(): string[] {
      return db
        .prepare(
          `SELECT DISTINCT s.shop FROM shops s
           JOIN subscriptions sub ON sub.shop = s.shop AND sub.status = 'active'
           WHERE s.status = 'active'`,
        )
        .all()
        .map((row) => str(row.shop));
    },

    listActive(): string[] {
      return db
        .prepare(`SELECT shop FROM shops WHERE status = 'active'`)
        .all()
        .map((row) => str(row.shop));
    },

    delete(shop: string): void {
      db.prepare('DELETE FROM shops WHERE shop = ?').run(shop);
    },
  };
}

// ---------------------------------------------------------------- subscriptions

export type SubscriptionStatus = 'active' | 'notifying' | 'notified' | 'unsubscribed';

export interface Subscription {
  id: number;
  shop: string;
  variantId: string;
  inventoryItemId: string;
  productTitle: string;
  variantTitle: string | null;
  productUrl: string;
  email: string;
  customerId: string | null;
  locale: string | null;
  status: SubscriptionStatus;
  unsubscribeToken: string;
  createdAt: number;
  activatedAt: number;
  notifiedAt: number | null;
}

export interface NewSubscription {
  shop: string;
  variantId: string;
  inventoryItemId: string;
  productTitle: string;
  variantTitle: string | null;
  productUrl: string;
  email: string;
  customerId: string | null;
  locale: string | null;
  unsubscribeToken: string;
}

function toSubscription(row: Row): Subscription {
  return {
    id: Number(row.id),
    shop: str(row.shop),
    variantId: str(row.variant_id),
    inventoryItemId: str(row.inventory_item_id),
    productTitle: str(row.product_title),
    variantTitle: strOrNull(row.variant_title),
    productUrl: str(row.product_url),
    email: str(row.email),
    customerId: strOrNull(row.customer_id),
    locale: strOrNull(row.locale),
    status: str(row.status) as SubscriptionStatus,
    unsubscribeToken: str(row.unsubscribe_token),
    createdAt: Number(row.created_at),
    activatedAt: Number(row.activated_at),
    notifiedAt: numOrNull(row.notified_at),
  };
}

function subscriptionRepository(db: Db, now: () => number) {
  return {
    findByKey(shop: string, variantId: string, email: string): Subscription | null {
      const row = db
        .prepare('SELECT * FROM subscriptions WHERE shop = ? AND variant_id = ? AND email = ?')
        .get(shop, variantId, email);
      return row ? toSubscription(row) : null;
    },

    get(shop: string, id: number): Subscription | null {
      const row = db.prepare('SELECT * FROM subscriptions WHERE shop = ? AND id = ?').get(shop, id);
      return row ? toSubscription(row) : null;
    },

    /**
     * Insert, or re-activate an existing (shop, variant, email) row. The UNIQUE constraint
     * makes a double click or two parallel requests end up with a single row.
     */
    upsertActive(input: NewSubscription): Subscription {
      const t = now();
      const row = db
        .prepare(
          `INSERT INTO subscriptions (shop, variant_id, inventory_item_id, product_title, variant_title, product_url,
                                      email, customer_id, locale, status, unsubscribe_token, created_at, activated_at, updated_at)
           VALUES (:shop, :variantId, :inventoryItemId, :productTitle, :variantTitle, :productUrl,
                   :email, :customerId, :locale, 'active', :unsubscribeToken, :t, :t, :t)
           ON CONFLICT (shop, variant_id, email) DO UPDATE SET
             status = 'active', inventory_item_id = :inventoryItemId, product_title = :productTitle,
             variant_title = :variantTitle, product_url = :productUrl,
             customer_id = COALESCE(:customerId, customer_id), locale = COALESCE(:locale, locale),
             activated_at = CASE WHEN status = 'active' THEN activated_at ELSE :t END,
             notified_at = NULL, updated_at = :t
           RETURNING *`,
        )
        .get({ ...input, t });
      return toSubscription(row as Row);
    },

    listActiveByInventoryItem(shop: string, inventoryItemId: string): Subscription[] {
      return db
        .prepare(`SELECT * FROM subscriptions WHERE shop = ? AND inventory_item_id = ? AND status = 'active'`)
        .all(shop, inventoryItemId)
        .map(toSubscription);
    },

    listActive(shop: string, limit = 5000): Subscription[] {
      return db
        .prepare(`SELECT * FROM subscriptions WHERE shop = ? AND status = 'active' ORDER BY id LIMIT ?`)
        .all(shop, limit)
        .map(toSubscription);
    },

    /** Claim before sending. Returns false if the row is already notified or unsubscribed. */
    markNotifying(shop: string, id: number): boolean {
      const result = db
        .prepare(
          `UPDATE subscriptions SET status = 'notifying', updated_at = ?
           WHERE shop = ? AND id = ? AND status IN ('active', 'notifying')`,
        )
        .run(now(), shop, id);
      return Number(result.changes) > 0;
    },

    markNotified(shop: string, id: number): void {
      const t = now();
      db.prepare(
        `UPDATE subscriptions SET status = 'notified', notified_at = ?, updated_at = ?
         WHERE shop = ? AND id = ? AND status = 'notifying'`,
      ).run(t, t, shop, id);
    },

    unsubscribeByToken(shop: string, token: string): boolean {
      const result = db
        .prepare(
          `UPDATE subscriptions SET status = 'unsubscribed', updated_at = ?
           WHERE shop = ? AND unsubscribe_token = ? AND status != 'unsubscribed'`,
        )
        .run(now(), shop, token);
      return Number(result.changes) > 0;
    },

    listByEmail(shop: string, email: string): Subscription[] {
      return db.prepare('SELECT * FROM subscriptions WHERE shop = ? AND email = ?').all(shop, email).map(toSubscription);
    },

    deleteByEmail(shop: string, email: string): number {
      return Number(db.prepare('DELETE FROM subscriptions WHERE shop = ? AND email = ?').run(shop, email).changes);
    },

    deleteByShop(shop: string): number {
      return Number(db.prepare('DELETE FROM subscriptions WHERE shop = ?').run(shop).changes);
    },

    countsByStatus(shop: string): Record<SubscriptionStatus, number> {
      const counts: Record<SubscriptionStatus, number> = { active: 0, notifying: 0, notified: 0, unsubscribed: 0 };
      for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM subscriptions WHERE shop = ? GROUP BY status').all(shop)) {
        counts[str(row.status) as SubscriptionStatus] = Number(row.n);
      }
      return counts;
    },

    recent(shop: string, limit = 20): Subscription[] {
      return db
        .prepare('SELECT * FROM subscriptions WHERE shop = ? ORDER BY created_at DESC, id DESC LIMIT ?')
        .all(shop, limit)
        .map(toSubscription);
    },
  };
}

// ---------------------------------------------------------------- webhook inbox

export interface WebhookReceipt {
  webhookId: string;
  shop: string;
  topic: string;
  eventId: string | null;
  triggeredAt: string | null;
}

function webhookEventRepository(db: Db, now: () => number) {
  return {
    /** Returns false when this X-Shopify-Webhook-Id was already received (a redelivery). */
    record(receipt: WebhookReceipt): boolean {
      const result = db
        .prepare(
          `INSERT INTO webhook_events (webhook_id, shop, topic, event_id, triggered_at, received_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (webhook_id) DO NOTHING`,
        )
        .run(receipt.webhookId, receipt.shop, receipt.topic, receipt.eventId, receipt.triggeredAt, now());
      return Number(result.changes) > 0;
    },

    /** Shopify stops retrying after 4 hours; 7 days of history is plenty for dedup and debugging. */
    purgeOlderThan(timestamp: number): number {
      return Number(db.prepare('DELETE FROM webhook_events WHERE received_at < ?').run(timestamp).changes);
    },

    deleteByShop(shop: string): number {
      return Number(db.prepare('DELETE FROM webhook_events WHERE shop = ?').run(shop).changes);
    },
  };
}

// ---------------------------------------------------------------- compliance + outbox

function complianceRepository(db: Db, now: () => number) {
  return {
    insert(shop: string, topic: string, result: unknown): void {
      db.prepare('INSERT INTO compliance_requests (shop, topic, result, created_at) VALUES (?, ?, ?, ?)').run(
        shop,
        topic,
        JSON.stringify(result),
        now(),
      );
    },
    deleteByShop(shop: string): number {
      return Number(db.prepare('DELETE FROM compliance_requests WHERE shop = ?').run(shop).changes);
    },
  };
}

export interface OutboxEmail {
  id: number;
  idempotencyKey: string;
  recipient: string;
  subject: string;
  html: string;
  text: string;
}

function outboxRepository(db: Db, now: () => number) {
  return {
    /** Same contract as a real provider's idempotency key: same key, same e-mail, sent once. */
    insert(email: Omit<OutboxEmail, 'id'>): { id: number; duplicate: boolean } {
      const inserted = db
        .prepare(
          `INSERT INTO outbox_emails (idempotency_key, recipient, subject, html, text, created_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
        )
        .run(email.idempotencyKey, email.recipient, email.subject, email.html, email.text, now());
      const row = db.prepare('SELECT id FROM outbox_emails WHERE idempotency_key = ?').get(email.idempotencyKey);
      return { id: Number(row?.id), duplicate: Number(inserted.changes) === 0 };
    },
    list(): OutboxEmail[] {
      return db
        .prepare('SELECT * FROM outbox_emails ORDER BY id')
        .all()
        .map((row) => ({
          id: Number(row.id),
          idempotencyKey: str(row.idempotency_key),
          recipient: str(row.recipient),
          subject: str(row.subject),
          html: str(row.html),
          text: str(row.text),
        }));
    },
    purgeOlderThan(timestamp: number): number {
      return Number(db.prepare('DELETE FROM outbox_emails WHERE created_at < ?').run(timestamp).changes);
    },
  };
}

export function createRepositories(db: Db, now: () => number) {
  return {
    shops: shopRepository(db, now),
    subscriptions: subscriptionRepository(db, now),
    webhookEvents: webhookEventRepository(db, now),
    compliance: complianceRepository(db, now),
    outbox: outboxRepository(db, now),
  };
}

export type Repositories = ReturnType<typeof createRepositories>;
