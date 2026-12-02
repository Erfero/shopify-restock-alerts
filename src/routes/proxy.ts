import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Repositories } from '../db/repositories.js';
import { isBackInStock, toGid } from '../domain/restock.js';
import { PermanentError } from '../errors.js';
import { maskEmail } from '../logger.js';
import { randomToken } from '../security/crypto.js';
import type { RateLimiter } from '../security/rate-limit.js';
import type { Catalog } from '../shopify/catalog.js';
import { verifyAppProxyQuery } from '../shopify/verify.js';

/**
 * Storefront endpoints, reached through the Shopify App Proxy:
 *   https://{store}/apps/restock/subscribe  ->  {APP_URL}/proxy/subscribe?shop=...&signature=...
 *
 * Why a proxy and not a direct call to our domain? Same origin as the shop (no CORS),
 * and Shopify signs the query string, so we know which shop the request belongs to
 * and which customer is logged in. Cookies are stripped by Shopify in both directions.
 */

const SubscribeBody = z.object({
  variant_id: z.union([z.string(), z.number()]).transform((value, ctx) => {
    try {
      return toGid('ProductVariant', value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'invalid variant id' });
      return z.NEVER;
    }
  }),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  locale: z.string().max(20).optional(),
  /** Honeypot: hidden in the form, only bots fill it. */
  website: z.string().max(200).optional(),
});

export function createProxyRouter(deps: {
  repos: Repositories;
  catalog: Catalog;
  apiSecret: string;
  limiter: RateLimiter;
  now: () => number;
}) {
  const { repos, catalog, apiSecret, limiter, now } = deps;
  const router = Router();

  function requireProxySignature(req: Request, res: Response, next: NextFunction) {
    const rawQuery = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1) : '';
    const result = verifyAppProxyQuery(rawQuery, apiSecret, now());
    if (!result.ok) {
      req.log.warn({ reason: result.reason }, 'app proxy request rejected');
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    req.proxy = result.context;
    next();
  }

  router.use(requireProxySignature);

  router.post('/subscribe', express.json({ limit: '10kb' }), async (req, res) => {
    const proxy = req.proxy!;
    const ip = (req.get('X-Forwarded-For') ?? req.ip ?? 'unknown').split(',')[0]!.trim();
    if (!limiter.take(`${proxy.shop}:${ip}`)) {
      return res.status(429).json({ ok: false, error: 'too_many_requests' });
    }

    const parsed = SubscribeBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(422).json({ ok: false, error: 'invalid_input', fields: parsed.error.issues.map((i) => i.path.join('.')) });
    }
    const body = parsed.data;

    if (body.website) {
      // Bot: answer like a success, store nothing, give no hint.
      req.log.info({ shop: proxy.shop }, 'honeypot triggered');
      return res.status(201).json({ ok: true, status: 'subscribed' });
    }

    const shop = repos.shops.get(proxy.shop);
    if (shop?.status !== 'active') {
      return res.status(503).json({ ok: false, error: 'shop_unavailable' });
    }
    if (proxy.pathPrefix) repos.shops.setProxyPathPrefix(proxy.shop, proxy.pathPrefix);

    const existing = repos.subscriptions.findByKey(proxy.shop, body.variant_id, body.email);
    if (existing?.status === 'active') {
      return res.status(200).json({ ok: true, status: 'already_subscribed' });
    }

    let variant;
    try {
      // Also an access check: a variant id from another shop resolves to null here.
      variant = await catalog.getVariant(proxy.shop, body.variant_id);
    } catch (error) {
      req.log.error({ err: error, shop: proxy.shop }, 'variant lookup failed');
      const status = error instanceof PermanentError ? 502 : 503;
      return res.status(status).json({ ok: false, error: 'temporarily_unavailable' });
    }
    if (!variant) return res.status(404).json({ ok: false, error: 'variant_not_found' });
    if (isBackInStock(variant)) return res.status(200).json({ ok: true, status: 'available' });

    const subscription = repos.subscriptions.upsertActive({
      shop: proxy.shop,
      variantId: variant.id,
      inventoryItemId: variant.inventoryItemId,
      productTitle: variant.productTitle,
      variantTitle: variant.variantTitle,
      productUrl: variant.productUrl,
      email: body.email,
      customerId: proxy.customerId,
      locale: body.locale ?? null,
      unsubscribeToken: existing?.unsubscribeToken ?? randomToken(),
    });
    req.log.info(
      { shop: proxy.shop, subscriptionId: subscription.id, variantId: variant.id, recipient: maskEmail(body.email) },
      'subscription saved',
    );
    return res.status(201).json({ ok: true, status: 'subscribed' });
  });

  /** Linked from every e-mail. Answers Liquid, so the page is rendered inside the shop's theme. */
  router.get('/unsubscribe', (req, res) => {
    const proxy = req.proxy!;
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (/^[0-9a-f]{64}$/.test(token)) repos.subscriptions.unsubscribeByToken(proxy.shop, token);
    // Same answer whether the token existed or not: the page reveals nothing.
    res
      .status(200)
      .type('application/liquid')
      .send(
        '<div class="page-width" style="padding:4rem 0;text-align:center"><h1>You are unsubscribed</h1><p>You will not receive this restock alert.</p></div>',
      );
  });

  return router;
}
