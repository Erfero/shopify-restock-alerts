import { createHmac } from 'node:crypto';
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { isBackInStock, toGid } from '../src/domain/restock.js';
import { computeBackoff } from '../src/jobs/queue.js';
import { escapeHtml, renderRestockEmail } from '../src/notifications/templates.js';
import { createTokenCipher } from '../src/security/crypto.js';
import { throttleDelayMs } from '../src/shopify/admin-graphql.js';
import { verifyAppProxyQuery, verifySessionToken, verifyWebhookHmac } from '../src/shopify/verify.js';

const SECRET = 'hush';

describe('webhook HMAC', () => {
  const body = Buffer.from('{"inventory_item_id":5001,"available":3}');
  const hmac = createHmac('sha256', SECRET).update(body).digest('base64');

  it('accepts the exact raw body signed with the client secret', () => {
    expect(verifyWebhookHmac(body, hmac, SECRET)).toBe(true);
  });

  it('rejects a modified body, a wrong secret or a missing header', () => {
    expect(verifyWebhookHmac(Buffer.from('{"inventory_item_id":5001,"available":300}'), hmac, SECRET)).toBe(false);
    expect(verifyWebhookHmac(body, hmac, 'other-secret')).toBe(false);
    expect(verifyWebhookHmac(body, undefined, SECRET)).toBe(false);
  });

  it('rejects the same JSON re-serialised with different spacing (why we keep the raw body)', () => {
    expect(verifyWebhookHmac(Buffer.from('{ "inventory_item_id": 5001, "available": 3 }'), hmac, SECRET)).toBe(false);
  });
});

describe('app proxy signature', () => {
  // Example from Shopify's documentation: repeated keys are joined with a comma.
  const message =
    'extra=1,2logged_in_customer_id=1path_prefix=/apps/awesome_reviewsshop=shop-name.myshopify.comtimestamp=1317327555';
  const signature = createHmac('sha256', SECRET).update(message).digest('hex');
  const query = `extra=1&extra=2&logged_in_customer_id=1&path_prefix=%2Fapps%2Fawesome_reviews&shop=shop-name.myshopify.com&timestamp=1317327555&signature=${signature}`;
  const signedAt = 1317327555 * 1000;

  it('builds the same message as the documented algorithm', () => {
    const result = verifyAppProxyQuery(query, SECRET, signedAt);
    expect(result).toEqual({
      ok: true,
      context: { shop: 'shop-name.myshopify.com', customerId: '1', pathPrefix: '/apps/awesome_reviews' },
    });
  });

  it('rejects a tampered parameter (e.g. someone changing the customer id)', () => {
    const tampered = query.replace('logged_in_customer_id=1', 'logged_in_customer_id=2');
    expect(verifyAppProxyQuery(tampered, SECRET, signedAt)).toEqual({ ok: false, reason: 'bad signature' });
  });

  it('rejects a valid but old request (replay window of 5 minutes)', () => {
    expect(verifyAppProxyQuery(query, SECRET, signedAt + 6 * 60_000)).toEqual({ ok: false, reason: 'stale timestamp' });
  });

  it('keeps empty parameters in the signed message (guest shoppers)', () => {
    const params = 'logged_in_customer_id=path_prefix=/apps/restockshop=a-shop.myshopify.comtimestamp=100';
    const sig = createHmac('sha256', SECRET).update(params).digest('hex');
    const q = `logged_in_customer_id=&path_prefix=%2Fapps%2Frestock&shop=a-shop.myshopify.com&timestamp=100&signature=${sig}`;
    const result = verifyAppProxyQuery(q, SECRET, 100_000);
    expect(result.ok && result.context.customerId).toBeNull();
  });
});

