import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';

const USER = { iin: '030515501234', pin: '1234' };
const ADMIN = 'test-admin-key';
const SECRET = 'partner-webhook-secret-123';
const cleanups = [];
after(async () => {
  for (const fn of cleanups) await fn();
});

const sign = (body, secret = SECRET) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

async function start(opts = {}) {
  const clock = { t: new Date() };
  const app = await createApp({
    adminKey: ADMIN,
    rateLimitPerMin: 100000,
    automationIntervalMs: 0,
    partnerIntervalMs: 0,
    now: () => clock.t,
    ...opts,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  cleanups.push(() => app.close());
  return { app, base, clock };
}

async function call(base, method, url, { body, admin = ADMIN, token, raw, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (body !== undefined || raw !== undefined) headers['content-type'] = 'application/json';
  if (admin) headers['x-admin-key'] = admin;
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + url, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

async function login(base) {
  const l = await call(base, 'POST', '/api/login', { admin: null, body: { iin: USER.iin, pin: USER.pin } });
  const f = await call(base, 'POST', '/api/face', { admin: null, body: { pendingToken: l.json.pendingToken, image: 'AQID' } });
  return f.json.sessionToken;
}

/** Партнёр с меню: бургер 2000 и кола 500. */
async function addPartner(base, extra = {}) {
  const id = extra.id ?? 'burger';
  const p = await call(base, 'POST', '/admin/partners', {
    body: { id, name: 'Бургерная', commissionPercent: 7, integration: 'manual', etaMinutes: 40, ...extra },
  });
  assert.equal(p.status, 201, JSON.stringify(p.json));
  const b = await call(base, 'POST', `/admin/partners/${id}/items`, { body: { id: `${id}-b`, nameRu: 'Бургер', price: 2000, extId: 'EXT-1' } });
  const c = await call(base, 'POST', `/admin/partners/${id}/items`, { body: { id: `${id}-c`, nameRu: 'Кола', price: 500 } });
  assert.equal(b.status, 201);
  assert.equal(c.status, 201);
  return id;
}

const order = (base, token, partnerId, items, requestId) =>
  call(base, 'POST', '/api/partner-orders', { admin: null, token, body: { partnerId, items, requestId } });

/** Поддельный API партнёра: проверяет подпись и ключ, запоминает запросы. */
async function fakePartnerApi({ fail = false } = {}) {
  const got = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      got.push({ url: req.url, auth: req.headers.authorization, sigOk: req.headers['x-soldiermart-signature'] === sign(body), body: JSON.parse(body) });
      if (fail) {
        res.writeHead(503);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ext-777', status: 'accepted', etaMinutes: 25 }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => srv.close(r)));
  return { url: `http://127.0.0.1:${srv.address().port}`, got };
}

// ---------------------------------------------------------------------------

test('сторонний заказ: списание, комиссия 7%, долг партнёру, отметка «сторонний»', async () => {
  const { base } = await start();
  const pid = await addPartner(base);
  const token = await login(base);
  const before = (await call(base, 'GET', '/api/me', { admin: null, token })).json;

  const kiosk = await call(base, 'GET', '/api/partners', { admin: null, token });
  assert.equal(kiosk.status, 200);
  const menu = kiosk.json.partners.find((p) => p.id === pid);
  assert.equal(menu.items.length, 2);
  assert.equal(menu.commissionPercent, undefined, 'терминал не видит комиссию и настройки подключения');
  assert.equal(menu.items[0].extId, undefined);

  const r = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 2 }, { itemId: `${pid}-c`, qty: 1 }], 'req-1');
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.order.total, 4500);
  assert.equal(r.json.order.kind, 'partner');
  assert.equal(r.json.order.partnerName, 'Бургерная');
  assert.equal(r.json.order.partnerStatus, 'new');
  assert.ok(r.json.order.partnerEta);
  assert.equal(r.json.order.commission, undefined, 'солдат не видит комиссию');
  assert.equal(r.json.balance, before.balance - 4500);

  // повтор с тем же requestId не списывает второй раз
  const again = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 2 }, { itemId: `${pid}-c`, qty: 1 }], 'req-1');
  assert.equal(again.status, 200);
  assert.equal(again.json.replay, true);
  assert.equal(again.json.balance, r.json.balance);

  const list = await call(base, 'GET', '/admin/orders?kind=partner');
  assert.equal(list.json.orders.length, 1);
  const o = list.json.orders[0];
  assert.equal(o.commission, 315, '7% от 4500');
  assert.equal(o.payable, 4185);
  assert.equal((await call(base, 'GET', '/admin/orders?kind=shop')).json.orders.length, 0);

  // склад магазина не трогается
  const moves = await call(base, 'GET', '/admin/movements');
  assert.ok(!moves.json.movements?.some((m) => m.ref === o.id));
});

