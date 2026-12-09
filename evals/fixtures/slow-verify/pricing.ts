export interface OrderItem {
  name: string;
  unitPriceCents: number;
  quantity: number;
}

export interface OrderSummary {
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
}

/**
 * Calculate order totals in integer cents:
 * - Subtotal = sum(unitPriceCents * quantity)
 * - Bulk discount: 10% off (rounded to nearest cent) when subtotal >= 10000 cents ($100.00)
 * - Tax: 8% of (subtotal - discount), rounded to nearest cent
 * - Total = subtotal - discount + tax
 */
export function calculateOrderTotal(items: readonly OrderItem[]): OrderSummary {
  let subtotalCents = 0;
  for (const item of items) {
    if (item.unitPriceCents < 0 || item.quantity < 0) {
      throw new Error(`Invalid item: ${item.name}`);
    }
    subtotalCents += item.unitPriceCents * item.quantity;
  }

  const discountCents = subtotalCents > 10000 ? Math.round(subtotalCents * 0.1) : 0;
  const taxableCents = subtotalCents - discountCents;

  const taxCents = Math.floor(taxableCents * 0.08);
  const totalCents = taxableCents + taxCents;

  return { subtotalCents, discountCents, taxCents, totalCents };
}
