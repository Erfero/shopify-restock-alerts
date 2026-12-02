import { createHmac } from 'node:crypto';
import { SignJWT } from 'jose';
import request from 'supertest';
import { loadConfig } from '../../src/config.js';
import { createContainer } from '../../src/container.js';
import type { Logger } from '../../src/logger.js';
import type { Mailer } from '../../src/notifications/mailer.js';
import { createFakeShopify, type FakeVariant } from './fake-shopify.js';

export const SHOP = 'restock-demo.myshopify.com';
export const API_KEY = 'test-client-id';
export const API_SECRET = 'test-client-secret-do-not-use';

export const LOUISE_BLACK_M: FakeVariant = {
  id: 1001,
  title: 'Black / M',
  productTitle: 'Louise Bag',
  handle: 'louise-bag',
  inventoryItemId: 5001,
  quantity: 0,
};

/**
 * A full app (real routes, real SQL, real queue) wired to the fake Shopify,
 * a manual clock and deterministic randomness.
 */
export function createTestContext(options: { mailer?: Mailer; logger?: Logger } = {}) {
  let clock = Date.UTC(2026, 11, 2, 9, 0, 0);
  const now = () => clock;
  const config = loadConfig({
    SHOPIFY_API_KEY: API_KEY,
    SHOPIFY_API_SECRET: API_SECRET,
    DATABASE_PATH: ':memory:',
    TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
    LOG_LEVEL: 'silent',
  });
  const shopify = createFakeShopify({ shop: SHOP, apiKey: API_KEY, apiSecret: API_SECRET, apiVersion: config.SHOPIFY_API_VERSION, now });
  const sleeps: number[] = [];
  const container = createContainer(
    config,
    { fetch: shopify.fetch, now, random: () => 0.5, sleep: async (ms) => void sleeps.push(ms) },
    options,
  );
  const http = () => request(container.app);

  async function sessionToken(shop = SHOP, claims: { aud?: string; expiresInSec?: number; dest?: string } = {}) {
    const iat = Math.floor(clock / 1000);
    return new SignJWT({ dest: claims.dest ?? `https://${shop}`, sid: 'session-1' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(`https://${shop}/admin`)
      .setAudience(claims.aud ?? API_KEY)
      .setSubject('42')
      .setIssuedAt(iat)
      .setNotBefore(iat)
      .setExpirationTime(iat + (claims.expiresInSec ?? 60))
      .setJti(`jti-${iat}`)
      .sign(new TextEncoder().encode(API_SECRET));
  }

  function signProxyQuery(extra: Record<string, string> = {}, shop = SHOP): string {
    const params: Record<string, string> = {
      shop,
      path_prefix: '/apps/restock',
      timestamp: String(Math.floor(clock / 1000)),
      logged_in_customer_id: '',
      ...extra,
    };
    const message = Object.entries(params)
      .map(([k, v]) => `${k}=${v}`)
      .sort()
      .join('');
    const signature = createHmac('sha256', API_SECRET).update(message).digest('hex');
    return new URLSearchParams({ ...params, signature }).toString();
  }

  let webhookCounter = 0;

  function webhook(topic: string, payload: unknown, opts: { webhookId?: string; shop?: string; secret?: string } = {}) {
    const body = JSON.stringify(payload);
    const hmac = createHmac('sha256', opts.secret ?? API_SECRET).update(body).digest('base64');
    return http()
      .post('/webhooks')
      .set('Content-Type', 'application/json')
      .set('X-Shopify-Topic', topic)
      .set('X-Shopify-Shop-Domain', opts.shop ?? SHOP)
      .set('X-Shopify-Webhook-Id', opts.webhookId ?? `wh-${++webhookCounter}`)
      .set('X-Shopify-Event-Id', `ev-${opts.webhookId ?? webhookCounter}`)
      .set('X-Shopify-Triggered-At', new Date(clock).toISOString())
      .set('X-Shopify-Hmac-Sha256', hmac)
      .send(body);
  }

  return {
    ...container,
    shopify,
    sleeps,
    http,
    sessionToken,
    signProxyQuery,
    advance(ms: number) {
      clock += ms;
    },

    /** What happens the first time the merchant opens the app. */
    async install(shop = SHOP) {
      await container.tokens.exchangeSessionToken(shop, await sessionToken(shop));
    },

    subscribe(email: string, variantId: number | string = LOUISE_BLACK_M.id, extraBody: Record<string, unknown> = {}) {
      return http()
        .post(`/proxy/subscribe?${signProxyQuery()}`)
        .set('Content-Type', 'application/json')
        .set('X-Forwarded-For', '203.0.113.7')
        .send({ variant_id: variantId, email, ...extraBody });
    },

    webhook,

    inventoryUpdate(inventoryItemId = LOUISE_BLACK_M.inventoryItemId, available = 0, webhookId?: string) {
      return webhook(
        'inventory_levels/update',
        { inventory_item_id: inventoryItemId, location_id: 77, available, updated_at: new Date(clock).toISOString() },
        { webhookId },
      );
    },
  };
}

export type TestContext = ReturnType<typeof createTestContext>;
