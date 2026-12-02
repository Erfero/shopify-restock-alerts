# Security

## Credentials

| Secret | Where it lives | Protection |
| --- | --- | --- |
| Client secret (`SHOPIFY_API_SECRET`) | Environment / secret manager | Never logged; used for webhook HMAC, proxy signature, session tokens, token calls |
| Access + refresh tokens | `shops` table | AES-256-GCM, random IV per value, authentication tag checked on read |
| `TOKEN_ENCRYPTION_KEY` | Environment / secret manager | Separate from the database: a DB dump alone does not give API access |
| Mail provider key | Environment | Only sent to the provider's API |

- Config is validated at boot ([src/config.ts](../src/config.ts)); errors list variable **names**, never values.
- The logger redacts `accessToken`, `refreshToken`, `sessionToken`, `email` (top level and one level
  deep) and auth headers; e-mails are logged masked on purpose (`a***@example.com`).
- Access logs leave the query string out (it contains the App Proxy signature).
- Encrypted values are prefixed `v1:` so a key rotation can re-encrypt progressively.

## Request authenticity

| Entry point | Check | Failure |
| --- | --- | --- |
| Webhooks | HMAC-SHA256 (base64) of the raw body, constant-time compare | 401 |
| App Proxy | HMAC-SHA256 (hex) of the sorted query, constant-time compare, 5-minute window, valid `*.myshopify.com` | 401 |
| Admin API | JWT HS256, `aud`, `exp`, `nbf`, `iss` host = `dest` host | 401 + retry header |
| Embedded page | `Content-Security-Policy: frame-ancestors https://{shop} https://admin.shopify.com` | Browser refuses to frame it elsewhere |

## Authorisation and isolation

- The shop always comes from a **verified** source (signed query, signed token, signed webhook),
  never from the body or a URL parameter.
- Every repository method takes `shop` and filters on it, including updates and deletes
  (`retryDead(shop, id)`, `markNotifying(shop, id)`...). Tested: a shop cannot list or replay another
  shop's data.
- A variant id sent by a shopper is resolved through **that** shop's Admin API; an id from another
  shop resolves to `null` → 404.

## Input handling

- zod schemas, size limits (`10kb` JSON on public routes, `1mb` on webhooks), e-mail normalised
  (trim + lower case) and length-checked.
- Ids accepted only as digits or the expected `gid://shopify/Type/digits` form.
- SQL only through prepared statements with bound parameters.
- Catalog data is HTML-escaped in e-mails; the admin page writes values with `textContent`.

## Abuse

- Rate limit: 10 subscriptions per minute per shop + client IP (`X-Forwarded-For` set by Shopify).
- Honeypot field: bots get a normal-looking success and nothing is stored.
- Unsubscribe tokens: 256 random bits, same answer whether a token exists or not.

## Least privilege

Scopes: `read_products`, `read_inventory`, `write_app_proxy`. No write access to products, orders
or customers.

## Known gaps (documented, not hidden)

- During a client-secret rotation, deliveries signed with the previous secret for up to an hour
  would be rejected. Fix: accept either secret for that window.
- The in-memory rate limiter is per instance. Fix: Redis when running more than one instance.