test('проверки заказа: неизвестный партнёр и позиция, минимальная сумма, нехватка денег', async () => {
  const { base } = await start();
  const pid = await addPartner(base, { minOrder: 3000 });
  const token = await login(base);
  assert.equal((await order(base, token, 'nope', [{ itemId: 'x', qty: 1 }])).status, 404);
  assert.equal((await order(base, token, pid, [{ itemId: 'zzz', qty: 1 }])).json.error, 'unknown_item');
  assert.equal((await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 0 }])).status, 400);
  const low = await order(base, token, pid, [{ itemId: `${pid}-c`, qty: 1 }]);
  assert.equal(low.status, 409);
  assert.equal(low.json.error, 'below_min_order');
  const huge = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 20 }, { itemId: 'burger-c', qty: 20 }]);
  assert.equal(huge.json.error, 'insufficient_funds');

  // выключенный партнёр пропадает из терминала
  await call(base, 'PUT', `/admin/partners/${pid}`, { body: { active: false } });
  assert.equal((await call(base, 'GET', '/api/partners', { admin: null, token })).json.partners.length, 0);
  assert.equal((await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 2 }])).status, 404);
});

test('выдача только после доставки; статусы назад не идут; ручной партнёр', async () => {
  const { base } = await start();
  const pid = await addPartner(base);
  const token = await login(base);
  const r = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 1 }]);
  const id = r.json.order.id;

  const early = await call(base, 'POST', '/admin/orders/pickup', { body: { id } });
  assert.equal(early.status, 409);
  assert.equal(early.json.error, 'partner_not_arrived');

  const active = await call(base, 'GET', '/admin/partner-orders');
  assert.equal(active.json.orders.length, 1);
  assert.equal(active.json.orders[0].integration, 'manual');

  for (const st of ['accepted', 'on_way']) {
    const s = await call(base, 'POST', `/admin/orders/${id}/partner-status`, { body: { status: st } });
    assert.equal(s.status, 200);
    assert.equal(s.json.order.partnerStatus, st);
  }
  assert.equal((await call(base, 'POST', `/admin/orders/${id}/partner-status`, { body: { status: 'cooking' } })).json.error, 'status_backwards');
  assert.equal((await call(base, 'POST', `/admin/orders/${id}/partner-status`, { body: { status: 'bogus' } })).status, 400);
  await call(base, 'POST', `/admin/orders/${id}/partner-status`, { body: { status: 'arrived' } });

  const mine = await call(base, 'GET', '/api/orders', { admin: null, token });
  assert.equal(mine.json.orders[0].partnerStatus, 'arrived');

  const ok = await call(base, 'POST', '/admin/orders/pickup', { body: { code: r.json.order.code } });
  assert.equal(ok.status, 200);
  assert.equal((await call(base, 'GET', '/admin/partner-orders')).json.orders.length, 0);
});

