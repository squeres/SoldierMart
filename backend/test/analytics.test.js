import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { periodOf } from '../src/admin-assistant.js';

const USER = '030515501234';
const OTHER = '980107304562';
const ADMIN = 'test-admin-key';
const DAY = 86400000;
const cleanups = [];
after(async () => {
  for (const fn of cleanups) await fn();
});

async function start(opts = {}) {
  const clock = { t: new Date() };
  const app = await createApp({
    adminKey: ADMIN,
    rateLimitPerMin: 100000,
    automationIntervalMs: 0,
    timeZone: 'Asia/Almaty',
    now: () => clock.t,
    ...opts,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  cleanups.push(() => app.close());
  return { app, base, clock };
}

async function call(base, method, url, body) {
  const headers = { 'x-admin-key': ADMIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

/** Заказ «как будто» daysAgo дней назад: проводится обычным путём, затем сдвигается во времени. */
async function orderAt(app, iin, items, daysAgo) {
  const r = await app.repo.placeOrder(iin, null, new Map(items));
  await app.db.query('UPDATE orders SET created_at = $2 WHERE id = $1', [r.order.id, new Date(Date.now() - daysAgo * DAY)]);
  return r.order;
}

/** История: вода и чай продаются хорошо, термобельё — нет, лапша резко пошла в рост. */
async function history(app, clock) {
  await app.db.query('UPDATE users SET balance = 10000000');
  for (let d = 1; d <= 25; d++) await orderAt(app, d % 2 ? USER : OTHER, [['f8', 3], ['f3', 1]], d);
  await orderAt(app, USER, [['f5', 3]], 40); // лапша в прошлом периоде: 3
  for (let d = 1; d <= 6; d++) await orderAt(app, USER, [['f5', 2]], d); // в этом: 12
  await orderAt(app, OTHER, [['h1', 4]], 45); // мыло продавалось давно
  clock.t = new Date(Date.now() + 1000);
}

test('сводка: выручка, заказы, средний чек, прибыль по себестоимости на момент продажи', async () => {
  const { app, base, clock } = await start();
  await history(app, clock);
  const a = (await call(base, 'GET', '/admin/analytics?period=30d')).json;
  const water = 3 * 220 * 25;
  const tea = 1 * 1100 * 25;
  const noodles = 2 * 280 * 6;
  assert.equal(a.summary.revenue, water + tea + noodles);
  assert.equal(a.summary.orders, 25 + 6);
  assert.equal(a.summary.avgCheck, Math.round((water + tea + noodles) / 31));
  assert.equal(a.summary.buyers, 2);
  const costs = (await app.db.query("SELECT id, cost FROM products WHERE id IN ('f8','f3','f5')")).rows;
  const c = Object.fromEntries(costs.map((r) => [r.id, r.cost]));
  const profit = 75 * (220 - c.f8) + 25 * (1100 - c.f3) + 12 * (280 - c.f5);
  assert.equal(a.summary.profit, profit);
  assert.equal(a.summary.profitKnownShare, 100);
  assert.equal(a.daily.length, 30, 'каждый день периода, в том числе без продаж');
  assert.equal(a.daily.reduce((s, d) => s + d.revenue, 0), a.summary.revenue);
  assert.equal(a.heatmap.length, 7);
  assert.equal(a.heatmap.flat().reduce((s, n) => s + n, 0), 31);
});

test('что хорошо и что плохо: топ, ABC, рост, «не идёт», заканчивается', async () => {
  const { app, base, clock } = await start();
  await history(app, clock);
  await app.db.query("UPDATE products SET stock = 4 WHERE id = 'f8'");
  const a = (await call(base, 'GET', '/admin/analytics?period=30d')).json;
  const by = Object.fromEntries(a.products.map((p) => [p.productId, p]));
  assert.equal(a.top[0].productId, 'f3', 'чай даёт больше всего выручки');
  assert.equal(by.f3.abc, 'A');
  assert.ok(by.f3.tags.includes('hit'));
  assert.equal(by.f5.qty, 12);
  assert.equal(by.f5.prevQty, 3);
  assert.ok(by.f5.tags.includes('growing'), 'лапша растёт');
  assert.ok(by.c2.tags.includes('dead'), 'термобельё не продаётся');
  assert.ok(by.h1.tags.includes('dead'), 'мыло не продавалось 45 дней');
  assert.equal(by.h1.idleDays, 45);
  assert.ok(by.f8.tags.includes('low'), 'воды хватит меньше чем на 5 дней');
  assert.ok(by.f8.coverDays < 5);
  assert.ok(a.worst.some((w) => w.productId === 'c2'));
  assert.ok(a.deadStockValue > 0);
  assert.equal((await call(base, 'GET', '/admin/analytics?period=forever')).status, 400);
});

test('сравнение с прошлым периодом и периоды «сегодня», «вчера»', async () => {
  const { app, base, clock } = await start();
  await app.db.query('UPDATE users SET balance = 10000000');
  await orderAt(app, USER, [['f8', 10]], 3); // эта неделя
  await orderAt(app, USER, [['f8', 5]], 10); // прошлая
  await orderAt(app, USER, [['f8', 1]], 0); // сегодня
  clock.t = new Date(Date.now() + 1000);
  const w = (await call(base, 'GET', '/admin/analytics?period=7d')).json.summary;
  assert.equal(w.revenue, 11 * 220);
  assert.equal(w.prev.revenue, 5 * 220);
  assert.equal(w.change.revenue, 120);
  const t = (await call(base, 'GET', '/admin/analytics?period=today')).json.summary;
  assert.equal(t.revenue, 220);
  assert.equal((await call(base, 'GET', '/admin/analytics?period=yesterday')).status, 200);
});

test('отменённые заказы в аналитику не попадают', async () => {
  const { app, base, clock } = await start();
  const o = await orderAt(app, USER, [['f8', 2]], 1);
  await app.repo.cancelOrder({ id: o.id });
  clock.t = new Date(Date.now() + 1000);
  const a = (await call(base, 'GET', '/admin/analytics?period=7d')).json;
  assert.equal(a.summary.revenue, 0);
  assert.equal(a.summary.orders, 0);
});

// ---------- подсказки ----------

test('подсказки: убыточная цена, нет в наличии, заканчивается, не идёт, заказы не забрали', async () => {
  const { app, base, clock } = await start();
  await history(app, clock);
  await app.db.query("UPDATE products SET price = 100 WHERE id = 'f7'"); // ниже закупки
  await app.db.query("UPDATE products SET stock = 0 WHERE id = 'f3'"); // чай закончился
  await app.db.query("UPDATE products SET stock = 4 WHERE id = 'f8'");
  const stale = await app.repo.placeOrder(USER, null, new Map([['f1', 1]]));
  await app.db.query('UPDATE orders SET created_at = $2 WHERE id = $1', [stale.order.id, new Date(Date.now() - 2 * DAY)]);

  const tips = (await call(base, 'GET', '/admin/insights')).json.insights;
  const ids = tips.map((t) => t.id);
  const loss = tips.find((t) => t.id === 'loss:f7');
  assert.equal(loss.level, 'critical');
  assert.equal(loss.action.type, 'setPrice');
  assert.ok(loss.action.price > 100);
  assert.equal(tips.find((t) => t.id === 'out').level, 'critical');
  assert.match(tips.find((t) => t.id === 'out').text, /Чай/);
  assert.ok(ids.includes('low'));
  assert.ok(ids.includes('dead'));
  assert.ok(ids.includes('growing'));
  assert.ok(ids.includes('stale-orders'));
  const levels = tips.map((t) => ({ critical: 0, warning: 1, info: 2, success: 3 })[t.level]);
  assert.deepEqual(levels, [...levels].sort((a, b) => a - b), 'сначала важное');

  // применяем предложенную цену из подсказки
  await call(base, 'POST', '/admin/prices/apply', { items: [{ productId: 'f7', price: loss.action.price }] });
  assert.ok(!(await call(base, 'GET', '/admin/insights')).json.insights.some((t) => t.id === 'loss:f7'));
});

test('главная панель отдаёт сегодня, неделю, подсказки, поставки и график', async () => {
  const { app, base, clock } = await start();
  await history(app, clock);
  const d = (await call(base, 'GET', '/admin/dashboard')).json;
  assert.ok('revenue' in d.today);
  assert.ok(d.week.revenue > 0);
  assert.ok(Array.isArray(d.insights) && d.insights.length > 0);
  assert.ok(Array.isArray(d.deliveries));
  assert.equal(d.daily.length, 30);
  assert.equal(d.timeZone, 'Asia/Almaty');
});

// ---------- помощник дежурного ----------

test('помощник дежурного отвечает по данным', async () => {
  const { app, base, clock } = await start();
  await history(app, clock);
  await app.db.query("UPDATE products SET stock = 4 WHERE id = 'f8'");
  const ask = async (m) => (await call(base, 'POST', '/admin/assistant', { message: m })).json;

  const rev = await ask('Какая выручка за неделю?');
  assert.match(rev.reply, /Выручка за 7 дней/);
  assert.ok(rev.rows.some((r) => r.label === 'Заказов'));

  const top = await ask('что хорошо продаётся за месяц');
  assert.match(top.reply, /Лучше всего/);
  assert.equal(top.rows[0].productId, 'f3');

  const worst = await ask('что не продаётся');
  assert.ok(worst.rows.some((r) => r.productId === 'c2'));

  const stock = await ask('что заканчивается, что заказать?');
  assert.ok(stock.rows.some((r) => r.productId === 'f8'));
  assert.equal(stock.actions[0].type, 'reorder');

  const prod = await ask('как продаётся лапша');
  assert.equal(prod.rows[0].productId, 'f5');
  assert.match(prod.rows[0].value, /продано 12 шт/);

  const profit = await ask('прибыль за месяц');
  assert.match(profit.reply, /Прибыль за 30 дней/);

  const deliv = await ask('когда поставки?');
  assert.match(deliv.reply, /Расписаний поставок пока нет/);

  assert.ok((await ask('посоветуй что делать')).rows.length > 0);
  assert.match((await ask('привет')).reply, /Спросите/);
  assert.match((await ask('в какое время больше покупают')).reply, /Больше всего заказов/);
  assert.match((await ask('абракадабра')).reply, /Не понял/);
  assert.equal((await call(base, 'POST', '/admin/assistant', { message: '' })).status, 400);
});

test('помощник дежурного: непонятный вопрос уходит модели вместе со сводкой цифр', async () => {
  let seen;
  const llm = {
    ask: async () => null,
    complete: async (args) => {
      seen = args;
      return 'Ответ модели.';
    },
  };
  const { app, base, clock } = await start({ assistantLlm: llm });
  await history(app, clock);
  const r = (await call(base, 'POST', '/admin/assistant', { message: 'стоит ли расширять ассортимент?' })).json;
  assert.equal(r.source, 'llm');
  assert.equal(r.reply, 'Ответ модели.');
  assert.match(seen.system, /Выручка/);
  assert.ok(!seen.system.includes(USER), 'ИИН в модель не уходит');
});

test('период из фразы', () => {
  assert.equal(periodOf('выручка за неделю'), '7d');
  assert.equal(periodOf('сегодня'), 'today');
  assert.equal(periodOf('вчера'), 'yesterday');
  assert.equal(periodOf('за год'), '365d');
  assert.equal(periodOf('прибыль'), '30d');
});

test('панель дежурного открывается по любым своим адресам', async () => {
  const { base } = await start();
  for (const path of ['/panel', '/panel/catalog', '/panel/warehouse']) {
    const r = await fetch(base + path);
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  }
});

test('корень сервера перенаправляет в панель дежурного', async () => {
  const { base } = await start();
  const r = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/panel');
});
