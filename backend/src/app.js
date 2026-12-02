import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isValidIin, maskIin } from './iin.js';
import { verifyPin } from './pin.js';
import { openDb } from './db.js';
import { createRepo, RepoError } from './repo.js';
import { seedDatabase } from './seed.js';
import { toKey } from './secret.js';
import { CATEGORIES, ICONS } from './catalog-meta.js';
import { createAssistant } from './assistant/index.js';
import { createWarehouse, SETTINGS } from './warehouse.js';
import { createAutoReceipts } from './autoreceipt.js';
import { createAnalytics, PERIODS } from './analytics.js';
import { createInsights } from './insights.js';
import { createAdminAssistant } from './admin-assistant.js';
import { isValidTimeZone } from './tz.js';
import { createPartners, PARTNER_STATUS_RU } from './partners.js';
import { DemoFaceVerifier } from './face.js';

const DEFAULTS = {
  /** Неверных ПИН подряд до блокировки аккаунта. */
  maxPinAttempts: 5,
  /** Неудачных проверок лица (без успешного входа между ними) до блокировки. */
  maxFaceAttempts: 3,
  maxFaceTemplates: 3,
  /** Сколько живёт шаг «ИИН+ПИН пройдены, ждём лицо». */
  pendingTtlMs: 2 * 60_000,
  /** Сеанс продлевается при каждом запросе; без запросов закрывается. */
  sessionTtlMs: 10 * 60_000,
  /** Лимит попыток входа с одного адреса в минуту (считается в памяти каждого сервера). */
  rateLimitPerMin: 60,
  /** Сколько проверок лица может ждать очереди нейросети на этом сервере; остальные получают 503. */
  maxFaceQueue: 4,
  /** Блокировка по ПИН временная: первая на 15 минут, каждая следующая вдвое дольше, не больше суток. */
  pinLockBaseMs: 15 * 60_000,
  pinLockMaxMs: 24 * 60 * 60_000,
  /** Верить заголовку X-Forwarded-For (только если сервер стоит за своим прокси). */
  trustProxy: false,
  /** Разрешённые источники для CORS. null = любые (только для разработки). */
  corsOrigins: null,
  /** Необязательно: { key, cert } включает HTTPS. */
  tls: null,
  /** Сообщений помощнику в минуту на один сеанс. */
  assistantPerMin: 20,
  /** Необязательная локальная модель для помощника (см. src/assistant/llm.js). */
  assistantLlm: null,
  /** Добавить демо-пользователей в пустую базу (в боевой базе должно быть false). */
  seedDemoUsers: true,
  /** Часовой пояс магазина: «сегодня», «по средам в 7–9 ч» считаются по нему. */
  timeZone: 'Asia/Almaty',
  /** Часы для тестов: () => Date. */
  now: null,
  /** Как часто автоматика склада пересчитывает расписания и готовит приёмки (0 — только по запросу). */
  automationIntervalMs: 5 * 60_000,
  /** Как часто проверять сторонние заказы: повтор отправки партнёру, демо-доставка (0 — только по запросу). */
  partnerIntervalMs: 20_000,
  /** Внешний адрес сервера (для callbackUrl партнёрам), например https://shop.unit.kz */
  publicUrl: null,
  /** Для тестов: своя функция fetch для запросов к партнёрам. */
  partnerFetch: null,
};

const CORS_BASE = {
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Max-Age': '600',
};

class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Как ошибки слоя данных выглядят для клиента. */
const REPO_STATUS = {
  unknown_product: 400,
  unknown_user: 404,
  unknown_order: 404,
  order_not_ready: 409,
  out_of_stock: 409,
  insufficient_funds: 409,
  try_again: 503,
  product_exists: 409,
  insufficient_stock: 409,
  product_in_active_orders: 409,
  invalid_value: 400,
  nothing_to_update: 400,
  unknown_receipt: 404,
  receipt_not_draft: 409,
  empty_receipt: 400,
  unknown_setting: 400,
  invalid_setting: 400,
  unknown_partner: 404,
  partner_exists: 409,
  partner_has_active_orders: 409,
  unknown_item: 400,
  item_exists: 409,
  below_min_order: 409,
  partner_not_arrived: 409,
  status_backwards: 409,
  invalid_status: 400,
  invalid_input: 400,
  forbidden: 403,
};

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();

/**
 * @param {object} options
 *  База: `db` (уже открытая) или `databaseUrl` (PostgreSQL) или `dataDir` (встроенная в папке);
 *  без всего этого база встроенная и временная, в памяти (тесты).
 */
