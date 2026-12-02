import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/db/database.js';
import { createRepositories, type Repositories } from '../src/db/repositories.js';
import { TransientError } from '../src/errors.js';
import { createQueue, type Queue } from '../src/jobs/queue.js';

/**
 * Guarantees enforced by the database itself. They matter when two workers or two
 * requests run at the same time, which application-level checks alone cannot cover.
 */
describe('database guarantees', () => {
  let db: Db;
  let repos: Repositories;
  let queue: Queue;
  let clock = 1_000_000;

  beforeEach(() => {
    db = openDatabase(':memory:');
    clock = 1_000_000;
    repos = createRepositories(db, () => clock);
    queue = createQueue(db, { now: () => clock, random: () => 0.5 });
  });

  const newSubscription = (email: string) =>
    repos.subscriptions.upsertActive({
      shop: 'a.myshopify.com',
      variantId: 'gid://shopify/ProductVariant/1',
      inventoryItemId: 'gid://shopify/InventoryItem/1',
      productTitle: 'Bag',
      variantTitle: null,
      productUrl: 'https://a.myshopify.com/products/bag',
      email,
      customerId: null,
      locale: null,
      unsubscribeToken: `${email.length}`.padStart(64, '0') + email,
    });

  it('one row per (shop, variant, e-mail), even when inserted twice', () => {
    const first = newSubscription('a@b.co');
    const second = newSubscription('a@b.co');
    expect(second.id).toBe(first.id);
    expect(repos.subscriptions.listActive('a.myshopify.com')).toHaveLength(1);
  });

  it('a notified or unsubscribed row cannot be claimed for sending again', () => {
    const sub = newSubscription('a@b.co');
    expect(repos.subscriptions.markNotifying('a.myshopify.com', sub.id)).toBe(true);
    repos.subscriptions.markNotified('a.myshopify.com', sub.id);
    expect(repos.subscriptions.markNotifying('a.myshopify.com', sub.id)).toBe(false);

    const other = newSubscription('c@d.co');
    repos.subscriptions.unsubscribeByToken('a.myshopify.com', other.unsubscribeToken);
    expect(repos.subscriptions.markNotifying('a.myshopify.com', other.id)).toBe(false);
  });

  it('a claim is scoped to its shop', () => {
    const sub = newSubscription('a@b.co');
    expect(repos.subscriptions.markNotifying('other.myshopify.com', sub.id)).toBe(false);
  });

  it('records each X-Shopify-Webhook-Id once', () => {
    const receipt = { webhookId: 'w1', shop: 'a.myshopify.com', topic: 't', eventId: null, triggeredAt: null };
    expect(repos.webhookEvents.record(receipt)).toBe(true);
    expect(repos.webhookEvents.record(receipt)).toBe(false);
  });

  it('keeps at most one pending job per dedupe key', () => {
    expect(queue.enqueue({ type: 'restock.check', shop: 'a', dedupeKey: 'k' })).toBe(true);
    expect(queue.enqueue({ type: 'restock.check', shop: 'a', dedupeKey: 'k' })).toBe(false);
    expect(queue.enqueue({ type: 'restock.check', shop: 'a' })).toBe(true); // no key: no limit
    expect(queue.enqueue({ type: 'restock.check', shop: 'a' })).toBe(true);
  });

  it('a failed job whose work is already pending again is marked superseded, not duplicated', () => {
    queue.enqueue({ type: 'restock.check', shop: 'a', dedupeKey: 'k' });
    const running = queue.claimNext()!;
    queue.enqueue({ type: 'restock.check', shop: 'a', dedupeKey: 'k' }); // newer event while running

    const outcome = queue.fail(running, new TransientError('Shopify 503'));
    expect(outcome.status).toBe('superseded');
    expect(queue.list({ status: 'pending' })).toHaveLength(1);
    expect(queue.get(running.id)!.status).toBe('done');
  });
});
