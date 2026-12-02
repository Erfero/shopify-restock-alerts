import { describe, expect, it } from 'vitest';
import { TransientError } from '../src/errors.js';
import type { EmailMessage, Mailer } from '../src/notifications/mailer.js';
import { createTestContext, LOUISE_BLACK_M, SHOP } from './support/context.js';

/** Replays the production incidents the design is meant to survive. */

async function restockScenario(mailer?: Mailer) {
  const ctx = createTestContext({ mailer });
  ctx.shopify.addVariant(LOUISE_BLACK_M);
  await ctx.install();
  await ctx.subscribe('alice@example.com');
  ctx.shopify.setStock(LOUISE_BLACK_M.id, 4);
  await ctx.inventoryUpdate(5001, 4);
  return ctx;
}

/** Runs the worker, then jumps the clock past the next retry, a number of times. */
async function runWithRetries(ctx: Awaited<ReturnType<typeof restockScenario>>, rounds: number) {
  for (let i = 0; i < rounds; i++) {
    await ctx.worker.drain();
    const next = ctx.queue.nextRunAt();
    if (next === null) return;
    ctx.advance(Math.max(0, next - ctx.runtime.now()) + 1);
  }
}

describe('mail provider failures', () => {
  it('retries with backoff and sends once the provider recovers', async () => {
    const sent: EmailMessage[] = [];
    let calls = 0;
    const flaky: Mailer = {
      async send(message) {
        calls++;
        if (calls <= 2) throw new TransientError('provider 503');
        sent.push(message);
        return { id: 'msg_1' };
      },
    };
    const ctx = await restockScenario(flaky);

    await ctx.worker.drain();
    const [job] = ctx.queue.list({ type: 'notify.send' });
    expect(job).toMatchObject({ status: 'pending', attempts: 1 });
    expect(job!.runAt).toBeGreaterThan(ctx.runtime.now()); // not retried immediately

    await runWithRetries(ctx, 5);
    expect(sent).toHaveLength(1);
    expect(ctx.queue.get(job!.id)).toMatchObject({ status: 'done', attempts: 3 });
  });

  it('a crash after the provider accepted the e-mail does not send it twice (idempotency key)', async () => {
    const delivered = new Map<string, EmailMessage>();
    let first = true;
    const dropsConnectionOnce: Mailer = {
      async send(message) {
        delivered.set(message.idempotencyKey, message); // what a real provider does with the key
        if (first) {
          first = false;
          throw new TransientError('socket hang up after the provider accepted the e-mail');
        }
        return { id: 'msg_1' };
      },
    };
    const ctx = await restockScenario(dropsConnectionOnce);
    await runWithRetries(ctx, 5);

    expect(delivered.size).toBe(1);
    expect(ctx.repos.subscriptions.countsByStatus(SHOP).notified).toBe(1);
  });

  it('moves a job to the dead-letter state after 8 attempts, then lets the merchant replay it', async () => {
    let providerUp = false;
    const sent: EmailMessage[] = [];
    const down: Mailer = {
      async send(message) {
        if (!providerUp) throw new TransientError('provider 503');
        sent.push(message);
        return { id: 'msg_1' };
      },
    };
    const ctx = await restockScenario(down);
    await runWithRetries(ctx, 20);

    const [dead] = ctx.queue.list({ status: 'dead' });
    expect(dead).toMatchObject({ type: 'notify.send', attempts: 8 });
    expect(dead!.lastError).toContain('provider 503');

    const overview = await ctx.http().get('/api/overview').set('Authorization', `Bearer ${await ctx.sessionToken()}`);
    expect(overview.body.deadJobs).toHaveLength(1);

    providerUp = true;
    const retry = await ctx
      .http()
      .post(`/api/jobs/${dead!.id}/retry`)
      .set('Authorization', `Bearer ${await ctx.sessionToken()}`);
    expect(retry.status).toBe(200);
    await ctx.worker.drain();
    expect(sent).toHaveLength(1);
  });
});

describe('Admin API failures', () => {
  it('waits for the cost bucket when GraphQL answers THROTTLED, then continues', async () => {
    const ctx = await restockScenario();
    ctx.shopify.state.graphqlFailures.push('throttled');
    await ctx.worker.drain();
    expect(ctx.sleeps).toContain(1000); // (10 requested - 0 available) / 100 per s, at least 1 s
    expect(ctx.repos.outbox.list()).toHaveLength(1);
  });

  it('turns a Shopify outage into a queued retry instead of a lost event', async () => {
    const ctx = await restockScenario();
    ctx.shopify.state.graphqlFailures.push('http500', 'http500', 'http500');
    await ctx.worker.drain();
    expect(ctx.queue.list({ type: 'restock.check' })[0]).toMatchObject({ status: 'pending', attempts: 1 });

    await runWithRetries(ctx, 3);
    expect(ctx.repos.outbox.list()).toHaveLength(1);
  });

  it('a network error is retried in process before giving up', async () => {
    const ctx = await restockScenario();
    ctx.shopify.state.graphqlFailures.push('network');
    await ctx.worker.drain();
    expect(ctx.repos.outbox.list()).toHaveLength(1);
  });
});

