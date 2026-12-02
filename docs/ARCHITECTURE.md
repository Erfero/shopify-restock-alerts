# Architecture

## Goals

1. A shopper who asked to be notified gets **exactly one** e-mail per restock.
2. No event is lost because Shopify, the e-mail provider or our own process failed for a while.
3. One merchant can never read or change another merchant's data.
4. Another developer can run it, test it and debug it without the original author.

## Components

| Component | File | Role |
| --- | --- | --- |
| HTTP app | [src/app.ts](../src/app.ts) | Express 5, request id + access log, error handler |
| Webhook route | [src/routes/webhooks.ts](../src/routes/webhooks.ts) | Verify HMAC, dedupe, enqueue, answer 200 |
| Proxy routes | [src/routes/proxy.ts](../src/routes/proxy.ts) | Subscribe / unsubscribe from the storefront |
| Admin routes | [src/routes/admin.ts](../src/routes/admin.ts) | Embedded page + JSON API for the merchant |
| Signatures | [src/shopify/verify.ts](../src/shopify/verify.ts) | Webhook HMAC, App Proxy signature, session token |
| Tokens | [src/shopify/tokens.ts](../src/shopify/tokens.ts) | Token exchange, refresh with rotation, single-flight |
| Admin GraphQL client | [src/shopify/admin-graphql.ts](../src/shopify/admin-graphql.ts) | Timeouts, retries, throttling, 401 handling |
| Catalog | [src/shopify/catalog.ts](../src/shopify/catalog.ts) | The two queries the app needs |
| Queue | [src/jobs/queue.ts](../src/jobs/queue.ts) | Durable jobs: dedupe keys, backoff, dead letters |
| Worker | [src/jobs/worker.ts](../src/jobs/worker.ts) | Runs jobs one by one, logs every outcome |
| Handlers | [src/jobs/handlers.ts](../src/jobs/handlers.ts) | restock check, e-mail, reconciliation, GDPR, cleanup |
| Container | [src/container.ts](../src/container.ts) | Wires everything; injects clock, randomness, fetch |

Time, randomness, `sleep` and `fetch` are injected. That is what makes "the token expires in one hour"
or "the provider fails twice then recovers" reproducible in a test, in milliseconds.

## Flow 1: a shopper subscribes

```mermaid
sequenceDiagram
  participant S as Shopper (product page)
  participant SP as Shopify App Proxy
  participant App as /proxy/subscribe
  participant API as Admin GraphQL
  participant DB as Database
  S->>SP: POST /apps/restock/subscribe with variant_id and email
  SP->>App: same body + signed query (shop, timestamp, logged_in_customer_id, signature)
  App->>App: verify signature + 5 min freshness, rate limit, validate body (zod)
  App->>DB: already subscribed? (shop, variant, email)
  alt already active
    App-->>S: 200 already_subscribed (no API call)
  else new
    App->>API: productVariant(id) in THIS shop
    API-->>App: inventoryItem.id, stock, titles (or null)
    App->>DB: upsert subscription (UNIQUE shop+variant+email)
    App-->>S: 201 subscribed
  end
```

The inventory item id is stored with the subscription. Later, a webhook for an item nobody waits
for is resolved with one indexed lookup and **no** API call.

## Flow 2: the merchant restocks

```mermaid
sequenceDiagram
  participant Sh as Shopify
  participant WH as /webhooks
  participant DB as Database
  participant W as Worker
  participant API as Admin GraphQL
  participant M as Mail provider
  Sh->>WH: inventory_levels/update (HMAC, X-Shopify-Webhook-Id)
  WH->>WH: verify HMAC on raw body
  WH->>DB: one transaction: insert webhook id (PK) + enqueue restock.check (dedupe key)
  WH-->>Sh: 200 in a few ms (duplicate id: 200 + nothing enqueued)
  W->>DB: claim next due job
  W->>DB: active subscriptions for this inventory item
  W->>API: nodes(ids) returns availableForSale, inventoryQuantity, tracked, product status
  W->>DB: enqueue notify.send per subscriber (dedupe key per subscription)
  W->>DB: subscription active to notifying (conditional update)
  W->>M: send with Idempotency-Key restock/shop/subscription/activatedAt
  W->>DB: notifying to notified
```

