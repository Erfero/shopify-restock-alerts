import { beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, LOUISE_BLACK_M, SHOP, type TestContext } from './support/context.js';

describe('POST /webhooks', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = createTestContext();
    ctx.shopify.addVariant(LOUISE_BLACK_M);
    await ctx.install();
  });

  it('rejects a payload whose HMAC does not match (401) and stores nothing', async () => {
    const res = await ctx.webhook('inventory_levels/update', { inventory_item_id: 5001 }, { secret: 'attacker' });
    expect(res.status).toBe(401);
    expect(ctx.queue.list()).toHaveLength(0);
  });

  it('acknowledges a redelivery of the same X-Shopify-Webhook-Id without processing it again', async () => {
    const first = await ctx.inventoryUpdate(5001, 0, 'delivery-1');
    const again = await ctx.inventoryUpdate(5001, 0, 'delivery-1');
    expect(first.body.outcome).toBe('queued');
    expect(again.status).toBe(200);
    expect(again.body.outcome).toBe('duplicate');
    expect(ctx.queue.list({ type: 'restock.check' })).toHaveLength(1);
  });

  it('coalesces a burst of stock movements on one item into a single pending check', async () => {
    const outcomes = [];
    for (let i = 0; i < 5; i++) outcomes.push((await ctx.inventoryUpdate(5001, i)).body.outcome);
    expect(outcomes).toEqual(['queued', 'coalesced', 'coalesced', 'coalesced', 'coalesced']);
    expect(ctx.queue.list({ status: 'pending' })).toHaveLength(1);
  });

  it('does not lose a change that arrives while a check is running', async () => {
    await ctx.inventoryUpdate(5001, 0);
    ctx.queue.claimNext(); // the worker has started the first check
    const res = await ctx.inventoryUpdate(5001, 4);
    expect(res.body.outcome).toBe('queued');
    expect(ctx.queue.list({ status: 'pending' })).toHaveLength(1);
  });

  it('answers 200 to topics it does not handle, so Shopify does not retry them for nothing', async () => {
    const res = await ctx.webhook('products/update', { id: 1 });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('ignored');
  });

  it('answers 400 when required headers are missing', async () => {
    const res = await ctx.webhook('inventory_levels/update', { inventory_item_id: 5001 }, { shop: 'not-a-shop.example.com' });
    expect(res.status).toBe(400);
  });

  it('app/uninstalled wipes the tokens immediately; later webhooks do not call Shopify', async () => {
    await ctx.webhook('app/uninstalled', { id: 1, domain: SHOP });
    const shop = ctx.repos.shops.get(SHOP)!;
    expect(shop.status).toBe('uninstalled');
    expect(shop.accessToken).toBeNull();
    expect(shop.refreshToken).toBeNull();

    await ctx.inventoryUpdate(5001, 3);
    const graphqlCalls = ctx.shopify.state.calls.graphql;
    await ctx.worker.drain();
    expect(ctx.shopify.state.calls.graphql).toBe(graphqlCalls);
  });
});
