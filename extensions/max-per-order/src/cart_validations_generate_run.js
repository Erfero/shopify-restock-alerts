// @ts-check

/**
 * @typedef {import("../generated/api").CartValidationsGenerateRunInput} CartValidationsGenerateRunInput
 * @typedef {import("../generated/api").CartValidationsGenerateRunResult} CartValidationsGenerateRunResult
 */

/**
 * Cart and checkout validation: "at most N units of this product per order".
 *
 * Why it belongs with restock alerts: when a popular item comes back in small quantity
 * and 300 people get the e-mail at once, the first buyer should not be able to take
 * the whole restock. The merchant sets custom.max_per_order on that product.
 *
 * Runs on Shopify's servers, inside checkout, for every cart change: pure function,
 * no network, no state. Quantities are summed per PRODUCT, so splitting the order
 * across variants (sizes, colors) does not get around the limit.
 *
 * @param {CartValidationsGenerateRunInput} input
 * @returns {CartValidationsGenerateRunResult}
 */
export function cartValidationsGenerateRun(input) {
  /** @type {Map<string, { title: string, limit: number, quantity: number }>} */
  const products = new Map();

  for (const line of input.cart.lines) {
    if (line.merchandise.__typename !== 'ProductVariant') continue;
    const { product } = line.merchandise;
    const limit = parseLimit(product.maxPerOrder?.value);
    if (limit === null) continue;

    const entry = products.get(product.id) ?? { title: product.title, limit, quantity: 0 };
    entry.quantity += line.quantity;
    products.set(product.id, entry);
  }

  const errors = [];
  for (const { title, limit, quantity } of products.values()) {
    if (quantity > limit) {
      errors.push({
        message: `You can buy up to ${limit} of "${title}" per order.`,
        target: '$.cart',
      });
    }
  }

  return { operations: [{ validationAdd: { errors } }] };
}

/**
 * A missing or malformed metafield means "no limit": a typo by the merchant
 * must never block every checkout of the shop.
 *
 * @param {string | null | undefined} value
 * @returns {number | null}
 */
function parseLimit(value) {
  if (value === null || value === undefined || value === '') return null;
  const limit = Number(value);
  return Number.isInteger(limit) && limit > 0 ? limit : null;
}
