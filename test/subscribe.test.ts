import { beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, LOUISE_BLACK_M, SHOP, type TestContext } from './support/context.js';

describe('POST /proxy/subscribe (storefront, through the App Proxy)', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = createTestContext();
    ctx.shopify.addVariant(LOUISE_BLACK_M);
    ctx.shopify.addVariant({ ...LOUISE_BLACK_M, id: 1002, title: 'Black / L', inventoryItemId: 5002, quantity: 7 });
    await ctx.install();
  });

  it('saves a subscription with the inventory item needed later by the webhook', async () => {
    const res = await ctx.subscribe('  Alice@Example.com ');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true, status: 'subscribed' });

    const [subscription] = ctx.repos.subscriptions.listActive(SHOP);
    expect(subscription).toMatchObject({
      email: 'alice@example.com',
      variantId: 'gid://shopify/ProductVariant/1001',
      inventoryItemId: 'gid://shopify/InventoryItem/5001',
      productTitle: 'Louise Bag',
      variantTitle: 'Black / M',
    });
  });

  it('is idempotent: a double click does not create a second row or a second Admin API call', async () => {
    await ctx.subscribe('alice@example.com');
    const callsAfterFirst = ctx.shopify.state.calls.graphql;
    const second = await ctx.subscribe('ALICE@example.com');
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('already_subscribed');
    expect(ctx.repos.subscriptions.listActive(SHOP)).toHaveLength(1);
    expect(ctx.shopify.state.calls.graphql).toBe(callsAfterFirst);
  });

  it('rejects requests that did not come through Shopify (no or bad signature)', async () => {
    const unsigned = await ctx.http().post('/proxy/subscribe?shop=restock-demo.myshopify.com').send({});
    expect(unsigned.status).toBe(401);

    const query = ctx.signProxyQuery().replace('restock-demo', 'other-shop');
    const forged = await ctx.http().post(`/proxy/subscribe?${query}`).send({ variant_id: 1001, email: 'a@b.co' });
    expect(forged.status).toBe(401);
  });

  it('validates input: e-mail format and variant id', async () => {
    const badEmail = await ctx.subscribe('not-an-email');
    expect(badEmail.status).toBe(422);
    expect(badEmail.body.fields).toEqual(['email']);

    const badVariant = await ctx.subscribe('alice@example.com', '1001; DROP TABLE');
    expect(badVariant.status).toBe(422);
  });

  it('answers 404 for a variant that does not exist in this shop', async () => {
    const res = await ctx.subscribe('alice@example.com', 999999);
    expect(res.status).toBe(404);
  });

  it('does not subscribe to a variant that is already in stock', async () => {
    const res = await ctx.subscribe('alice@example.com', 1002);
    expect(res.body.status).toBe('available');
    expect(ctx.repos.subscriptions.listActive(SHOP)).toHaveLength(0);
  });

  it('silently drops bots that fill the honeypot field', async () => {
    const res = await ctx.subscribe('bot@spam.io', 1001, { website: 'http://spam.io' });
    expect(res.status).toBe(201);
    expect(ctx.repos.subscriptions.listActive(SHOP)).toHaveLength(0);
  });

  it('rate-limits one visitor to 10 requests per minute', async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await ctx.subscribe(`user${i}@example.com`)).status);
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('answers 503 (not 500) when Shopify is down, so the form can offer a retry', async () => {
    ctx.shopify.state.graphqlFailures.push('http500', 'http500', 'http500');
    const res = await ctx.subscribe('alice@example.com');
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('temporarily_unavailable');
  });

  it('unsubscribe link: works once, reveals nothing, renders inside the theme (Liquid)', async () => {
    await ctx.subscribe('alice@example.com');
    const [subscription] = ctx.repos.subscriptions.listActive(SHOP);
    const res = await ctx.http().get(`/proxy/unsubscribe?${ctx.signProxyQuery({ token: subscription!.unsubscribeToken })}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/liquid');
    expect(ctx.repos.subscriptions.get(SHOP, subscription!.id)!.status).toBe('unsubscribed');
  });
});
