import { describe, expect, it } from 'vitest';
import { cartValidationsGenerateRun } from '../src/cart_validations_generate_run.js';

const line = (productId, quantity, maxPerOrder, title = `Product ${productId}`) => ({
  quantity,
  merchandise: {
    __typename: 'ProductVariant',
    product: { id: `gid://shopify/Product/${productId}`, title, maxPerOrder: maxPerOrder === undefined ? null : { value: maxPerOrder } },
  },
});

const errorsFor = (lines) => cartValidationsGenerateRun({ cart: { lines } }).operations[0].validationAdd.errors;

describe('max-per-order validation function', () => {
  it('lets a cart through when no product has a limit', () => {
    expect(errorsFor([line(1, 50)])).toEqual([]);
  });

  it('accepts a quantity equal to the limit', () => {
    expect(errorsFor([line(1, 2, '2')])).toEqual([]);
  });

  it('blocks a quantity above the limit with a message on the cart', () => {
    expect(errorsFor([line(1, 3, '2', 'Louise Bag')])).toEqual([
      { message: 'You can buy up to 2 of "Louise Bag" per order.', target: '$.cart' },
    ]);
  });

  it('sums the variants of one product (2 x black + 1 x camel > 2)', () => {
    expect(errorsFor([line(1, 2, '2'), line(1, 1, '2')])).toHaveLength(1);
  });

  it('reports each product over its limit, and only those', () => {
    const errors = errorsFor([line(1, 5, '2', 'A'), line(2, 1, '1', 'B'), line(3, 9, '3', 'C')]);
    expect(errors.map((e) => e.message)).toEqual([
      'You can buy up to 2 of "A" per order.',
      'You can buy up to 3 of "C" per order.',
    ]);
  });

  it.each(['0', '-1', '1.5', 'abc', ''])('ignores a malformed limit (%j) instead of blocking checkout', (value) => {
    expect(errorsFor([line(1, 99, value)])).toEqual([]);
  });

  it('ignores lines that are not product variants (custom products, gift cards from apps)', () => {
    expect(errorsFor([{ quantity: 10, merchandise: { __typename: 'CustomProduct' } }])).toEqual([]);
  });
});
