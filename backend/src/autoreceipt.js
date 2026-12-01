import { zonedParts, zonedTime, addDays, weekdayOf, WEEKDAY_PLURAL } from './tz.js';

/**
 * Автоприёмка по расписанию.
 *
 * 1. Учимся на проведённых приёмках: если поставщик привозит товар в один и тот же день недели
 *    (например, хлеб по средам в 7–9 утра) не реже заданного числа раз за последние недели,
 *    это «расписание поставки».
 * 2. В этот день недели заранее (за autoReceiptLeadHours до окна) создаём черновик приёмки
 *    с обычным количеством и закупочной ценой. Дежурному остаётся проверить и провести.
 * 3. Черновик, который так и не провели до конца дня, помечается просроченным.
 *
 * Всё по местному времени магазина. Повторный запуск ничего не дублирует.
 */

const median = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
};

const hours = (from, to) => `${from}–${to} ч`;

export function createAutoReceipts(db, warehouse, { now = () => new Date(), timeZone = 'Asia/Almaty' } = {}) {
  /**
   * Пересчёт расписаний по истории приёмок.
   * @returns {Promise<{active: number, activated: object[]}>} activated: расписания, ставшие активными сейчас.
   */
  async function refreshPatterns() {
    const settings = await warehouse.getSettings();
    const at = now();
    const today = zonedParts(at, timeZone).date;
    const from = new Date(at.getTime() - settings.autoReceiptWindowWeeks * 7 * 86400000);
    const { rows } = await db.query(
      `SELECT r.supplier, r.received_at, ri.product_id, ri.qty, ri.cost
         FROM receipts r JOIN receipt_items ri ON ri.receipt_id = r.id
        WHERE r.status = 'posted' AND r.received_at >= $1 AND ri.product_id IS NOT NULL
        ORDER BY r.received_at`,
      [from],
    );

    // ключ: поставщик|товар|день недели -> по местным датам
    const groups = new Map();
    for (const r of rows) {
      const p = zonedParts(new Date(r.received_at), timeZone);
      const key = `${r.supplier}\u0000${r.product_id}\u0000${p.weekday}`;
      if (!groups.has(key)) groups.set(key, { supplier: r.supplier, productId: r.product_id, weekday: p.weekday, days: new Map() });
      const g = groups.get(key);
      const day = g.days.get(p.date) ?? { qty: 0, cost: r.cost, hour: p.hour };
      day.qty += r.qty;
      day.cost = r.cost; // последняя цена этого дня
      day.hour = Math.min(day.hour, p.hour);
      g.days.set(p.date, day);
    }

    const candidates = [];
    const staleBefore = addDays(today, -15); // две недели без поставки: расписание прервалось
    for (const g of groups.values()) {
      const dates = [...g.days.keys()].sort();
      if (dates.length < settings.autoReceiptMinOccurrences) continue;
      const last = dates[dates.length - 1];
      if (last < staleBefore) continue;
      const days = dates.map((d) => g.days.get(d));
      const hs = days.map((d) => d.hour);
      candidates.push({
        ...g,
        hourFrom: Math.min(...hs),
        hourTo: Math.min(24, Math.max(...hs) + 1),
        qty: Math.max(1, median(days.map((d) => d.qty))),
        cost: days[days.length - 1].cost,
        occurrences: dates.length,
        lastSeen: last,
      });
    }

    const activated = [];
    await db.tx(async (t) => {
      const seen = [];
      for (const c of candidates) {
        const { rows: up } = await t.query(
          `INSERT INTO receipt_patterns
             (supplier, product_id, weekday, hour_from, hour_to, typical_qty, typical_cost, occurrences, last_seen, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active')
           ON CONFLICT (supplier, product_id, weekday) DO UPDATE SET
             hour_from = EXCLUDED.hour_from, hour_to = EXCLUDED.hour_to, typical_qty = EXCLUDED.typical_qty,
             typical_cost = EXCLUDED.typical_cost, occurrences = EXCLUDED.occurrences, last_seen = EXCLUDED.last_seen,
             status = CASE WHEN receipt_patterns.status = 'dismissed' THEN 'dismissed' ELSE 'active' END,
             updated_at = now()
           RETURNING id, status, (xmax = 0) AS inserted`,
          [c.supplier, c.productId, c.weekday, c.hourFrom, c.hourTo, c.qty, c.cost, c.occurrences, c.lastSeen],
        );
        seen.push(up[0].id);
        if (up[0].inserted && up[0].status === 'active') activated.push({ id: up[0].id, ...c });
      }
      // Расписания, которые больше не подтверждаются, выключаем (отклонённые не трогаем).
      await t.query(
        `UPDATE receipt_patterns SET status = 'inactive', updated_at = now()
          WHERE status = 'active' AND NOT (id = ANY($1::int[]))`,
        [seen],
      );
    });
    const { rows: cnt } = await db.query("SELECT count(*)::int AS n FROM receipt_patterns WHERE status = 'active'");
    return { active: cnt[0].n, activated };
  }

  async function listPatterns() {
    const { rows } = await db.query(
      `SELECT rp.*, rp.last_seen::text AS last_seen_s, p.name_ru, p.price
         FROM receipt_patterns rp JOIN products p ON p.id = rp.product_id
        ORDER BY CASE rp.status WHEN 'active' THEN 0 WHEN 'inactive' THEN 1 ELSE 2 END, rp.weekday, rp.hour_from, rp.supplier`,
    );
    return rows.map((r) => ({
      id: r.id,
      supplier: r.supplier,
      productId: r.product_id,
      name: r.name_ru,
      weekday: r.weekday,
      when: `${WEEKDAY_PLURAL[r.weekday]}, ${hours(r.hour_from, r.hour_to)}`,
      hourFrom: r.hour_from,
      hourTo: r.hour_to,
      qty: r.typical_qty,
      cost: r.typical_cost,
      occurrences: r.occurrences,
      lastSeen: r.last_seen_s,
      status: r.status,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  /** Включить обратно или «не предлагать» расписание. */
  async function setPatternStatus(id, status) {
    const { rows } = await db.query(
      'UPDATE receipt_patterns SET status = $2, updated_at = now() WHERE id = $1 RETURNING id',
      [id, status],
    );
    return rows.length > 0;
  }

  /** Активные расписания, сгруппированные по поставщику и дню недели. */
  async function activeGroups() {
    const { rows } = await db.query(
      `SELECT rp.*, p.name_ru FROM receipt_patterns rp JOIN products p ON p.id = rp.product_id
        WHERE rp.status = 'active' AND p.active ORDER BY rp.supplier, rp.weekday, rp.product_id`,
    );
    const groups = new Map();
    for (const r of rows) {
      const key = `${r.supplier}\u0000${r.weekday}`;
      if (!groups.has(key)) groups.set(key, { supplier: r.supplier, weekday: r.weekday, hourFrom: 24, hourTo: 0, items: [] });
      const g = groups.get(key);
      g.hourFrom = Math.min(g.hourFrom, r.hour_from);
      g.hourTo = Math.max(g.hourTo, r.hour_to);
      g.items.push({ productId: r.product_id, name: r.name_ru, qty: r.typical_qty, cost: r.typical_cost ?? 0, occurrences: r.occurrences });
    }
    return [...groups.values()];
  }

  /** Создаёт черновики на сегодня (и на завтра, если окно начинается рано, а «заранее» уже наступило). */
  async function generateDrafts() {
    const settings = await warehouse.getSettings();
    const at = now();
    const today = zonedParts(at, timeZone).date;
    const created = [];
    for (const g of await activeGroups()) {
      for (const day of [today, addDays(today, 1)]) {
        if (weekdayOf(day) !== g.weekday) continue;
        const start = zonedTime(day, g.hourFrom, 0, timeZone);
        const prepareAt = new Date(start.getTime() - settings.autoReceiptLeadHours * 3600000);
        const dayEnd = zonedTime(addDays(day, 1), 0, 0, timeZone);
        if (at < prepareAt || at >= dayEnd) continue;
        const { receipt, created: isNew } = await warehouse.createReceipt({
          supplier: g.supplier,
          note: `Автоприёмка: «${g.supplier || 'без поставщика'}» обычно привозит ${WEEKDAY_PLURAL[g.weekday]}, ${hours(g.hourFrom, g.hourTo)}. Проверьте количество и проведите.`,
          receivedAt: start,
          autoKey: `auto|${g.supplier}|${day}`,
          expectedDate: day,
          items: g.items.map((i) => ({ productId: i.productId, qty: i.qty, cost: i.cost })),
        });
        if (isNew) created.push(receipt);
      }
    }
    return created;
  }

  /** Непроведённые автоприёмки прошлых дней больше не нужны. */
  async function expireDrafts() {
    const today = zonedParts(now(), timeZone).date;
    const { rows } = await db.query(
      `UPDATE receipts SET status = 'expired'
        WHERE status = 'draft' AND auto_key LIKE 'auto|%' AND expected_date < $1::date RETURNING id`,
      [today],
    );
    return rows.length;
  }

  /** Ближайшие ожидаемые поставки (по активным расписаниям) на days дней вперёд. */
  async function upcoming(days = 7) {
    const today = zonedParts(now(), timeZone).date;
    const groups = await activeGroups();
    const { rows: drafts } = await db.query(
      `SELECT id, auto_key, status FROM receipts WHERE auto_key LIKE 'auto|%' AND expected_date >= $1::date`,
      [today],
    );
    const byKey = new Map(drafts.map((d) => [d.auto_key, d]));
    const out = [];
    for (let i = 0; i < days; i++) {
      const day = addDays(today, i);
      for (const g of groups.filter((x) => x.weekday === weekdayOf(day))) {
        const d = byKey.get(`auto|${g.supplier}|${day}`);
        out.push({
          date: day,
          weekday: g.weekday,
          supplier: g.supplier,
          hourFrom: g.hourFrom,
          hourTo: g.hourTo,
          items: g.items,
          totalCost: g.items.reduce((a, it) => a + it.qty * it.cost, 0),
          receiptId: d?.id ?? null,
          receiptStatus: d?.status ?? null,
        });
      }
    }
    return out;
  }

  // Один проход автоматики за раз, даже если его попросили из нескольких запросов одновременно.
  let running = null;
  function tick() {
    running ??= (async () => {
      try {
        const patterns = await refreshPatterns();
        const expired = await expireDrafts();
        const created = await generateDrafts();
        return { ...patterns, expired, created };
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return { refreshPatterns, listPatterns, setPatternStatus, generateDrafts, expireDrafts, upcoming, tick };
}
