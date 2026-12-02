# Runbook: diagnosing a production issue

## What the logs give you

One JSON line per event. The fields to search on:

| Field | Set on | Use |
| --- | --- | --- |
| `requestId` | every HTTP request (also in the `X-Request-Id` response header and in 500 bodies) | Follow one request |
| `webhookId`, `eventId`, `topic` | every webhook | Match a delivery seen in the Partner Dashboard |
| `jobId`, `jobType`, `attempt` | every job log line | Follow one job across its retries |
| `shop` | almost everywhere | Scope to one merchant |
| `subscriptionId`, `recipient` (masked) | subscriptions and e-mails | Follow one shopper |

Key messages: `webhook received` (with `outcome`: queued / coalesced / duplicate / ignored),
`restock check done` (with `subscribers` and `queued`), `restock e-mail sent` (with `providerId`),
`job failed, will retry`, `job moved to dead-letter state`,
`reconciliation found restocks that no webhook reported`, `access token refreshed (refresh token rotated)`.

## Case 1: "A customer says they never got the e-mail"

1. Find the subscription:
   ```sql
   SELECT id, status, variant_id, inventory_item_id, created_at, notified_at
   FROM subscriptions WHERE shop = :shop AND email = lower(:email);
   ```
2. Read the status:
   - **none**: the form call never succeeded. Search the logs for `subscription saved` around the date
     and for 4xx/5xx on `/proxy/subscribe` (rate limit, invalid e-mail, shop in `needs_reauth`).
   - **active**: the app has not seen the variant back in stock. Check the stock in the admin, then the
     logs for `restock check done` with that `inventoryItemId`. `queued: 0` while stock is positive
     means the product is not ACTIVE or `availableForSale` is false (e.g. not published).
   - **notifying**: the e-mail job is failing. Go to step 3.
   - **notified**: we handed it to the provider. Take `providerId` from `restock e-mail sent` and check
     the provider dashboard (bounce, spam, suppression list).
   - **unsubscribed**: the customer (or someone with the link) unsubscribed.
3. Find the job:
   ```sql
   SELECT id, status, attempts, run_at, last_error FROM jobs
   WHERE shop = :shop AND type = 'notify.send' AND json_extract(payload, '$.subscriptionId') = :id;
   ```
   `dead` + `last_error` tells why. Fix the cause, then replay it from the admin page
   (Failed jobs > Retry) or `POST /api/jobs/:id/retry`.

## Case 2: "No restock e-mails at all for a shop"

1. Shop state: `SELECT status, access_token_expires_at, refresh_token_expires_at FROM shops WHERE shop = :shop;`
   - `needs_reauth`: refresh failed for good (revoked, expired after 90 days of inactivity, uninstalled).
     The merchant only has to open the app: token exchange runs again. Then replay the dead jobs.
   - `uninstalled`: expected, nothing to do.
2. Webhooks reaching us? Partner Dashboard > app > Webhooks metrics, and our logs for `webhook received`.
   - Many `webhook rejected: invalid HMAC`: the client secret changed (rotation) or the wrong env is deployed.
   - Nothing at all: URL in `shopify.app.toml`, DNS / TLS, or the app is down (see `/healthz`).
3. Queue health: `SELECT status, COUNT(*) FROM jobs GROUP BY status;` A growing `pending` count with old
   `run_at` values means the worker is stuck or not started.

## Case 3: "Reconciliation keeps finding missed restocks"

That warning means webhooks are being lost. Check the app's availability over the period (deploys,
crashes longer than Shopify's 4-hour retry window), then the delivery metrics in the Partner
Dashboard. Customers were still notified, just later (up to the reconciliation interval).

## Case 4: Admin API errors

| Log | Meaning | Action |
| --- | --- | --- |
| `Admin API throttled` | Cost bucket empty | Normal under load. If constant, look for a loop or a query asking for too many fields. |
| `Admin API 403` | Missing scope, or a non-expiring token being rejected | Check scopes in `shopify.app.toml` and the granted scopes (`shops.scope`). |
| `ShopifyAuthError` | Token problem that needs the merchant | See case 2, step 1. |

## Reproducing an issue locally

Every incident above has a matching test in [test/failures.test.ts](../test/failures.test.ts). To reproduce
a new one: copy the closest test, set up the state with the fake Shopify
(`state.graphqlFailures`, `state.refreshFailure`, `setStock`) and the clock (`advance`), and assert on the
outcome. The fix then ships with its regression test.

## Alerts worth having

- `jobs` with `status = 'dead'` > 0 (any shop).
- Oldest `pending` job older than 10 minutes.
- Rate of `invalid HMAC` or `invalid_session_token` above the usual noise.
- Any `reconciliation found restocks that no webhook reported`.