test('API партнёра: подписанная отправка, вебхук со статусами, неверная подпись отклоняется', async () => {
  const api = await fakePartnerApi();
  const { base } = await start({ publicUrl: 'https://shop.example' });
  const pid = await addPartner(base, { integration: 'api', apiUrl: api.url, apiKey: 'k-123', webhookSecret: SECRET });
  const admin = (await call(base, 'GET', '/admin/partners')).json.partners.find((p) => p.id === pid);
  assert.equal(admin.hasApiKey, true);
  assert.equal(admin.apiKey, undefined, 'ключ наружу не отдаётся');
  assert.equal(admin.webhookPath, `/partner-webhook/${pid}`);

  const token = await login(base);
  const r = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 1 }, { itemId: `${pid}-c`, qty: 2 }]);
  assert.equal(r.status, 201);
  assert.equal(r.json.order.partnerStatus, 'accepted', 'партнёр принял сразу');

  assert.equal(api.got.length, 1);
  const sent = api.got[0];
  assert.equal(sent.url, '/orders');
  assert.equal(sent.auth, 'Bearer k-123');
  assert.equal(sent.sigOk, true);
  assert.equal(sent.body.code, r.json.order.code);
  assert.equal(sent.body.total, 3000);
  assert.deepEqual(sent.body.items.map((i) => [i.id, i.qty]), [['EXT-1', 1], [`${pid}-c`, 2]]);
  assert.equal(sent.body.callbackUrl, `https://shop.example/partner-webhook/${pid}`);
  assert.equal(JSON.stringify(sent.body).includes(USER.iin), false, 'ИИН партнёру не уходит');

  const hook = (status, secret = SECRET) => {
    const raw = JSON.stringify({ orderId: r.json.order.id, status });
    return call(base, 'POST', `/partner-webhook/${pid}`, { admin: null, raw, headers: { 'x-soldiermart-signature': sign(raw, secret) } });
  };
  assert.equal((await hook('on_way', 'wrong-secret-wrong-secret')).status, 403);
  assert.equal((await call(base, 'POST', `/partner-webhook/${pid}`, { admin: null, raw: '{}' })).status, 403);
  assert.equal((await hook('on_way')).status, 200);
  assert.equal((await hook('arrived')).json.status, 'arrived');
  assert.equal((await call(base, 'POST', '/admin/orders/pickup', { body: { id: r.json.order.id } })).status, 200);
});

test('API партнёра недоступен: заказ «не отправлен», повтор вручную; отказ партнёра возвращает деньги', async () => {
  const api = await fakePartnerApi({ fail: true });
  const { base } = await start();
  const pid = await addPartner(base, { integration: 'api', apiUrl: api.url, apiKey: 'k', webhookSecret: SECRET });
  const token = await login(base);
  const r = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 1 }]);
  assert.equal(r.json.order.partnerStatus, 'failed');
  const tips = (await call(base, 'GET', '/admin/insights')).json.insights;
  assert.ok(tips.some((t) => t.id === 'partner-failed' && t.level === 'critical'));

  await call(base, 'POST', `/admin/orders/${r.json.order.id}/partner-send`);
  assert.equal(api.got.length, 2, 'повторная отправка');

  const raw = JSON.stringify({ orderId: r.json.order.id, status: 'rejected', message: 'закрыты' });
  const rej = await call(base, 'POST', `/partner-webhook/${pid}`, { admin: null, raw, headers: { 'x-soldiermart-signature': sign(raw) } });
  assert.equal(rej.status, 200);
  const mine = (await call(base, 'GET', '/api/orders', { admin: null, token })).json;
  assert.equal(mine.orders[0].status, 'cancelled');
  const me = (await call(base, 'GET', '/api/me', { admin: null, token })).json;
  assert.equal(me.balance, r.json.balance + 2000, 'деньги вернулись');
});

test('демо-партнёр (mock) сам проходит статусы по времени', async () => {
  const { app, base, clock } = await start();
  const pid = await addPartner(base, { integration: 'mock', etaMinutes: 10 });
  const token = await login(base);
  const r = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 1 }]);
  assert.equal(r.json.order.partnerStatus, 'accepted');
  const status = async () => (await call(base, 'GET', '/admin/orders?kind=partner')).json.orders[0].partnerStatus;
  clock.t = new Date(Date.now() + 3 * 60000);
  assert.equal(await status(), 'cooking');
  clock.t = new Date(Date.now() + 7 * 60000);
  assert.equal(await status(), 'on_way');
  clock.t = new Date(Date.now() + 11 * 60000);
  await app.runPartners();
  assert.equal(await status(), 'arrived');
});