describe('expiring offline tokens', () => {
  it('refreshes an expired access token and stores the ROTATED refresh token, encrypted', async () => {
    const ctx = await restockScenario();
    const before = ctx.repos.shops.get(SHOP)!;
    ctx.advance(2 * 60 * 60_000); // access tokens live 1 hour

    await ctx.worker.drain();
    expect(ctx.shopify.state.calls.refresh).toBe(1);
    expect(ctx.repos.outbox.list()).toHaveLength(1);

    const after = ctx.repos.shops.get(SHOP)!;
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(ctx.cipher.decrypt(after.refreshToken!)).toBe(ctx.shopify.state.refreshToken);
    expect(after.refreshToken).not.toContain('shprt_'); // never stored in clear
  });

  it('refreshes once on an unexpected 401, then retries the call', async () => {
    const ctx = await restockScenario();
    ctx.shopify.state.graphqlFailures.push('http401');
    await ctx.worker.drain();
    expect(ctx.shopify.state.calls.refresh).toBe(1);
    expect(ctx.repos.outbox.list()).toHaveLength(1);
  });

  it('runs a single refresh when several calls need one at the same time', async () => {
    const ctx = await restockScenario();
    ctx.advance(2 * 60 * 60_000);
    const tokens = await Promise.all([1, 2, 3].map(() => ctx.tokens.getAccessToken(SHOP)));
    expect(new Set(tokens).size).toBe(1);
    expect(ctx.shopify.state.calls.refresh).toBe(1);
  });

  it('a revoked refresh token stops the jobs cleanly and recovers when the merchant opens the app', async () => {
    const ctx = await restockScenario();
    ctx.advance(2 * 60 * 60_000);
    ctx.shopify.state.refreshFailure = 'revoked';

    await ctx.worker.drain();
    expect(ctx.repos.shops.get(SHOP)!.status).toBe('needs_reauth');
    expect(ctx.queue.list({ type: 'restock.check' })[0]).toMatchObject({ status: 'dead' }); // no pointless retries

    const blocked = await ctx.subscribe('bob@example.com');
    expect(blocked.status).toBe(503);

    // The merchant opens the app: App Bridge sends a session token, the app exchanges it.
    ctx.shopify.state.refreshFailure = null;
    const res = await ctx.http().get('/api/overview').set('Authorization', `Bearer ${await ctx.sessionToken()}`);
    expect(res.status).toBe(200);
    expect(ctx.repos.shops.get(SHOP)!.status).toBe('active');

    const deadJob = ctx.queue.list({ status: 'dead' })[0]!;
    await ctx.http().post(`/api/jobs/${deadJob.id}/retry`).set('Authorization', `Bearer ${await ctx.sessionToken()}`);
    await ctx.worker.drain();
    expect(ctx.repos.outbox.list()).toHaveLength(1);
  });

  it('a 5xx from the token endpoint is transient: same refresh token, retried later', async () => {
    const ctx = await restockScenario();
    ctx.advance(2 * 60 * 60_000);
    ctx.shopify.state.refreshFailure = 'http500';
    await ctx.worker.drain();
    expect(ctx.repos.shops.get(SHOP)!.status).toBe('active');
    expect(ctx.queue.list({ type: 'restock.check' })[0]).toMatchObject({ status: 'pending' });

    ctx.shopify.state.refreshFailure = null;
    await runWithRetries(ctx, 3);
    expect(ctx.repos.outbox.list()).toHaveLength(1);
  });
});

describe('crash recovery', () => {
  it('a job left "running" by a dead worker is released and run again', async () => {
    const ctx = await restockScenario();
    const job = ctx.queue.claimNext()!; // the process dies right after this
    ctx.advance(6 * 60_000);
    expect(ctx.queue.releaseStale(5 * 60_000)).toBe(1);
    expect(ctx.queue.get(job.id)!.status).toBe('pending');
    await runWithRetries(ctx, 3);
    expect(ctx.repos.outbox.list()).toHaveLength(1);
  });
});
