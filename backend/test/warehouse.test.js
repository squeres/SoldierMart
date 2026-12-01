import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { zonedTime, addDays, weekdayOf, zonedParts } from '../src/tz.js';
import { averageCost, priceWithMarkup } from '../src/stock.js';

const USER = { iin: '030515501234', pin: '1234' };
const ADMIN = 'test-admin-key';
const TZ = 'Asia/Almaty';
const cleanups = [];
after(async () => {
  for (const fn of cleanups) await fn();
});

/** Сервер с управляемыми часами: clock.set(date) переводит время. */
async function start(opts = {}) {
  const clock = { t: opts.at ?? new Date() };
  const app = await createApp({
    adminKey: ADMIN,
    rateLimitPerMin: 100000,
    automationIntervalMs: 0,
    timeZone: TZ,
    now: () => clock.t,
    ...opts,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  cleanups.push(() => app.close());
  return { app, base, clock: { set: (d) => (clock.t = d), get: () => clock.t } };
}

async function call(base, method, url, { body, admin = ADMIN, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (admin) headers['x-admin-key'] = admin;
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

async function login(base) {
  const l = await call(base, 'POST', '/api/login', { admin: null, body: { iin: USER.iin, pin: USER.pin } });
  const f = await call(base, 'POST', '/api/face', { admin: null, body: { pendingToken: l.json.pendingToken, image: 'AQID' } });
  return f.json.sessionToken;
}

const local = (date, h, m = 0) => zonedTime(date, h, m, TZ);
/** Ближайшая дата с нужным днём недели не раньше from. */
function nextWeekday(from, wd) {
  let d = from;
  while (weekdayOf(d) !== wd) d = addDays(d, 1);
  return d;
}

// ---------- вспомогательное ----------

test('средняя закупочная цена и цена по наценке', () => {
  assert.equal(averageCost(10, 100, 10, 200), 150);
  assert.equal(averageCost(0, 100, 5, 300), 300, 'пустой склад: берём цену прихода');
  assert.equal(averageCost(-2, 100, 5, 300), 300);
  assert.equal(averageCost(5, null, 5, 80), 80, 'цена была неизвестна');
  assert.equal(priceWithMarkup(100, 25), 130, '125 вверх до десятков');
  assert.equal(priceWithMarkup(null, 25), null);
});

test('часовой пояс: местные дата, день недели и время', () => {
  const t = local('2026-11-25', 7, 30);
  const p = zonedParts(t, TZ);
  assert.equal(p.date, '2026-11-25');
  assert.equal(p.hour, 7);
  assert.equal(weekdayOf('2026-11-25'), 3, '25 ноября 2026 — среда');
});

// ---------- приёмка ----------

test('приёмка: черновик, проведение, остаток, средняя цена, новая цена продажи, журналы', async () => {
  const { app, base } = await start();
  const before = (await app.db.query("SELECT stock, cost, price FROM products WHERE id = 'f1'")).rows[0];

  const created = await call(base, 'POST', '/admin/receipts', {
    body: { supplier: 'Мега-Опт', items: [{ productId: 'f1', qty: 10, cost: 500, newPrice: 690 }, { productId: 'f8', qty: 24, cost: 150 }] },
  });
  assert.equal(created.status, 201);
  const r = created.json.receipt;
  assert.equal(r.status, 'draft');
  assert.equal(r.totalCost, 10 * 500 + 24 * 150);
  assert.equal(r.items[0].name, 'Печенье овсяное, 300 г');
  const still = (await app.db.query("SELECT stock FROM products WHERE id = 'f1'")).rows[0].stock;
  assert.equal(still, before.stock, 'черновик остаток не меняет');

  const posted = await call(base, 'POST', `/admin/receipts/${r.id}/post`);
  assert.equal(posted.status, 200);
  assert.equal(posted.json.receipt.status, 'posted');
  const after_ = (await app.db.query("SELECT stock, cost, price FROM products WHERE id = 'f1'")).rows[0];
  assert.equal(after_.stock, before.stock + 10);
  assert.equal(after_.cost, averageCost(before.stock, before.cost, 10, 500));
  assert.equal(after_.price, 690);

  const mv = await call(base, 'GET', '/admin/movements?productId=f1');
  assert.equal(mv.json.movements[0].reason, 'receipt');
  assert.equal(mv.json.movements[0].delta, 10);
  assert.equal(mv.json.movements[0].stockAfter, after_.stock);
  const ph = await call(base, 'GET', '/admin/price-history?productId=f1');
  assert.deepEqual([ph.json.history[0].oldPrice, ph.json.history[0].newPrice, ph.json.history[0].reason], [before.price, 690, 'receipt']);

  assert.equal((await call(base, 'POST', `/admin/receipts/${r.id}/post`)).status, 409, 'дважды провести нельзя');
  assert.equal((await call(base, 'PUT', `/admin/receipts/${r.id}`, { body: { note: 'x' } })).status, 409, 'проведённую не правят');
  assert.equal((await call(base, 'POST', `/admin/receipts/${r.id}/cancel`)).status, 409);
  const sup = await call(base, 'GET', '/admin/receipts');
  assert.deepEqual(sup.json.suppliers, ['Мега-Опт']);
});

test('приёмка: правка черновика, отмена, проверка полей и доступа', async () => {
  const { base } = await start();
  const r = (await call(base, 'POST', '/admin/receipts', { body: { items: [{ productId: 'f1', qty: 1, cost: 1 }] } })).json.receipt;
  const upd = await call(base, 'PUT', `/admin/receipts/${r.id}`, { body: { supplier: 'Склад №2', items: [{ productId: 'h1', qty: 5, cost: 100 }] } });
  assert.equal(upd.json.receipt.supplier, 'Склад №2');
  assert.equal(upd.json.receipt.items[0].productId, 'h1');
  assert.equal((await call(base, 'POST', `/admin/receipts/${r.id}/cancel`)).json.receipt.status, 'cancelled');
  assert.equal((await call(base, 'POST', `/admin/receipts/${r.id}/post`)).status, 409);

  const bad = async (body, field) => {
    const x = await call(base, 'POST', '/admin/receipts', { body });
    assert.equal(x.status, 400, JSON.stringify(body));
    if (field) assert.equal(x.json.field, field);
  };
  await bad({ items: [] }, 'items');
  await bad({ items: [{ productId: 'f1', qty: 0, cost: 1 }] }, 'items[0].qty');
  await bad({ items: [{ productId: 'f1', qty: 1, cost: -5 }] }, 'items[0].cost');
  await bad({ items: [{ productId: 'f1', qty: 1, cost: 5, newPrice: 1.5 }] }, 'items[0].newPrice');
  await bad({ supplier: 'x'.repeat(121), items: [{ productId: 'f1', qty: 1, cost: 1 }] }, 'supplier');
  await bad({ receivedAt: '2999-01-01T00:00:00Z', items: [{ productId: 'f1', qty: 1, cost: 1 }] }, 'receivedAt');
  assert.equal((await call(base, 'POST', '/admin/receipts', { body: { items: [{ productId: 'nope', qty: 1, cost: 1 }] } })).status, 400);
  assert.equal((await call(base, 'GET', '/admin/receipts', { admin: null })).status, 403);
  assert.equal((await call(base, 'GET', '/admin/receipts', { admin: 'wrong' })).status, 403);
  assert.equal((await call(base, 'GET', '/admin/receipts/00000000-0000-4000-8000-000000000000')).status, 404);
});

test('продажа сохраняет себестоимость в заказе, продажа и отмена попадают в журнал склада', async () => {
  const { app, base } = await start();
  const token = await login(base);
  const o = await call(base, 'POST', '/api/orders', { admin: null, token, body: { items: [{ productId: 'f1', qty: 2 }] } });
  const cost = (await app.db.query("SELECT cost FROM products WHERE id = 'f1'")).rows[0].cost;
  assert.equal((await app.db.query('SELECT cost FROM order_items WHERE order_id = $1', [o.json.order.id])).rows[0].cost, cost);
  await call(base, 'POST', '/admin/orders/cancel', { body: { id: o.json.order.id } });
  const mv = (await call(base, 'GET', '/admin/movements?productId=f1')).json.movements;
  assert.deepEqual(mv.slice(0, 2).map((x) => [x.reason, x.delta]), [['cancel', 2], ['order', -2]]);
});

test('ручная правка остатка с причиной и цены товара пишутся в журналы', async () => {
  const { base } = await start();
  await call(base, 'POST', '/admin/products/h6/stock', { body: { delta: -2, note: 'брак' } });
  await call(base, 'PUT', '/admin/products/h6', { body: { price: 1600, cost: 1100, minStock: 5 } });
  const mv = (await call(base, 'GET', '/admin/movements?productId=h6')).json.movements;
  assert.equal(mv[0].ref, 'брак');
  assert.equal(mv[0].delta, -2);
  const ph = (await call(base, 'GET', '/admin/price-history?productId=h6')).json.history;
  assert.equal(ph[0].newPrice, 1600);
  assert.equal(ph[0].reason, 'manual');
  const p = (await call(base, 'GET', '/admin/products')).json.products.find((x) => x.id === 'h6');
  assert.deepEqual([p.cost, p.minStock], [1100, 5]);
  assert.equal((await call(base, 'PUT', '/admin/products/h6', { body: { cost: -1 } })).status, 400);
  assert.equal((await call(base, 'PUT', '/admin/products/h6', { body: { cost: null } })).json.product.cost, null);
});

// ---------- автоприёмка по расписанию ----------

/** Хлеб, который «Хлебозавод» привозит по средам утром. */
async function setupBread(app) {
  await app.repo.createProduct({ id: 'bread', nameRu: 'Хлеб белый', nameKk: 'Ақ нан', category: 'food', price: 250, icon: 'bakery_dining', stock: 0 });
}

async function deliver(base, clock, at, qty = 40, supplier = 'Хлебозавод') {
  clock.set(at);
  const r = await call(base, 'POST', '/admin/receipts', {
    body: { supplier, receivedAt: at.toISOString(), post: true, items: [{ productId: 'bread', qty, cost: 180 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.receipt;
}

test('хлеб по средам: после 4 поставок программа сама готовит приёмку к следующей среде', async () => {
  const wed1 = nextWeekday('2026-09-02', 3);
  const { app, base, clock } = await start({ at: local(wed1, 6) });
  await setupBread(app);

  // три среды: расписания ещё нет
  await deliver(base, clock, local(wed1, 7, 40), 40);
  await deliver(base, clock, local(addDays(wed1, 7), 8, 15), 38);
  await deliver(base, clock, local(addDays(wed1, 14), 7, 55), 42);
  assert.equal((await call(base, 'GET', '/admin/receipt-patterns')).json.patterns.length, 0, '3 раза — ещё не расписание');

  // четвёртая среда: расписание найдено
  await deliver(base, clock, local(addDays(wed1, 21), 7, 20), 40);
  const pats = (await call(base, 'GET', '/admin/receipt-patterns')).json.patterns;
  assert.equal(pats.length, 1);
  assert.equal(pats[0].status, 'active');
  assert.equal(pats[0].weekday, 3);
  assert.deepEqual([pats[0].hourFrom, pats[0].hourTo], [7, 9], 'привозят в 7–9');
  assert.equal(pats[0].qty, 40, 'обычное количество — медиана');
  assert.equal(pats[0].occurrences, 4);
  assert.match(pats[0].when, /по средам, 7–9 ч/);

  const wed5 = addDays(wed1, 28);
  // накануне вечером черновика ещё нет
  clock.set(local(addDays(wed5, -1), 20));
  assert.equal((await call(base, 'GET', '/admin/receipts?status=draft')).json.receipts.length, 0);
  // ожидаемые поставки уже видны
  const exp = (await call(base, 'GET', '/admin/expected')).json.deliveries;
  assert.equal(exp[0].date, wed5);
  assert.equal(exp[0].receiptId, null);

  // в среду в 4:30 (за 3 часа до окна) черновик готов
  clock.set(local(wed5, 4, 30));
  const drafts = (await call(base, 'GET', '/admin/receipts?status=draft')).json.receipts;
  assert.equal(drafts.length, 1);
  const d = drafts[0];
  assert.equal(d.auto, 'auto');
  assert.equal(d.supplier, 'Хлебозавод');
  assert.equal(d.expectedDate, wed5);
  assert.deepEqual(d.items.map((i) => [i.productId, i.qty, i.cost]), [['bread', 40, 180]]);
  assert.match(d.note, /по средам, 7–9 ч/);
  // повторные проходы автоматики не плодят копии
  await app.runAutomation();
  await call(base, 'GET', '/admin/dashboard');
  assert.equal((await call(base, 'GET', '/admin/receipts?status=draft')).json.receipts.length, 1);

  // подсказка на главной говорит о поставке
  const tips = (await call(base, 'GET', '/admin/insights')).json.insights;
  assert.ok(tips.some((x) => x.id === `delivery:${d.id}` && x.action.type === 'openReceipt'));

  // привезли в 8:05: дежурный правит количество и проводит
  clock.set(local(wed5, 8, 5));
  await call(base, 'PUT', `/admin/receipts/${d.id}`, { body: { items: [{ productId: 'bread', qty: 45, cost: 180 }] } });
  const posted = (await call(base, 'POST', `/admin/receipts/${d.id}/post`)).json.receipt;
  assert.equal(posted.status, 'posted');
  assert.equal(zonedParts(new Date(posted.receivedAt), TZ).hour, 8, 'время прихода — фактическое');
  assert.equal((await app.db.query("SELECT stock FROM products WHERE id = 'bread'")).rows[0].stock, 40 + 38 + 42 + 40 + 45);
  assert.equal((await call(base, 'GET', '/admin/receipt-patterns')).json.patterns[0].occurrences, 5, 'проведённая автоприёмка учит расписание дальше');
});

test('непроведённая автоприёмка истекает на следующий день; «не предлагать» выключает расписание', async () => {
  const wed1 = nextWeekday('2026-06-03', 3);
  const { app, base, clock } = await start({ at: local(wed1, 6) });
  await setupBread(app);
  for (let i = 0; i < 4; i++) await deliver(base, clock, local(addDays(wed1, 7 * i), 7, 30));

  const wed5 = addDays(wed1, 28);
  clock.set(local(wed5, 6));
  const d = (await call(base, 'GET', '/admin/receipts?status=draft')).json.receipts[0];
  assert.ok(d);
  clock.set(local(addDays(wed5, 1), 9));
  await call(base, 'GET', '/admin/receipts');
  assert.equal((await call(base, 'GET', `/admin/receipts/${d.id}`)).json.receipt.status, 'expired');

  const pid = (await call(base, 'GET', '/admin/receipt-patterns')).json.patterns[0].id;
  const off = await call(base, 'POST', `/admin/receipt-patterns/${pid}`, { body: { status: 'dismissed' } });
  assert.equal(off.json.patterns[0].status, 'dismissed');
  clock.set(local(addDays(wed5, 7), 6));
  assert.equal((await call(base, 'GET', '/admin/receipts?status=draft')).json.receipts.length, 0, 'отключённое расписание не предлагает');
  // повторная приёмка не включает отклонённое расписание обратно
  await deliver(base, clock, local(addDays(wed5, 7), 7, 45));
  assert.equal((await call(base, 'GET', '/admin/receipt-patterns')).json.patterns[0].status, 'dismissed');
  assert.equal((await call(base, 'POST', `/admin/receipt-patterns/${pid}`, { body: { status: 'weird' } })).status, 400);
  assert.equal((await call(base, 'POST', '/admin/receipt-patterns/999999', { body: { status: 'active' } })).status, 404);
});

test('ручная приёмка от того же поставщика в тот же день закрывает автопредложение', async () => {
  const wed1 = nextWeekday('2026-03-04', 3);
  const { app, base, clock } = await start({ at: local(wed1, 6) });
  await setupBread(app);
  for (let i = 0; i < 4; i++) await deliver(base, clock, local(addDays(wed1, 7 * i), 7, 10));
  const wed5 = addDays(wed1, 28);
  clock.set(local(wed5, 5));
  const d = (await call(base, 'GET', '/admin/receipts?status=draft')).json.receipts[0];
  await deliver(base, clock, local(wed5, 7, 50), 41); // приняли вручную
  assert.equal((await call(base, 'GET', `/admin/receipts/${d.id}`)).json.receipt.status, 'cancelled');
  assert.equal((await app.db.query("SELECT stock FROM products WHERE id = 'bread'")).rows[0].stock, 40 * 4 + 41, 'хлеб не принят дважды');
});

test('нерегулярные поставки и разные дни недели расписанием не считаются; давнее расписание выключается', async () => {
  const mon = nextWeekday('2026-01-05', 1);
  const { app, base, clock } = await start({ at: local(mon, 6) });
  await setupBread(app);
  // по одной поставке в пн, вт, ср, чт — 4 поставки, но в разные дни
  for (let i = 0; i < 4; i++) await deliver(base, clock, local(addDays(mon, i * 8), 9));
  assert.equal((await call(base, 'GET', '/admin/receipt-patterns')).json.patterns.length, 0);

  // 4 понедельника подряд — расписание; потом месяц без поставок — выключается
  const mon2 = addDays(mon, 35);
  for (let i = 0; i < 4; i++) await deliver(base, clock, local(addDays(mon2, 7 * i), 10));
  assert.equal((await call(base, 'GET', '/admin/receipt-patterns')).json.patterns.filter((p) => p.status === 'active').length, 1);
  clock.set(local(addDays(mon2, 21 + 30), 12));
  const pats = (await call(base, 'GET', '/admin/receipt-patterns')).json.patterns;
  assert.equal(pats.find((p) => p.weekday === 1).status, 'inactive');
});

test('настройки: порог повторов меняет, когда появляется расписание; неверные значения отклоняются', async () => {
  const wed1 = nextWeekday('2026-04-01', 3);
  const { app, base, clock } = await start({ at: local(wed1, 6) });
  await setupBread(app);
  for (let i = 0; i < 3; i++) await deliver(base, clock, local(addDays(wed1, 7 * i), 7));
  assert.equal((await call(base, 'GET', '/admin/receipt-patterns')).json.patterns.length, 0);
  const s = await call(base, 'PUT', '/admin/settings', { body: { autoReceiptMinOccurrences: 3 } });
  assert.equal(s.json.settings.autoReceiptMinOccurrences, 3);
  assert.equal((await call(base, 'GET', '/admin/receipt-patterns')).json.patterns.length, 1, 'после смены порога — 3 раза достаточно');

  assert.equal((await call(base, 'PUT', '/admin/settings', { body: { autoReceiptMinOccurrences: 1 } })).status, 400);
  assert.equal((await call(base, 'PUT', '/admin/settings', { body: { markupPercent: 'много' } })).status, 400);
  assert.equal((await call(base, 'PUT', '/admin/settings', { body: { unknownKey: 5 } })).status, 400);
  const g = await call(base, 'GET', '/admin/settings');
  assert.equal(g.json.settings.markupPercent, 25);
  assert.equal(g.json.timeZone, TZ);
  assert.ok(g.json.meta.markupPercent.label);
});

// ---------- дозаказ ----------

test('дозаказ: заканчивающийся товар попадает в список, черновики группируются по поставщику и не дублируются', async () => {
  const { app, base, clock } = await start();
  await call(base, 'POST', '/admin/receipts', {
    body: { supplier: 'Аква', post: true, items: [{ productId: 'f8', qty: 1, cost: 150 }] },
  });
  const token = await login(base);
  for (let i = 0; i < 4; i++) {
    await call(base, 'POST', '/api/orders', { admin: null, token, body: { items: [{ productId: 'f8', qty: 5 }] } });
  }
  clock.set(new Date(Date.now() + 1000)); // заказы созданы по настоящим часам базы
  await app.db.query("UPDATE products SET stock = 3 WHERE id = 'f8'");
  await app.db.query("UPDATE products SET min_stock = 50 WHERE id = 'h6'");

  const list = (await call(base, 'GET', '/admin/reorder')).json.items;
  const water = list.find((x) => x.productId === 'f8');
  assert.ok(water, 'вода заканчивается');
  assert.equal(water.supplier, 'Аква');
  assert.equal(water.perDay, Math.round((20 / 28) * 10) / 10);
  assert.equal(water.qty, Math.ceil((20 / 28) * 14) - 3);
  assert.ok(list.find((x) => x.productId === 'h6'), 'ниже минимального остатка');

  const made = (await call(base, 'POST', '/admin/reorder/receipts')).json.receipts;
  assert.equal(made.length, 2, 'два поставщика: «Аква» и без поставщика');
  assert.ok(made.every((r) => r.auto === 'reorder' && r.status === 'draft'));
  const again = (await call(base, 'POST', '/admin/reorder/receipts')).json.receipts;
  assert.deepEqual(again.map((r) => r.id).sort(), made.map((r) => r.id).sort(), 'второе нажатие в тот же день не дублирует');
});

// ---------- цены ----------

test('цены по наценке: предложение и применение с записью в историю', async () => {
  const { base } = await start();
  const sug = await call(base, 'GET', '/admin/prices/markup?percent=50');
  const f1 = sug.json.items.find((x) => x.productId === 'f1');
  assert.equal(f1.suggested, priceWithMarkup(f1.cost, 50));
  const ap = await call(base, 'POST', '/admin/prices/apply', { body: { items: [{ productId: 'f1', price: f1.suggested }] } });
  assert.equal(ap.json.products[0].price, f1.suggested);
  assert.equal((await call(base, 'GET', '/admin/price-history?productId=f1')).json.history[0].reason, 'markup');
  assert.equal((await call(base, 'POST', '/admin/prices/apply', { body: { items: [{ productId: 'f1', price: -1 }] } })).status, 400);
  assert.equal((await call(base, 'POST', '/admin/prices/apply', { body: { items: [{ productId: 'nope', price: 10 }] } })).status, 404);
  assert.equal((await call(base, 'GET', '/admin/prices/markup?percent=abc')).status, 400);
});

test('дозаказ не дублирует товар, который и так привезут по расписанию', async () => {
  const wed1 = nextWeekday('2026-05-06', 3);
  const { app, base, clock } = await start({ at: local(wed1, 6) });
  await setupBread(app);
  for (let i = 0; i < 4; i++) await deliver(base, clock, local(addDays(wed1, 7 * i), 7, 30));
  await app.db.query("UPDATE products SET min_stock = 500 WHERE id IN ('bread', 'h6')");
  const list = (await call(base, 'GET', '/admin/reorder')).json.items;
  const bread = list.find((x) => x.productId === 'bread');
  assert.match(bread.scheduled, /по средам, 7–8 ч \(Хлебозавод\)/);
  const made = (await call(base, 'POST', '/admin/reorder/receipts')).json.receipts;
  assert.ok(made.every((r) => r.items.every((i) => i.productId !== 'bread')), 'хлеб не попал в дозаказ');
  assert.ok(made.some((r) => r.items.some((i) => i.productId === 'h6')));
});

test('отмена заказа: причина попадает в журнал сервера', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-cancel-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditPath = path.join(dir, 'audit.log');
  const { base } = await start({ auditPath });
  const token = await login(base);
  const o = await call(base, 'POST', '/api/orders', { admin: null, token, body: { items: [{ productId: 'f1', qty: 1 }] } });
  const c = await call(base, 'POST', '/admin/orders/cancel', { body: { id: o.json.order.id, reason: 'Не пришёл за заказом' } });
  assert.equal(c.status, 200);
  const line = fs.readFileSync(auditPath, 'utf8').split('\n').find((l) => l.includes('order_cancelled'));
  assert.equal(JSON.parse(line).reason, 'Не пришёл за заказом');
});