test('сторонние заказы не смешиваются с продажами магазина; отчёт по партнёрам', async () => {
  const { base, clock } = await start();
  const pid = await addPartner(base);
  const token = await login(base);
  const r1 = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 2 }]); // 4000
  const r2 = await order(base, token, pid, [{ itemId: `${pid}-c`, qty: 2 }]); // 1000
  await call(base, 'POST', `/admin/orders/${r1.json.order.id}/partner-status`, { body: { status: 'arrived' } });
  await call(base, 'POST', '/admin/orders/pickup', { body: { id: r1.json.order.id } });
  const c = await call(base, 'POST', '/admin/orders/cancel', { body: { id: r2.json.order.id, reason: 'Попросил отменить' } });
  assert.equal(c.status, 200);

  clock.t = new Date(); // часы сервера — после заказов
  const an = (await call(base, 'GET', '/admin/analytics?period=7d')).json;
  assert.equal(an.summary.orders, 0, 'выручка магазина без сторонних');
  assert.equal(an.partners.totals.orders, 1);
  assert.equal(an.partners.totals.gmv, 4000);
  assert.equal(an.partners.totals.commission, 280);
  assert.equal(an.partners.totals.payable, 3720);
  const rep = (await call(base, 'GET', '/admin/partner-report?period=30d')).json;
  assert.equal(rep.partners[0].cancelled, 1);
  assert.equal(rep.partners[0].payablePending, 0);

  const dash = (await call(base, 'GET', '/admin/dashboard')).json;
  assert.equal(dash.partners.week.commission, 280);
  assert.equal(dash.today.orders ?? 0, 0);

  const ans = (await call(base, 'POST', '/admin/assistant', { body: { message: 'комиссия со сторонних за неделю' } })).json;
  assert.match(ans.reply, /Комиссия магазина 280/);
});

test('партнёр: проверка полей, удаление только без заказов в работе', async () => {
  const { base } = await start();
  assert.equal((await call(base, 'POST', '/admin/partners', { body: { id: 'Bad Id', name: 'x' } })).status, 400);
  assert.equal((await call(base, 'POST', '/admin/partners', { body: { id: 'a', name: 'x', commissionPercent: 120 } })).status, 400);
  assert.equal((await call(base, 'POST', '/admin/partners', { body: { id: 'a', name: 'x', webhookSecret: 'short' } })).status, 400);
  assert.equal((await call(base, 'POST', '/admin/partners', { body: { id: 'a', name: 'x', apiUrl: 'ftp://x' } })).status, 400);
  assert.equal((await call(base, 'POST', '/admin/partners', { body: { id: 'a', name: 'x' } })).status, 201);
  assert.equal((await call(base, 'POST', '/admin/partners', { admin: null, body: { id: 'b', name: 'x' } })).status, 403);
  assert.equal((await call(base, 'POST', '/admin/partners', { body: { id: 'a', name: 'y' } })).status, 409);

  const pid = await addPartner(base);
  const token = await login(base);
  const r = await order(base, token, pid, [{ itemId: `${pid}-b`, qty: 1 }]);
  assert.equal((await call(base, 'DELETE', `/admin/partners/${pid}`)).json.error, 'partner_has_active_orders');
  await call(base, 'POST', '/admin/orders/cancel', { body: { id: r.json.order.id } });
  assert.equal((await call(base, 'DELETE', `/admin/partners/${pid}`)).status, 200);
  const hist = (await call(base, 'GET', '/admin/orders?status=all&kind=partner')).json.orders;
  assert.equal(hist[0].partnerName, 'Бургерная', 'имя партнёра в истории остаётся');
});
