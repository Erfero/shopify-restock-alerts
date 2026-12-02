/**
 * npm run demo
 *
 * Plays the whole customer flow against the real app code (routes, SQL, queue, worker),
 * with a simulated Shopify store, a manual clock and an e-mail provider that fails
 * on purpose. No Shopify account needed.
 */
import { pino } from 'pino';
import { TransientError } from '../src/errors.js';
import type { EmailMessage, Mailer } from '../src/notifications/mailer.js';
import { createTestContext, LOUISE_BLACK_M, SHOP } from '../test/support/context.js';

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const step = (n: number, title: string) => console.log(`\n${bold(`${n}. ${title}`)}`);
const result = (text: string) => console.log(`   -> ${text}`);

// Compact log lines: "log | message {useful fields}"
const logger = pino(
  { level: 'info', base: undefined, timestamp: false, redact: { paths: ['email', '*.email'], censor: '[redacted]' } },
  {
    write(line: string) {
      const { level: _l, msg, requestId: _r, err, ...fields } = JSON.parse(line) as Record<string, unknown>;
      if (msg === 'request') return; // access log: too verbose for the demo
      if (err) fields.error = (err as { message?: string }).message; // the message, not the stack
      console.log(dim(`   log | ${msg} ${JSON.stringify(fields)}`));
    },
  },
);

// E-mail provider that is down for its first call.
const sent: EmailMessage[] = [];
let providerCalls = 0;
const flakyMailer: Mailer = {
  async send(message) {
    providerCalls++;
    if (providerCalls === 1) throw new TransientError('mail provider answered 503');
    sent.push(message);
    return { id: `msg_${sent.length}` };
  },
};

const ctx = createTestContext({ mailer: flakyMailer, logger });
ctx.shopify.addVariant(LOUISE_BLACK_M);

async function runWorkerWithRetries() {
  for (let i = 0; i < 10; i++) {
    await ctx.worker.drain();
    const next = ctx.queue.nextRunAt();
    if (next === null) return;
    const wait = Math.max(0, next - ctx.runtime.now()) + 1;
    console.log(dim(`   ... clock moves ${Math.round(wait / 1000)} s forward (retry backoff)`));
    ctx.advance(wait);
  }
}

step(1, 'The merchant opens the app for the first time');
const overview = await ctx.http().get('/api/overview').set('Authorization', `Bearer ${await ctx.sessionToken()}`);
result(`GET /api/overview -> ${overview.status}. Token exchange sent expiring=${ctx.shopify.state.lastTokenRequest?.get('expiring')}`);
result(`token stored encrypted: ${ctx.repos.shops.get(SHOP)!.accessToken!.slice(0, 18)}...`);

step(2, 'Two shoppers ask to be notified for "Louise Bag - Black / M" (sold out)');
for (const email of ['alice@example.com', 'alice@example.com', 'bob@example.com']) {
  const res = await ctx.subscribe(email);
  result(`${email} -> ${res.status} ${res.body.status}`);
}

step(3, 'A stock movement that does not bring the bag back (still 0)');
await ctx.inventoryUpdate(5001, 0);
await ctx.worker.drain();
result(`e-mails sent: ${sent.length}`);

step(4, 'The merchant receives 4 bags: Shopify sends inventory_levels/update');
ctx.shopify.setStock(LOUISE_BLACK_M.id, 4);
const webhook = await ctx.inventoryUpdate(5001, 4, 'delivery-42');
result(`POST /webhooks -> ${webhook.status} (${webhook.body.outcome}), answered before any slow work`);
await runWorkerWithRetries();
result(`e-mails sent: ${sent.length} (provider called ${providerCalls} times, first call failed)`);

step(5, 'Shopify delivers the same webhook again (same X-Shopify-Webhook-Id)');
const duplicate = await ctx.inventoryUpdate(5001, 4, 'delivery-42');
await ctx.worker.drain();
result(`POST /webhooks -> ${duplicate.status} (${duplicate.body.outcome}); e-mails sent: ${sent.length}`);

step(6, 'Two hours later: the 1-hour access token has expired');
ctx.advance(2 * 60 * 60_000);
await ctx.subscribe('carol@example.com');
result(`refresh calls: ${ctx.shopify.state.calls.refresh}; shop status: ${ctx.repos.shops.get(SHOP)!.status}`);

step(7, 'The e-mail Alice received');
const alice = sent.find((m) => m.to === 'alice@example.com')!;
console.log(`   Subject: ${alice.subject}`);
console.log(alice.text.replace(/^/gm, '   | '));
console.log(`\n${bold('Done.')} Jobs: ${JSON.stringify(ctx.queue.countsByStatus())}\n`);
