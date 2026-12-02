import { PermanentError, ShopifyAuthError, TransientError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { TokenService } from './tokens.js';

/**
 * Admin GraphQL client with the failure handling the platform needs:
 *  - timeout on every call (a hung connection must not block a worker)
 *  - 401 -> refresh the token once, then retry
 *  - 403 -> missing scope or rejected non-expiring token: permanent, needs a human
 *  - 429 / 5xx / network -> short in-process retries, then TransientError (the job queue retries later)
 *  - GraphQL "THROTTLED" (cost-based rate limit, returned with HTTP 200) -> wait for the bucket
 *    to refill, using the throttleStatus that Shopify sends back
 */

interface GraphqlError {
  message: string;
  extensions?: { code?: string };
}

interface QueryCost {
  requestedQueryCost: number;
  actualQueryCost: number | null;
  throttleStatus: { maximumAvailable: number; currentlyAvailable: number; restoreRate: number };
}

interface GraphqlResponse<T> {
  data?: T;
  errors?: GraphqlError[];
  extensions?: { cost?: QueryCost };
}

export interface AdminClientDeps {
  apiVersion: string;
  tokens: TokenService;
  fetch: typeof fetch;
  logger: Logger;
  sleep: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const MAX_IN_PROCESS_ATTEMPTS = 3;

/** How long until the leaky bucket holds enough points for this query again. */
export function throttleDelayMs(cost: QueryCost | undefined): number {
  if (!cost) return 1000;
  const missing = cost.requestedQueryCost - cost.throttleStatus.currentlyAvailable;
  const rate = Math.max(1, cost.throttleStatus.restoreRate);
  return Math.max(500, Math.ceil(missing / rate) * 1000);
}

export function createAdminClient(deps: AdminClientDeps) {
  const { apiVersion, tokens, logger, sleep, timeoutMs = 10_000 } = deps;

  return async function adminGraphql<T>(shop: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let refreshedAfter401 = false;

    for (let attempt = 1; ; attempt++) {
      const accessToken = await tokens.getAccessToken(shop);
      const lastAttempt = attempt >= MAX_IN_PROCESS_ATTEMPTS;

      let response: Response;
      try {
        response = await deps.fetch(`https://${shop}/admin/api/${apiVersion}/graphql.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': accessToken },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (lastAttempt) throw new TransientError(`Admin API unreachable for ${shop}`, undefined, { cause: error });
        await sleep(500 * attempt);
        continue;
      }

      if (response.status === 401) {
        if (refreshedAfter401) throw new ShopifyAuthError(`Admin API still answers 401 for ${shop} after a refresh`);
        refreshedAfter401 = true;
        await tokens.forceRefresh(shop);
        continue;
      }

      if (response.status === 403) {
        const text = await response.text();
        throw new PermanentError(`Admin API 403 for ${shop} (missing scope or rejected token): ${text.slice(0, 200)}`);
      }

      if (response.status === 429 || response.status >= 500) {
        const retryAfterMs = Number(response.headers.get('Retry-After') ?? '1') * 1000 || 1000;
        if (lastAttempt) throw new TransientError(`Admin API HTTP ${response.status} for ${shop}`, retryAfterMs);
        await sleep(retryAfterMs);
        continue;
      }

      if (!response.ok) throw new PermanentError(`Admin API HTTP ${response.status} for ${shop}`);

      const body = (await response.json()) as GraphqlResponse<T>;
      const cost = body.extensions?.cost;

      if (body.errors?.length) {
        if (body.errors.some((e) => e.extensions?.code === 'THROTTLED')) {
          const delay = throttleDelayMs(cost);
          logger.warn({ shop, delay, attempt }, 'Admin API throttled');
          if (lastAttempt) throw new TransientError(`Admin API throttled for ${shop}`, delay);
          await sleep(delay);
          continue;
        }
        throw new PermanentError(`GraphQL errors: ${body.errors.map((e) => e.message).join('; ')}`);
      }

      logger.debug(
        { shop, cost: cost?.actualQueryCost, available: cost?.throttleStatus.currentlyAvailable },
        'Admin API call ok',
      );
      return body.data as T;
    }
  };
}

export type AdminGraphql = ReturnType<typeof createAdminClient>;
