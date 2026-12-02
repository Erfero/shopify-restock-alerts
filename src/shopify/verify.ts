import { jwtVerify } from 'jose';
import { hmacSha256, safeEqual } from '../security/crypto.js';

/**
 * The three ways a request proves it comes from Shopify, each with its own secret handling.
 * All three use the app's client secret (SHOPIFY_API_SECRET) and constant-time comparison.
 */

export function isValidShopDomain(shop: string): boolean {
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop);
}

// ------------------------------------------------------------ 1. Webhooks

/**
 * X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(client secret, raw body)).
 * It must be computed on the raw bytes, before any JSON parsing: re-serialising
 * the parsed body would change spacing or key order and break the signature.
 */
export function verifyWebhookHmac(rawBody: Buffer, hmacHeader: string | undefined, secret: string): boolean {
  if (!hmacHeader) return false;
  return safeEqual(hmacSha256(secret, rawBody, 'base64'), hmacHeader);
}

// ------------------------------------------------------------ 2. App proxy

export interface ProxyContext {
  shop: string;
  /** Empty for guests. Only trustworthy because the signature covers it. */
  customerId: string | null;
  pathPrefix: string;
}

export type ProxyVerification = { ok: true; context: ProxyContext } | { ok: false; reason: string };

/** Replay window. Shopify does not mandate one; 5 minutes is our own policy. */
const PROXY_MAX_AGE_SECONDS = 300;

/**
 * Shopify adds shop, path_prefix, timestamp, logged_in_customer_id and signature to the
 * query string. signature = hex(HMAC-SHA256(secret, message)) where message is every other
 * parameter as "key=value" (repeated keys joined with ","), sorted, concatenated without separator.
 *
 * Works from the raw query string on purpose: some frameworks drop empty parameters
 * such as "logged_in_customer_id=", which would break the signature.
 * Note: only the query string is signed, not the POST body. The body is treated as untrusted input.
 */
export function verifyAppProxyQuery(rawQuery: string, secret: string, nowMs: number): ProxyVerification {
  const params = new URLSearchParams(rawQuery);
  const signature = params.get('signature');
  if (!signature) return { ok: false, reason: 'missing signature' };

  const grouped = new Map<string, string[]>();
  for (const [key, value] of params) {
    if (key === 'signature') continue;
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }
  const message = [...grouped]
    .map(([key, values]) => `${key}=${values.join(',')}`)
    .sort()
    .join('');

  if (!safeEqual(hmacSha256(secret, message, 'hex'), signature)) return { ok: false, reason: 'bad signature' };

  const timestamp = Number(params.get('timestamp'));
  if (!Number.isFinite(timestamp) || Math.abs(nowMs / 1000 - timestamp) > PROXY_MAX_AGE_SECONDS) {
    return { ok: false, reason: 'stale timestamp' };
  }

  const shop = params.get('shop') ?? '';
  if (!isValidShopDomain(shop)) return { ok: false, reason: 'invalid shop' };

  return {
    ok: true,
    context: {
      shop,
      customerId: params.get('logged_in_customer_id') || null,
      pathPrefix: params.get('path_prefix') ?? '',
    },
  };
}

// ------------------------------------------------------------ 3. Session tokens (embedded admin)

export class InvalidSessionTokenError extends Error {
  override name = 'InvalidSessionTokenError';
}

export interface SessionTokenClaims {
  shop: string;
  userId: string | null;
}

/**
 * App Bridge signs a short-lived JWT (about one minute) with the client secret (HS256).
 * jose checks the signature, the algorithm, exp, nbf and aud (= our client id);
 * we then check that iss and dest point to the same shop, and take the shop from dest.
 */
export async function verifySessionToken(
  token: string,
  apiKey: string,
  apiSecret: string,
  nowMs: number,
): Promise<SessionTokenClaims> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(apiSecret), {
      algorithms: ['HS256'],
      audience: apiKey,
      clockTolerance: 5,
      currentDate: new Date(nowMs),
    });
    const destHost = typeof payload.dest === 'string' ? new URL(payload.dest).hostname : '';
    const issHost = typeof payload.iss === 'string' ? new URL(payload.iss).hostname : '';
    if (!destHost || destHost !== issHost) throw new InvalidSessionTokenError('iss and dest do not match');
    if (!isValidShopDomain(destHost)) throw new InvalidSessionTokenError('dest is not a myshopify.com domain');
    return { shop: destHost, userId: payload.sub ?? null };
  } catch (error) {
    if (error instanceof InvalidSessionTokenError) throw error;
    throw new InvalidSessionTokenError(error instanceof Error ? error.message : 'invalid session token');
  }
}