export async function createApp(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  if (!cfg.adminKey) throw new Error('adminKey is required');

  const face = cfg.face ?? new DemoFaceVerifier();
  const ownsDb = !cfg.db;
  const db = cfg.db ?? (await openDb({ databaseUrl: cfg.databaseUrl, dataDir: cfg.dataDir }));
  const repo = createRepo(db, { secretKey: toKey(cfg.secretKey) });
  try {
    await repo.reconcileEncryption();
    await seedDatabase(db, repo, { demoUsers: cfg.seedDemoUsers });
  } catch (e) {
    if (ownsDb) await db.close();
    throw e;
  }

  if (!isValidTimeZone(cfg.timeZone)) {
    if (ownsDb) await db.close();
    throw new Error(`Неизвестный часовой пояс: ${cfg.timeZone}`);
  }
  const now = cfg.now ?? (() => new Date());
  const clock = { now, timeZone: cfg.timeZone };
  const warehouse = createWarehouse(db, clock);
  const auto = createAutoReceipts(db, warehouse, clock);
  const analytics = createAnalytics(db, clock);
  const partners = createPartners(db, repo, {
    secretKey: toKey(cfg.secretKey),
    now,
    fetchImpl: cfg.partnerFetch ?? fetch,
    publicUrl: cfg.publicUrl,
    audit: (...a) => audit(...a),
  });
  const insights = createInsights({ db, analytics, warehouse, auto, partners, now });

  /** Автоматика склада: пересчитать расписания, закрыть старые и подготовить новые автоприёмки. */
  const runAutomation = () =>
    auto.tick().catch((e) => {
      console.error('Автоматика склада:', e?.message ?? e);
      return null;
    });
  /** Сторонние заказы: повторная отправка партнёру, движение демо-доставки. */
  const runPartners = () =>
    partners.tick().catch((e) => {
      console.error('Сторонние заказы:', e?.message ?? e);
    });
  await runAutomation();

  const hits = new Map(); // ip -> { count, resetAt }
  const assistantHits = new Map(); // токен сеанса -> { count, resetAt }
  let llmInFlight = 0;
  // Модель отвечает медленно: одновременно не больше двух вопросов, остальным отвечают правила.
  const llm = cfg.assistantLlm
    ? {
        async ask(args) {
          if (llmInFlight >= 2) throw new Error('llm busy');
          llmInFlight++;
          try {
            return await cfg.assistantLlm.ask(args);
          } finally {
            llmInFlight--;
          }
        },
        async complete(args) {
          if (!cfg.assistantLlm.complete || llmInFlight >= 2) throw new Error('llm busy');
          llmInFlight++;
          try {
            return await cfg.assistantLlm.complete(args);
          } finally {
            llmInFlight--;
          }
        },
      }
    : null;
  const assistant = createAssistant({ llm });
  const adminAssistant = createAdminAssistant({ analytics, warehouse, auto, insights, partners, llm });
  let adminAssistantHits = { count: 0, resetAt: 0 };
  let faceInFlight = 0; // сколько проверок лица сейчас в работе или в очереди на этом сервере

  // ---------- вспомогательное ----------

  function audit(ev, iin, extra = {}) {
    if (!cfg.auditPath) return;
    const rec = {
      t: new Date().toISOString(),
      ev,
      ...(iin ? { iin: maskIin(iin) } : {}),
      ...extra,
    };
    try {
      fs.appendFileSync(cfg.auditPath, JSON.stringify(rec) + '\n');
    } catch {
      /* журнал не должен ломать работу сервера */
    }
  }

  /** Заголовки CORS для этого запроса. Источник отражаем только если он в списке разрешённых. */
  function corsFor(req) {
    const list = cfg.corsOrigins;
    if (!list) return { ...CORS_BASE, 'Access-Control-Allow-Origin': '*' };
    const origin = req.headers.origin;
    const h = { ...CORS_BASE, Vary: 'Origin' };
    if (origin && list.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
    return h;
  }

  function send(res, status, body) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(cfg.tls ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
      ...(res.cors ?? {}),
    });
    res.end(body === undefined ? '' : JSON.stringify(body));
    return true;
  }

  function readJson(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          if (!tooBig) {
            tooBig = true;
            chunks.length = 0; // уже набранное выбрасываем, остальное не копим
            reject(new HttpError(413, 'payload_too_large'));
          }
        } else if (!tooBig) chunks.push(c);
      });
      req.on('end', () => {
        if (tooBig) return;
        if (!chunks.length) return resolve({});
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
        } catch {
          reject(new HttpError(400, 'invalid_json'));
        }
      });
      req.on('error', reject);
    });
  }

  /** Тело запроса как есть (нужно для проверки подписи вебхука). */
  function readRaw(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          chunks.length = 0;
          reject(new HttpError(413, 'payload_too_large'));
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function clientIp(req) {
    if (cfg.trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      // Берём адрес, который дописал НАШ прокси (последний в списке); первые можно подделать.
      if (typeof fwd === 'string' && fwd) return fwd.split(',').pop().trim();
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  function rateLimit(req) {
    const ip = clientIp(req);
    const t = Date.now();
    let h = hits.get(ip);
    if (!h || h.resetAt <= t) {
      h = { count: 0, resetAt: t + 60_000 };
      hits.set(ip, h);
    }
    h.count++;
    if (h.count > cfg.rateLimitPerMin) throw new HttpError(429, 'too_many_requests');
  }

  /** Тело ответа «аккаунт заблокирован»; у временной блокировки есть время до разблокировки. */
  const lockedBody = (until) => {
    const sec = until ? Math.max(1, Math.ceil((Date.parse(until) - Date.now()) / 1000)) : undefined;
    return { status: 'locked', ...(sec ? { retryAfterSec: sec } : {}) };
  };

  async function requireSession(req) {
    const m = /^Bearer ([0-9a-f]{48})$/.exec(req.headers.authorization ?? '');
    const user = m ? await repo.touchSession(m[1], cfg.sessionTtlMs) : null; // заодно продлевает сеанс
    if (!user) throw new HttpError(401, 'session_expired');
    return { iin: user.iin, token: m[1], user };
  }

  function requireAdmin(req) {
    const given = req.headers['x-admin-key'];
    if (typeof given !== 'string' || !crypto.timingSafeEqual(sha256(given), sha256(cfg.adminKey))) {
      throw new HttpError(403, 'forbidden');
    }
  }

  const publicOrder = (o) => ({
    id: o.id,
    code: o.code,
    total: o.total,
    status: o.status,
    createdAt: o.createdAt,
    ...(o.pickedUpAt ? { pickedUpAt: o.pickedUpAt } : {}),
    ...(o.cancelledAt ? { cancelledAt: o.cancelledAt } : {}),
    kind: o.kind ?? 'shop',
    ...(o.kind === 'partner'
      ? { partnerName: o.partnerName, partnerStatus: o.partnerStatus, partnerEta: o.partnerEta }
      : {}),
    items: o.items,
  });
  const adminOrder = (o) => ({
    ...publicOrder(o),
    iin: maskIin(o.iin),
    name: o.userName,
    ...(o.kind === 'partner' ? { commission: o.commission, payable: o.payable, partnerError: o.partnerError, partnerId: o.partnerId } : {}),
  });

  /** Ошибки слоя данных -> HTTP. `overrides` меняет статус для отдельных кодов. */
  async function guard(fn, overrides = {}) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof RepoError) {
        throw new HttpError(overrides[e.code] ?? REPO_STATUS[e.code] ?? 500, e.code, e.extra);
      }
      throw e;
    }
  }

  // ---------- товары (для дежурного) ----------

  const INT_FIELDS = { price: [0, 10_000_000], stock: [0, 1_000_000] };

  /** Проверка полей товара. Лишние поля отбрасываются; при ошибке — 400 с названием поля. */
  function parseProduct(body, { create }) {
    const out = {};
    const bad = (field) => new HttpError(400, 'invalid_product', { field });
    const name = (v, field) => {
      const t = typeof v === 'string' ? v.trim() : '';
      if (t.length < 1 || t.length > 120) throw bad(field);
      return t;
    };
    if (body.nameRu !== undefined || create) out.nameRu = name(body.nameRu, 'nameRu');
    if (body.nameKk !== undefined) out.nameKk = name(body.nameKk, 'nameKk');
    if (create && out.nameKk === undefined) out.nameKk = out.nameRu; // нет казахского названия — берём русское
    if (body.category !== undefined || create) {
      if (!CATEGORIES.some((c) => c.id === body.category)) throw bad('category');
      out.category = body.category;
    }
    if (body.icon !== undefined || create) {
      const icon = body.icon ?? 'shopping_bag';
      if (!ICONS.includes(icon)) throw bad('icon');
      out.icon = icon;
    }
    for (const [k, [lo, hi]] of Object.entries(INT_FIELDS)) {
      if (body[k] === undefined && !create) continue;
      const v = body[k] ?? (k === 'stock' ? 0 : undefined);
      if (!Number.isInteger(v) || v < lo || v > hi) throw bad(k);
      out[k] = v;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') throw bad('active');
      out.active = body.active;
    }
    if (body.cost !== undefined) {
      // Закупочная цена: число или null (неизвестна).
      if (body.cost !== null && (!Number.isInteger(body.cost) || body.cost < 0 || body.cost > 10_000_000)) throw bad('cost');
      out.cost = body.cost;
    }
    if (body.minStock !== undefined) {
      if (!Number.isInteger(body.minStock) || body.minStock < 0 || body.minStock > 1_000_000) throw bad('minStock');
      out.minStock = body.minStock;
    }
    if (create && body.id !== undefined) {
      if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(body.id)) throw bad('id');
      out.id = body.id;
    }
    return out;
  }

  /** Проверка партнёра (стороннего сервиса). */
  function parsePartner(body, { create }) {
    const bad = (field) => new HttpError(400, 'invalid_partner', { field });
    const out = {};
    const str = (k, max, { required = false, min = 0 } = {}) => {
      if (body[k] === undefined && !(create && required)) return;
      const v = typeof body[k] === 'string' ? body[k].trim() : null;
      if (v === null || v.length < (required ? Math.max(1, min) : min) || v.length > max) throw bad(k);
      out[k] = v;
    };
    if (create) {
      if (typeof body.id !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(body.id)) throw bad('id');
      out.id = body.id;
    }
    str('name', 80, { required: true });
    str('description', 300);
    str('deliveryNote', 300);
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') throw bad('active');
      out.active = body.active;
    }
    if (body.commissionPercent !== undefined) {
      const v = body.commissionPercent;
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100 || Math.round(v * 100) !== v * 100) throw bad('commissionPercent');
      out.commissionPercent = v;
    }
    if (body.integration !== undefined) {
      if (!['manual', 'api', 'mock'].includes(body.integration)) throw bad('integration');
      out.integration = body.integration;
    }
    if (body.apiUrl !== undefined) {
      const v = typeof body.apiUrl === 'string' ? body.apiUrl.trim() : null;
      if (v === null || v.length > 300 || (v && !/^https?:\/\/[^\s]+$/i.test(v))) throw bad('apiUrl');
      out.apiUrl = v;
    }
    for (const k of ['apiKey', 'webhookSecret']) {
      if (body[k] === undefined) continue;
      const v = typeof body[k] === 'string' ? body[k].trim() : null;
      // секрет подписи короче 16 символов слишком легко подобрать
      if (v === null || v.length > 500 || (k === 'webhookSecret' && v && v.length < 16)) throw bad(k);
      out[k] = v;
    }
    for (const [k, lo, hi] of [['etaMinutes', 1, 600], ['minOrder', 0, 1_000_000]]) {
      if (body[k] === undefined) continue;
      if (!Number.isInteger(body[k]) || body[k] < lo || body[k] > hi) throw bad(k);
      out[k] = body[k];
    }
    return out;
  }

  /** Проверка позиции меню партнёра. */
  function parsePartnerItem(body, { create }) {
    const bad = (field) => new HttpError(400, 'invalid_item', { field });
    const out = {};
    if (create && body.id !== undefined) {
      if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(body.id)) throw bad('id');
      out.id = body.id;
    }
    for (const [k, max, req] of [['nameRu', 120, true], ['nameKk', 120, false], ['description', 300, false], ['extId', 100, false]]) {
      if (body[k] === undefined && !(create && req)) continue;
      const v = typeof body[k] === 'string' ? body[k].trim() : null;
      if (v === null || (req && !v) || v.length > max) throw bad(k);
      out[k] = v;
    }
    if (create && !out.nameKk) out.nameKk = out.nameRu;
    if (body.price !== undefined || create) {
      if (!Number.isInteger(body.price) || body.price < 1 || body.price > 1_000_000) throw bad('price');
      out.price = body.price;
    }
    if (body.icon !== undefined || create) {
      const icon = body.icon ?? 'fastfood';
      if (!ICONS.includes(icon)) throw bad('icon');
      out.icon = icon;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') throw bad('active');
      out.active = body.active;
    }
    return out;
  }

  /** Проверка приёмки. Для черновика из правки поля необязательны. */
  function parseReceipt(body, { partial = false } = {}) {
    const bad = (field) => new HttpError(400, 'invalid_receipt', { field });
    const out = {};
    if (body.supplier !== undefined || !partial) {
      const v = body.supplier ?? '';
      if (typeof v !== 'string' || v.trim().length > 120) throw bad('supplier');
      out.supplier = v.trim();
    }
    if (body.note !== undefined) {
      if (typeof body.note !== 'string' || body.note.length > 500) throw bad('note');
      out.note = body.note.trim();
    }
    if (body.receivedAt !== undefined && body.receivedAt !== null) {
      const d = new Date(body.receivedAt);
      // Приёмка «из будущего» больше чем на сутки — почти наверняка ошибка в дате.
      if (typeof body.receivedAt !== 'string' || Number.isNaN(d.getTime()) || d.getTime() > now().getTime() + 86400000) {
        throw bad('receivedAt');
      }
      out.receivedAt = d;
    }
    if (body.items !== undefined || !partial) {
      const items = body.items;
      if (!Array.isArray(items) || items.length < 1 || items.length > 100) throw bad('items');
      out.items = items.map((it, i) => {
        const f = (name) => bad(`items[${i}].${name}`);
        if (!it || typeof it.productId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(it.productId)) throw f('productId');
        if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 100_000) throw f('qty');
        if (!Number.isInteger(it.cost) || it.cost < 0 || it.cost > 10_000_000) throw f('cost');
        const np = it.newPrice ?? null;
        if (np !== null && (!Number.isInteger(np) || np < 0 || np > 10_000_000)) throw f('newPrice');
        return { productId: it.productId, qty: it.qty, cost: it.cost, newPrice: np };
      });
    }
    return out;
  }

  // ---------- вход ----------

  // Шаг 1–2: ИИН и ПИН. Успех = ещё НЕ вход, нужно пройти проверку лица.
  async function login(req, res) {
    rateLimit(req);
    const { iin, pin } = await readJson(req, 4096);
    if (!isValidIin(iin) || typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
      throw new HttpError(400, 'invalid_input');
    }

    // Заблокированный аккаунт не пускаем, даже с верным ПИН.
    const sec = await repo.getSecurity(iin);
    if (sec.locked) {
      audit('login_blocked', iin);
      return send(res, 423, lockedBody(sec.until));
    }

    const ok = await verifyPin(pin, await repo.getUser(iin));

    if (ok) {
      // Пока считался хэш, аккаунт могли заблокировать параллельные попытки:
      // результат такой проверки уже не учитываем (иначе блокировку можно
      // обойти, отправив много запросов одновременно).
      const again = await repo.getSecurity(iin);
      if (again.locked) return send(res, 423, lockedBody(again.until));
      await repo.resetPinFails(iin);
      const pendingToken = await repo.createPending(iin, cfg.pendingTtlMs);
      audit('pin_ok', iin);
      return send(res, 200, {
        status: 'ok',
        pendingToken,
        faceAttemptsLeft: cfg.maxFaceAttempts - again.faceFails,
        faceDemo: Boolean(face.isDemo),
      });
    }

    // Неизвестный ИИН считаем так же, как известный: иначе по ответам можно
    // было бы выяснить, какие ИИН существуют.
    const r = await repo.registerPinFail(iin, {
      max: cfg.maxPinAttempts,
      baseMs: cfg.pinLockBaseMs,
      maxMs: cfg.pinLockMaxMs,
    });
    if (r.locked) {
      if (!r.already) audit('account_locked', iin, { reason: 'pin', until: r.until });
      return send(res, 423, lockedBody(r.until));
    }
    audit('pin_wrong', iin, { fails: r.fails });
    return send(res, 401, { status: 'wrong', attemptsLeft: cfg.maxPinAttempts - r.fails });
  }

  // Шаг 3: лицо. Только здесь выдаётся сеанс.
  async function faceStep(req, res) {
    rateLimit(req);
    const body = await readJson(req, 3 * 1024 * 1024);
    const pendingToken =
      typeof body.pendingToken === 'string' && /^[0-9a-f]{48}$/.test(body.pendingToken)
        ? body.pendingToken
        : null;
    if (!pendingToken) throw new HttpError(401, 'session_expired');

    // Одна проверка на один шаг входа: шаг занимается атомарно (в базе), поэтому параллельные
    // запросы с тем же токеном, даже на разных серверах, не могут читать один счётчик неудач.
    const claim = await repo.claimPending(pendingToken);
    if (claim.state === 'busy') throw new HttpError(429, 'face_check_in_progress');
    if (claim.state === 'missing') throw new HttpError(401, 'session_expired');
    const iin = claim.iin;

    let consumed = false; // токен шага погашен (вход или блокировка)
    try {
      const sec = await repo.getSecurity(iin);
      if (sec.locked) {
        consumed = true;
        await repo.dropPending(pendingToken);
        return send(res, 423, { result: 'locked', locked: true });
      }
      if (typeof body.image !== 'string' || body.image.length === 0) {
        throw new HttpError(400, 'invalid_input');
      }
      // Нейросеть работает по очереди; длинную очередь не копим, чтобы сервер нельзя было завалить снимками.
      if (faceInFlight >= cfg.maxFaceQueue) throw new HttpError(503, 'busy', { retryAfterSec: 2 });

      let result;
      faceInFlight++;
      try {
        // Снимок живёт только в памяти на время проверки и нигде не сохраняется.
        result = await face.verify({
          iin,
          image: Buffer.from(body.image, 'base64'),
          templates: await repo.listTemplates(iin),
        });
      } catch {
        result = 'error';
      } finally {
        faceInFlight--;
      }

      // Пока шла проверка, аккаунт могли заблокировать.
      if ((await repo.getSecurity(iin)).locked) {
        consumed = true;
        await repo.dropPending(pendingToken);
        return send(res, 423, { result: 'locked', locked: true });
      }

      if (result === 'match') {
        await repo.resetOnLogin(iin);
        consumed = true;
        const sessionToken = await repo.completeLogin(pendingToken, iin, cfg.sessionTtlMs);
        const user = await repo.getUser(iin);
        audit('login_ok', iin);
        return send(res, 200, {
          result: 'match',
          sessionToken,
          user: { name: user.name, unit: user.unit },
          balance: user.balance,
          favorites: await repo.listFavorites(iin),
        });
      }

      if (result === 'noMatch') {
        // Верные ИИН и ПИН, но чужое лицо: возможна кража аккаунта.
        // Счётчик не обнуляется новым входом, ПИН нельзя пробовать с лицом бесконечно.
        const r = await repo.registerFaceFail(iin, { max: cfg.maxFaceAttempts });
        if (r.locked) {
          consumed = true;
          await repo.dropPending(pendingToken);
          audit('account_locked', iin, { reason: 'face' });
          return send(res, 423, { result: 'noMatch', locked: true });
        }
        audit('face_fail', iin, { fails: r.fails });
        return send(res, 200, { result: 'noMatch', attemptsLeft: cfg.maxFaceAttempts - r.fails });
      }

      // noFace / error не считаются попыткой (плохой свет, сбой камеры).
      const safe = result === 'noFace' ? 'noFace' : 'error';
      return send(res, 200, {
        result: safe,
        attemptsLeft: cfg.maxFaceAttempts - sec.faceFails,
      });
    } finally {
      if (!consumed) await repo.releasePending(pendingToken).catch(() => {});
    }
  }

  // ---------- каталог, избранное, заказы ----------

  async function setFavorite(session, productId, value) {
    try {
      return { favorites: await repo.setFavorite(session.iin, productId, value) };
    } catch (e) {
      if (e instanceof RepoError && e.code === 'unknown_product') throw new HttpError(404, 'unknown_product');
      throw e;
    }
  }

  async function placeOrder(session, body) {
    const { iin } = session;
    const requestId =
      typeof body.requestId === 'string' && body.requestId.length > 0 && body.requestId.length <= 64
        ? body.requestId
        : null;

    const items = body.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
      throw new HttpError(400, 'invalid_items');
    }
    const merged = new Map();
    for (const it of items) {
      if (
        !it ||
        typeof it.productId !== 'string' ||
        !Number.isInteger(it.qty) ||
        it.qty < 1 ||
        it.qty > 99
      ) {
        throw new HttpError(400, 'invalid_items');
      }
      merged.set(it.productId, (merged.get(it.productId) ?? 0) + it.qty);
    }

    // Цены и остатки берутся только из базы, от клиента принимаем лишь «что и сколько».
    // Повтор того же запроса (например, после обрыва связи) не списывает деньги дважды.
    const r = await guard(() => repo.placeOrder(iin, requestId, merged));
    if (!r.replay) audit('order', iin, { total: r.order.total, items: r.order.items.length });
    return { order: publicOrder(r.order), balance: r.balance, replay: r.replay };
  }

  // ---------- склад, аналитика, подсказки ----------

  /** Маршруты /admin/* для склада и аналитики. Возвращает undefined, если путь не их. */
  async function routeWarehouse(req, res, url, p, m) {
    const settings = () => warehouse.getSettings();

    // ---- сторонние сервисы ----
    if (m === 'GET' && p === '/admin/partners') {
      return send(res, 200, { partners: await partners.list({ admin: true }), icons: ICONS, statuses: PARTNER_STATUS_RU });
    }
    if (m === 'POST' && p === '/admin/partners') {
      const input = parsePartner(await readJson(req, 16 * 1024), { create: true });
      const partner = await guard(() => partners.savePartner(input));
      audit('partner_created', null, { id: partner.id });
      return send(res, 201, { partner });
    }
    const pm = /^\/admin\/partners\/([a-z0-9_-]{1,32})(?:\/items(?:\/([A-Za-z0-9_-]{1,40}))?)?$/.exec(p);
    if (pm) {
      const [, pid, itemId] = pm;
      const isItems = p.includes('/items');
      if (!isItems && m === 'PUT') {
        const input = parsePartner(await readJson(req, 16 * 1024), { create: false });
        const partner = await guard(() => partners.savePartner(input, pid));
        audit('partner_updated', null, { id: pid, fields: Object.keys(input).filter((k) => !/key|secret/i.test(k)) });
        return send(res, 200, { partner });
      }
      if (!isItems && m === 'DELETE') {
        await guard(() => partners.deletePartner(pid));
        audit('partner_deleted', null, { id: pid });
        return send(res, 200, { ok: true });
      }
      if (isItems && !itemId && m === 'POST') {
        const input = parsePartnerItem(await readJson(req, 8192), { create: true });
        const item = await guard(() => partners.saveItem(pid, input));
        return send(res, 201, { item });
      }
      if (isItems && itemId && m === 'PUT') {
        const input = parsePartnerItem(await readJson(req, 8192), { create: false });
        const item = await guard(() => partners.saveItem(pid, input, itemId), { unknown_item: 404 });
        return send(res, 200, { item });
      }
      if (isItems && itemId && m === 'DELETE') {
        await guard(() => partners.deleteItem(pid, itemId), { unknown_item: 404 });
        return send(res, 200, { ok: true });
      }
    }
    if (m === 'GET' && p === '/admin/partner-orders') {
      await runPartners();
      return send(res, 200, { orders: await partners.activeOrders(), statuses: PARTNER_STATUS_RU });
    }
    if (m === 'GET' && p === '/admin/partner-report') {
      const period = url.searchParams.get('period') ?? '30d';
      if (!PERIODS[period]) throw new HttpError(400, 'invalid_period');
      const rg = analytics.range(period);
      return send(res, 200, { period, label: rg.label, ...(await partners.report(rg.from, rg.to)) });
    }
    const po = /^\/admin\/orders\/([0-9a-f-]{36})\/(partner-status|partner-send)$/i.exec(p);
    if (po && m === 'POST') {
      if (po[2] === 'partner-send') {
        await guard(() => partners.dispatch(po[1]), { unknown_order: 404 });
      } else {
        const { status } = await readJson(req, 4096);
        if (!['accepted', 'cooking', 'on_way', 'arrived', 'rejected'].includes(status)) throw new HttpError(400, 'invalid_status');
        await guard(() => partners.setStatus(po[1], status, { source: 'admin' }), { unknown_order: 404 });
      }
      const [order] = (await repo.listOrders({ status: 'all', kind: 'partner', limit: 500 })).filter((o) => o.id === po[1]);
      return send(res, 200, { order: order ? adminOrder(order) : null });
    }

    if (m === 'GET' && p === '/admin/dashboard') {
      await runAutomation();
      const [today, week, tips, deliveries, drafts] = await Promise.all([
        analytics.todayTotals(),
        analytics.weekCompare(),
        insights.build(),
        auto.upcoming(3),
        warehouse.listReceipts({ status: 'draft', limit: 20 }),
      ]);
      const daily = await analytics.daily(analytics.range('30d'));
      const wk = analytics.range('7d');
      const [partnerWeek, partnerActive] = await Promise.all([partners.report(wk.from, wk.to), partners.activeOrders()]);
      return send(res, 200, {
        today, week, insights: tips, deliveries, drafts, daily, timeZone: cfg.timeZone,
        partners: { week: partnerWeek.totals, active: partnerActive.length },
      });
    }
    if (m === 'GET' && p === '/admin/analytics') {
      const period = url.searchParams.get('period') ?? '30d';
      if (!PERIODS[period]) throw new HttpError(400, 'invalid_period');
      const rg = analytics.range(period);
      const [ov, partnerReport] = await Promise.all([analytics.overview(period, await settings()), partners.report(rg.from, rg.to)]);
      return send(res, 200, { ...ov, partners: partnerReport });
    }
    if (m === 'GET' && p === '/admin/insights') {
      await runAutomation();
      return send(res, 200, { insights: await insights.build() });
    }
    if (m === 'POST' && p === '/admin/assistant') {
      const { message } = await readJson(req, 4096);
      const text = typeof message === 'string' ? message.trim() : '';
      if (text.length < 1 || text.length > 500) throw new HttpError(400, 'invalid_input');
      const t = Date.now();
      if (adminAssistantHits.resetAt <= t) adminAssistantHits = { count: 0, resetAt: t + 60_000 };
      if (++adminAssistantHits.count > 60) throw new HttpError(429, 'too_many_requests');
      return send(res, 200, await adminAssistant.answer(text));
    }

    // приёмки
    if (m === 'GET' && p === '/admin/receipts') {
      await runAutomation();
      const status = url.searchParams.get('status');
      if (status && !['draft', 'posted', 'cancelled', 'expired'].includes(status)) throw new HttpError(400, 'invalid_status');
      const [receipts, suppliers] = await Promise.all([warehouse.listReceipts({ status }), warehouse.listSuppliers()]);
      return send(res, 200, { receipts, suppliers });
    }
    if (m === 'POST' && p === '/admin/receipts') {
      const body = await readJson(req, 64 * 1024);
      const input = parseReceipt(body);
      let { receipt } = await guard(() => warehouse.createReceipt(input), { unknown_product: 400 });
      audit('receipt_created', null, { id: receipt.id, items: receipt.items.length });
      if (body.post === true) {
        ({ receipt } = await guard(() => warehouse.postReceipt(receipt.id)));
        audit('receipt_posted', null, { id: receipt.id, total: receipt.totalCost });
        await runAutomation();
      }
      return send(res, 201, { receipt });
    }
    const rc = /^\/admin\/receipts\/([0-9a-f-]{36})(\/post|\/cancel)?$/i.exec(p);
    if (rc) {
      const id = rc[1];
      if (!rc[2] && m === 'GET') return send(res, 200, { receipt: await guard(() => warehouse.getReceipt(id)) });
      if (!rc[2] && m === 'PUT') {
        const input = parseReceipt(await readJson(req, 64 * 1024), { partial: true });
        const receipt = await guard(() => warehouse.updateReceipt(id, input), { unknown_product: 400 });
        return send(res, 200, { receipt });
      }
      if (rc[2] === '/post' && m === 'POST') {
        const { receipt } = await guard(() => warehouse.postReceipt(id));
        audit('receipt_posted', null, { id, total: receipt.totalCost });
        const result = await runAutomation(); // приёмка могла дать новое расписание
        return send(res, 200, { receipt, newPatterns: result?.activated ?? [] });
      }
      if (rc[2] === '/cancel' && m === 'POST') {
        const receipt = await guard(() => warehouse.cancelReceipt(id));
        audit('receipt_cancelled', null, { id });
        return send(res, 200, { receipt });
      }
    }

    // расписания поставок
    if (m === 'GET' && p === '/admin/receipt-patterns') {
      await runAutomation();
      return send(res, 200, { patterns: await auto.listPatterns(), settings: await settings() });
    }
    const rp = /^\/admin\/receipt-patterns\/(\d{1,9})$/.exec(p);
    if (rp && m === 'POST') {
      const { status } = await readJson(req, 4096);
      if (!['active', 'dismissed'].includes(status)) throw new HttpError(400, 'invalid_status');
      if (!(await auto.setPatternStatus(Number(rp[1]), status))) throw new HttpError(404, 'unknown_pattern');
      audit('pattern_status', null, { id: Number(rp[1]), status });
      if (status === 'active') await runAutomation();
      return send(res, 200, { patterns: await auto.listPatterns() });
    }
    if (m === 'GET' && p === '/admin/expected') {
      await runAutomation();
      const days = Math.min(14, Math.max(1, Number(url.searchParams.get('days')) || 7));
      return send(res, 200, { deliveries: await auto.upcoming(days) });
    }

    // дозаказ
    if (m === 'GET' && p === '/admin/reorder') {
      return send(res, 200, { items: await warehouse.reorderSuggestions(await settings()) });
    }
    if (m === 'POST' && p === '/admin/reorder/receipts') {
      const receipts = await warehouse.createReorderReceipts(await settings());
      audit('reorder_created', null, { receipts: receipts.length });
      return send(res, 201, { receipts });
    }

    // журналы
    if (m === 'GET' && p === '/admin/movements') {
      const productId = url.searchParams.get('productId');
      if (productId !== null && !/^[A-Za-z0-9_-]{1,32}$/.test(productId)) throw new HttpError(400, 'invalid_input');
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
      return send(res, 200, { movements: await warehouse.listMovements({ productId, limit }) });
    }
    if (m === 'GET' && p === '/admin/price-history') {
      const productId = url.searchParams.get('productId') ?? '';
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(productId)) throw new HttpError(400, 'invalid_input');
      return send(res, 200, { history: await warehouse.priceHistory(productId) });
    }

    // цены по наценке
    if (m === 'GET' && p === '/admin/prices/markup') {
      const s = await settings();
      const raw = url.searchParams.get('percent');
      const percent = raw === null ? s.markupPercent : Number(raw);
      if (!Number.isInteger(percent) || percent < 0 || percent > 500) throw new HttpError(400, 'invalid_input');
      return send(res, 200, { percent, items: await warehouse.markupSuggestions(percent) });
    }
    if (m === 'POST' && p === '/admin/prices/apply') {
      const { items } = await readJson(req, 64 * 1024);
      if (!Array.isArray(items) || items.length < 1 || items.length > 500) throw new HttpError(400, 'invalid_input');
      for (const it of items) {
        if (!it || typeof it.productId !== 'string' || !Number.isInteger(it.price) || it.price < 0 || it.price > 10_000_000) {
          throw new HttpError(400, 'invalid_input');
        }
      }
      const updated = [];
      for (const it of items) {
        updated.push(await guard(() => repo.updateProduct(it.productId, { price: it.price, priceReason: 'markup' }), { unknown_product: 404 }));
      }
      audit('prices_applied', null, { count: updated.length });
      return send(res, 200, { products: updated });
    }

    // настройки
    if (m === 'GET' && p === '/admin/settings') {
      return send(res, 200, { settings: await settings(), meta: SETTINGS, timeZone: cfg.timeZone });
    }
    if (m === 'PUT' && p === '/admin/settings') {
      const body = await readJson(req, 8192);
      if (!body || typeof body !== 'object' || !Object.keys(body).length) throw new HttpError(400, 'invalid_input');
      const updated = await guard(() => warehouse.updateSettings(body));
      audit('settings_updated', null, { keys: Object.keys(body) });
      await runAutomation();
      return send(res, 200, { settings: updated, meta: SETTINGS, timeZone: cfg.timeZone });
    }
    return undefined;
  }

  // ---------- маршрутизация ----------

  const enrollPage = fs.readFileSync(new URL('../public/enroll.html', import.meta.url));
  const panelPage = fs.readFileSync(new URL('../public/panel.html', import.meta.url));
  const ORDER_STATUSES = new Set(['ready', 'picked_up', 'cancelled', 'all']);

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const m = req.method;

    if (m === 'OPTIONS') {
      res.writeHead(204, res.cors);
      return res.end();
    }
    if (m === 'GET' && p === '/health') {
      // Для балансировщика: сервер жив и видит базу.
      try {
        await db.query('SELECT 1');
      } catch {
        return send(res, 503, { ok: false });
      }
      return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/') {
      // Голый адрес сервера открывают чаще всего, отправляем сразу в панель дежурного.
      res.writeHead(302, { Location: '/panel', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (m === 'GET' && p === '/enroll') {
      // Страница регистрации лица. Сама по себе безвредна: всё делают запросы /admin/* с ключом.
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(enrollPage);
    }
    if (m === 'GET' && (p === '/panel' || p.startsWith('/panel/'))) {
      // Панель дежурного (одна страница для ПК и телефона). Сама по себе без секретов:
      // все данные идут запросами /admin/* с ключом.
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      return res.end(panelPage);
    }

    const wh = /^\/partner-webhook\/([a-z0-9_-]{1,32})$/.exec(p);
    if (wh && m === 'POST') {
      rateLimit(req);
      const raw = await readRaw(req, 16 * 1024);
      const order = await guard(() => partners.webhook(wh[1], raw, req.headers['x-soldiermart-signature']), { unknown_order: 404 });
      return send(res, 200, { ok: true, status: order.partner_status });
    }

    if (m === 'POST' && p === '/api/login') return login(req, res);
    if (m === 'POST' && p === '/api/face') return faceStep(req, res);

    if (p.startsWith('/admin/')) {
      requireAdmin(req);
      if (m === 'GET' && p === '/admin/locked') {
        return send(res, 200, { locked: await repo.listLocked() });
      }
      if (m === 'POST' && p === '/admin/unlock') {
        const { iin } = await readJson(req, 4096);
        if (!isValidIin(iin)) throw new HttpError(400, 'invalid_input');
        const wasLocked = await repo.unlock(iin);
        audit('account_unlocked', iin);
        return send(res, 200, { ok: true, wasLocked });
      }
      if (m === 'POST' && p === '/admin/enroll') {
        // Регистрация эталона лица: сервер сохраняет только числовой шаблон, снимок выбрасывается.
        if (typeof face.extract !== 'function') throw new HttpError(501, 'face_demo_mode');
        const body = await readJson(req, 3 * 1024 * 1024);
        if (!isValidIin(body.iin) || !(await repo.getUser(body.iin))) throw new HttpError(404, 'unknown_user');
        if (typeof body.image !== 'string' || body.image.length === 0) {
          throw new HttpError(400, 'invalid_input');
        }
        const r = await face.extract(Buffer.from(body.image, 'base64'));
        if (r.status !== 'ok') throw new HttpError(422, 'face_' + r.status);
        const templates = await repo.addTemplate(body.iin, r.descriptor, {
          replace: body.replace === true,
          keep: cfg.maxFaceTemplates,
        });
        audit('face_enrolled', body.iin, { templates });
        return send(res, 200, { ok: true, templates });
      }
      if (m === 'GET' && p === '/admin/orders') {
        // status: ready (по умолчанию) | picked_up | cancelled | all; iin: история одного человека.
        const status = url.searchParams.get('status') ?? 'ready';
        if (!ORDER_STATUSES.has(status)) throw new HttpError(400, 'invalid_status');
        const iin = url.searchParams.get('iin');
        if (iin !== null && !isValidIin(iin)) throw new HttpError(400, 'invalid_input');
        const kind = url.searchParams.get('kind') ?? 'all';
        if (!['all', 'shop', 'partner'].includes(kind)) throw new HttpError(400, 'invalid_input');
        if (iin) audit('admin_view_orders', iin); // кто смотрел чужую историю, остаётся в журнале
        await runPartners();
        const list = await repo.listOrders({ status, iin, kind });
        return send(res, 200, { orders: list.map(adminOrder) });
      }
      if (m === 'GET' && p === '/admin/products') {
        return send(res, 200, { products: await repo.listAllProducts(), categories: CATEGORIES, icons: ICONS });
      }
      if (m === 'POST' && p === '/admin/products') {
        const input = parseProduct(await readJson(req, 8192), { create: true });
        const product = await guard(() => repo.createProduct({ ...input, active: input.active ?? true }));
        audit('product_created', null, { id: product.id });
        return send(res, 201, { product });
      }
      const prod = /^\/admin\/products\/([A-Za-z0-9_-]{1,32})(\/stock)?$/.exec(p);
      if (prod) {
        const id = prod[1];
        const notFound = { unknown_product: 404 };
        if (prod[2] && m === 'POST') {
          // Приход (+) или списание (−) остатка.
          const { delta, note } = await readJson(req, 4096);
          if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1_000_000) {
            throw new HttpError(400, 'invalid_product', { field: 'delta' });
          }
          const why = typeof note === 'string' && note.trim() ? note.trim().slice(0, 200) : null;
          const product = await guard(() => repo.adjustStock(id, delta, why), notFound);
          audit('product_stock', null, { id, delta });
          return send(res, 200, { product });
        }
        if (!prod[2] && m === 'PUT') {
          const patch = parseProduct(await readJson(req, 8192), { create: false });
          const product = await guard(() => repo.updateProduct(id, patch), notFound);
          audit('product_updated', null, { id, fields: Object.keys(patch) });
          return send(res, 200, { product });
        }
        if (!prod[2] && m === 'DELETE') {
          await guard(() => repo.deleteProduct(id), notFound);
          audit('product_deleted', null, { id });
          return send(res, 200, { ok: true });
        }
      }
      const adminRoute = await routeWarehouse(req, res, url, p, m);
      if (adminRoute !== undefined) return adminRoute;
      if (m === 'GET' && p === '/admin/users') {
        // Поиск человека по части имени или ИИН (для просмотра истории и пополнения).
        const users = await repo.searchUsers((url.searchParams.get('q') ?? '').trim());
        return send(res, 200, { users });
      }
      if (m === 'POST' && p === '/admin/orders/pickup') {
        const o = await guard(async () => repo.pickupOrder(await readJson(req, 4096)));
        audit('order_picked_up', o.iin, { total: o.total });
        return send(res, 200, { order: adminOrder(o) });
      }
      if (m === 'POST' && p === '/admin/orders/cancel') {
        const body = await readJson(req, 4096);
        // Причина отмены необязательна для запроса, но панель всегда её спрашивает; пишется в журнал.
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : null;
        const r = await guard(async () => repo.cancelOrder(body));
        audit('order_cancelled', r.order.iin, { total: r.order.total, ...(reason ? { reason } : {}) });
        if (r.order.kind === 'partner') partners.notifyCancel(r.order.id); // сообщаем партнёру, не дожидаясь
        return send(res, 200, { order: adminOrder(r.order), balance: r.balance });
      }
      if (m === 'POST' && p === '/admin/balance') {
        // Пополнение (или списание при отрицательной сумме) баланса дежурным.
        const { iin, amount, note } = await readJson(req, 4096);
        if (!isValidIin(iin) || !(await repo.getUser(iin))) throw new HttpError(404, 'unknown_user');
        if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1_000_000) {
          throw new HttpError(400, 'invalid_amount');
        }
        const balance = await guard(() =>
          repo.adjustBalance(iin, amount, typeof note === 'string' && note ? note.slice(0, 200) : null),
        );
        audit('balance_adjusted', iin, { amount });
        return send(res, 200, { balance });
      }
      if (m === 'GET' && p === '/admin/ledger') {
        const iin = url.searchParams.get('iin');
        const rows = await repo.listLedger(iin || null);
        return send(res, 200, { ledger: rows.map((r) => ({ ...r, iin: maskIin(r.iin) })) });
      }
      if (m === 'GET' && p === '/admin/enrolled') {
        const out = (await repo.listEnrolled()).map((u) => ({
          iin: maskIin(u.iin),
          name: u.name,
          templates: u.templates,
        }));
        return send(res, 200, { users: out });
      }
      if (m === 'POST' && p === '/admin/unenroll') {
        const { iin } = await readJson(req, 4096);
        if (!isValidIin(iin)) throw new HttpError(400, 'invalid_input');
        await repo.deleteTemplates(iin);
        audit('face_unenrolled', iin);
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'not_found');
    }

    if (p.startsWith('/api/')) {
      const session = await requireSession(req);

      if (m === 'GET' && p === '/api/catalog') {
        return send(res, 200, { products: await repo.listProducts() });
      }
      if (m === 'GET' && p === '/api/me') {
        return send(res, 200, {
          user: { name: session.user.name, unit: session.user.unit },
          balance: session.user.balance,
          favorites: await repo.listFavorites(session.iin),
        });
      }
      const fav = /^\/api\/favorites\/([A-Za-z0-9_-]{1,32})$/.exec(p);
      if (fav && (m === 'PUT' || m === 'DELETE')) {
        return send(res, 200, await setFavorite(session, fav[1], m === 'PUT'));
      }
      if (m === 'GET' && p === '/api/partners') {
        return send(res, 200, { partners: await partners.list() });
      }
      if (m === 'POST' && p === '/api/partner-orders') {
        const body = await readJson(req, 16 * 1024);
        const partnerId = typeof body.partnerId === 'string' && /^[a-z0-9_-]{1,32}$/.test(body.partnerId) ? body.partnerId : null;
        if (!partnerId) throw new HttpError(400, 'unknown_partner');
        const requestId =
          typeof body.requestId === 'string' && body.requestId.length > 0 && body.requestId.length <= 64 ? body.requestId : null;
        if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 30) throw new HttpError(400, 'invalid_items');
        const merged = new Map();
        for (const it of body.items) {
          if (!it || typeof it.itemId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(it.itemId) ||
              !Number.isInteger(it.qty) || it.qty < 1 || it.qty > 20) {
            throw new HttpError(400, 'invalid_items');
          }
          merged.set(it.itemId, (merged.get(it.itemId) ?? 0) + it.qty);
        }
        const r = await guard(() => partners.placeOrder(session.iin, requestId, partnerId, merged), { unknown_partner: 404 });
        if (!r.replay) {
          audit('partner_order', session.iin, { partnerId, orderId: r.orderId });
          // Отправляем партнёру сразу; ответ терминалу не ждёт дольше 3 секунд (дальше — фоновые повторы).
          await Promise.race([partners.dispatch(r.orderId).catch(() => {}), new Promise((ok) => setTimeout(ok, 3000))]);
        }
        const order = (await repo.listUserOrders(session.iin, 10)).find((o) => o.id === r.orderId);
        return send(res, r.replay ? 200 : 201, { order: publicOrder(order), balance: r.balance, replay: r.replay });
      }
      if (m === 'GET' && p === '/api/orders') {
        await runPartners(); // свежие статусы доставки
        // Только заказы владельца сеанса: ИИН берётся из токена, не из запроса.
        const mine = await repo.listUserOrders(session.iin, 50);
        return send(res, 200, { orders: mine.map(publicOrder) });
      }
      if (m === 'POST' && p === '/api/orders') {
        const body = await readJson(req, 16 * 1024);
        const result = await placeOrder(session, body);
        return send(res, result.replay ? 200 : 201, result);
      }
      if (m === 'POST' && p === '/api/assistant') {
        const body = await readJson(req, 4096);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (message.length < 1 || message.length > 300) throw new HttpError(400, 'invalid_input');
        const now = Date.now();
        let h = assistantHits.get(session.token);
        if (!h || h.resetAt <= now) {
          h = { count: 0, resetAt: now + 60_000 };
          assistantHits.set(session.token, h);
        }
        if (++h.count > cfg.assistantPerMin) throw new HttpError(429, 'too_many_requests');
        const [products, orders] = await Promise.all([repo.listProducts(), repo.listUserOrders(session.iin, 5)]);
        const result = await assistant.answer({
          lang: body.lang === 'kk' ? 'kk' : 'ru',
          message,
          products,
          user: { name: session.user.name, balance: session.user.balance },
          orders,
        });
        return send(res, 200, result);
      }
      if (m === 'POST' && p === '/api/logout') {
        await repo.deleteSession(session.token);
        audit('logout', session.iin);
        return send(res, 200, { ok: true });
      }
    }

    throw new HttpError(404, 'not_found');
  }

  const handler = async (req, res) => {
    res.cors = corsFor(req);
    try {
      await route(req, res);
    } catch (e) {
      if (e instanceof HttpError) {
        if (!res.headersSent) send(res, e.status, { error: e.code, ...e.extra });
        // Слишком большое тело: не читаем остаток, закрываем соединение после ответа.
        if (e.status === 413) res.once('finish', () => req.destroy());
        return;
      }
      console.error('Ошибка сервера:', e?.message ?? e);
      if (!res.headersSent) send(res, 500, { error: 'server_error' });
    }
  };
  const server = cfg.tls ? https.createServer(cfg.tls, handler) : http.createServer(handler);

  // Чистим просроченные сеансы и счётчики запросов.
  const automation = setInterval(() => {
    if (cfg.automationIntervalMs > 0) runAutomation();
  }, Math.max(cfg.automationIntervalMs, 60_000));
  automation.unref();
  const partnerTimer = setInterval(() => {
    if (cfg.partnerIntervalMs > 0) runPartners();
  }, Math.max(cfg.partnerIntervalMs, 5_000));
  partnerTimer.unref();

  const gc = setInterval(() => {
    const t = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
    for (const [k, v] of assistantHits) if (v.resetAt <= t) assistantHits.delete(k);
    repo.gc().catch((e) => console.error('Очистка сеансов:', e?.message ?? e));
  }, 60_000);
  gc.unref();

  return {
    server,
    db,
    repo,
    warehouse,
    auto,
    analytics,
    insights,
    partners,
    runAutomation,
    runPartners,
    async close() {
      clearInterval(gc);
      clearInterval(automation);
      clearInterval(partnerTimer);
      if (server.listening) {
        await new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      }
      if (ownsDb) await db.close();
    },
  };
}
