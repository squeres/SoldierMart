import { zonedParts, zonedTime, addDays, startOfLocalDay } from './tz.js';

/**
 * Аналитика продаж: выручка, прибыль, средний чек, что продаётся хорошо и что не идёт.
 * Отменённые заказы не считаются. Прибыль считается по себестоимости на момент продажи;
 * если она неизвестна, это видно в доле «прибыль известна».
 */

export const PERIODS = {
  today: { days: 1, label: 'сегодня' },
  yesterday: { days: 1, label: 'вчера', shift: 1 },
  '7d': { days: 7, label: 'за 7 дней' },
  '30d': { days: 30, label: 'за 30 дней' },
  '90d': { days: 90, label: 'за 90 дней' },
  '365d': { days: 365, label: 'за год' },
};

const pct = (cur, prev) => (prev > 0 ? Math.round(((cur - prev) / prev) * 1000) / 10 : null);
const round1 = (x) => Math.round(x * 10) / 10;

export function createAnalytics(db, { now = () => new Date(), timeZone = 'Asia/Almaty' } = {}) {
  /** Границы периода по местным суткам и такого же предыдущего периода для сравнения. */
  function range(period = '30d') {
    const p = PERIODS[period] ?? PERIODS['30d'];
    const at = now();
    const today = zonedParts(at, timeZone).date;
    const firstDay = addDays(today, -(p.days - 1) - (p.shift ?? 0));
    const from = zonedTime(firstDay, 0, 0, timeZone);
    const to = p.shift ? zonedTime(addDays(today, -(p.shift - 1)), 0, 0, timeZone) : at;
    const prevFrom = zonedTime(addDays(firstDay, -p.days), 0, 0, timeZone);
    const prevTo = new Date(prevFrom.getTime() + (to.getTime() - from.getTime()));
    return { period: PERIODS[period] ? period : '30d', label: p.label, days: p.days, from, to, prevFrom, prevTo, firstDay };
  }

  async function totals(from, to) {
    const { rows } = await db.query(
      `SELECT count(DISTINCT o.id)::int AS orders,
              count(DISTINCT o.iin)::int AS buyers,
              coalesce(sum(oi.qty * oi.price), 0)::int AS revenue,
              coalesce(sum(oi.qty), 0)::int AS units,
              coalesce(sum(oi.qty * oi.price) FILTER (WHERE oi.cost IS NOT NULL), 0)::int AS revenue_known,
              coalesce(sum(oi.qty * oi.cost) FILTER (WHERE oi.cost IS NOT NULL), 0)::int AS cost_known
         FROM orders o JOIN order_items oi ON oi.order_id = o.id
        WHERE o.status <> 'cancelled' AND o.kind = 'shop' AND o.created_at >= $1 AND o.created_at < $2`,
      [from, to],
    );
    const r = rows[0];
    const profit = r.revenue_known - r.cost_known;
    return {
      orders: r.orders,
      buyers: r.buyers,
      revenue: r.revenue,
      units: r.units,
      avgCheck: r.orders ? Math.round(r.revenue / r.orders) : 0,
      profit,
      margin: r.revenue_known ? round1((profit / r.revenue_known) * 100) : null,
      profitKnownShare: r.revenue ? round1((r.revenue_known / r.revenue) * 100) : null,
    };
  }

  async function summary(rg) {
    const cur = await totals(rg.from, rg.to);
    const prev = await totals(rg.prevFrom, rg.prevTo);
    return {
      ...cur,
      prev,
      change: {
        revenue: pct(cur.revenue, prev.revenue),
        orders: pct(cur.orders, prev.orders),
        avgCheck: pct(cur.avgCheck, prev.avgCheck),
        profit: pct(cur.profit, prev.profit),
      },
    };
  }

  /** Выручка и заказы по дням (дни без продаж тоже есть, с нулями). */
  async function daily(rg) {
    const { rows } = await db.query(
      `SELECT to_char(o.created_at AT TIME ZONE $3, 'YYYY-MM-DD') AS d,
              count(*)::int AS orders, sum(o.total)::int AS revenue
         FROM orders o WHERE o.status <> 'cancelled' AND o.kind = 'shop' AND o.created_at >= $1 AND o.created_at < $2
        GROUP BY d`,
      [rg.from, rg.to, timeZone],
    );
    const byDay = new Map(rows.map((r) => [r.d, r]));
    const out = [];
    const last = zonedParts(new Date(rg.to.getTime() - 1), timeZone).date;
    for (let d = rg.firstDay; d <= last; d = addDays(d, 1)) {
      const r = byDay.get(d);
      out.push({ date: d, orders: r?.orders ?? 0, revenue: r?.revenue ?? 0 });
    }
    return out;
  }

  /** Заказы по дням недели и часам (для «когда покупают»). */
  async function heatmap(rg) {
    const { rows } = await db.query(
      `SELECT extract(isodow FROM o.created_at AT TIME ZONE $3)::int AS wd,
              extract(hour FROM o.created_at AT TIME ZONE $3)::int AS h, count(*)::int AS n
         FROM orders o WHERE o.status <> 'cancelled' AND o.kind = 'shop' AND o.created_at >= $1 AND o.created_at < $2
        GROUP BY wd, h`,
      [rg.from, rg.to, timeZone],
    );
    const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const r of rows) grid[r.wd - 1][r.h] = r.n;
    return grid;
  }

  async function soldBetween(from, to) {
    const { rows } = await db.query(
      `SELECT oi.product_id, sum(oi.qty)::int AS qty, sum(oi.qty * oi.price)::int AS revenue,
              sum(oi.qty * (oi.price - oi.cost)) FILTER (WHERE oi.cost IS NOT NULL)::int AS profit
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.status <> 'cancelled' AND o.kind = 'shop' AND o.created_at >= $1 AND o.created_at < $2
        GROUP BY oi.product_id`,
      [from, to],
    );
    return new Map(rows.map((r) => [r.product_id, r]));
  }

  /**
   * Каждый товар: продажи, выручка, прибыль, на сколько дней хватит остатка, ABC-группа,
   * изменение к прошлому периоду и метки («хит», «растёт», «падает», «не идёт», «заканчивается»...).
   */
  async function products(rg, settings) {
    const cur = await soldBetween(rg.from, rg.to);
    const prev = await soldBetween(rg.prevFrom, rg.prevTo);
    const { rows: all } = await db.query(
      `SELECT p.*, (SELECT max(o.created_at) FROM order_items oi JOIN orders o ON o.id = oi.order_id
                     WHERE oi.product_id = p.id AND o.status <> 'cancelled' AND o.kind = 'shop') AS last_sale
         FROM products p ORDER BY p.pos`,
    );
    const days = Math.max(1, (rg.to.getTime() - rg.from.getTime()) / 86400000);
    const at = now();
    const items = all.map((p) => {
      const c = cur.get(p.id);
      const pv = prev.get(p.id);
      const qty = c?.qty ?? 0;
      const prevQty = pv?.qty ?? 0;
      const perDay = qty / days;
      const margin = p.cost != null && p.price > 0 ? round1(((p.price - p.cost) / p.price) * 100) : null;
      const lastSale = p.last_sale ? new Date(p.last_sale) : null;
      const idleDays = lastSale ? Math.floor((at.getTime() - lastSale.getTime()) / 86400000) : null;
      return {
        productId: p.id,
        name: p.name_ru,
        category: p.category,
        active: p.active,
        price: p.price,
        cost: p.cost,
        stock: p.stock,
        minStock: p.min_stock,
        qty,
        prevQty,
        revenue: c?.revenue ?? 0,
        profit: c?.profit ?? null,
        margin,
        perDay: round1(perDay),
        coverDays: perDay > 0 ? round1(p.stock / perDay) : null,
        trend: pct(qty, prevQty),
        lastSale: lastSale?.toISOString() ?? null,
        idleDays,
        stockValue: p.cost != null ? p.cost * p.stock : null,
      };
    });

    // ABC: A — товары, дающие первые 80% выручки, B — следующие 15%, C — остальные.
    const total = items.reduce((a, i) => a + i.revenue, 0);
    let acc = 0;
    for (const i of [...items].sort((a, b) => b.revenue - a.revenue)) {
      if (!i.revenue) {
        i.abc = 'C';
        continue;
      }
      const before = acc;
      acc += i.revenue;
      i.abc = before / total < 0.8 ? 'A' : before / total < 0.95 ? 'B' : 'C';
    }

    for (const i of items) {
      const tags = [];
      if (!i.active) tags.push('hidden');
      if (i.abc === 'A' && i.qty > 0) tags.push('hit');
      // Рост считаем, только если было с чем сравнивать: иначе в новом магазине «растёт» всё.
      if (i.prevQty >= 2 && i.qty >= 5 && i.qty >= i.prevQty * 1.5) tags.push('growing');
      if (i.prevQty >= 3 && i.qty <= i.prevQty * 0.5) tags.push('falling');
      if (i.active && i.stock > 0 && i.qty === 0 && (i.idleDays === null || i.idleDays >= settings.deadStockDays)) tags.push('dead');
      if (i.active && i.stock === 0 && (i.qty > 0 || i.prevQty > 0)) tags.push('out');
      else if (i.coverDays !== null && i.coverDays < settings.lowCoverDays) tags.push('low');
      if (i.cost != null && i.price < i.cost) tags.push('loss');
      else if (i.margin !== null && i.margin < settings.lowMarginPercent) tags.push('low_margin');
      if (i.cost == null) tags.push('no_cost');
      i.tags = tags;
    }
    return items;
  }

  async function categories(rg) {
    const { rows } = await db.query(
      `SELECT coalesce(p.category, 'other') AS category, sum(oi.qty)::int AS qty, sum(oi.qty * oi.price)::int AS revenue
         FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.status <> 'cancelled' AND o.kind = 'shop' AND o.created_at >= $1 AND o.created_at < $2
        GROUP BY 1 ORDER BY revenue DESC`,
      [rg.from, rg.to],
    );
    return rows;
  }

  /** Всё для экрана «Продажи» одним запросом. */
  async function overview(period, settings) {
    const rg = range(period);
    const items = await products(rg, settings);
    const sold = items.filter((i) => i.qty > 0);
    return {
      period: rg.period,
      label: rg.label,
      from: rg.from.toISOString(),
      to: rg.to.toISOString(),
      summary: await summary(rg),
      daily: await daily(rg),
      heatmap: await heatmap(rg),
      categories: await categories(rg),
      products: items,
      top: [...sold].sort((a, b) => b.revenue - a.revenue).slice(0, 10),
      topProfit: [...sold].filter((i) => i.profit !== null).sort((a, b) => b.profit - a.profit).slice(0, 10),
      worst: items
        .filter((i) => i.active && i.stock > 0 && (i.tags.includes('dead') || i.tags.includes('falling') || i.qty === 0))
        // Сначала то, что не продаётся совсем, и среди него — где заморожено больше денег.
        .sort((a, b) => a.qty - b.qty || (b.stockValue ?? 0) - (a.stockValue ?? 0) || (b.idleDays ?? 9999) - (a.idleDays ?? 9999))
        .slice(0, 10),
      deadStockValue: items.filter((i) => i.tags.includes('dead')).reduce((a, i) => a + (i.stockValue ?? 0), 0),
    };
  }

  /** Сравнение недель для подсказок: эта (7 дней) и предыдущая. */
  async function weekCompare() {
    const rg = range('7d');
    return summary(rg);
  }

  /** Сегодня (с полуночи по местному времени). */
  async function todayTotals() {
    return totals(startOfLocalDay(now(), timeZone), now());
  }

  return { range, summary, daily, heatmap, products, categories, overview, weekCompare, todayTotals };
}
