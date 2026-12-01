import crypto from 'node:crypto';
import { RepoError } from './repo.js';
import { encryptJson, decryptJson } from './secret.js';

/**
 * Сторонние сервисы (например, доставка фастфуда). Солдат заказывает на терминале из меню
 * партнёра и платит со своего счёта цену меню. Магазин оставляет себе комиссию
 * (по умолчанию 7%), остальное причитается партнёру.
 *
 * Как заказ попадает к партнёру (integration):
 *   api    — сервер сам отправляет заказ на адрес партнёра (запрос подписан HMAC),
 *            партнёр присылает статусы на /partner-webhook/:id (тоже с подписью);
 *   manual — дежурный оформляет заказ у партнёра сам и отмечает статусы в панели;
 *   mock   — демо для разработки: «партнёр» сам принимает, готовит и привозит заказ.
 *
 * Получает солдат у дежурного по коду выдачи, только когда заказ привезли.
 * Партнёру уходят позиции, сумма и код выдачи; ИИН и имя солдата не уходят.
 */

export const PARTNER_STAGES = ['new', 'accepted', 'cooking', 'on_way', 'arrived'];
const STAGE = Object.fromEntries(PARTNER_STAGES.map((s, i) => [s, i]));
export const PARTNER_STATUS_RU = {
  new: 'передаём партнёру',
  accepted: 'принят партнёром',
  cooking: 'готовится',
  on_way: 'в пути',
  arrived: 'привезли',
  failed: 'не удалось отправить',
  rejected: 'партнёр отказал',
};

