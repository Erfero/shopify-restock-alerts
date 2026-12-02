# Platform constraints

What Shopify allows, forbids or guarantees, checked **before** choosing an implementation.
Each item says what it changed in the design. Facts were checked against shopify.dev in
December 2026 (Admin API 2026-10, the latest stable version, supported until at least 2027-10-01).

## 1. Authentication and tokens

| Constraint | Consequence in the code |
| --- | --- |
| Expiring offline tokens are **required** for new public apps since 2026-04-01 and for new custom / merchant-created apps since 2026-12-01. Non-expiring tokens are rejected by the Admin API (403) for public apps from 2027-04-01. | Token exchange sends `expiring=1`. Without it Shopify returns a legacy non-expiring token. |
| Access token: 1 hour. Refresh token: 90 days, **rotated** at every refresh (a new one is returned, the old one is retired as soon as the new one is used). | Both tokens stored after every refresh. Background jobs never need the merchant online. |
| Two concurrent refreshes for one shop can leave one caller with a retired token. | Single-flight refresh per shop (and a DB advisory lock when running several instances). |
| Refresh answers 401 `invalid_request` for an unknown, replaced, expired or revoked token, or an uninstalled app. | Treated as final: shop → `needs_reauth`, no retry loop. 5xx/429 are retried with the same refresh token. |
| Session tokens (App Bridge) live about one minute, HS256 with the client secret, `aud` = client id, `iss` and `dest` on the same shop. | `verifySessionToken` checks all of it. On failure: 401 + `X-Shopify-Retry-Invalid-Session-Request: 1`, App Bridge retries with a fresh token. |
| Third-party cookies are blocked in the admin iframe. | No cookie session at all; every API call carries the session token. |
| Shopify-managed installation. | Scopes declared in `shopify.app.toml`; no OAuth redirect flow to maintain. |

## 2. Webhooks

| Constraint | Consequence |
| --- | --- |
| At-least-once delivery, possibly out of order. | Dedup + idempotent handlers + re-read of the current state. |
| Answer within 5 s (1 s to connect), any non-2xx is a failure. | Handler only writes to the DB; slow work in the queue. Keep-alive enabled. |
| 8 retries over 4 hours. API-created subscriptions are **deleted** after 8 consecutive failures. | Subscriptions declared in `shopify.app.toml` (app-specific). Reconciliation covers longer outages. |
| `X-Shopify-Webhook-Id` is unique per delivery; `X-Shopify-Event-Id` is shared by all subscriptions triggered by one action. | Dedup key = `X-Shopify-Webhook-Id`. Event id only logged, for correlation. |
| HMAC-SHA256 of the raw body, base64, with the client secret. After a secret rotation, the old secret may sign for up to an hour. | Raw body captured before any parser. Known limit: checking both secrets during a rotation is a next step. |
| `inventory_levels/update`: per location, `inventory_item_id` only, no variant id. Identical consecutive payloads can be debounced by Shopify. | Inventory item stored with each subscription. `include_fields` keeps `updated_at` so each delivery differs. |
| Mandatory compliance topics for App Store apps. | `customers/data_request`, `customers/redact`, `shop/redact` handled and tested. |

## 3. App Proxy

| Constraint | Consequence |
| --- | --- |
| Shopify adds `shop`, `path_prefix`, `timestamp`, `logged_in_customer_id`, `signature` (hex HMAC of the sorted `key=value` pairs, repeated keys joined with `,`). | Verified on the raw query string: some frameworks drop empty parameters such as `logged_in_customer_id=`, which breaks the signature. |
| Only the query string is signed, not the POST body. | Body validated as untrusted input (zod). |
| No timestamp window is imposed by Shopify. | Our policy: 5 minutes, against replays. |
| A valid signature proves the request came through Shopify, not that the visitor owns the data. `logged_in_customer_id` is empty for guests (and has been reported empty with new customer accounts). | Nothing is authorised on `logged_in_customer_id`. Unsubscribe uses a random 256-bit token. |
| Cookies stripped both ways. `Content-Type: application/liquid` responses are rendered inside the theme. | Stateless endpoints. The unsubscribe page is returned as Liquid. |
| The merchant can rename the proxy path; prefix/subpath changes only apply to new installs. One proxy per app. | `path_prefix` stored per shop and used in e-mail links; the theme block has a setting for the path. |
| Scope `write_app_proxy` required. | Declared. |

