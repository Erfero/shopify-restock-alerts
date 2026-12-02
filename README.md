# Restock Alerts: a Shopify back-in-stock app, built for reliability

[![CI](https://github.com/Erfero/shopify-restock-alerts/actions/workflows/ci.yml/badge.svg)](https://github.com/Erfero/shopify-restock-alerts/actions/workflows/ci.yml)
![Node 22+](https://img.shields.io/badge/node-22%2B-339933)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![Admin API 2026-10](https://img.shields.io/badge/Shopify%20Admin%20API-2026--10-95bf47)

A shopper finds a sold-out variant and leaves their e-mail. When the merchant restocks,
the app e-mails that shopper **once**. Webhooks can arrive twice, late or not at all, the
e-mail provider can be down, and access tokens expire every hour. The app handles all of that.

```
Theme app block ──► App Proxy (signed) ──► subscription stored
Merchant restocks ──► inventory_levels/update ──► queue ──► Admin GraphQL check ──► e-mail (idempotent)
Checkout ──► Shopify Function: max N units per order, so a small restock is shared fairly
```

| What the role asks for | Where it is in this repo |
| --- | --- |
| Shopify app + backend service, platform APIs and extension points | Express + TypeScript service, [App Proxy](src/routes/proxy.ts), [theme app extension](extensions/notify-me-block), [Function](extensions/max-per-order) |
| Checkout functionality within what the merchant's plan allows | [Cart and checkout validation Function](extensions/max-per-order/src/cart_validations_generate_run.js) + its [constraints](docs/PLATFORM-CONSTRAINTS.md#5-checkout-extensibility) |
| Integrations, authentication, webhooks with retries, duplicates and failures | [webhooks.ts](src/routes/webhooks.ts), [queue.ts](src/jobs/queue.ts), [tokens.ts](src/shopify/tokens.ts), [failure matrix](docs/FAILURE-HANDLING.md) |
| Data model with access control and validation | [schema](src/db/schema.ts), [repositories](src/db/repositories.ts) (every query scoped by shop), [zod validation](src/routes/proxy.ts) |
| End-to-end tests, logs, reproducible cases | [82 tests](test) incl. a [full customer flow](test/restock-flow.test.ts) and [replayed incidents](test/failures.test.ts); `npm run demo` |
| Documentation so others can maintain it | [docs/](docs): architecture, failure handling, platform constraints, security, runbook, setup |

---

## Try it in 1 minute (no Shopify account needed)

```bash
npm ci
npm test        # 82 tests: unit, HTTP, end-to-end, failure replays
npm run demo    # narrated run of the whole flow against a simulated store
```

`npm run demo` plays: install (token exchange) → two shoppers subscribe (one double-clicks)
→ a stock movement that changes nothing → a restock → the e-mail provider fails once and the
job is retried → Shopify redelivers the same webhook → the 1-hour access token expires and is refreshed.

To run it on a real development store, see [docs/SETUP.md](docs/SETUP.md).

---

## 1. Architecture

```mermaid
flowchart LR
  subgraph Storefront
    B[Theme app block<br/>Notify me form]
  end
  subgraph Shopify
    P[App Proxy<br/>/apps/restock/*]
    W[Webhooks<br/>inventory, uninstall, GDPR]
    A[Admin GraphQL API<br/>2026-10]
    T[OAuth token endpoint]
    F[Checkout Function<br/>max per order]
    AB[Admin + App Bridge]
  end
  subgraph App[Restock Alerts service]
    R1["/proxy routes"]
    R2["/webhooks route"]
    R3["/api routes"]
    Q[("SQLite: subscriptions,<br/>webhook inbox, jobs")]
    WK[Worker]
    M[Mail provider<br/>Resend / outbox]
  end
  B -->|POST JSON| P -->|signed query| R1 --> Q
  W -->|HMAC| R2 -->|insert event + job,<br/>one transaction| Q
  Q --> WK -->|current stock| A
  WK -->|Idempotency-Key| M
  AB -->|session token| R3 -->|token exchange| T
  WK -.->|refresh, rotation| T
```

**One service, three entry points, one worker.**

| Entry point | Who calls it | Authentication |
| --- | --- | --- |
| `POST /proxy/subscribe`, `GET /proxy/unsubscribe` | Shoppers, through the App Proxy | Shopify signs the query string (HMAC-SHA256, hex) |
| `POST /webhooks` | Shopify | `X-Shopify-Hmac-Sha256` on the raw body (HMAC-SHA256, base64) |
| `GET /app`, `/api/*` | The merchant, inside the Shopify admin | Session token (JWT HS256, ~1 min) from App Bridge |

The webhook handler never does slow work. It verifies the signature, writes the event id and a
job **in the same transaction**, and answers 200 in a few milliseconds (Shopify waits 5 s at most).
A worker then reads the variant's **current** stock from the Admin API, because the webhook
payload is per location, can be stale or out of order, and says nothing about publication.

Data model (all tables keyed by `shop`):

| Table | Purpose | Key constraint |
| --- | --- | --- |
| `shops` | Encrypted access + refresh tokens, status | `status IN (active, needs_reauth, uninstalled)` |
| `subscriptions` | Who waits for which variant | `UNIQUE (shop, variant_id, email)` |
| `webhook_events` | Inbox of received deliveries | `PRIMARY KEY (webhook_id)` = dedup |
| `jobs` | Durable queue with attempts, backoff, dead letters | partial `UNIQUE (dedupe_key) WHERE status = 'pending'` |

Details, sequence diagrams and the path to PostgreSQL + several instances: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## 2. How failures are handled

| Failure | Behaviour |
| --- | --- |
| Shopify redelivers a webhook | `X-Shopify-Webhook-Id` already in the inbox → 200, nothing processed twice |
| 10 stock movements in a second | Collapsed into **one** pending check (partial unique index); a change during a running check still gets its own job |
| Stale or out-of-order payload | Ignored as a source of truth: the worker re-reads the stock |
| Webhook never arrives (downtime > Shopify's 4 h retry window) | Reconciliation job every 15 min re-checks every waited-for variant, and logs a warning when it finds a missed restock |
| Admin API throttled (cost-based limit) | Waits exactly as long as the bucket needs (`throttleStatus`), then continues |
| Admin API 5xx / network | 3 quick attempts, then the job is retried later with exponential backoff + jitter (2 s → 30 min) |
| E-mail provider down | 8 attempts, then **dead-letter** state, visible in the admin with a Retry button |
| Crash after the provider accepted the e-mail | Retry reuses the same `Idempotency-Key`: no second e-mail |
| Worker killed mid-job | Job released after 5 min and run again |
| Access token expired (1 h) | Refreshed before use; **rotated** refresh token stored; one refresh at a time per shop |
| Refresh token revoked / app uninstalled | Shop marked `needs_reauth`, jobs stop (no useless retries), recovery on the next admin visit |

Every row is backed by a test. Full matrix with the test names: [docs/FAILURE-HANDLING.md](docs/FAILURE-HANDLING.md).

## 3. Platform constraints identified before building

A few that shaped the design (all sourced in [docs/PLATFORM-CONSTRAINTS.md](docs/PLATFORM-CONSTRAINTS.md)):

- **Expiring offline tokens** are mandatory for new public apps (since 2026-04-01) and new custom
  apps (since 2026-12-01). So: token exchange with `expiring=1`, 1-hour access tokens, 90-day
  refresh tokens rotated on every use, and background jobs that refresh on their own.
- **`inventory_levels/update` has no variant id**, only `inventory_item_id` per location.
  The mapping is stored at subscription time, so a webhook for an item nobody waits for costs
  zero API calls.
- **App Proxy** signs the query string, not the body; cookies are stripped; the merchant can
  rename the path (we use `path_prefix`). The body is validated as untrusted input.
- **Checkout**: custom apps with Functions only run on Shopify Plus, public apps on any plan.
  Functions have no network access and fail **open** by default, so the rule reads a metafield,
  never throws, and treats a malformed value as "no limit".
- **Webhook subscriptions are declared in `shopify.app.toml`**: API-created subscriptions are
  deleted after 8 consecutive failed deliveries.

## 4. Security and data protection

- Signatures checked with constant-time comparison; webhook HMAC computed on the **raw** body.
- Tokens encrypted at rest (AES-256-GCM); secrets only from the environment, validated at boot.
- Every query filtered by the `shop` taken from a verified signature or token, never from user input.
- Minimal scopes: `read_products`, `read_inventory`, `write_app_proxy`.
- Personal data: e-mails masked in logs, unsubscribe link in every e-mail, GDPR webhooks
  (`customers/data_request`, `customers/redact`, `shop/redact`) implemented and tested.
- Abuse: zod validation, honeypot, rate limit per shop + IP, a variant id from another shop resolves to 404.

More: [docs/SECURITY.md](docs/SECURITY.md). Diagnosing a production issue: [docs/RUNBOOK.md](docs/RUNBOOK.md).

## 5. Project layout

```
src/
  routes/        webhooks.ts · proxy.ts · admin.ts      HTTP entry points
  shopify/       verify.ts · tokens.ts · admin-graphql.ts · catalog.ts
  jobs/          queue.ts · worker.ts · handlers.ts     durable queue + the actual work
  db/            schema.ts · repositories.ts            SQL, scoped by shop
  domain/        restock.ts                             business rules, no I/O
  notifications/ mailer.ts · templates.ts
extensions/
  notify-me-block/   theme app extension (Liquid app block + vanilla JS custom element)
  max-per-order/     cart and checkout validation Function (JavaScript)
test/            82 tests with a simulated Shopify (token endpoint + Admin GraphQL)
docs/            architecture, failure handling, constraints, security, runbook, setup
```

## 6. Next steps for scale

PostgreSQL + `FOR UPDATE SKIP LOCKED` for several workers, Redis for the rate limiter and a
distributed lock around token refresh, dual-secret HMAC check during a client-secret rotation,
metrics and alerts on dead jobs, and bounce handling from the mail provider.

## 7. My contribution

Solo project: architecture, backend, extensions, tests and documentation. It extends a
"quick add + Notify me" theme feature I built earlier, whose form was only simulated on the
front end; this service is the real backend behind it.

---

Erfero Keoula · Shopify developer · [github.com/Erfero](https://github.com/Erfero) · MIT license
