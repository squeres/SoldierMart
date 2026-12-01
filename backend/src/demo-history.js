import { zonedParts, zonedTime, addDays, weekdayOf } from './tz.js';

/**
 * Демо-история для разработки (npm run dev): полтора месяца продаж и поставок, чтобы панель
 * дежурного сразу показывала графики, «хиты» и «не идёт», а автоприёмка — расписание
 * «хлеб по средам в 7–9 ч». Создаётся только в пустой базе (без заказов и приёмок).
 * Всё проводится обычными путями (заказы, приёмки), а потом сдвигается во времени.
 */

// Детерминированный генератор: при каждом запуске одинаковая история.
function rng(seed) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

// Сколько в среднем берут за день (в штуках). Термобельё и конверты почти не идут.
const DEMAND = {
  f8: 7, f5: 5, f3: 2.2, f4: 2, f1: 2.5, f2: 1.2, f6: 1.6, f7: 0.6,
  h1: 1.3, h2: 0.9, h3: 0.6, h4: 0.5, h5: 0.4, h6: 0.1,
  c1: 0.5, c2: 0.04, c3: 0.15, s1: 0.5, s2: 0.4, s3: 0, s4: 0.3,
  demo_bread: 6, demo_baton: 3,
};

/** Демо-партнёр для разработки: «сам» принимает, готовит и привозит заказ (integration: mock). */
export const DEMO_PARTNER = {
  id: 'demo_burger',
  name: 'Бургерная «Демо»',
  description: 'Бургеры, картофель, напитки. Привозят к дежурному.',
  integration: 'mock',
  commissionPercent: 7,
  etaMinutes: 3,
  minOrder: 1000,
  deliveryNote: 'Доставка к дежурному по магазину, выдача по коду.',
};
const DEMO_MENU = [
  { id: 'demo_burger_classic', nameRu: 'Бургер классический', nameKk: 'Классикалық бургер', price: 1900, icon: 'lunch_dining' },
  { id: 'demo_burger_cheese', nameRu: 'Чизбургер двойной', nameKk: 'Қос чизбургер', price: 2400, icon: 'lunch_dining' },
  { id: 'demo_burger_fries', nameRu: 'Картофель фри', nameKk: 'Фри картобы', price: 900, icon: 'fastfood' },
  { id: 'demo_burger_nuggets', nameRu: 'Наггетсы, 9 шт.', nameKk: 'Наггетс, 9 дана', price: 1500, icon: 'fastfood' },
  { id: 'demo_burger_cola', nameRu: 'Кола 0,5 л', nameKk: 'Кола 0,5 л', price: 600, icon: 'local_drink' },
  { id: 'demo_burger_combo', nameRu: 'Комбо: бургер, фри, кола', nameKk: 'Комбо: бургер, фри, кола', price: 3000, icon: 'restaurant',
    description: 'Выгоднее на 400 ₸' },
];

/** Создаёт демо-партнёра, если партнёров ещё нет. Возвращает true, если создал. */
export async function seedDemoPartner({ db, partners }) {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM partners');
  if (rows[0].n) return false;
  await partners.savePartner(DEMO_PARTNER);
  for (const item of DEMO_MENU) await partners.saveItem(DEMO_PARTNER.id, item);
  return true;
}