## 4. Admin GraphQL API

| Constraint | Consequence |
| --- | --- |
| Cost-based rate limit (leaky bucket). Throttling comes back as HTTP 200 with `extensions.code = THROTTLED` and a `throttleStatus`. | Client computes the exact wait from `currentlyAvailable` and `restoreRate`. Queries request only the fields used. |
| `nodes(ids:)` accepts up to 250 ids. | Availability checks are batched by 250. |
| Quarterly versions, each supported about 12 months. | Version pinned in config and in `shopify.app.toml` (2026-10). Upgrade before 2027-10. |
| 2026-10 removed `ITEM_NOT_STOCKED_AT_LOCATION` from inventory mutations and deprecated `ProductVariant.barcode`. | Not used by this app (read-only on inventory). Checked so the upgrade is not a surprise. |

## 5. Checkout extensibility

The requirement: "a small restock should be shared between the people we just e-mailed".

| Option considered | Verdict |
| --- | --- |
| Limit quantity in the theme (JS / Liquid) | Rejected: bypassed by the Ajax cart, Shop Pay, express checkouts. |
| Checkout UI extension on the information / shipping / payment steps | Rejected: those steps are Shopify Plus only, and a UI cannot enforce a rule. |
| **Cart and checkout validation Function** | Chosen: runs on Shopify's servers for cart, checkout and accelerated checkouts. |

Constraints of the chosen option:

| Constraint | Consequence |
| --- | --- |
| Custom apps containing Functions only run on **Shopify Plus**; public (App Store) apps containing Functions work on any plan. | Documented for the merchant. For a non-Plus client, distribute as a public or unlisted app. |
| Max 25 active validation functions per store; the merchant activates the rule in Settings > Checkout > Checkout rules. | Setup step documented. |
| No network access (the `fetch` target is limited to custom apps on Enterprise stores), so no live inventory. | The limit comes from a product metafield `custom.max_per_order`. |
| Fail-open by default: if the function throws or times out, checkout continues (unless `blockOnFailure`). | The function never throws; a malformed metafield means "no limit" rather than blocking every checkout. |
| Input query has a cost budget; instruction count is limited. | Minimal input query; pure, linear code. |
| Not supported on POS, subscriptions, order edits. | Stated as a limit to the merchant. |
| API 2025-07+ uses `cart.validations.generate.run` and returns `operations[].validationAdd.errors[]` with `message` + `target` (e.g. `$.cart`). | Implemented with that contract. |

## 6. Theme integration

| Constraint | Consequence |
| --- | --- |
| App blocks only work on Online Store 2.0 themes (JSON templates). | Theme app extension with an app block on product templates. Vintage themes would need a manual snippet. |
| Theme app extensions are removed cleanly when the app is uninstalled. | No theme code edited by the app. |
| Market / language sub-folders (`/fr/`). | JS builds the URL from `window.Shopify.routes.root`. |

## 7. Customer data

The app stores e-mail addresses that shoppers type into its own form, plus the
`logged_in_customer_id` when present. It does not read Customer objects from the Admin API.

- Personal data is still personal data: unsubscribe link in every e-mail, redaction webhooks,
  e-mails masked in logs, data kept only while useful (inbox 7 days, done jobs 7 days).
- If a future version reads customer fields through the API, it must request **protected customer
  data** access and meet its requirements before App Store review.

## Sources (shopify.dev)

- Expiring offline tokens: `/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens`,
  changelog posts of 2026-04-01 (public apps) and 2026-12-01 (custom apps)
- Token exchange: `/docs/apps/build/authentication-authorization/implement-token-exchange`
- Webhooks: `/docs/apps/build/webhooks/verify-deliveries`, `/ignore-duplicates`, `/delivery-structure`
- App proxies: `/docs/apps/build/online-store/app-proxies`, `/authenticate-app-proxies`
- Cart and checkout validation: `/docs/api/functions/latest/cart-and-checkout-validation`,
  `/docs/apps/build/checkout/cart-checkout-validation`
- Admin API 2026-10 release notes: `/changelog/release-notes/2026-10`