describe('session token', () => {
  const nowMs = Date.UTC(2026, 11, 2, 9);
  const iat = nowMs / 1000;
  const sign = (claims: { aud?: string; iss?: string; dest?: string; exp?: number }, secret = SECRET) =>
    new SignJWT({ dest: claims.dest ?? 'https://a-shop.myshopify.com' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(claims.iss ?? 'https://a-shop.myshopify.com/admin')
      .setAudience(claims.aud ?? 'client-id')
      .setSubject('42')
      .setIssuedAt(iat)
      .setNotBefore(iat)
      .setExpirationTime(claims.exp ?? iat + 60)
      .sign(new TextEncoder().encode(secret));

  it('returns the shop from dest for a valid token', async () => {
    await expect(verifySessionToken(await sign({}), 'client-id', SECRET, nowMs)).resolves.toEqual({
      shop: 'a-shop.myshopify.com',
      userId: '42',
    });
  });

  it.each([
    ['another app (aud)', { aud: 'other-app' }, SECRET],
    ['expired', { exp: iat - 30 }, SECRET],
    ['iss and dest on different shops', { iss: 'https://evil.myshopify.com/admin' }, SECRET],
    ['signed with another secret', {}, 'not-our-secret'],
  ])('rejects a token from %s', async (_label, claims, secret) => {
    await expect(verifySessionToken(await sign(claims, secret), 'client-id', SECRET, nowMs)).rejects.toThrow();
  });
});

describe('token encryption at rest', () => {
  const cipher = createTokenCipher('cd'.repeat(32));

  it('round-trips and never stores the plain token', () => {
    const encrypted = cipher.encrypt('shpat_secret');
    expect(encrypted).not.toContain('shpat_secret');
    expect(cipher.decrypt(encrypted)).toBe('shpat_secret');
  });

  it('detects tampering (GCM authentication tag)', () => {
    const [v, iv, tag, data] = cipher.encrypt('shpat_secret').split(':');
    const flipped = Buffer.from(data!, 'base64');
    flipped[0] = flipped[0]! ^ 1;
    expect(() => cipher.decrypt([v, iv, tag, flipped.toString('base64')].join(':'))).toThrow();
  });
});

describe('business rules', () => {
  const base = { id: 'gid://shopify/ProductVariant/1', availableForSale: true, inventoryQuantity: 2, tracked: true, productStatus: 'ACTIVE' };

  it.each([
    ['in stock', base, true],
    ['quantity 0', { ...base, inventoryQuantity: 0, availableForSale: false }, false],
    ['sellable while out of stock but tracked at 0', { ...base, inventoryQuantity: 0 }, false],
    ['inventory not tracked', { ...base, tracked: false, inventoryQuantity: 0 }, true],
    ['product in draft', { ...base, productStatus: 'DRAFT' }, false],
  ])('isBackInStock: %s', (_label, variant, expected) => {
    expect(isBackInStock(variant)).toBe(expected);
  });

  it('normalises numeric ids and refuses anything else', () => {
    expect(toGid('ProductVariant', 123)).toBe('gid://shopify/ProductVariant/123');
    expect(toGid('ProductVariant', 'gid://shopify/ProductVariant/9')).toBe('gid://shopify/ProductVariant/9');
    expect(() => toGid('ProductVariant', '1 OR 1=1')).toThrow();
  });

  it('backs off exponentially with jitter, capped at 30 minutes', () => {
    expect(computeBackoff(1, () => 0)).toBe(1000);
    expect(computeBackoff(1, () => 1)).toBe(2000);
    expect(computeBackoff(4, () => 1)).toBe(16_000);
    expect(computeBackoff(50, () => 1)).toBe(30 * 60_000);
  });

  it('waits for the GraphQL cost bucket to refill', () => {
    const cost = { requestedQueryCost: 300, actualQueryCost: null, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 100, restoreRate: 100 } };
    expect(throttleDelayMs(cost)).toBe(2000);
  });

  it('escapes catalog data in e-mails', () => {
    expect(escapeHtml('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;');
    const email = renderRestockEmail({ productTitle: 'Bag <b>', variantTitle: null, productUrl: 'https://x', unsubscribeUrl: 'https://u' });
    expect(email.html).toContain('Bag &lt;b&gt;');
    expect(email.html).not.toContain('Bag <b>');
  });
});
