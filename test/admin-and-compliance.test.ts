import { beforeEach, describe, expect, it } from 'vitest';
import { randomToken } from '../src/security/crypto.js';
import { createTestContext, LOUISE_BLACK_M, SHOP, type TestContext } from './support/context.js';

describe('embedded admin', () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
    ctx.shopify.addVariant(LOUISE_BLACK_M);
  });

  it('asks App Bridge for a fresh session token when the token is missing or expired', async () => {
    const missing = await ctx.http().get('/api/overview');
    expect(missing.status).toBe(401);
    expect(missing.headers['x-shopify-retry-invalid-session-request']).toBe('1');

    const token = await ctx.sessionToken(SHOP, { expiresInSec: 60 });
    ctx.advance(5 * 60_000);
    const expired = await ctx.http().get('/api/overview').set('Authorization', `Bearer ${token}`);
    expect(expired.status).toBe(401);
  });

  it('first call bootstraps an EXPIRING offline token through token exchange', async () => {
    const res = await ctx.http().get('/api/overview').set('Authorization', `Bearer ${await ctx.sessionToken()}`);
    expect(res.status).toBe(200);

    const sent = ctx.shopify.state.lastTokenRequest!;
    expect(sent.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:token-exchange');
    expect(sent.get('requested_token_type')).toBe('urn:shopify:params:oauth:token-type:offline-access-token');
    expect(sent.get('expiring')).toBe('1');

    const stored = ctx.repos.shops.get(SHOP)!;
    expect(stored.accessToken).toMatch(/^v1:/);
    expect(stored.accessToken).not.toContain('shpat_');

    // Second call: the stored token is reused, no new exchange.
    await ctx.http().get('/api/overview').set('Authorization', `Bearer ${await ctx.sessionToken()}`);
    expect(ctx.shopify.state.calls.tokenExchange).toBe(1);
  });

  it('a shop never sees, nor replays jobs of, another shop', async () => {
    await ctx.install();
    await ctx.subscribe('alice@example.com');
    const otherShop = 'another-store.myshopify.com';
    ctx.repos.subscriptions.upsertActive({
      shop: otherShop,
      variantId: 'gid://shopify/ProductVariant/1',
      inventoryItemId: 'gid://shopify/InventoryItem/1',
      productTitle: 'Secret product',
      variantTitle: null,
      productUrl: 'https://x',
      email: 'someone@else.com',
      customerId: null,
      locale: null,
      unsubscribeToken: randomToken(),
    });
    ctx.queue.enqueue({ type: 'reconcile.shop', shop: otherShop, maxAttempts: 1 });
    const foreignJob = ctx.queue.claimNext()!;
    ctx.queue.fail(foreignJob, new Error('boom'));

    const auth = `Bearer ${await ctx.sessionToken()}`;
    const overview = await ctx.http().get('/api/overview').set('Authorization', auth);
    expect(overview.body.recent.map((s: { email: string }) => s.email)).toEqual(['alice@example.com']);
    expect(overview.body.deadJobs).toEqual([]);

    const retry = await ctx.http().post(`/api/jobs/${foreignJob.id}/retry`).set('Authorization', auth);
    expect(retry.status).toBe(404);
  });

  it('serves the embedded page only to its own shop admin (CSP frame-ancestors)', async () => {
    const page = await ctx.http().get(`/app?shop=${SHOP}&host=abc`);
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toBe(`frame-ancestors https://${SHOP} https://admin.shopify.com;`);
    expect(page.text).toContain('https://cdn.shopify.com/shopifycloud/app-bridge.js');

    const bad = await ctx.http().get('/app?shop=evil.com');
    expect(bad.status).toBe(400);
  });
});

describe('privacy (mandatory compliance webhooks)', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = createTestContext();
    ctx.shopify.addVariant(LOUISE_BLACK_M);
    await ctx.install();
    await ctx.subscribe('alice@example.com');
    await ctx.subscribe('bob@example.com');
  });

  it('customers/data_request compiles what we hold about the customer', async () => {
    await ctx.webhook('customers/data_request', { customer: { id: 1, email: 'Alice@example.com' }, data_request: { id: 9 } });
    await ctx.worker.drain();
    const row = ctx.db.prepare('SELECT result FROM compliance_requests WHERE shop = ?').get(SHOP)!;
    const result = JSON.parse(String(row.result));
    expect(result.dataRequestId).toBe(9);
    expect(result.subscriptions).toHaveLength(1);
    expect(result.subscriptions[0].product).toBe('Louise Bag');
  });

  it('customers/redact deletes that customer only', async () => {
    await ctx.webhook('customers/redact', { customer: { id: 1, email: 'alice@example.com' } });
    await ctx.worker.drain();
    expect(ctx.repos.subscriptions.listActive(SHOP).map((s) => s.email)).toEqual(['bob@example.com']);
  });

  it('shop/redact erases everything held for the shop', async () => {
    await ctx.webhook('shop/redact', { shop_id: 1, shop_domain: SHOP });
    await ctx.worker.drain();
    expect(ctx.repos.subscriptions.listActive(SHOP)).toHaveLength(0);
    expect(ctx.repos.shops.get(SHOP)).toBeNull();
    expect(ctx.queue.list({ shop: SHOP })).toHaveLength(0);
  });
});

describe('health check', () => {
  it('reports the queue without exposing secrets', async () => {
    const ctx = createTestContext();
    const res = await ctx.http().get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, jobs: { pending: 0, running: 0, done: 0, dead: 0 } });
    expect(res.headers['x-request-id']).toBeDefined();
  });
});
