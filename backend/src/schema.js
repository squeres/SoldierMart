/**
 * Схема базы PostgreSQL. Миграции применяются по порядку при старте сервера
 * и записываются в `schema_version`. Уже применённые миграции НЕ редактируем:
 * любое изменение схемы добавляется новой миграцией в конец списка.
 *
 * Деньги и остатки хранятся целыми числами (тенге, штуки). CHECK-условия
 * не дают уйти в минус, даже если ошибка в коде или два сервера пишут одновременно.
 */
export const MIGRATIONS = [
  {
    version: 1,
    sql: `
CREATE TABLE users (
  iin         text PRIMARY KEY CHECK (iin ~ '^[0-9]{12}$'),
  name        text NOT NULL,
  unit        text NOT NULL,
  balance     integer NOT NULL CHECK (balance >= 0),
  pin_salt    text NOT NULL,
  pin_hash    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id        text PRIMARY KEY,
  pos       integer NOT NULL,
  name_ru   text NOT NULL,
  name_kk   text NOT NULL,
  category  text NOT NULL,
  price     integer NOT NULL CHECK (price >= 0),
  icon      text NOT NULL,
  stock     integer NOT NULL CHECK (stock >= 0)
);

CREATE TABLE favorites (
  iin         text NOT NULL REFERENCES users(iin) ON DELETE CASCADE,
  product_id  text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  PRIMARY KEY (iin, product_id)
);

CREATE TABLE orders (
  id            uuid PRIMARY KEY,
  seq           integer GENERATED ALWAYS AS IDENTITY, -- строгий порядок создания (время может совпасть)
  iin           text NOT NULL REFERENCES users(iin),
  request_id    text,
  code          text NOT NULL,
  status        text NOT NULL CHECK (status IN ('ready', 'picked_up', 'cancelled')),
  total         integer NOT NULL CHECK (total >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  picked_up_at  timestamptz,
  cancelled_at  timestamptz
);
-- Повтор того же запроса (обрыв связи) не создаёт второй заказ, даже при гонке двух серверов.
CREATE UNIQUE INDEX orders_request_uq ON orders (iin, request_id) WHERE request_id IS NOT NULL;
-- Среди ожидающих выдачи коды не повторяются.
CREATE UNIQUE INDEX orders_ready_code_uq ON orders (code) WHERE status = 'ready';
CREATE INDEX orders_iin_seq_ix ON orders (iin, seq DESC);
CREATE INDEX orders_status_seq_ix ON orders (status, seq DESC);

CREATE TABLE order_items (
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  pos         integer NOT NULL,
  product_id  text NOT NULL,
  name_ru     text NOT NULL,
  name_kk     text NOT NULL,
  price       integer NOT NULL,
  qty         integer NOT NULL CHECK (qty > 0),
  PRIMARY KEY (order_id, pos)
);

-- Журнал движения денег. Только добавляется, строки не меняются.
CREATE TABLE ledger (
  id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  t         timestamptz NOT NULL DEFAULT now(),
  iin       text NOT NULL,
  type      text NOT NULL,
  amount    integer NOT NULL,
  balance   integer NOT NULL,
  order_id  uuid,
  note      text
);
CREATE INDEX ledger_iin_id_ix ON ledger (iin, id DESC);

-- Эталоны лица. descriptor зашифрован (v1:...) или, без ключа, обычный JSON.
CREATE TABLE face_templates (
  iin         text NOT NULL REFERENCES users(iin) ON DELETE CASCADE,
  pos         integer NOT NULL,
  descriptor  text NOT NULL,
  PRIMARY KEY (iin, pos)
);

-- Счётчики неудач и блокировки. Строка может быть и для неизвестного ИИН
-- (иначе по ответам сервера можно было бы узнать, какие ИИН существуют).
CREATE TABLE security (
  iin            text PRIMARY KEY,
  pin_fails      integer NOT NULL DEFAULT 0,
  face_fails     integer NOT NULL DEFAULT 0,
  strikes        integer NOT NULL DEFAULT 0,
  locked_at      timestamptz,
  locked_reason  text,
  locked_until   timestamptz
);

-- Токены хранятся только в виде хэша SHA-256: утечка базы не даёт готовых сеансов.
CREATE TABLE pending_logins (
  token_hash  text PRIMARY KEY,
  iin         text NOT NULL,
  expires_at  timestamptz NOT NULL,
  busy        boolean NOT NULL DEFAULT false
);

CREATE TABLE sessions (
  token_hash  text PRIMARY KEY,
  iin         text NOT NULL REFERENCES users(iin) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_expires_ix ON sessions (expires_at);
CREATE INDEX pending_expires_ix ON pending_logins (expires_at);
`,
  },
  {
    version: 2,
    sql: `
-- Скрытый товар не виден в приложении и не продаётся, но остаётся в базе (история заказов, возврат).
ALTER TABLE products ADD COLUMN active boolean NOT NULL DEFAULT true;
ALTER TABLE products ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
`,
  },
  {
    version: 3,
    sql: `
-- Склад: себестоимость (средняя закупочная цена) и порог «мало» для дозаказа.
ALTER TABLE products ADD COLUMN cost integer CHECK (cost >= 0);
ALTER TABLE products ADD COLUMN min_stock integer NOT NULL DEFAULT 0 CHECK (min_stock >= 0);
-- Себестоимость на момент продажи: прибыль считается по ней, а не по сегодняшней.
ALTER TABLE order_items ADD COLUMN cost integer;

CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Каждое изменение остатка: продажа, отмена, приёмка, ручная правка. Только добавляется.
CREATE TABLE stock_movements (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  t            timestamptz NOT NULL DEFAULT now(),
  product_id   text NOT NULL,
  delta        integer NOT NULL,
  stock_after  integer NOT NULL,
  reason       text NOT NULL CHECK (reason IN ('initial', 'receipt', 'order', 'cancel', 'adjust')),
  ref          text
);
CREATE INDEX stock_movements_product_ix ON stock_movements (product_id, id DESC);

CREATE TABLE price_history (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  t           timestamptz NOT NULL DEFAULT now(),
  product_id  text NOT NULL,
  old_price   integer,
  new_price   integer NOT NULL,
  reason      text NOT NULL
);
CREATE INDEX price_history_product_ix ON price_history (product_id, id DESC);

-- Приёмки товара. draft: черновик (в том числе автопредложение), posted: проведена (остатки выросли).
CREATE TABLE receipts (
  id             uuid PRIMARY KEY,
  seq            integer GENERATED ALWAYS AS IDENTITY,
  status         text NOT NULL CHECK (status IN ('draft', 'posted', 'cancelled', 'expired')),
  supplier       text NOT NULL DEFAULT '',
  note           text,
  received_at    timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  posted_at      timestamptz,
  -- Автопредложения: 'auto|поставщик|дата' или 'reorder|поставщик|дата'. Одно на день,
  -- поэтому отклонённое предложение в тот же день не появится снова.
  auto_key       text,
  expected_date  date,
  total_cost     integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX receipts_auto_uq ON receipts (auto_key) WHERE auto_key IS NOT NULL;
CREATE INDEX receipts_status_seq_ix ON receipts (status, seq DESC);
CREATE INDEX receipts_received_ix ON receipts (received_at);

CREATE TABLE receipt_items (
  receipt_id  uuid NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  pos         integer NOT NULL,
  product_id  text REFERENCES products(id) ON DELETE SET NULL,
  name_ru     text NOT NULL,
  qty         integer NOT NULL CHECK (qty > 0),
  cost        integer NOT NULL CHECK (cost >= 0),
  new_price   integer CHECK (new_price >= 0),
  PRIMARY KEY (receipt_id, pos)
);

-- Найденные повторы поставок: «поставщик привозит товар по такому-то дню недели в такие-то часы».
CREATE TABLE receipt_patterns (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  supplier      text NOT NULL,
  product_id    text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  weekday       integer NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  hour_from     integer NOT NULL CHECK (hour_from BETWEEN 0 AND 23),
  hour_to       integer NOT NULL CHECK (hour_to BETWEEN 1 AND 24),
  typical_qty   integer NOT NULL CHECK (typical_qty > 0),
  typical_cost  integer,
  occurrences   integer NOT NULL,
  last_seen     date NOT NULL,
  status        text NOT NULL CHECK (status IN ('active', 'inactive', 'dismissed')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (supplier, product_id, weekday)
);
`,
  },
  {
    version: 4,
    sql: `
-- Сторонние сервисы (доставка еды и т. п.): заказ идёт партнёру, магазин берёт комиссию.
CREATE TABLE partners (
  id              text PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{1,32}$'),
  pos             integer NOT NULL DEFAULT 0,
  name            text NOT NULL,
  description     text,
  active          boolean NOT NULL DEFAULT true,
  -- комиссия магазина в сотых долях процента: 700 = 7%
  commission_bp   integer NOT NULL DEFAULT 700 CHECK (commission_bp BETWEEN 0 AND 10000),
  -- manual: дежурный оформляет сам; api: сервер отправляет заказ партнёру; mock: демо для разработки
  integration     text NOT NULL DEFAULT 'manual' CHECK (integration IN ('manual', 'api', 'mock')),
  api_url         text,
  api_key         text,   -- зашифровано ключом данных
  webhook_secret  text,   -- зашифровано ключом данных
  eta_minutes     integer NOT NULL DEFAULT 60 CHECK (eta_minutes BETWEEN 1 AND 600),
  min_order       integer NOT NULL DEFAULT 0 CHECK (min_order >= 0),
  delivery_note   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE partner_items (
  id           text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,40}$'),
  partner_id   text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  pos          integer NOT NULL DEFAULT 0,
  name_ru      text NOT NULL,
  name_kk      text NOT NULL,
  description  text,
  price        integer NOT NULL CHECK (price > 0),
  ext_id       text,   -- код позиции у партнёра
  icon         text NOT NULL DEFAULT 'fastfood',
  active       boolean NOT NULL DEFAULT true
);
CREATE INDEX partner_items_partner_ix ON partner_items (partner_id, pos);

-- Сторонний заказ — тот же заказ (баланс, журнал денег, код выдачи, отмена с возвратом),
-- но без склада, с партнёром, статусом доставки и комиссией.
ALTER TABLE orders ADD COLUMN kind text NOT NULL DEFAULT 'shop' CHECK (kind IN ('shop', 'partner'));
ALTER TABLE orders ADD COLUMN partner_id text REFERENCES partners(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN partner_name text;
ALTER TABLE orders ADD COLUMN partner_status text
  CHECK (partner_status IN ('new', 'accepted', 'cooking', 'on_way', 'arrived', 'failed', 'rejected'));
ALTER TABLE orders ADD COLUMN partner_ref text;
ALTER TABLE orders ADD COLUMN partner_error text;
ALTER TABLE orders ADD COLUMN partner_eta timestamptz;
ALTER TABLE orders ADD COLUMN partner_updated_at timestamptz;
ALTER TABLE orders ADD COLUMN partner_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN commission integer;
ALTER TABLE orders ADD COLUMN payable integer;
CREATE INDEX orders_kind_seq_ix ON orders (kind, seq DESC);
CREATE INDEX orders_partner_ix ON orders (partner_id, created_at);
`,
  },
];