const iso = (d) => (d ? new Date(d).toISOString() : null);
const hmac = (secret, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

export function createPartners(db, repo, { secretKey = null, now = () => new Date(), fetchImpl = fetch, publicUrl = null, audit = () => {} } = {}) {
  const dec = (v) => (v ? decryptJson(secretKey, v) : null);
  const enc = (v) => (v ? encryptJson(secretKey, v) : null);

  const mapPartner = (r, admin) => ({
    id: r.id,
    name: r.name,
    description: r.description ?? '',
    active: r.active,
    etaMinutes: r.eta_minutes,
    minOrder: r.min_order,
    deliveryNote: r.delivery_note ?? '',
    ...(admin
      ? {
          commissionPercent: r.commission_bp / 100,
          integration: r.integration,
          apiUrl: r.api_url ?? '',
          hasApiKey: Boolean(r.api_key),
          hasWebhookSecret: Boolean(r.webhook_secret),
          webhookPath: `/partner-webhook/${r.id}`,
        }
      : {}),
  });
  const mapItem = (r, admin) => ({
    id: r.id,
    nameRu: r.name_ru,
    nameKk: r.name_kk,
    description: r.description ?? '',
    price: r.price,
    icon: r.icon,
    ...(admin ? { active: r.active, extId: r.ext_id ?? '' } : {}),
  });

  // ---------- партнёры и меню ----------

  async function list({ admin = false } = {}) {
    const { rows } = await db.query(`SELECT * FROM partners ${admin ? '' : 'WHERE active'} ORDER BY pos, name`);
    const { rows: items } = await db.query(
      `SELECT pi.* FROM partner_items pi JOIN partners p ON p.id = pi.partner_id
        ${admin ? '' : 'WHERE pi.active AND p.active'} ORDER BY pi.partner_id, pi.pos, pi.name_ru`,
    );
    const out = rows.map((r) => ({ ...mapPartner(r, admin), items: [] }));
    const byId = new Map(out.map((p) => [p.id, p]));
    for (const i of items) byId.get(i.partner_id)?.items.push(mapItem(i, admin));
    return admin ? out : out.filter((p) => p.items.length);
  }

  async function savePartner(data, id = null) {
    const fields = {
      name: data.name,
      description: data.description,
      active: data.active,
      commission_bp: data.commissionPercent === undefined ? undefined : Math.round(data.commissionPercent * 100),
      integration: data.integration,
      api_url: data.apiUrl === undefined ? undefined : data.apiUrl || null,
      api_key: data.apiKey === undefined ? undefined : enc(data.apiKey || null),
      webhook_secret: data.webhookSecret === undefined ? undefined : enc(data.webhookSecret || null),
      eta_minutes: data.etaMinutes,
      min_order: data.minOrder,
      delivery_note: data.deliveryNote,
    };
    const set = Object.entries(fields).filter(([, v]) => v !== undefined);
    if (id) {
      if (!set.length) throw new RepoError('nothing_to_update');
      const { rows } = await db.query(
        `UPDATE partners SET ${set.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, ...set.map(([, v]) => v)],
      );
      if (!rows.length) throw new RepoError('unknown_partner');
      return mapPartner(rows[0], true);
    }
    const newId = data.id;
    try {
      const cols = ['id', 'pos', ...set.map(([k]) => k)];
      const { rows } = await db.query(
        `INSERT INTO partners (${cols.join(', ')})
         VALUES ($1, (SELECT coalesce(max(pos), -1) + 1 FROM partners), ${set.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
        [newId, ...set.map(([, v]) => v)],
      );
      return mapPartner(rows[0], true);
    } catch (e) {
      if (e?.code === '23505') throw new RepoError('partner_exists');
      throw e;
    }
  }

  /** Удалить можно, только если нет незавершённых заказов. Прошлые заказы остаются (имя скопировано). */
  async function deletePartner(id) {
    const { rows } = await db.query("SELECT 1 FROM orders WHERE partner_id = $1 AND status = 'ready' LIMIT 1", [id]);
    if (rows.length) throw new RepoError('partner_has_active_orders');
    const del = await db.query('DELETE FROM partners WHERE id = $1 RETURNING id', [id]);
    if (!del.rows.length) throw new RepoError('unknown_partner');
  }

  async function saveItem(partnerId, data, itemId = null) {
    const fields = {
      name_ru: data.nameRu,
      name_kk: data.nameKk,
      description: data.description,
      price: data.price,
      ext_id: data.extId === undefined ? undefined : data.extId || null,
      icon: data.icon,
      active: data.active,
    };
    const set = Object.entries(fields).filter(([, v]) => v !== undefined);
    if (itemId) {
      if (!set.length) throw new RepoError('nothing_to_update');
      const { rows } = await db.query(
        `UPDATE partner_items SET ${set.map(([k], i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND partner_id = $2 RETURNING *`,
        [itemId, partnerId, ...set.map(([, v]) => v)],
      );
      if (!rows.length) throw new RepoError('unknown_item');
      return mapItem(rows[0], true);
    }
    const p = await db.query('SELECT 1 FROM partners WHERE id = $1', [partnerId]);
    if (!p.rows.length) throw new RepoError('unknown_partner');
    const id = data.id ?? `${partnerId}-${crypto.randomBytes(3).toString('hex')}`;
    try {
      const cols = ['id', 'partner_id', 'pos', ...set.map(([k]) => k)];
      const { rows } = await db.query(
        `INSERT INTO partner_items (${cols.join(', ')})
         VALUES ($1, $2, (SELECT coalesce(max(pos), -1) + 1 FROM partner_items WHERE partner_id = $2), ${set.map((_, i) => `$${i + 3}`).join(', ')})
         RETURNING *`,
        [id, partnerId, ...set.map(([, v]) => v)],
      );
      return mapItem(rows[0], true);
    } catch (e) {
      if (e?.code === '23505') throw new RepoError('item_exists');
      throw e;
    }
  }

  async function deleteItem(partnerId, itemId) {
    const { rows } = await db.query('DELETE FROM partner_items WHERE id = $1 AND partner_id = $2 RETURNING id', [itemId, partnerId]);
    if (!rows.length) throw new RepoError('unknown_item');
  }

  // ---------- заказ ----------

  /**
   * Заказ у партнёра: одна транзакция, как обычный заказ (блокировка пользователя, повтор по requestId,
   * списание со счёта, журнал денег), но без склада. Комиссия и долг партнёру фиксируются в заказе.
   * @param {Map<string, number>} merged itemId -> qty
   */
  async function placeOrder(iin, requestId, partnerId, merged) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await db.tx(async (t) => {
          const u = await t.query('SELECT balance FROM users WHERE iin = $1 FOR UPDATE', [iin]);
          if (!u.rows.length) throw new RepoError('unknown_user');
          if (requestId) {
            const prev = await t.query('SELECT id FROM orders WHERE iin = $1 AND request_id = $2', [iin, requestId]);
            if (prev.rows.length) return { orderId: prev.rows[0].id, balance: u.rows[0].balance, replay: true };
          }
          const pr = await t.query('SELECT * FROM partners WHERE id = $1 AND active', [partnerId]);
          if (!pr.rows.length) throw new RepoError('unknown_partner');
          const partner = pr.rows[0];
          const { rows: items } = await t.query(
            'SELECT * FROM partner_items WHERE partner_id = $1 AND active AND id = ANY($2::text[])',
            [partnerId, [...merged.keys()]],
          );
          const byId = new Map(items.map((i) => [i.id, i]));
          let total = 0;
          const lines = [];
          for (const [itemId, qty] of merged) {
            const it = byId.get(itemId);
            if (!it) throw new RepoError('unknown_item', { itemId });
            total += it.price * qty;
            lines.push({ it, qty });
          }
          if (total < partner.min_order) throw new RepoError('below_min_order', { minOrder: partner.min_order, total });
          const balance = u.rows[0].balance;
          if (total > balance) throw new RepoError('insufficient_funds', { balance, total });

          const commission = Math.round((total * partner.commission_bp) / 10000);
          const upd = await t.query('UPDATE users SET balance = balance - $2 WHERE iin = $1 RETURNING balance', [iin, total]);
          const orderId = crypto.randomUUID();
          const code = String(crypto.randomInt(100000, 1000000));
          await t.query(
            `INSERT INTO orders (id, iin, request_id, code, status, total, kind, partner_id, partner_name, partner_status,
                                 partner_eta, partner_updated_at, commission, payable)
             VALUES ($1,$2,$3,$4,'ready',$5,'partner',$6,$7,'new', $8, $9, $10, $11)`,
            [orderId, iin, requestId, code, total, partner.id, partner.name,
              new Date(now().getTime() + partner.eta_minutes * 60000), now(), commission, total - commission],
          );
          let pos = 0;
          for (const { it, qty } of lines) {
            await t.query(
              'INSERT INTO order_items (order_id, pos, product_id, name_ru, name_kk, price, qty) VALUES ($1,$2,$3,$4,$5,$6,$7)',
              [orderId, pos++, it.id, it.name_ru, it.name_kk, it.price, qty],
            );
          }
          await t.query(
            'INSERT INTO ledger (iin, type, amount, balance, order_id, note) VALUES ($1,$2,$3,$4,$5,$6)',
            [iin, 'order', -total, upd.rows[0].balance, orderId, partner.name],
          );
          return { orderId, balance: upd.rows[0].balance, replay: false };
        });
        return res;
      } catch (e) {
        if (e?.code === '23505' && String(e.constraint ?? e.message).includes('orders_ready_code_uq')) continue;
        throw e;
      }
    }
    throw new RepoError('try_again');
  }

  async function getOrderRow(id, x = db) {
    const { rows } = await x.query('SELECT * FROM orders WHERE id = $1 AND kind = $2', [id, 'partner']);
    if (!rows.length) throw new RepoError('unknown_order');
    return rows[0];
  }

  /**
   * Новый статус доставки. Статусы идут только вперёд (new → accepted → cooking → on_way → arrived);
   * из failed можно перейти в любой. rejected — партнёр отказал: заказ отменяется, деньги возвращаются.
   */
  async function setStatus(orderId, status, { etaMinutes = null, error = null, ref = null, source = 'admin' } = {}) {
    if (!PARTNER_STATUS_RU[status]) throw new RepoError('invalid_status');
    const o = await getOrderRow(orderId);
    if (o.status !== 'ready') throw new RepoError('order_not_ready', { status: o.status });
    if (o.partner_status === 'rejected') throw new RepoError('order_not_ready', { status: 'rejected' });
    const from = o.partner_status;
    if (status !== 'failed' && status !== 'rejected' && from !== 'failed' && STAGE[status] < STAGE[from]) {
      throw new RepoError('status_backwards', { from, to: status });
    }
    const eta = etaMinutes ? new Date(now().getTime() + etaMinutes * 60000) : null;
    await db.query(
      `UPDATE orders SET partner_status = $2, partner_updated_at = $3, partner_eta = coalesce($4, partner_eta),
              partner_error = $5, partner_ref = coalesce($6, partner_ref) WHERE id = $1`,
      [orderId, status, now(), eta, error, ref],
    );
    audit('partner_status', o.iin, { orderId, from, to: status, source });
    if (status === 'rejected') {
      await repo.cancelOrder({ id: orderId });
      audit('order_cancelled', o.iin, { total: o.total, reason: `Партнёр отказал${error ? ': ' + error : ''}` });
    }
    return getOrderRow(orderId);
  }

  /** Отправка заказа партнёру по его способу подключения. Ошибка не отменяет заказ: статус failed. */
  async function dispatch(orderId) {
    const o = await getOrderRow(orderId);
    if (o.status !== 'ready' || !['new', 'failed'].includes(o.partner_status)) return o;
    const { rows } = await db.query('SELECT * FROM partners WHERE id = $1', [o.partner_id]);
    const partner = rows[0];
    if (!partner) return setStatus(orderId, 'failed', { error: 'партнёр удалён', source: 'system' });
    if (partner.integration === 'manual') return o; // ждёт дежурного
    await db.query('UPDATE orders SET partner_attempts = partner_attempts + 1 WHERE id = $1', [orderId]);
    if (partner.integration === 'mock') {
      return setStatus(orderId, 'accepted', { ref: `mock-${o.code}`, source: 'mock' });
    }
    try {
      const url = partner.api_url;
      const key = dec(partner.api_key);
      const secret = dec(partner.webhook_secret);
      if (!url || !key || !secret) throw new Error('у партнёра не заданы адрес API, ключ или секрет подписи');
      const { rows: items } = await db.query(
        `SELECT oi.*, pi.ext_id FROM order_items oi LEFT JOIN partner_items pi ON pi.id = oi.product_id
          WHERE oi.order_id = $1 ORDER BY oi.pos`,
        [orderId],
      );
      const body = JSON.stringify({
        orderId,
        code: o.code,
        items: items.map((i) => ({ id: i.ext_id || i.product_id, name: i.name_ru, qty: i.qty, price: i.price })),
        total: o.total,
        deliveryNote: partner.delivery_note ?? '',
        etaMinutes: partner.eta_minutes,
        ...(publicUrl ? { callbackUrl: `${publicUrl.replace(/\/$/, '')}/partner-webhook/${partner.id}` } : {}),
      });
      const res = await fetchImpl(`${url.replace(/\/$/, '')}/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-SoldierMart-Signature': hmac(secret, body) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`партнёр ответил ${res.status}`);
      const j = await res.json().catch(() => ({}));
      const st = PARTNER_STAGES.includes(j?.status) && j.status !== 'new' ? j.status : 'accepted';
      return setStatus(orderId, st, {
        ref: typeof j?.id === 'string' ? j.id.slice(0, 100) : null,
        etaMinutes: Number.isInteger(j?.etaMinutes) && j.etaMinutes > 0 && j.etaMinutes < 600 ? j.etaMinutes : null,
        source: 'api',
      });
    } catch (e) {
      return setStatus(orderId, 'failed', { error: String(e?.message ?? e).slice(0, 300), source: 'api' });
    }
  }

  /** Сообщить партнёру об отмене (если он подключён по API). Ошибка не мешает отмене у нас. */
  async function notifyCancel(orderId) {
    try {
      const o = await getOrderRow(orderId);
      const { rows } = await db.query('SELECT * FROM partners WHERE id = $1', [o.partner_id]);
      const p = rows[0];
      if (!p || p.integration !== 'api' || !p.api_url || !o.partner_ref) return;
      const body = JSON.stringify({ orderId, ref: o.partner_ref });
      await fetchImpl(`${p.api_url.replace(/\/$/, '')}/orders/${encodeURIComponent(o.partner_ref)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dec(p.api_key)}`, 'X-SoldierMart-Signature': hmac(dec(p.webhook_secret), body) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      /* отмена у нас уже прошла */
    }
  }

  /**
   * Статус от партнёра. Подпись: заголовок X-SoldierMart-Signature = sha256=HMAC(тело запроса, секрет партнёра).
   * Тело: { orderId, status, etaMinutes?, message? }.
   */
  async function webhook(partnerId, rawBody, signature) {
    const { rows } = await db.query('SELECT * FROM partners WHERE id = $1', [partnerId]);
    const p = rows[0];
    const secret = p && p.integration === 'api' ? dec(p.webhook_secret) : null;
    if (!secret) throw new RepoError('forbidden');
    const expected = Buffer.from(hmac(secret, rawBody));
    const given = Buffer.from(String(signature ?? ''));
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) throw new RepoError('forbidden');
    let j;
    try {
      j = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new RepoError('invalid_input');
    }
    if (typeof j.orderId !== 'string' || !/^[0-9a-f-]{36}$/i.test(j.orderId)) throw new RepoError('invalid_input');
    if (!['accepted', 'cooking', 'on_way', 'arrived', 'rejected'].includes(j.status)) throw new RepoError('invalid_status');
    const o = await getOrderRow(j.orderId);
    if (o.partner_id !== partnerId) throw new RepoError('unknown_order');
    const etaMinutes = Number.isInteger(j.etaMinutes) && j.etaMinutes > 0 && j.etaMinutes < 600 ? j.etaMinutes : null;
    const msg = typeof j.message === 'string' ? j.message.slice(0, 300) : null;
    return setStatus(j.orderId, j.status, { etaMinutes, error: j.status === 'rejected' ? msg : null, source: 'webhook' });
  }

  /**
   * Фоновая работа: повторная отправка по API (до 3 попыток, не чаще раза в минуту)
   * и движение демо-заказов (mock) по времени.
   */
  async function tick() {
    const at = now();
    const { rows } = await db.query(
      `SELECT o.*, p.integration, p.eta_minutes FROM orders o JOIN partners p ON p.id = o.partner_id
        WHERE o.kind = 'partner' AND o.status = 'ready'`,
    );
    for (const o of rows) {
      if (o.integration === 'api' && ['new', 'failed'].includes(o.partner_status) && o.partner_attempts < 3 &&
          at.getTime() - new Date(o.partner_updated_at ?? o.created_at).getTime() >= 60_000) {
        await dispatch(o.id);
      }
      if (o.integration === 'mock') {
        if (o.partner_status === 'new') {
          await dispatch(o.id);
          continue;
        }
        const total = o.eta_minutes * 60000;
        const passed = at.getTime() - new Date(o.created_at).getTime();
        const want = passed >= total ? 'arrived' : passed >= total * 0.6 ? 'on_way' : passed >= total * 0.2 ? 'cooking' : 'accepted';
        if (STAGE[want] > STAGE[o.partner_status]) await setStatus(o.id, want, { source: 'mock' });
      }
    }
  }

  /** Сводка по партнёрам за период: заказов, на сумму, комиссия магазина, причитается партнёру. */
  async function report(from, to) {
    const { rows } = await db.query(
      `SELECT coalesce(o.partner_id, '?') AS partner_id, max(o.partner_name) AS name,
              count(*) FILTER (WHERE o.status <> 'cancelled')::int AS orders,
              coalesce(sum(o.total) FILTER (WHERE o.status <> 'cancelled'), 0)::int AS gmv,
              coalesce(sum(o.commission) FILTER (WHERE o.status <> 'cancelled'), 0)::int AS commission,
              coalesce(sum(o.payable) FILTER (WHERE o.status = 'picked_up'), 0)::int AS payable_delivered,
              coalesce(sum(o.payable) FILTER (WHERE o.status = 'ready'), 0)::int AS payable_pending,
              count(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled
         FROM orders o WHERE o.kind = 'partner' AND o.created_at >= $1 AND o.created_at < $2
        GROUP BY 1 ORDER BY gmv DESC`,
      [from, to],
    );
    const totals = rows.reduce(
      (a, r) => ({ orders: a.orders + r.orders, gmv: a.gmv + r.gmv, commission: a.commission + r.commission, payable: a.payable + r.payable_delivered }),
      { orders: 0, gmv: 0, commission: 0, payable: 0 },
    );
    return {
      partners: rows.map((r) => ({
        partnerId: r.partner_id,
        name: r.name,
        orders: r.orders,
        gmv: r.gmv,
        commission: r.commission,
        payableDelivered: r.payable_delivered,
        payablePending: r.payable_pending,
        cancelled: r.cancelled,
      })),
      totals,
    };
  }

  /** Сторонние заказы в работе (для доски в панели и подсказок). */
  async function activeOrders() {
    const { rows } = await db.query(
      `SELECT o.*, u.name AS user_name, p.integration FROM orders o
         LEFT JOIN users u ON u.iin = o.iin LEFT JOIN partners p ON p.id = o.partner_id
        WHERE o.kind = 'partner' AND o.status = 'ready' ORDER BY o.seq`,
    );
    return rows.map((o) => ({
      id: o.id,
      code: o.code,
      partnerName: o.partner_name,
      partnerStatus: o.partner_status,
      integration: o.integration ?? 'manual',
      eta: iso(o.partner_eta),
      updatedAt: iso(o.partner_updated_at),
      createdAt: iso(o.created_at),
      error: o.partner_error,
      total: o.total,
      userName: o.user_name,
    }));
  }

  return {
    list, savePartner, deletePartner, saveItem, deleteItem,
    placeOrder, dispatch, setStatus, notifyCancel, webhook, tick, report, activeOrders,
  };
}
