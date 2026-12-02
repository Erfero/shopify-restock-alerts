/**
 * Schema migrations, applied in order at boot. Each one runs once, inside a transaction.
 *
 * Design notes:
 * - Every business table carries `shop`, and every query filters on it: one merchant
 *   can never read or change another merchant's rows.
 * - Uniqueness is enforced by the database, not by "check then insert" code, so two
 *   concurrent requests cannot create duplicates.
 * - The SQL is portable to PostgreSQL (ON CONFLICT, RETURNING, partial indexes).
 *   Timestamps are epoch milliseconds.
 */
export const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE shops (
        shop                     TEXT PRIMARY KEY,
        access_token             TEXT,     -- AES-256-GCM encrypted
        access_token_expires_at  INTEGER,
        refresh_token            TEXT,     -- AES-256-GCM encrypted
        refresh_token_expires_at INTEGER,
        scope                    TEXT,
        status                   TEXT NOT NULL DEFAULT 'active'
                                 CHECK (status IN ('active', 'needs_reauth', 'uninstalled')),
        proxy_path_prefix        TEXT,     -- e.g. /apps/restock, can be changed by the merchant
        installed_at             INTEGER NOT NULL,
        updated_at               INTEGER NOT NULL
      );

      CREATE TABLE subscriptions (
        id                 INTEGER PRIMARY KEY,
        shop               TEXT NOT NULL,
        variant_id         TEXT NOT NULL,  -- gid://shopify/ProductVariant/123
        inventory_item_id  TEXT NOT NULL,  -- gid://shopify/InventoryItem/456
        product_title      TEXT NOT NULL,
        variant_title      TEXT,
        product_url        TEXT NOT NULL,
        email              TEXT NOT NULL,  -- trimmed + lower-cased
        customer_id        TEXT,           -- logged_in_customer_id from the app proxy, if any
        locale             TEXT,
        status             TEXT NOT NULL DEFAULT 'active'
                           CHECK (status IN ('active', 'notifying', 'notified', 'unsubscribed')),
        unsubscribe_token  TEXT NOT NULL UNIQUE,
        created_at         INTEGER NOT NULL,
        activated_at       INTEGER NOT NULL, -- reset on re-subscribe; part of the e-mail idempotency key
        updated_at         INTEGER NOT NULL,
        notified_at        INTEGER,
        UNIQUE (shop, variant_id, email)
      );
      CREATE INDEX subscriptions_by_item ON subscriptions (shop, inventory_item_id, status);
      CREATE INDEX subscriptions_by_email ON subscriptions (shop, email);

      -- Inbox of received webhooks. The primary key is X-Shopify-Webhook-Id:
      -- a redelivered webhook hits the constraint and is acknowledged without being processed twice.
      CREATE TABLE webhook_events (
        webhook_id    TEXT PRIMARY KEY,
        shop          TEXT NOT NULL,
        topic         TEXT NOT NULL,
        event_id      TEXT,
        triggered_at  TEXT,
        received_at   INTEGER NOT NULL
      );

      CREATE TABLE jobs (
        id            INTEGER PRIMARY KEY,
        type          TEXT NOT NULL,
        shop          TEXT NOT NULL,
        payload       TEXT NOT NULL,
        dedupe_key    TEXT,
        status        TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'running', 'done', 'dead')),
        attempts      INTEGER NOT NULL DEFAULT 0,
        max_attempts  INTEGER NOT NULL,
        run_at        INTEGER NOT NULL,
        locked_at     INTEGER,
        last_error    TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX jobs_ready ON jobs (status, run_at);
      -- At most one *pending* job per dedupe key: a burst of inventory webhooks for the
      -- same item collapses into a single check. A job that is already running does not
      -- block a new one, so a change that happens during a check is never lost.
      CREATE UNIQUE INDEX jobs_one_pending_per_key ON jobs (dedupe_key) WHERE status = 'pending';

      -- Development mail provider: e-mails are written here instead of being sent.
      CREATE TABLE outbox_emails (
        id               INTEGER PRIMARY KEY,
        idempotency_key  TEXT NOT NULL UNIQUE,
        recipient        TEXT NOT NULL,
        subject          TEXT NOT NULL,
        html             TEXT NOT NULL,
        text             TEXT NOT NULL,
        created_at       INTEGER NOT NULL
      );

      -- GDPR: customers/data_request results, kept so the merchant can hand them over.
      CREATE TABLE compliance_requests (
        id           INTEGER PRIMARY KEY,
        shop         TEXT NOT NULL,
        topic        TEXT NOT NULL,
        result       TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      );
    `,
  },
];