Failure at any step leaves a state the next attempt can continue from. See
[FAILURE-HANDLING.md](FAILURE-HANDLING.md).

## Flow 3: authentication of the embedded admin

```mermaid
sequenceDiagram
  participant AB as App Bridge (admin iframe)
  participant API as /api/*
  participant T as Shopify token endpoint
  AB->>API: GET /api/overview, Authorization: Bearer <session token>
  API->>API: verify JWT (HS256, aud, exp, nbf, iss host == dest host)
  alt shop has no usable tokens
    API->>T: token exchange (expiring=1)
    T-->>API: access token (1 h) + refresh token (90 d)
    API->>API: encrypt and store both
  end
  API-->>AB: data for the shop taken from the token
  Note over API,AB: invalid or expired session token gives 401 + retry header
```

No cookies anywhere: they are blocked in the admin iframe and stripped by the App Proxy.

## Data model

```mermaid
erDiagram
  shops ||--o{ subscriptions : has
  shops ||--o{ jobs : has
  shops ||--o{ webhook_events : receives
  shops {
    text shop PK
    text access_token "encrypted"
    int access_token_expires_at
    text refresh_token "encrypted"
    int refresh_token_expires_at
    text status "active | needs_reauth | uninstalled"
  }
  subscriptions {
    int id PK
    text shop
    text variant_id
    text inventory_item_id
    text email "lower-cased"
    text status "active | notifying | notified | unsubscribed"
    text unsubscribe_token UK
    int activated_at
  }
  webhook_events {
    text webhook_id PK "X-Shopify-Webhook-Id"
    text shop
    text topic
  }
  jobs {
    int id PK
    text type
    text shop
    text dedupe_key "unique while pending"
    text status "pending | running | done | dead"
    int attempts
    int run_at
  }
```

Subscription states:

```
active ──(restock seen, e-mail claimed)──► notifying ──(provider accepted)──► notified
  ▲                                                                              │
  └──────────────────────(shopper subscribes again)───────────────────────────────┘
any state ──(unsubscribe link)──► unsubscribed
```

## Choices and trade-offs

| Choice | Why | Cost |
| --- | --- | --- |
| Queue in the database, not Redis/SQS | Event + job written in one transaction: no "event recorded but job lost" window. One less service to run. | Polling; fine at this volume. |
| SQLite via `node:sqlite` | Zero native dependency, the whole app runs with `npm ci`. SQL kept portable. | One writer: one instance. |
| Re-read stock from the API | Webhooks are per location, late or out of order; the API is the source of truth. | One API call per check, batched (250 ids per query) and skipped when nobody waits. |
| Dedupe on `X-Shopify-Webhook-Id` | Unique per delivery. `X-Shopify-Event-Id` is shared by several subscriptions of one action. | Inbox rows kept 7 days (retries stop after 4 hours). |
| Idempotent handlers on top of dedup | Dedup alone is not enough (two deliveries of different webhooks for the same change). | Slightly more SQL (conditional updates). |
| Express + small modules instead of the Remix/React Router template | The reliability logic is visible and testable in isolation, which is the point of this project. | Token exchange, refresh and session-token checks written by hand (about 200 lines, tested). |

## Scaling path

1. **PostgreSQL**: same SQL. `claimNext` becomes `SELECT ... FOR UPDATE SKIP LOCKED` so several
   workers can share the queue.
2. **Several web instances**: rate limiter counters in Redis; token refresh behind a per-shop lock
   (`pg_advisory_xact_lock(hashtext(shop))`) because the refresh token rotates.
3. **Very large catalogs**: reconciliation through a bulk operation instead of `nodes` pages.
4. **Observability**: export queue depth, dead jobs and webhook latency as metrics; alert on
   "reconciliation found restocks that no webhook reported".
