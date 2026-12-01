import { priceWithMarkup } from './stock.js';
import { WEEKDAY_PLURAL } from './tz.js';

/**
 * Подсказки дежурному: что требует внимания прямо сейчас и что с этим сделать.
 * Работают по правилам (без нейросети), каждая подсказка может нести готовое действие:
 *   reorder         — создать черновики дозаказа
 *   openReceipt     — открыть приёмку {id}
 *   setPrice        — поставить цену {productId, price}
 *   product         — открыть товар {productId}
 *   hide            — скрыть товар {productId}
 *   patterns        — открыть расписание поставок
 *   orders          — открыть заказы на выдачу
 *   partners        — открыть доставку из сторонних сервисов
 */

const LEVEL_ORDER = { critical: 0, warning: 1, info: 2, success: 3 };
const money = (n) => `${String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} ₸`;
const list = (xs, n = 3) => xs.slice(0, n).join(', ') + (xs.length > n ? ` и ещё ${xs.length - n}` : '');
/** Конец предложения без двойной точки, если название товара само кончается точкой («20 шт.»). */
const dot = (t) => (t.endsWith('.') ? t : t + '.');

export function createInsights({ db, analytics, warehouse, auto, partners = null, now = () => new Date() }) {
  async function build() {
    const settings = await warehouse.getSettings();
    const items = await analytics.products(analytics.range('30d'), settings);
    const week = await analytics.weekCompare();
    const out = [];
    const add = (x) => out.push(x);

    // Поставки по расписанию: черновик уже готов.
    const upcoming = await auto.upcoming(2);
    for (const u of upcoming.filter((x) => x.receiptId && x.receiptStatus === 'draft')) {
      add({
        id: `delivery:${u.receiptId}`,
        level: 'warning',
        title: `Ожидается поставка: ${u.supplier || 'без поставщика'}`,
        text: `${u.date}, ${u.hourFrom}–${u.hourTo} ч. Черновик приёмки готов: ${list(u.items.map((i) => `${i.name} ×${i.qty}`))}. Проверьте количество и проведите.`,
        action: { type: 'openReceipt', id: u.receiptId, label: 'Открыть приёмку' },
      });
    }

    // Продаём в убыток.
    for (const i of items.filter((x) => x.active && x.tags.includes('loss'))) {
      const price = priceWithMarkup(i.cost, settings.markupPercent);
      add({
        id: `loss:${i.productId}`,
        level: 'critical',
        title: `«${i.name}» продаётся ниже закупочной цены`,
        text: `Цена ${money(i.price)}, закупка ${money(i.cost)}. С наценкой ${settings.markupPercent}% цена была бы ${money(price)}.`,
        action: { type: 'setPrice', productId: i.productId, price, label: `Поставить ${money(price)}` },
      });
    }

    // Закончился, а его покупают.
    const out_ = items.filter((x) => x.tags.includes('out'));
    if (out_.length) {
      add({
        id: 'out',
        level: 'critical',
        title: `Нет в наличии ходовых товаров: ${out_.length}`,
        text: `${dot(list(out_.map((i) => i.name)))} Покупатели уходят без них.`,
        action: { type: 'reorder', label: 'Составить дозаказ' },
      });
    }

    // Скоро закончится.
    const low = items.filter((x) => x.active && x.tags.includes('low'));
    if (low.length) {
      add({
        id: 'low',
        level: 'warning',
        title: `Скоро закончится: ${low.length}`,
        text: low
          .sort((a, b) => a.coverDays - b.coverDays)
          .slice(0, 4)
          .map((i) => `${i.name}: хватит примерно на ${i.coverDays} дн.`)
          .join('; '),
        action: { type: 'reorder', label: 'Составить дозаказ' },
      });
    }

    // Не идёт: лежит и не продаётся.
    const dead = items.filter((x) => x.tags.includes('dead'));
    if (dead.length) {
      const frozen = dead.reduce((a, i) => a + (i.stockValue ?? 0), 0);
      add({
        id: 'dead',
        level: 'info',
        title: `Не продаётся ${settings.deadStockDays}+ дней: ${dead.length}`,
        text: `${dot(list(dead.map((i) => i.name)))}${frozen ? ` В них заморожено ${money(frozen)}.` : ''} Можно снизить цену, переставить выше в каталоге или скрыть.`,
        action: dead.length === 1 ? { type: 'product', productId: dead[0].productId, label: 'Открыть товар' } : { type: 'sales', label: 'Открыть продажи' },
      });
    }

    // Низкая маржа.
    const thin = items.filter((x) => x.active && x.tags.includes('low_margin'));
    for (const i of thin.slice(0, 3)) {
      const price = priceWithMarkup(i.cost, settings.markupPercent);
      add({
        id: `margin:${i.productId}`,
        level: 'warning',
        title: `Низкая маржа: «${i.name}» ${i.margin}%`,
        text: `Цена ${money(i.price)}, закупка ${money(i.cost)}. С наценкой ${settings.markupPercent}%: ${money(price)}.`,
        action: { type: 'setPrice', productId: i.productId, price, label: `Поставить ${money(price)}` },
      });
    }

    // Динамика недели.
    const ch = week.change.revenue;
    if (ch !== null && Math.abs(ch) >= 20) {
      add({
        id: 'week',
        level: ch > 0 ? 'success' : 'warning',
        title: ch > 0 ? `Выручка за неделю выросла на ${ch}%` : `Выручка за неделю упала на ${Math.abs(ch)}%`,
        text: `${money(week.revenue)} против ${money(week.prev.revenue)} неделей раньше; заказов ${week.orders} против ${week.prev.orders}.`,
        action: { type: 'sales', label: 'Открыть продажи' },
      });
    }

    // Растущий спрос.
    const growing = items.filter((x) => x.active && x.tags.includes('growing')).sort((a, b) => b.qty - a.qty);
    if (growing.length) {
      add({
        id: 'growing',
        level: 'success',
        title: `Спрос растёт: ${growing.length}`,
        text: `${list(growing.map((i) => `${i.name} (${i.prevQty} → ${i.qty} шт.)`))}. Проверьте, хватит ли запаса.`,
        action: { type: 'sales', label: 'Открыть продажи' },
      });
    }

    // Новые расписания поставок за последнюю неделю.
    const patterns = await auto.listPatterns();
    const fresh = patterns.filter(
      (p) => p.status === 'active' && now().getTime() - new Date(p.createdAt).getTime() < 7 * 86400000,
    );
    if (fresh.length) {
      add({
        id: 'patterns',
        level: 'info',
        title: 'Найдено расписание поставок',
        text: `${list(fresh.map((p) => `${p.name} от «${p.supplier || 'без поставщика'}» ${WEEKDAY_PLURAL[p.weekday]} ${p.hourFrom}–${p.hourTo} ч (${p.occurrences} раз)`), 2)}. Теперь приёмку подготовлю сам.`,
        action: { type: 'patterns', label: 'Посмотреть расписание' },
      });
    }

    // Заказы долго не забирают.
    const { rows } = await db.query(
      "SELECT count(*)::int AS n FROM orders WHERE status = 'ready' AND kind = 'shop' AND created_at < $1",
      [new Date(now().getTime() - 24 * 3600000)],
    );
    if (rows[0].n) {
      add({
        id: 'stale-orders',
        level: 'warning',
        title: `Не забрали больше суток: ${rows[0].n} заказ(ов)`,
        text: 'Напомните получателям или отмените: деньги и товар вернутся.',
        action: { type: 'orders', label: 'Открыть заказы' },
      });
    }

    // Сторонние заказы (доставка от партнёров).
    if (partners) {
      const active = await partners.activeOrders();
      const failed = active.filter((o) => o.partnerStatus === 'failed');
      if (failed.length) {
        add({
          id: 'partner-failed',
          level: 'critical',
          title: `Не ушли партнёру сторонние заказы: ${failed.length}`,
          text: `${dot(list(failed.map((o) => `${o.partnerName}, код ${o.code}${o.error ? ` (${o.error})` : ''}`), 2))} Отправьте повторно или оформите у партнёра вручную.`,
          action: { type: 'partners', label: 'Открыть доставку' },
        });
      }
      const manual = active.filter((o) => o.integration === 'manual' && o.partnerStatus === 'new');
      if (manual.length) {
        add({
          id: 'partner-manual',
          level: 'warning',
          title: `Ждут оформления у партнёра: ${manual.length}`,
          text: `${dot(list(manual.map((o) => `${o.partnerName}, код ${o.code}`), 3))} Партнёр подключён без API: закажите у него и отметьте «Принят».`,
          action: { type: 'partners', label: 'Открыть доставку' },
        });
      }
      const waiting = active.filter(
        (o) => o.partnerStatus === 'arrived' && o.updatedAt && now().getTime() - Date.parse(o.updatedAt) > 30 * 60000,
      );
      if (waiting.length) {
        add({
          id: 'partner-waiting',
          level: 'warning',
          title: `Привезённую еду не забрали больше 30 минут: ${waiting.length}`,
          text: `${dot(list(waiting.map((o) => `${o.userName || 'без имени'}, код ${o.code}`), 3))} Напомните получателям: еда остывает.`,
          action: { type: 'partners', label: 'Открыть доставку' },
        });
      }
    }

    // Нет закупочной цены: прибыль не считается.
    const noCost = items.filter((x) => x.active && x.tags.includes('no_cost'));
    if (noCost.length) {
      add({
        id: 'no-cost',
        level: 'info',
        title: `Нет закупочной цены у ${noCost.length} товаров`,
        text: `${dot(list(noCost.map((i) => i.name)))} Она появится после первой приёмки или её можно указать в товаре: без неё не считается прибыль.`,
        action: { type: 'products', label: 'Открыть товары' },
      });
    }

    return out.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  }

  return { build };
}
