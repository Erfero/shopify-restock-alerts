import type { Repositories } from '../db/repositories.js';
import { ShopifyAuthError, TransientError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { TokenCipher } from '../security/crypto.js';
import { InvalidSessionTokenError } from './verify.js';

/**
 * Offline access tokens with expiry (required for new public apps since 2026-04-01
 * and for new custom apps since 2026-12-01):
 *  - access token: valid 1 hour
 *  - refresh token: valid 90 days, ROTATED on every refresh (the old one is retired)
 *
 * The merchant session gives us a token once (token exchange). After that, background
 * jobs keep themselves authenticated with the refresh token, with no merchant online.
 */

const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ID_TOKEN = 'urn:ietf:params:oauth:token-type:id_token';
const OFFLINE_TOKEN = 'urn:shopify:params:oauth:token-type:offline-access-token';

/** Refresh a bit before expiry so a token never expires in the middle of a call. */
const EXPIRY_MARGIN_MS = 60_000;

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token: string;
  refresh_token_expires_in: number;
  scope: string;
}

export interface TokenServiceDeps {
  apiKey: string;
  apiSecret: string;
  repos: Repositories;
  cipher: TokenCipher;
  fetch: typeof fetch;
  now: () => number;
  logger: Logger;
}

export function createTokenService(deps: TokenServiceDeps) {
  const { apiKey, apiSecret, repos, cipher, now, logger } = deps;

  /** One refresh at a time per shop. Two parallel refreshes would race on the rotated refresh token. */
  const refreshing = new Map<string, Promise<string>>();

  async function postToken(shop: string, body: URLSearchParams): Promise<Response> {
    try {
      return await deps.fetch(`https://${shop}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new TransientError(`token endpoint unreachable for ${shop}`, undefined, { cause: error });
    }
  }

  function store(shop: string, json: TokenResponse): string {
    const t = now();
    repos.shops.saveTokens(shop, {
      accessToken: cipher.encrypt(json.access_token),
      accessTokenExpiresAt: t + json.expires_in * 1000,
      refreshToken: cipher.encrypt(json.refresh_token),
      refreshTokenExpiresAt: t + json.refresh_token_expires_in * 1000,
      scope: json.scope,
    });
    return json.access_token;
  }

  /** Session token (from App Bridge) -> expiring offline token. Used when the merchant opens the app. */
  async function exchangeSessionToken(shop: string, sessionToken: string): Promise<void> {
    const response = await postToken(
      shop,
      new URLSearchParams({
        client_id: apiKey,
        client_secret: apiSecret,
        grant_type: TOKEN_EXCHANGE,
        subject_token: sessionToken,
        subject_token_type: ID_TOKEN,
        requested_token_type: OFFLINE_TOKEN,
        expiring: '1', // without it Shopify returns a legacy non-expiring token
      }),
    );
    if (response.status === 400) {
      // Expired or invalid id token: the frontend must fetch a fresh one and retry.
      throw new InvalidSessionTokenError('token exchange rejected the session token');
    }
    if (!response.ok) throw new TransientError(`token exchange failed with HTTP ${response.status}`);
    store(shop, (await response.json()) as TokenResponse);
    logger.info({ shop }, 'offline token obtained through token exchange');
  }

  async function refresh(shop: string): Promise<string> {
    const record = repos.shops.get(shop);
    if (!record?.refreshToken || record.status !== 'active') {
      throw new ShopifyAuthError(`no usable refresh token for ${shop}`);
    }
    if ((record.refreshTokenExpiresAt ?? 0) <= now()) {
      repos.shops.setStatus(shop, 'needs_reauth');
      throw new ShopifyAuthError(`refresh token expired for ${shop}; the merchant must open the app again`);
    }

    const response = await postToken(
      shop,
      new URLSearchParams({
        client_id: apiKey,
        client_secret: apiSecret,
        grant_type: 'refresh_token',
        refresh_token: cipher.decrypt(record.refreshToken),
      }),
    );

    if (response.status === 401 || response.status === 400) {
      // Shopify answers the same way for an unknown, replaced, expired or revoked token and
      // for an uninstalled app. Retrying cannot help: wait for the merchant to open the app.
      repos.shops.setStatus(shop, 'needs_reauth');
      throw new ShopifyAuthError(`refresh rejected for ${shop} (HTTP ${response.status})`);
    }
    if (!response.ok) {
      // 429 / 5xx: retry later with the SAME refresh token (it has not been rotated).
      throw new TransientError(`token refresh failed with HTTP ${response.status}`);
    }

    const token = store(shop, (await response.json()) as TokenResponse);
    logger.info({ shop }, 'access token refreshed (refresh token rotated)');
    return token;
  }

  function singleFlightRefresh(shop: string): Promise<string> {
    let pending = refreshing.get(shop);
    if (!pending) {
      pending = refresh(shop).finally(() => refreshing.delete(shop));
      refreshing.set(shop, pending);
    }
    return pending;
  }

  return {
    exchangeSessionToken,

    /** True when the shop has a usable token pair (or one we can refresh). */
    hasUsableTokens(shop: string): boolean {
      const record = repos.shops.get(shop);
      return Boolean(record?.status === 'active' && record.refreshToken && (record.refreshTokenExpiresAt ?? 0) > now());
    },

    /** A valid access token, refreshed transparently when it is about to expire. */
    async getAccessToken(shop: string): Promise<string> {
      const record = repos.shops.get(shop);
      if (!record || record.status === 'uninstalled') throw new ShopifyAuthError(`${shop} is not installed`);
      if (record.status === 'needs_reauth') throw new ShopifyAuthError(`${shop} must re-authenticate`);
      if (record.accessToken && (record.accessTokenExpiresAt ?? 0) - now() > EXPIRY_MARGIN_MS) {
        return cipher.decrypt(record.accessToken);
      }
      return singleFlightRefresh(shop);
    },

    /** Called when the Admin API answers 401 with a token we believed valid. */
    forceRefresh(shop: string): Promise<string> {
      return singleFlightRefresh(shop);
    },
  };
}

export type TokenService = ReturnType<typeof createTokenService>;
