/**
 * Журнал склада и история цен. Вызываются внутри той же транзакции, что меняет товар,
 * поэтому запись в журнале и изменение остатка не расходятся.
 */

/** Изменение остатка: reason = initial | receipt | order | cancel | adjust. */
export function recordMovement(x, { productId, delta, stockAfter, reason, ref = null, at = null }) {
  if (!delta) return Promise.resolve();
  return x.query(
    `INSERT INTO stock_movements (product_id, delta, stock_after, reason, ref, t)
     VALUES ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()))`,
    [productId, delta, stockAfter, reason, ref, at],
  );
}

/** Смена цены продажи: reason = initial | manual | receipt | markup. */
export function recordPrice(x, { productId, oldPrice, newPrice, reason }) {
  if (oldPrice === newPrice) return Promise.resolve();
  return x.query(
    'INSERT INTO price_history (product_id, old_price, new_price, reason) VALUES ($1, $2, $3, $4)',
    [productId, oldPrice ?? null, newPrice, reason],
  );
}

/**
 * Средняя закупочная цена после прихода: старый остаток по старой цене плюс новый по новой.
 * Если раньше цена была неизвестна, берём цену прихода.
 */
export function averageCost(oldStock, oldCost, qty, cost) {
  const s = Math.max(0, oldStock);
  if (oldCost == null || s === 0) return cost;
  return Math.round((s * oldCost + qty * cost) / (s + qty));
}

/** Цена продажи по закупочной и наценке, округлённая вверх до 10 тенге. */
export function priceWithMarkup(cost, markupPercent) {
  if (cost == null) return null;
  return Math.ceil((cost * (1 + markupPercent / 100)) / 10) * 10;
}
