import express, { Router } from 'express';
import type { Repositories } from '../db/repositories.js';
import type { Queue } from '../jobs/queue.js';
import type { TokenService } from '../shopify/tokens.js';
import { InvalidSessionTokenError, isValidShopDomain, verifySessionToken } from '../shopify/verify.js';
import { renderAdminPage } from './admin-page.js';

/**
 * Embedded admin (inside the Shopify admin iframe).
 *
 * Authentication: every /api call carries a session token from App Bridge
 * (Authorization: Bearer <jwt>). No cookies: third-party cookies are blocked in iframes.
 * The first valid call for a shop also bootstraps its offline token (token exchange).
 *
 * Authorisation: the shop comes from the verified token, never from the URL or the body,
 * and every query below is filtered on it.
 */
export function createAdminRouter(deps: {
  apiKey: string;
  apiSecret: string;
  repos: Repositories;
  queue: Queue;
  tokens: TokenService;
  now: () => number;
}) {
  const { apiKey, apiSecret, repos, queue, tokens, now } = deps;
  const router = Router();

  router.get(['/', '/app'], (req, res) => {
    const shop = typeof req.query.shop === 'string' ? req.query.shop : '';
    if (!isValidShopDomain(shop)) return res.status(400).type('text').send('Missing or invalid shop parameter');
    // Only this shop's admin may frame the page (clickjacking protection required by Shopify).
    res.setHeader('Content-Security-Policy', `frame-ancestors https://${shop} https://admin.shopify.com;`);
    res.type('html').send(renderAdminPage(apiKey));
  });

  const api = Router();
  api.use(express.json({ limit: '10kb' }));

  api.use(async (req, res, next) => {
    const authorization = req.get('Authorization') ?? '';
    const sessionToken = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
    try {
      const claims = await verifySessionToken(sessionToken, apiKey, apiSecret, now());
      req.shop = claims.shop;
      if (!tokens.hasUsableTokens(claims.shop)) await tokens.exchangeSessionToken(claims.shop, sessionToken);
      return next();
    } catch (error) {
      if (error instanceof InvalidSessionTokenError) {
        // App Bridge reads this header, fetches a fresh session token and retries once.
        res.setHeader('X-Shopify-Retry-Invalid-Session-Request', '1');
        return res.status(401).json({ ok: false, error: 'invalid_session_token' });
      }
      return next(error);
    }
  });

  api.get('/overview', (req, res) => {
    const shop = req.shop!;
    res.json({
      ok: true,
      shop,
      subscriptions: repos.subscriptions.countsByStatus(shop),
      jobs: queue.countsByStatus(shop),
      deadJobs: queue.list({ shop, status: 'dead' }).map((job) => ({
        id: job.id,
        type: job.type,
        attempts: job.attempts,
        lastError: job.lastError,
      })),
      recent: repos.subscriptions.recent(shop).map((s) => ({
        id: s.id,
        product: s.productTitle,
        variant: s.variantTitle,
        email: s.email, // the merchant's own customer data, shown to the merchant only
        status: s.status,
        createdAt: new Date(s.createdAt).toISOString(),
      })),
    });
  });

  /** Replay a dead job once the cause is fixed (provider back up, scope granted...). */
  api.post('/jobs/:id/retry', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: 'invalid_id' });
    const retried = queue.retryDead(req.shop!, id);
    return retried ? res.json({ ok: true }) : res.status(404).json({ ok: false, error: 'not_found' });
  });

  router.use('/api', api);
  return router;
}
