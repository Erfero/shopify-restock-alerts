import { beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, LOUISE_BLACK_M, SHOP, type TestContext } from './support/context.js';

/**
 * The complete customer flow, end to end:
 * shopper subscribes -> merchant restocks -> webhook -> worker -> one e-mail per shopper.
 */
describe('restock flow (end to end)', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = createTestContext();
    ctx.shopify.addVariant(LOUISE_BLACK_M);
    await ctx.install();
    await ctx.subscribe('alice@example.com');
    await ctx.subscribe('bob@example.com');
  });

  it('sends exactly one e-mail per subscriber when the variant comes back', async () => {
    // A stock movement that does not make the variant available: nothing is sent.
    await ctx.inventoryUpdate(5001, 0);
    await ctx.worker.drain();
    expect(ctx.repos.outbox.list()).toHaveLength(0);

    // The merchant receives 4 bags.
    ctx.shopify.setStock(LOUISE_BLACK_M.id, 4);
    await ctx.inventoryUpdate(5001, 4, 'restock-delivery');
    await ctx.worker.drain();

    const emails = ctx.repos.outbox.list();
    expect(emails.map((e) => e.recipient).sort()).toEqual(['alice@example.com', 'bob@example.com']);
    expect(emails[0]!.subject).toBe('Back in stock: Louise Bag - Black / M');
    expect(emails[0]!.html).toContain('https://restock-demo.myshopify.com/products/louise-bag?variant=1001');
    expect(emails[0]!.text).toContain(`https://${SHOP}/apps/restock/unsubscribe?token=`);
    expect(ctx.repos.subscriptions.countsByStatus(SHOP)).toMatchObject({ active: 0, notified: 2 });

    // Shopify redelivers the same webhook, then sends a new one for another movement.
    await ctx.inventoryUpdate(5001, 4, 'restock-delivery');
    await ctx.inventoryUpdate(5001, 3);
    const graphqlCalls = ctx.shopify.state.calls.graphql;
    await ctx.worker.drain();

    expect(ctx.repos.outbox.list()).toHaveLength(2); // still two
    expect(ctx.shopify.state.calls.graphql).toBe(graphqlCalls); // nobody waits: no API call
  });

  it('trusts the current stock read from the Admin API, not the webhook payload', async () => {
    // A late webhook says "available: 3" but the bags are already sold out again.
    await ctx.inventoryUpdate(5001, 3);
    await ctx.worker.drain();
    expect(ctx.repos.outbox.list()).toHaveLength(0);
    expect(ctx.repos.subscriptions.countsByStatus(SHOP).active).toBe(2);
  });

  it('reconciliation catches a restock whose webhook never arrived', async () => {
    ctx.shopify.setStock(LOUISE_BLACK_M.id, 2); // no webhook at all
    expect(ctx.schedule.reconcileAllShops()).toBe(1);
    await ctx.worker.drain();
    expect(ctx.repos.outbox.list()).toHaveLength(2);
  });

  it('does not e-mail someone who unsubscribed in the meantime', async () => {
    const alice = ctx.repos.subscriptions.listActive(SHOP).find((s) => s.email === 'alice@example.com')!;
    await ctx.http().get(`/proxy/unsubscribe?${ctx.signProxyQuery({ token: alice.unsubscribeToken })}`);

    ctx.shopify.setStock(LOUISE_BLACK_M.id, 4);
    await ctx.inventoryUpdate(5001, 4);
    await ctx.worker.drain();
    expect(ctx.repos.outbox.list().map((e) => e.recipient)).toEqual(['bob@example.com']);
  });

  it('a shopper who subscribes again after being notified gets the next restock too', async () => {
    ctx.shopify.setStock(LOUISE_BLACK_M.id, 1);
    await ctx.inventoryUpdate(5001, 1);
    await ctx.worker.drain();
    ctx.shopify.setStock(LOUISE_BLACK_M.id, 0);
    ctx.advance(60_000);

    expect((await ctx.subscribe('alice@example.com')).status).toBe(201);
    ctx.shopify.setStock(LOUISE_BLACK_M.id, 5);
    await ctx.inventoryUpdate(5001, 5);
    await ctx.worker.drain();

    const toAlice = ctx.repos.outbox.list().filter((e) => e.recipient === 'alice@example.com');
    expect(toAlice).toHaveLength(2);
    expect(toAlice[0]!.idempotencyKey).not.toBe(toAlice[1]!.idempotencyKey);
  });
});
