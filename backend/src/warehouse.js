import crypto from 'node:crypto';
import { RepoError } from './repo.js';
import { recordMovement, recordPrice, averageCost, priceWithMarkup } from './stock.js';
import { zonedParts, WEEKDAY_PLURAL } from './tz.js';

/**
 * Склад: приёмки товара, журнал движения, история цен, настройки, предложения дозаказа.
 *
 * Приёмка проводится одной транзакцией: остаток растёт, средняя закупочная цена
 * пересчитывается, цена продажи (если указана) меняется, всё пишется в журналы.
 */

/** Настройки автоматики и их допустимые пределы. */
export const SETTINGS = {
  markupPercent: { def: 25, min: 0, max: 500, label: 'Наценка по умолчанию, %' },
  autoReceiptMinOccurrences: { def: 4, min: 2, max: 12, label: 'Сколько повторов поставки нужно, чтобы предлагать приёмку' },
  autoReceiptWindowWeeks: { def: 8, min: 3, max: 26, label: 'За сколько недель искать повторы' },
  autoReceiptLeadHours: { def: 3, min: 0, max: 24, label: 'За сколько часов до поставки готовить черновик' },
  lowCoverDays: { def: 5, min: 1, max: 60, label: 'Предупреждать, если товара хватит меньше чем на, дней' },
  targetCoverDays: { def: 14, min: 1, max: 120, label: 'Дозаказывать запас на, дней' },
  deadStockDays: { def: 21, min: 3, max: 365, label: 'Товар «не идёт», если не продавался, дней' },
  lowMarginPercent: { def: 10, min: 0, max: 100, label: 'Низкая маржа, если меньше, %' },
};

const mapReceipt = (r, items) => ({
  id: r.id,
  number: r.seq,
  status: r.status,
  supplier: r.supplier,
  note: r.note ?? '',
  receivedAt: r.received_at?.toISOString?.() ?? r.received_at,
  createdAt: r.created_at?.toISOString?.() ?? r.created_at,
  postedAt: r.posted_at ? new Date(r.posted_at).toISOString() : null,
  auto: r.auto_key ? r.auto_key.split('|')[0] : null, // 'auto' (по расписанию) | 'reorder' (по остаткам) | null
  expectedDate: r.expected_date_s ?? null,
  totalCost: r.status === 'posted' ? r.total_cost : (items ?? []).reduce((a, i) => a + i.qty * i.cost, 0),
  items: items ?? [],
});

