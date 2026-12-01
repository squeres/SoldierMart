import { norm, stem, sameStem } from './assistant/text.js';
import { WEEKDAY_PLURAL } from './tz.js';

/**
 * Помощник дежурного: отвечает на вопросы о продажах, складе и поставках по настоящим данным.
 * Работает по правилам. Если подключена локальная модель, непонятные вопросы уходят ей
 * вместе с короткой сводкой цифр (сама модель к базе доступа не имеет).
 *
 * Ответ: { reply, rows?: [{label, value, productId?}], actions?: [...], source }
 */

const money = (n) => `${String(Math.round(n ?? 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} ₸`;
const signed = (x) => (x === null || x === undefined ? 'нет данных для сравнения' : `${x > 0 ? '+' : ''}${x}% к прошлому периоду`);

const HELP =
  'Спросите, например:\n' +
  '• «выручка за неделю», «прибыль за месяц»\n' +
  '• «что хорошо продаётся», «что не идёт»\n' +
  '• «что заканчивается», «что заказать»\n' +
  '• «когда поставки», «как продаётся хлеб»\n' +
  '• «комиссия с доставки», «сторонние заказы»\n' +
  '• «что посоветуешь» — главные подсказки';

/** Период из фразы. */
export function periodOf(t) {
  if (/вчера/.test(t)) return 'yesterday';
  if (/сегодня|за день/.test(t)) return 'today';
  if (/недел|7 дн/.test(t)) return '7d';
  if (/квартал|3 месяц|90 дн/.test(t)) return '90d';
  if (/год/.test(t)) return '365d';
  return '30d';
}

const RE = {
  help: /^(привет|здравств|помощь|help|что (ты )?умеешь)/,
  advice: /(посовету|подскаж|рекоменд|что делать|советы|подсказк|на что обратить)/,
  revenue: /(выручк|оборот|продаж[аи]? за|сколько (продали|заработали)|касс|итог)/,
  profit: /(прибыл|марж|наценк|заработ)/,
  top: /(хорошо|лучше всего|топ|хит|популяр|больше всего|лидер|ходов)/,
  worst: /(плохо|не (идёт|идет|продаётся|продается|берут|покупают)|хуже|залеж|слаб|неход|мёртв|мертв)/,
  stock: /(заканчива|законч|мало|остат|дозаказ|заказать|закупить|докупить|пополн|склад)/,
  delivery: /(поставк|привоз|привез|приёмк|приемк|расписан|когда (привезут|будет))/,
  hours: /(когда покупают|в какое время|по часам|час пик|загруженн)/,
  partner: /(партн[её]р|сторонн|комисс|фастфуд|бургер|доставк|еда из|еду из)/,
};

