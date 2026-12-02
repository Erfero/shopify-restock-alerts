import { chunk, numericId, type VariantAvailability } from '../domain/restock.js';
import type { AdminGraphql } from './admin-graphql.js';

/**
 * The only two Admin API reads the app needs. Scopes: read_products + read_inventory.
 * Queries ask for the fields we use and nothing more, which keeps their cost low.
 */

const VARIANT_FOR_SUBSCRIPTION = /* GraphQL */ `
  query VariantForSubscription($id: ID!) {
    productVariant(id: $id) {
      id
      title
      availableForSale
      inventoryQuantity
      inventoryItem { id tracked }
      product { title handle status onlineStoreUrl }
    }
  }
`;

const VARIANTS_AVAILABILITY = /* GraphQL */ `
  query VariantsAvailability($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        availableForSale
        inventoryQuantity
        inventoryItem { tracked }
        product { status }
      }
    }
  }
`;

interface VariantNode {
  id: string;
  title: string;
  availableForSale: boolean;
  inventoryQuantity: number | null;
  inventoryItem: { id: string; tracked: boolean };
  product: { title: string; handle: string; status: string; onlineStoreUrl: string | null };
}

interface AvailabilityNode {
  id: string;
  availableForSale: boolean;
  inventoryQuantity: number | null;
  inventoryItem: { tracked: boolean };
  product: { status: string };
}

export interface VariantDetails extends VariantAvailability {
  inventoryItemId: string;
  productTitle: string;
  variantTitle: string | null;
  productUrl: string;
}

/** The `nodes` query accepts up to 250 ids per call. */
const NODES_PAGE_SIZE = 250;

export function createCatalog(adminGraphql: AdminGraphql) {
  return {
    /** Returns null when the variant does not exist in THIS shop (unknown or foreign id). */
    async getVariant(shop: string, variantGid: string): Promise<VariantDetails | null> {
      const data = await adminGraphql<{ productVariant: VariantNode | null }>(shop, VARIANT_FOR_SUBSCRIPTION, {
        id: variantGid,
      });
      const variant = data.productVariant;
      if (!variant) return null;
      const fallbackUrl = `https://${shop}/products/${variant.product.handle}`;
      const baseUrl = variant.product.onlineStoreUrl ?? fallbackUrl;
      return {
        id: variant.id,
        availableForSale: variant.availableForSale,
        inventoryQuantity: variant.inventoryQuantity,
        tracked: variant.inventoryItem.tracked,
        productStatus: variant.product.status,
        inventoryItemId: variant.inventoryItem.id,
        productTitle: variant.product.title,
        variantTitle: variant.title === 'Default Title' ? null : variant.title,
        productUrl: `${baseUrl}?variant=${numericId(variant.id)}`,
      };
    },

    async getAvailability(shop: string, variantGids: string[]): Promise<Map<string, VariantAvailability>> {
      const result = new Map<string, VariantAvailability>();
      for (const ids of chunk([...new Set(variantGids)], NODES_PAGE_SIZE)) {
        const data = await adminGraphql<{ nodes: Array<AvailabilityNode | null> }>(shop, VARIANTS_AVAILABILITY, { ids });
        for (const node of data.nodes) {
          if (!node) continue; // deleted variant: its subscriptions simply never fire
          result.set(node.id, {
            id: node.id,
            availableForSale: node.availableForSale,
            inventoryQuantity: node.inventoryQuantity,
            tracked: node.inventoryItem.tracked,
            productStatus: node.product.status,
          });
        }
      }
      return result;
    },
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
