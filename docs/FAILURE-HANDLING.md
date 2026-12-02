# Failure handling

Shopify delivers webhooks **at least once**, may deliver them out of order, retries a failed
delivery 8 times over 4 hours, and waits 5 seconds at most for an answer. External services fail.
Processes get killed during deploys. This page lists each case, what the app does, and the test
that proves it.

## Principles

1. **Acknowledge fast, work later.** The webhook handler only writes to the database; the worker does
   the slow part. The answer to Shopify never depends on the Admin API or the mail provider.
2. **Record and enqueue in one transaction.** Either both happen, or neither and we answer 500 so
   Shopify retries. There is no "received but forgotten" state.
3. **Dedup is a safety net, idempotency is the rule.** Every handler can run twice on the same input
   without a second side effect (conditional state transitions, idempotency keys).
4. **The API is the source of truth.** A webhook says "something changed", not "what is true now".
5. **Classify errors.** Transient errors are retried with backoff; permanent ones go straight to the
   dead-letter state so nobody hammers an API that will keep saying no.
6. **A safety net for what never arrives.** Reconciliation re-checks the state periodically.

## Matrix

| # | Situation | Behaviour | Code | Test |
| --- | --- | --- | --- | --- |
| 1 | Same webhook delivered twice | `X-Shopify-Webhook-Id` is the primary key of `webhook_events`; second insert is a no-op → 200 `duplicate` | `routes/webhooks.ts` | webhooks › acknowledges a redelivery |
| 2 | Burst of stock movements on one item | Partial unique index: one **pending** job per item → `coalesced` | `db/schema.ts`, `jobs/queue.ts` | webhooks › coalesces a burst |
| 3 | Movement while the check is running | The running job does not block a new pending one: nothing lost | same | webhooks › does not lose a change |
| 4 | Late / out-of-order payload (`available: 3` but sold out again) | Worker re-reads the variant; payload numbers are not trusted | `jobs/handlers.ts` | restock-flow › trusts the current stock |
| 5 | Webhook never arrives (app down > 4 h, platform incident) | `reconcile.shop` every 15 min; warns when it finds a missed restock | `container.ts` schedule | restock-flow › reconciliation catches |
| 6 | Invalid HMAC (forged, wrong secret) | 401, nothing stored, warning logged | `routes/webhooks.ts` | webhooks › rejects a payload |
| 7 | Unknown topic | 200 `ignored` (a 5xx would trigger useless retries) | same | webhooks › answers 200 to topics… |
| 8 | Unusable payload | 200 `ignored_invalid_payload` (retries cannot fix it) | same | - |
| 9 | Database error while recording | Transaction rolled back → 500 → Shopify retries | `db/database.ts` | - |
| 10 | Admin API throttled (`THROTTLED`, HTTP 200) | Sleep `(requested - available) / restoreRate` seconds, retry | `shopify/admin-graphql.ts` | failures › waits for the cost bucket |
| 11 | Admin API 5xx / 429 / network error | Up to 3 attempts in process (honours `Retry-After`), then `TransientError` → queue backoff | same | failures › Shopify outage / network error |
| 12 | Admin API 403 | Permanent (missing scope or rejected token): dead-letter, no retry loop | same | - |
| 13 | Access token expired (1 h lifetime) | Refreshed 60 s before expiry; new refresh token stored (rotation) | `shopify/tokens.ts` | failures › refreshes an expired token |
| 14 | Unexpected 401 | Refresh once and retry; a second 401 is permanent | `shopify/admin-graphql.ts` | failures › refreshes once on a 401 |
| 15 | Several jobs need a refresh at once | Single-flight: one refresh per shop, others await it | `shopify/tokens.ts` | failures › single refresh |
| 16 | Refresh token revoked / expired / app uninstalled | Shop → `needs_reauth`; jobs fail permanently; storefront gets 503; next admin visit re-runs token exchange | same | failures › revoked refresh token |
| 17 | Token endpoint 5xx | Transient: retry later with the **same** refresh token (not rotated yet) | same | failures › 5xx from the token endpoint |
| 18 | Mail provider down | Backoff 2 s, 4 s, 8 s… capped at 30 min, with jitter; 8 attempts then dead-letter | `jobs/queue.ts` | failures › retries with backoff / dead-letter |
| 19 | Crash after the provider accepted the e-mail | Same `Idempotency-Key` on retry → provider returns the first result | `jobs/handlers.ts` | failures › crash after the provider accepted |
| 20 | Two jobs for one subscription | `active → notifying` is a conditional UPDATE; notified rows cannot be claimed | `db/repositories.ts` | database-guarantees › cannot be claimed again |
| 21 | Failed job whose work is already pending again | Marked `superseded` instead of breaking the unique index | `jobs/queue.ts` | database-guarantees › superseded |
| 22 | Worker killed mid-job | `releaseStale` puts `running` jobs older than 5 min back in the queue | `jobs/queue.ts`, `server.ts` | failures › crash recovery |
| 23 | Deploy / SIGTERM | Stop accepting requests, finish the current job, close the DB | `server.ts` | - |
| 24 | Shopper double-clicks | `UNIQUE (shop, variant, email)`; second call → `already_subscribed`, no API call | `routes/proxy.ts` | subscribe › is idempotent |
| 25 | Shopify down during a subscription | 503 `temporarily_unavailable`, the form shows a retry message | same | subscribe › answers 503 |

## Retry policy in numbers

| Layer | Attempts | Delay |
| --- | --- | --- |
| Shopify → our webhook endpoint | 8 retries over 4 hours (Shopify side) | Shopify's schedule |
| Our Admin API client, in process | 3 | 0.5 s, 1 s (network) · `Retry-After` (429/5xx) · computed (throttle) |
| Our job queue | 8 (default per job) | `window = min(30 min, 2 s × 2^(attempt-1))`, delay = random point in the upper half of the window |
| After the last attempt | Dead-letter (`status = 'dead'`, `last_error` kept) | Manual replay from the admin, or `retryDead(shop, id)` |

Jitter matters: when a provider comes back after an outage, retries are spread instead of all
hitting it in the same second.

## What is deliberately *not* retried

- 4xx from the mail provider (invalid address, unverified sender): the same request will fail again.
- GraphQL errors other than throttling (bad query, unknown id): a code or data problem, not a network one.
- 403 from the Admin API: needs a human (scope change, token migration).
- Refresh rejected with 401: only the merchant opening the app can fix it.