export async function seedDemoHistory({ db, repo, warehouse, auto, partners = null, timeZone, now = () => new Date() }) {
  const { rows } = await db.query('SELECT (SELECT count(*) FROM orders)::int AS o, (SELECT count(*) FROM receipts)::int AS r');
  if (rows[0].o + rows[0].r > 0) return false;

  const users = (await db.query('SELECT iin, balance FROM users ORDER BY iin')).rows;
  if (!users.length) return false;
  for (const u of users) await repo.adjustBalance(u.iin, 1_000_000, 'демо-история');

  for (const p of [
    { id: 'demo_bread', nameRu: 'Хлеб белый', nameKk: 'Ақ нан', price: 250, cost: 180 },
    { id: 'demo_baton', nameRu: 'Батон нарезной', nameKk: 'Турама батон', price: 230, cost: 160 },
  ]) {
    if (!(await db.query('SELECT 1 FROM products WHERE id = $1', [p.id])).rows.length) {
      await repo.createProduct({ ...p, category: 'food', icon: 'bakery_dining', stock: 0 });
    }
  }

  const rand = rng(20261122);
  const today = zonedParts(now(), timeZone).date;
  const shift = async (table, id, at) => {
    if (table === 'orders') {
      await db.query('UPDATE orders SET created_at = $2 WHERE id = $1', [id, at]);
    } else {
      await db.query('UPDATE receipts SET received_at = $2, posted_at = $2, created_at = $2 WHERE id = $1', [id, at]);
    }
    await db.query('UPDATE stock_movements SET t = $2 WHERE ref = $1', [id, at]);
  };

  for (let back = 45; back >= 0; back--) {
    const day = addDays(today, -back);
    const wd = weekdayOf(day);

    // Хлебозавод: по средам утром, последние 5 недель (с 4-й программа предложит приёмку сама).
    if (wd === 3 && back <= 35 && back > 0) {
      const at = zonedTime(day, 7, 10 + Math.floor(rand() * 80), timeZone);
      const { receipt } = await warehouse.createReceipt({
        supplier: 'Хлебозавод №1',
        receivedAt: at,
        items: [
          { productId: 'demo_bread', qty: 38 + Math.floor(rand() * 6), cost: 180 },
          { productId: 'demo_baton', qty: 18 + Math.floor(rand() * 4), cost: 160 },
        ],
      });
      await warehouse.postReceipt(receipt.id);
      await shift('receipts', receipt.id, at);
    }
    // Мега-Опт: по понедельникам около 10 ч привозит воду и лапшу.
    if (wd === 1 && back <= 30 && back > 0) {
      const at = zonedTime(day, 10, 20 + Math.floor(rand() * 30), timeZone);
      const { receipt } = await warehouse.createReceipt({
        supplier: 'Мега-Опт',
        receivedAt: at,
        items: [
          { productId: 'f8', qty: 48, cost: 150 },
          { productId: 'f5', qty: 36, cost: 190 },
        ],
      });
      await warehouse.postReceipt(receipt.id);
      await shift('receipts', receipt.id, at);
    }

    // Продажи этого дня: днём больше, рост спроса на лапшу в последние две недели.
    const orders = back === 0 ? 3 : 4 + Math.floor(rand() * 6);
    for (let k = 0; k < orders; k++) {
      const hour = back === 0 ? Math.min(zonedParts(now(), timeZone).hour, 8 + k) : 8 + Math.floor(rand() * 13);
      const at = zonedTime(day, hour, Math.floor(rand() * 60), timeZone);
      if (at > now()) continue;
      const items = new Map();
      for (const [id, perDay] of Object.entries(DEMAND)) {
        const boost = id === 'f5' && back < 14 ? 2.2 : 1;
        const expected = (perDay * boost) / orders;
        if (rand() < expected) items.set(id, 1 + (rand() < expected / 3 ? 1 : 0));
      }
      if (!items.size) continue;
      // Чего нет на складе, в заказ не берём (как в жизни: товар закончился).
      const stock = new Map((await db.query('SELECT id, stock FROM products WHERE id = ANY($1::text[])', [[...items.keys()]])).rows.map((r) => [r.id, r.stock]));
      for (const [id, q] of items) if ((stock.get(id) ?? 0) < q) items.delete(id);
      if (!items.size) continue;
      const user = users[Math.floor(rand() * users.length)];
      const { order } = await repo.placeOrder(user.iin, null, items);
      await shift('orders', order.id, at);
      if (back > 0 || k < orders - 2) {
        await db.query("UPDATE orders SET status = 'picked_up', picked_up_at = $2 WHERE id = $1", [order.id, new Date(at.getTime() + 3600000)]);
      }
    }
  }

  // Сторонние заказы у демо-партнёра: примерно через день, вечером.
  const hasPartner = partners && (await db.query('SELECT 1 FROM partners WHERE id = $1', [DEMO_PARTNER.id])).rows.length;
  if (hasPartner) {
    for (let back = 30; back >= 1; back--) {
      if (rand() < 0.45) continue;
      const day = addDays(today, -back);
      const at = zonedTime(day, 18 + Math.floor(rand() * 3), Math.floor(rand() * 60), timeZone);
      const items = new Map([[DEMO_MENU[Math.floor(rand() * DEMO_MENU.length)].id, 1 + (rand() < 0.3 ? 1 : 0)]]);
      if (rand() < 0.5) items.set('demo_burger_cola', 1);
      const sum = () => [...items].reduce((a, [id, q]) => a + DEMO_MENU.find((m) => m.id === id).price * q, 0);
      // До минимальной суммы добираем колой (меньше минимума партнёр заказ не примет).
      while (sum() < DEMO_PARTNER.minOrder) items.set('demo_burger_cola', (items.get('demo_burger_cola') ?? 0) + 1);
      const user = users[Math.floor(rand() * users.length)];
      const { orderId } = await partners.placeOrder(user.iin, null, DEMO_PARTNER.id, items);
      const cancelled = rand() < 0.08;
      await db.query(
        `UPDATE orders SET created_at = $2, partner_status = 'arrived', partner_updated_at = $3, partner_eta = $3,
                status = $4, picked_up_at = CASE WHEN $4 = 'picked_up' THEN $5::timestamptz END,
                cancelled_at = CASE WHEN $4 = 'cancelled' THEN $5::timestamptz END
          WHERE id = $1`,
        [orderId, at, new Date(at.getTime() + 35 * 60000), cancelled ? 'cancelled' : 'picked_up', new Date(at.getTime() + 45 * 60000)],
      );
      await db.query('UPDATE ledger SET t = $2 WHERE order_id = $1', [orderId, at]);
    }
  }

  // Балансы возвращаем как были (с записью в журнале денег).
  for (const u of users) {
    const cur = (await db.query('SELECT balance FROM users WHERE iin = $1', [u.iin])).rows[0].balance;
    if (cur !== u.balance) await repo.adjustBalance(u.iin, u.balance - cur, 'демо-история');
  }
  await auto.tick();
  return true;
}
