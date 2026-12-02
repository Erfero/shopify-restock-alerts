/**
 * Business rules, kept free of I/O so they are trivial to test.
 */

export interface VariantAvailability {
  id: string;
  availableForSale: boolean;
  inventoryQuantity: number | null;
  tracked: boolean;
  productStatus: string;
}

/**
 * "Back in stock" is decided from the variant's CURRENT state read from the Admin API,
 * never from the webhook payload alone: inventory_levels/update is per location, can
 * arrive late or out of order, and says nothing about the product being published.
 */
export function isBackInStock(variant: VariantAvailability): boolean {
  if (variant.productStatus !== 'ACTIVE') return false;
  if (!variant.availableForSale) return false;
  if (!variant.tracked) return true;
  return (variant.inventoryQuantity ?? 0) > 0;
}

/** Shopify sends numeric ids in webhooks and themes, GraphQL wants global ids. */
export function toGid(type: 'ProductVariant' | 'InventoryItem', id: string | number): string {
  const value = String(id).trim();
  if (value.startsWith(`gid://shopify/${type}/`)) return value;
  if (!/^\d{1,20}$/.test(value)) throw new Error(`invalid ${type} id`);
  return `gid://shopify/${type}/${value}`;
}

export function numericId(gid: string): string {
  return gid.slice(gid.lastIndexOf('/') + 1);
}

export function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