export function createWarehouse(db, { now = () => new Date(), timeZone = 'Asia/Almaty' } = {}) {
  // ---------- настройки ----------

  async function getSettings() {
    const { rows } = await db.query('SELECT key, value FROM settings');
    const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const out = {};
    for (const [k, meta] of Object.entries(SETTINGS)) {
      const v = stored[k];
      out[k] = Number.isInteger(v) && v >= meta.min && v <= meta.max ? v : meta.def;
    }
    return out;
  }

  async function updateSettings(patch) {
    for (const [k, v] of Object.entries(patch)) {
      const meta = SETTINGS[k];
      if (!meta) throw new RepoError('unknown_setting', { key: k });
      if (!Number.isInteger(v) || v < meta.min || v > meta.max) throw new RepoError('invalid_setting', { key: k, min: meta.min, max: meta.max });
    }
    await db.tx(async (t) => {
      for (const [k, v] of Object.entries(patch)) {
        await t.query(
          `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [k, JSON.stringify(v)],
        );
      }
    });
    return getSettings();
  }

  // ---------- приёмки ----------

  async function itemsOf(x, ids) {
    const byId = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return byId;
    const { rows } = await x.query(
      `SELECT ri.*, p.price AS cur_price, p.cost AS cur_cost, p.stock AS cur_stock
         FROM receipt_items ri LEFT JOIN products p ON p.id = ri.product_id
        WHERE ri.receipt_id = ANY($1::uuid[]) ORDER BY ri.receipt_id, ri.pos`,
      [ids],
    );
    for (const r of rows) {
      byId.get(r.receipt_id).push({
        productId: r.product_id,
        name: r.name_ru,
        qty: r.qty,
        cost: r.cost,
        newPrice: r.new_price,
        currentPrice: r.cur_price ?? null,
        currentCost: r.cur_cost ?? null,
        currentStock: r.cur_stock ?? null,
      });
    }
    return byId;
  }

  async function listReceipts({ status = null, limit = 100 } = {}) {
    const { rows } = await db.query(
      `SELECT *, expected_date::text AS expected_date_s FROM receipts WHERE ($1::text IS NULL OR status = $1)
        ORDER BY CASE WHEN status = 'draft' THEN 0 ELSE 1 END, seq DESC LIMIT $2`,
      [status, limit],
    );
    const items = await itemsOf(db, rows.map((r) => r.id));
    return rows.map((r) => mapReceipt(r, items.get(r.id)));
  }

  async function getReceipt(id, x = db) {
    const { rows } = await x.query('SELECT *, expected_date::text AS expected_date_s FROM receipts WHERE id = $1', [id]);
    if (!rows.length) throw new RepoError('unknown_receipt');
    const items = await itemsOf(x, [id]);
    return mapReceipt(rows[0], items.get(id));
  }

  /** Строки приёмки: товар должен существовать, имя копируется (на случай удаления товара). */
  async function writeItems(t, receiptId, items) {
    await t.query('DELETE FROM receipt_items WHERE receipt_id = $1', [receiptId]);
    const ids = [...new Set(items.map((i) => i.productId))];
    const { rows } = await t.query('SELECT id, name_ru FROM products WHERE id = ANY($1::text[])', [ids]);
    const names = new Map(rows.map((r) => [r.id, r.name_ru]));
    let pos = 0;
    for (const it of items) {
      if (!names.has(it.productId)) throw new RepoError('unknown_product', { productId: it.productId });
      await t.query(
        'INSERT INTO receipt_items (receipt_id, pos, product_id, name_ru, qty, cost, new_price) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [receiptId, pos++, it.productId, names.get(it.productId), it.qty, it.cost, it.newPrice ?? null],
      );
    }
  }

  /**
   * Новая приёмка-черновик. autoKey задаётся только автоматикой; если такая уже есть,
   * возвращается существующая (повторный вызов не плодит дубликаты).
   */
  async function createReceipt({ supplier = '', note = '', receivedAt = null, items, autoKey = null, expectedDate = null }) {
    const id = crypto.randomUUID();
    const created = await db.tx(async (t) => {
      const ins = await t.query(
        `INSERT INTO receipts (id, status, supplier, note, received_at, auto_key, expected_date)
         VALUES ($1, 'draft', $2, $3, $4, $5, $6)
         ON CONFLICT (auto_key) WHERE auto_key IS NOT NULL DO NOTHING RETURNING id`,
        [id, supplier, note || null, receivedAt ?? now(), autoKey, expectedDate],
      );
      if (!ins.rows.length) return null; // такое автопредложение уже есть
      await writeItems(t, id, items);
      return id;
    });
    if (created) return { receipt: await getReceipt(created), created: true };
    const { rows } = await db.query('SELECT id FROM receipts WHERE auto_key = $1', [autoKey]);
    return { receipt: await getReceipt(rows[0].id), created: false };
  }

  async function updateReceipt(id, { supplier, note, receivedAt, items }) {
    await db.tx(async (t) => {
      const { rows } = await t.query('SELECT status FROM receipts WHERE id = $1 FOR UPDATE', [id]);
      if (!rows.length) throw new RepoError('unknown_receipt');
      if (rows[0].status !== 'draft') throw new RepoError('receipt_not_draft', { status: rows[0].status });
      await t.query(
        `UPDATE receipts SET supplier = coalesce($2, supplier), note = coalesce($3, note),
                received_at = coalesce($4, received_at) WHERE id = $1`,
        [id, supplier ?? null, note ?? null, receivedAt ?? null],
      );
      if (items) await writeItems(t, id, items);
    });
    return getReceipt(id);
  }

  /**
   * Проведение: товар приходит на склад. Автопредложение проводится временем фактического
   * прихода (оно же учит расписание). Ручная приёмка от того же поставщика в тот же день
   * закрывает висящее автопредложение, чтобы товар не приняли дважды.
   */
  async function postReceipt(id) {
    const at = now();
    const result = await db.tx(async (t) => {
      const { rows } = await t.query('SELECT * FROM receipts WHERE id = $1 FOR UPDATE', [id]);
      if (!rows.length) throw new RepoError('unknown_receipt');
      const r = rows[0];
      if (r.status !== 'draft') throw new RepoError('receipt_not_draft', { status: r.status });
      const { rows: items } = await t.query('SELECT * FROM receipt_items WHERE receipt_id = $1 ORDER BY pos', [id]);
      if (!items.length) throw new RepoError('empty_receipt');
      if (items.some((i) => !i.product_id)) throw new RepoError('unknown_product');

      // Тот же порядок блокировок, что у заказов (по id), чтобы не было взаимных ожиданий.
      const ids = [...new Set(items.map((i) => i.product_id))].sort();
      await t.query('SELECT 1 FROM products WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE', [ids]);

      const changed = [];
      let total = 0;
      for (const i of items) {
        const { rows: pr } = await t.query('SELECT stock, cost, price FROM products WHERE id = $1', [i.product_id]);
        if (!pr.length) throw new RepoError('unknown_product', { productId: i.product_id });
        const p = pr[0];
        const cost = averageCost(p.stock, p.cost, i.qty, i.cost);
        const price = i.new_price ?? p.price;
        const { rows: up } = await t.query(
          'UPDATE products SET stock = stock + $2, cost = $3, price = $4, updated_at = now() WHERE id = $1 RETURNING stock',
          [i.product_id, i.qty, cost, price],
        );
        await recordMovement(t, { productId: i.product_id, delta: i.qty, stockAfter: up[0].stock, reason: 'receipt', ref: id });
        await recordPrice(t, { productId: i.product_id, oldPrice: p.price, newPrice: price, reason: 'receipt' });
        total += i.qty * i.cost;
        changed.push(i.product_id);
      }
      const receivedAt = r.auto_key ? at : r.received_at;
      await t.query(
        `UPDATE receipts SET status = 'posted', posted_at = $2, received_at = $3, total_cost = $4 WHERE id = $1`,
        [id, at, receivedAt, total],
      );
      if (!r.auto_key && r.supplier) {
        const day = zonedParts(new Date(receivedAt), timeZone).date;
        await t.query(
          `UPDATE receipts SET status = 'cancelled', note = coalesce(note || ' ', '') || '(закрыто: товар принят приёмкой №' || $3 || ')'
            WHERE status = 'draft' AND auto_key = $1 AND id <> $2`,
          [`auto|${r.supplier}|${day}`, id, r.seq],
        );
      }
      return changed;
    });
    return { receipt: await getReceipt(id), changedProducts: result };
  }

  async function cancelReceipt(id) {
    const { rows } = await db.query(
      "UPDATE receipts SET status = 'cancelled' WHERE id = $1 AND status = 'draft' RETURNING id",
      [id],
    );
    if (!rows.length) {
      const cur = await db.query('SELECT status FROM receipts WHERE id = $1', [id]);
      if (!cur.rows.length) throw new RepoError('unknown_receipt');
      throw new RepoError('receipt_not_draft', { status: cur.rows[0].status });
    }
    return getReceipt(id);
  }

  async function listSuppliers() {
    const { rows } = await db.query(
      `SELECT supplier, max(received_at) AS last FROM receipts
        WHERE supplier <> '' AND status = 'posted' GROUP BY supplier ORDER BY last DESC LIMIT 50`,
    );
    return rows.map((r) => r.supplier);
  }

  // ---------- журналы ----------

  async function listMovements({ productId = null, limit = 200 } = {}) {
    const { rows } = await db.query(
      `SELECT m.*, p.name_ru FROM stock_movements m LEFT JOIN products p ON p.id = m.product_id
        WHERE ($1::text IS NULL OR m.product_id = $1) ORDER BY m.id DESC LIMIT $2`,
      [productId, limit],
    );
    return rows.map((r) => ({
      t: new Date(r.t).toISOString(),
      productId: r.product_id,
      name: r.name_ru ?? r.product_id,
      delta: r.delta,
      stockAfter: r.stock_after,
      reason: r.reason,
      ref: r.ref,
    }));
  }

  async function priceHistory(productId, limit = 50) {
    const { rows } = await db.query(
      'SELECT * FROM price_history WHERE product_id = $1 ORDER BY id DESC LIMIT $2',
      [productId, limit],
    );
    return rows.map((r) => ({ t: new Date(r.t).toISOString(), oldPrice: r.old_price, newPrice: r.new_price, reason: r.reason }));
  }

  // ---------- цены ----------

  /** Цены по наценке: для каждого товара с известной закупочной ценой. */
  async function markupSuggestions(markupPercent) {
    const { rows } = await db.query('SELECT id, name_ru, price, cost FROM products WHERE cost IS NOT NULL ORDER BY pos');
    return rows.map((r) => ({
      productId: r.id,
      name: r.name_ru,
      cost: r.cost,
      price: r.price,
      suggested: priceWithMarkup(r.cost, markupPercent),
    }));
  }

  // ---------- дозаказ ----------

  /**
   * Что пора заказать: продажи за 28 дней дают средний расход в день; товар попадает в список,
   * если его хватит меньше чем на lowCoverDays или остаток не выше минимального.
   * Количество: запас на targetCoverDays минус текущий остаток.
   */
  async function reorderSuggestions(settings) {
    const to = now();
    const from = new Date(to.getTime() - 28 * 86400000);
    const { rows } = await db.query(
      `SELECT p.id, p.name_ru, p.stock, p.min_stock, p.cost, p.price, p.category,
              coalesce(s.sold, 0)::int AS sold,
              (SELECT r.supplier FROM receipt_items ri JOIN receipts r ON r.id = ri.receipt_id
                WHERE ri.product_id = p.id AND r.status = 'posted' AND r.supplier <> ''
                ORDER BY r.received_at DESC LIMIT 1) AS supplier,
              (SELECT ri.cost FROM receipt_items ri JOIN receipts r ON r.id = ri.receipt_id
                WHERE ri.product_id = p.id AND r.status = 'posted'
                ORDER BY r.received_at DESC LIMIT 1) AS last_cost
         FROM products p
         LEFT JOIN (
           SELECT oi.product_id, sum(oi.qty) AS sold FROM order_items oi JOIN orders o ON o.id = oi.order_id
            WHERE o.status <> 'cancelled' AND o.kind = 'shop' AND o.created_at >= $1 AND o.created_at < $2 GROUP BY oi.product_id
         ) s ON s.product_id = p.id
        WHERE p.active`,
      [from, to],
    );
    // Товары, которые и так привезут по расписанию, отдельно не дозаказываем (иначе будет двойной заказ).
    const { rows: pats } = await db.query(
      "SELECT product_id, supplier, weekday, hour_from, hour_to FROM receipt_patterns WHERE status = 'active' ORDER BY weekday",
    );
    const scheduled = new Map();
    for (const p of pats) {
      if (!scheduled.has(p.product_id)) scheduled.set(p.product_id, `${WEEKDAY_PLURAL[p.weekday]}, ${p.hour_from}–${p.hour_to} ч (${p.supplier || 'без поставщика'})`);
    }
    const out = [];
    for (const r of rows) {
      const perDay = r.sold / 28;
      const cover = perDay > 0 ? r.stock / perDay : null;
      const low = r.stock <= r.min_stock && (r.min_stock > 0 || perDay > 0);
      const running = cover !== null && cover < settings.lowCoverDays;
      if (!low && !running) continue;
      const qty = Math.max(Math.ceil(perDay * settings.targetCoverDays) - r.stock, r.min_stock - r.stock, 1);
      out.push({
        productId: r.id,
        name: r.name_ru,
        stock: r.stock,
        minStock: r.min_stock,
        perDay: Math.round(perDay * 10) / 10,
        coverDays: cover === null ? null : Math.round(cover * 10) / 10,
        qty,
        cost: r.last_cost ?? r.cost ?? 0,
        supplier: r.supplier ?? '',
        scheduled: scheduled.get(r.id) ?? null,
      });
    }
    return out.sort((a, b) => (a.coverDays ?? 0) - (b.coverDays ?? 0));
  }

  /** Черновики приёмок из предложений дозаказа, по одному на поставщика в день. */
  async function createReorderReceipts(settings) {
    const list = (await reorderSuggestions(settings)).filter((s) => !s.scheduled);
    const bySupplier = new Map();
    for (const s of list) {
      if (!bySupplier.has(s.supplier)) bySupplier.set(s.supplier, []);
      bySupplier.get(s.supplier).push(s);
    }
    const day = zonedParts(now(), timeZone).date;
    const receipts = [];
    for (const [supplier, items] of bySupplier) {
      const { receipt } = await createReceipt({
        supplier,
        note: 'Дозаказ: товар заканчивается (составлено автоматически)',
        autoKey: `reorder|${supplier}|${day}`,
        items: items.map((i) => ({ productId: i.productId, qty: i.qty, cost: i.cost })),
      });
      receipts.push(receipt);
    }
    return receipts;
  }

  return {
    getSettings,
    updateSettings,
    listReceipts,
    getReceipt,
    createReceipt,
    updateReceipt,
    postReceipt,
    cancelReceipt,
    listSuppliers,
    listMovements,
    priceHistory,
    markupSuggestions,
    reorderSuggestions,
    createReorderReceipts,
  };
}
