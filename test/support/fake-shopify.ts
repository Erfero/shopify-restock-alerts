/**
 * In-memory stand-in for the parts of Shopify the app talks to:
 * the OAuth token endpoint (token exchange + refresh with rotation) and the Admin GraphQL API.
 * Failures can be injected call by call to replay production incidents in tests.
 */

export interface FakeVariant {
  id: number;
  title: string;
  productTitle: string;
  handle: string;
  inventoryItemId: number;
  quantity: number;
  tracked?: boolean;
  productStatus?: 'ACTIVE' | 'DRAFT' | 'ARCHIVED';
}

export type GraphqlFailure = 'throttled' | 'http500' | 'http401' | 'network';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export function createFakeShopify(options: { shop: string; apiKey: string; apiSecret: string; apiVersion: string; now: () => number }) {
  const { shop, apiKey, apiSecret, apiVersion, now } = options;
  const variants = new Map<string, FakeVariant>();
  let issued = 0;

  const state = {
    accessToken: null as string | null,
    accessTokenExpiresAt: 0,
    refreshToken: null as string | null,
    calls: { tokenExchange: 0, refresh: 0, graphql: 0 },
    lastTokenRequest: null as URLSearchParams | null,
    /** Consumed one per GraphQL call. */
    graphqlFailures: [] as GraphqlFailure[],
    refreshFailure: null as null | 'revoked' | 'http500',
  };

  function issueTokens() {
    issued++;
    state.accessToken = `shpat_fake_${issued}`;
    state.refreshToken = `shprt_fake_${issued}`;
    state.accessTokenExpiresAt = now() + 3600_000;
    return {
      access_token: state.accessToken,
      expires_in: 3600,
      refresh_token: state.refreshToken,
      refresh_token_expires_in: 7_776_000,
      scope: 'read_products,read_inventory,write_app_proxy',
    };
  }

  const gid = (type: string, id: number) => `gid://shopify/${type}/${id}`;
  const cost = {
    requestedQueryCost: 10,
    actualQueryCost: 4,
    throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1990, restoreRate: 100 },
  };

  function variantNode(id: string) {
    const v = variants.get(id);
    if (!v) return null;
    return {
      id,
      title: v.title,
      availableForSale: v.quantity > 0 || v.tracked === false,
      inventoryQuantity: v.quantity,
      inventoryItem: { id: gid('InventoryItem', v.inventoryItemId), tracked: v.tracked ?? true },
      product: { title: v.productTitle, handle: v.handle, status: v.productStatus ?? 'ACTIVE', onlineStoreUrl: `https://${shop}/products/${v.handle}` },
    };
  }

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== shop) return json({ errors: 'Not Found' }, 404);

    if (url.pathname === '/admin/oauth/access_token') {
      const body = new URLSearchParams(String(init?.body ?? ''));
      state.lastTokenRequest = body;
      if (body.get('client_id') !== apiKey || body.get('client_secret') !== apiSecret) {
        return json({ error: 'invalid_client' }, 401);
      }
      if (body.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange') {
        state.calls.tokenExchange++;
        if (!body.get('subject_token')) return json({ error: 'invalid_subject_token' }, 400);
        return json(issueTokens());
      }
      if (body.get('grant_type') === 'refresh_token') {
        state.calls.refresh++;
        if (state.refreshFailure === 'http500') return json({ errors: 'Internal Server Error' }, 500);
        if (state.refreshFailure === 'revoked' || body.get('refresh_token') !== state.refreshToken) {
          return json({ error: 'invalid_request', error_description: 'This request requires an active refresh_token' }, 401);
        }
        return json(issueTokens());
      }
      return json({ error: 'unsupported_grant_type' }, 400);
    }

    if (url.pathname === `/admin/api/${apiVersion}/graphql.json`) {
      state.calls.graphql++;
      const failure = state.graphqlFailures.shift();
      if (failure === 'network') throw new TypeError('fetch failed');
      if (failure === 'http500') return json({ errors: 'Internal Server Error' }, 500);

      const token = new Headers(init?.headers).get('X-Shopify-Access-Token');
      if (failure === 'http401' || !token || token !== state.accessToken || now() >= state.accessTokenExpiresAt) {
        return json({ errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' }, 401);
      }
      if (failure === 'throttled') {
        return json({
          errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
          extensions: { cost: { ...cost, actualQueryCost: null, throttleStatus: { ...cost.throttleStatus, currentlyAvailable: 0 } } },
        });
      }

      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      if (query.includes('productVariant(')) {
        return json({ data: { productVariant: variantNode(String(variables.id)) }, extensions: { cost } });
      }
      if (query.includes('nodes(')) {
        const ids = variables.ids as string[];
        return json({
          data: {
            nodes: ids.map((id) => {
              const node = variantNode(id);
              return node && { id, availableForSale: node.availableForSale, inventoryQuantity: node.inventoryQuantity, inventoryItem: { tracked: node.inventoryItem.tracked }, product: { status: node.product.status } };
            }),
          },
          extensions: { cost },
        });
      }
      return json({ errors: [{ message: 'Unknown query in fake' }] });
    }

    return json({ errors: 'Not Found' }, 404);
  };

  return {
    shop,
    state,
    fetch: fetchImpl as typeof fetch,
    addVariant(variant: FakeVariant) {
      variants.set(gid('ProductVariant', variant.id), { ...variant });
    },
    setStock(variantId: number, quantity: number) {
      const v = variants.get(gid('ProductVariant', variantId));
      if (!v) throw new Error(`unknown variant ${variantId}`);
      v.quantity = quantity;
    },
    removeVariant(variantId: number) {
      variants.delete(gid('ProductVariant', variantId));
    },
  };
}

export type FakeShopify = ReturnType<typeof createFakeShopify>;