export function createAdminAssistant({ analytics, warehouse, auto, insights, partners = null, llm = null }) {
  async function findProducts(t, items) {
    const words = t.split(' ').filter((w) => w.length >= 3).map(stem);
    if (!words.length) return [];
    return items.filter((i) => {
      const nameStems = norm(i.name).split(' ').filter((w) => w.length >= 3).map(stem);
      return nameStems.some((n) => words.some((w) => sameStem(n, w)));
    });
  }

  async function answer(message) {
    const t = norm(message);
    const settings = await warehouse.getSettings();
    const period = periodOf(t);
    const rg = analytics.range(period);

    if (RE.help.test(t)) return { reply: `Я помощник по магазину. ${HELP}`, source: 'rules' };

    if (RE.advice.test(t)) {
      const list = await insights.build();
      if (!list.length) return { reply: 'Сейчас всё в порядке: срочных дел нет.', source: 'rules' };
      return {
        reply: `Главное сейчас (${list.length}):`,
        rows: list.slice(0, 6).map((i) => ({ label: i.title, value: i.text })),
        actions: list.filter((i) => i.action).slice(0, 3).map((i) => i.action),
        source: 'rules',
      };
    }

    if (partners && RE.partner.test(t)) {
      const rep = await partners.report(rg.from, rg.to);
      const active = await partners.activeOrders();
      const tot = rep.totals;
      if (!tot.orders && !active.length) {
        return { reply: `Сторонних заказов ${rg.label} не было.`, actions: [{ type: 'partners', label: 'Открыть доставку' }], source: 'rules' };
      }
      return {
        reply:
          `Сторонние заказы ${rg.label}: ${tot.orders} на ${money(tot.gmv)}. Комиссия магазина ${money(tot.commission)}, ` +
          `партнёрам за выданные ${money(tot.payable)}. В работе сейчас: ${active.length}.`,
        rows: rep.partners.map((r) => ({
          label: r.name,
          value: `${r.orders} заказ(ов), ${money(r.gmv)}, комиссия ${money(r.commission)}, к оплате партнёру ${money(r.payableDelivered)}` +
            (r.payablePending ? ` (+${money(r.payablePending)} ещё не выдано)` : ''),
        })),
        actions: [{ type: 'partners', label: 'Открыть доставку' }],
        source: 'rules',
      };
    }

    if (RE.delivery.test(t)) {
      const up = await auto.upcoming(7);
      const patterns = (await auto.listPatterns()).filter((p) => p.status === 'active');
      if (!up.length) {
        return {
          reply: patterns.length
            ? 'В ближайшую неделю поставок по расписанию не ожидается.'
            : `Расписаний поставок пока нет. Когда поставщик привезёт товар в один и тот же день недели ${settings.autoReceiptMinOccurrences} раза, я начну готовить приёмку сам.`,
          source: 'rules',
        };
      }
      return {
        reply: 'Ближайшие поставки по расписанию:',
        rows: up.map((u) => ({
          label: `${u.date}, ${u.hourFrom}–${u.hourTo} ч — ${u.supplier || 'без поставщика'}`,
          value: `${u.items.map((i) => `${i.name} ×${i.qty}`).join(', ')}${u.receiptId ? ' (черновик готов)' : ''}`,
        })),
        actions: up.filter((u) => u.receiptId).slice(0, 1).map((u) => ({ type: 'openReceipt', id: u.receiptId, label: 'Открыть приёмку' })),
        source: 'rules',
      };
    }

    if (RE.stock.test(t)) {
      const list = await warehouse.reorderSuggestions(settings);
      if (!list.length) return { reply: `Ничего не заканчивается: всех товаров хватит больше чем на ${settings.lowCoverDays} дн.`, source: 'rules' };
      return {
        reply: `Пора заказать (${list.length}). Количество — запас на ${settings.targetCoverDays} дн.:`,
        rows: list.slice(0, 10).map((r) => ({
          label: r.name,
          value: `остаток ${r.stock}, расход ~${r.perDay}/день${r.coverDays !== null ? `, хватит на ${r.coverDays} дн.` : ''}` +
            (r.scheduled ? ` → привезут по расписанию: ${r.scheduled}` : ` → заказать ${r.qty}`),
          productId: r.productId,
        })),
        actions: [{ type: 'reorder', label: 'Составить дозаказ' }],
        source: 'rules',
      };
    }

    const ov = await analytics.overview(period, settings);

    if (RE.hours.test(t)) {
      const names = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
      const cells = [];
      ov.heatmap.forEach((row, d) => row.forEach((n, h) => n && cells.push({ d, h, n })));
      cells.sort((a, b) => b.n - a.n);
      if (!cells.length) return { reply: `Заказов ${rg.label} не было.`, source: 'rules' };
      return {
        reply: `Больше всего заказов ${rg.label}:`,
        rows: cells.slice(0, 5).map((c) => ({ label: `${names[c.d]}, ${c.h}:00–${c.h + 1}:00`, value: `${c.n} заказ(ов)` })),
        source: 'rules',
      };
    }

    // Вопрос про конкретный товар.
    if (!RE.top.test(t) && !RE.worst.test(t) && !RE.revenue.test(t)) {
      const found = await findProducts(t, ov.products);
      if (found.length) {
        return {
          reply: `${rg.label[0].toUpperCase()}${rg.label.slice(1)}:`,
          rows: found.slice(0, 5).map((i) => ({
            label: i.name,
            value:
              `продано ${i.qty} шт. на ${money(i.revenue)}` +
              (i.profit !== null ? `, прибыль ${money(i.profit)}` : '') +
              `; остаток ${i.stock}` +
              (i.coverDays !== null ? ` (хватит на ${i.coverDays} дн.)` : '') +
              (i.trend !== null ? `; ${signed(i.trend)}` : '') +
              (i.abc ? `; группа ${i.abc}` : ''),
            productId: i.productId,
          })),
          source: 'rules',
        };
      }
    }

    if (RE.worst.test(t)) {
      if (!ov.worst.length) return { reply: `Все товары в наличии продавались ${rg.label}.`, source: 'rules' };
      return {
        reply: `Плохо продаётся ${rg.label}${ov.deadStockValue ? ` (в залежавшемся товаре ${money(ov.deadStockValue)})` : ''}:`,
        rows: ov.worst.map((i) => ({
          label: i.name,
          value: `${i.qty ? `продано ${i.qty}` : 'не продавался'}${i.idleDays !== null ? `, последняя продажа ${i.idleDays} дн. назад` : ', продаж не было'}; остаток ${i.stock}`,
          productId: i.productId,
        })),
        source: 'rules',
      };
    }

    if (RE.top.test(t)) {
      if (!ov.top.length) return { reply: `Продаж ${rg.label} не было.`, source: 'rules' };
      return {
        reply: `Лучше всего продаётся ${rg.label}:`,
        rows: ov.top.map((i) => ({
          label: i.name,
          value: `${i.qty} шт., ${money(i.revenue)}${i.trend !== null ? `, ${signed(i.trend)}` : ''}`,
          productId: i.productId,
        })),
        source: 'rules',
      };
    }

    if (RE.profit.test(t)) {
      const s = ov.summary;
      const thin = ov.products.filter((i) => i.tags.includes('loss') || i.tags.includes('low_margin'));
      return {
        reply:
          `Прибыль ${rg.label}: ${money(s.profit)} (${signed(s.change.profit)})` +
          (s.margin !== null ? `, маржа ${s.margin}%` : '') +
          (s.profitKnownShare !== null && s.profitKnownShare < 100 ? `. Закупочная цена известна для ${s.profitKnownShare}% продаж.` : '.'),
        rows: [
          ...ov.topProfit.slice(0, 5).map((i) => ({ label: i.name, value: `прибыль ${money(i.profit)}`, productId: i.productId })),
          ...thin.slice(0, 3).map((i) => ({ label: `⚠ ${i.name}`, value: `маржа ${i.margin}%`, productId: i.productId })),
        ],
        source: 'rules',
      };
    }

    if (RE.revenue.test(t)) {
      const s = ov.summary;
      return {
        reply: `Выручка ${rg.label}: ${money(s.revenue)} (${signed(s.change.revenue)}).`,
        rows: [
          { label: 'Заказов', value: `${s.orders} (${signed(s.change.orders)})` },
          { label: 'Средний чек', value: money(s.avgCheck) },
          { label: 'Продано штук', value: String(s.units) },
          { label: 'Покупателей', value: String(s.buyers) },
          { label: 'Прибыль', value: `${money(s.profit)}${s.margin !== null ? `, маржа ${s.margin}%` : ''}` },
        ],
        source: 'rules',
      };
    }

    // Не поняли: локальная модель, если есть, со сводкой цифр.
    if (llm?.complete) {
      try {
        const s = ov.summary;
        const context = [
          `Период: ${rg.label}. Выручка ${money(s.revenue)}, заказов ${s.orders}, прибыль ${money(s.profit)}.`,
          `Лучшие: ${ov.top.slice(0, 5).map((i) => `${i.name} ${i.qty} шт.`).join('; ') || 'нет'}.`,
          `Не идут: ${ov.worst.slice(0, 5).map((i) => i.name).join('; ') || 'нет'}.`,
          `Расписания поставок: ${(await auto.listPatterns()).filter((p) => p.status === 'active').map((p) => `${p.name} ${WEEKDAY_PLURAL[p.weekday]}`).join('; ') || 'нет'}.`,
        ].join('\n');
        const text = await llm.complete({
          system:
            'Ты помощник управляющего магазином воинской части. Отвечай по-русски, коротко (до 4 предложений), ' +
            'только на основе данных ниже. Не выдумывай цифры. Если данных не хватает, так и скажи.\n\n' + context,
          message,
        });
        if (text) return { reply: text, source: 'llm' };
      } catch {
        /* модель недоступна: отвечаем подсказкой */
      }
    }
    return { reply: `Не понял вопрос. ${HELP}`, source: 'rules' };
  }

  return { answer };
}
