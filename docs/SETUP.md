# Setup

## 1. Local, without Shopify

Requirements: Node.js 22.13+ (built-in `node:sqlite`).

```bash
npm ci
npm run check   # type-check + 82 tests
npm run demo    # narrated end-to-end run against a simulated store
```

## 2. On a development store

Requirements: a Shopify Partner account, a development store, Shopify CLI.

1. **Create and link the app**
   ```bash
   shopify app config link        # creates the app in your Partner account, fills client_id
   ```
2. **Environment**
   ```bash
   cp .env.example .env
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"   # -> TOKEN_ENCRYPTION_KEY
   ```
   `shopify app dev` injects `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` and `PORT`.
3. **Run**
   ```bash
   shopify app dev
   ```
   The CLI opens a tunnel, updates the app URLs, installs the app on the store and starts
   `npm run dev` (see `shopify.web.toml`). Opening the app in the admin runs the token exchange.
4. **Add the block**: Online Store > Themes > Customize > a product template > Add block >
   Apps > "Back in stock alert".
5. **Checkout rule (optional)**
   - Settings > Custom data > Products > Add definition: namespace and key `custom.max_per_order`, type Integer.
   - Set it on a product (e.g. 2).
   - `shopify app function build --path extensions/max-per-order` (the first time, `shopify app function typegen`).
   - After `shopify app deploy`: Settings > Checkout > Checkout rules > Add rule > Max per order > Activate.
   - Reminder: as a custom app this needs a Shopify Plus store; as a public app, any plan.
6. **Test the flow**: set a variant to 0, subscribe from the product page, set it back to 5.
   With `MAIL_PROVIDER=outbox`, the e-mail lands in the `outbox_emails` table:
   ```bash
   node -e "const {DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync('data/restock.sqlite').prepare('select recipient,subject from outbox_emails').all())"
   ```

## 3. Production

- Any Node host with a persistent disk for SQLite (one instance), or switch to PostgreSQL to run
  several instances (see [ARCHITECTURE.md](ARCHITECTURE.md#scaling-path)).
- `npm run build && npm start`. The process handles `SIGTERM` (finishes the current job).
- Secrets from the host's secret manager. `MAIL_PROVIDER=resend` with a verified sender domain.
- Health check: `GET /healthz`.
- `shopify app deploy` publishes the app configuration, the webhooks, the app proxy and both extensions.

## Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `SHOPIFY_API_KEY` | yes | | Client id |
| `SHOPIFY_API_SECRET` | yes | | Client secret |
| `TOKEN_ENCRYPTION_KEY` | yes | | 64 hex chars, encrypts tokens at rest |
| `SHOPIFY_API_VERSION` | no | `2026-10` | Admin API version |
| `PORT` | no | `3000` | HTTP port |
| `DATABASE_PATH` | no | `./data/restock.sqlite` | SQLite file |
| `MAIL_PROVIDER` | no | `outbox` | `outbox` (stored in DB) or `resend` |
| `RESEND_API_KEY` | if resend | | Provider key |
| `MAIL_FROM` | no | `Restock Alerts <alerts@example.com>` | Sender |
| `LOG_LEVEL` | no | `info` | pino level |
| `WORKER_POLL_MS` | no | `1000` | Queue polling when idle |
| `RECONCILE_INTERVAL_MS` | no | `900000` | Safety-net check every 15 min |
