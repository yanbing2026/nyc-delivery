-- Cloudflare D1：纽约送餐订单库（多租户版）
-- 应用方式：wrangler d1 execute nyc-orders --file=./schema.sql --local（本地）或去掉 --local（线上）
-- 注：本文件包含 IF NOT EXISTS / INSERT OR IGNORE 保证幂等执行，不会清空或覆盖已有的真实订单与店铺设置。
-- 现有单店库升级请使用 migrations/001_multi_tenant.sql（一次性的增量迁移，不清数据）。
-- 如需破坏性彻底抹除重置，请使用 reset_schema_danger.sql。

-- 店铺/租户：每个店一个 slug 和一个 agent key 的 SHA-256（legacy 用 env:AGENT_KEY 占位）
CREATE TABLE IF NOT EXISTS stores (
  id         TEXT PRIMARY KEY,
  slug       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL DEFAULT '',
  key_hash   TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO stores (id, slug, name, key_hash, status)
  VALUES ('legacy', 'legacy', 'Default Store', 'env:AGENT_KEY', 'active');

CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,          -- 订单号
  tenant_id     TEXT NOT NULL DEFAULT 'legacy',
  created_at    TEXT NOT NULL,
  source        TEXT DEFAULT 'web',
  customer      TEXT DEFAULT '',
  phone         TEXT DEFAULT '',
  address       TEXT DEFAULT '',           -- 解析后的标准地址（送餐员看的）
  borough       TEXT DEFAULT '',
  distance_miles REAL,
  drive_minutes  INTEGER,
  eta_minutes    INTEGER,
  remark        TEXT DEFAULT '',
  items         TEXT NOT NULL,             -- JSON 数组
  subtotal      REAL NOT NULL DEFAULT 0,
  tax           REAL NOT NULL DEFAULT 0,
  tax_rate      REAL NOT NULL DEFAULT 0,
  tip           REAL NOT NULL DEFAULT 0,
  delivery_fee  REAL NOT NULL DEFAULT 0,
  discount      REAL DEFAULT 0,           -- 折扣（线上单免税折扣）
  total         REAL NOT NULL DEFAULT 0,
  pay_type      TEXT DEFAULT '现金 Cash（送到付）',
  pickup        INTEGER NOT NULL DEFAULT 0,
  pickup_at     TEXT DEFAULT '',           -- 顾客选的取餐时间（纽约时间 "YYYY-MM-DD HH:MM"）
  paid          INTEGER NOT NULL DEFAULT 0,-- 是否已收款（在线支付回调 / 店里确认到账）
  paid_at       TEXT DEFAULT '',           -- 确认收款时间
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending/taken/printed/failed/done/void
  needs_manual_review INTEGER NOT NULL DEFAULT 0,
  taken_at      TEXT DEFAULT '',
  printed_at    TEXT DEFAULT '',
  done_at       TEXT DEFAULT '',
  error         TEXT DEFAULT '',
  cash_collected REAL,                     -- 骑手实收现金（对账用）
  synced_at     TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orders_tenant_status ON orders(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_tenant_created ON orders(tenant_id, created_at);

-- 店的配置（配送费规则/店址/支付方式），按租户隔离：改这里不用重新部署
CREATE TABLE IF NOT EXISTS settings (
  tenant_id TEXT NOT NULL DEFAULT 'legacy',
  key       TEXT NOT NULL,
  value     TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
INSERT OR IGNORE INTO settings (tenant_id, key, value) VALUES ('legacy', 'delivery', '{
  "enabled": true,
  "free_miles": 5,
  "tiers": [],
  "per_mile_beyond": 2.0,
  "max_miles": 0,
  "min_order": 20.0,
  "tax_rate": 0.08875,
  "prep_minutes": 20,
  "tip_options": [0.15, 0.18, 0.2],
  "payment": ["现金 Cash（送到付）"],
  "restaurant_addr": "10-53 116th St, Flushing, NY 11356",
  "restaurant": {"lat": 40.7873972, "lon": -73.8511667},
  "fallback_fee": 5.0
}');

-- 简易限流（按 IP 小时窗口）
CREATE TABLE IF NOT EXISTS hits (ip TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_hits ON hits(ip, ts);

CREATE TABLE IF NOT EXISTS commands (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL DEFAULT 'legacy',
  created_at TEXT,
  cmd        TEXT,
  args       TEXT,
  status     TEXT,
  result     TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_commands_tenant_status ON commands(tenant_id, status, created_at);

-- 菜品照片：App 发布时带上来（data URL → 解出二进制 → base64 存 TEXT）。
-- 单独一张表是为了不把菜单 JSON 撑大：/api/config 只回一个取图地址，图走 /api/menu/image/<id>。
-- 不同店的菜品 id 会重叠（"1"、"2"…），所以主键必须是 (tenant_id, id)。
CREATE TABLE IF NOT EXISTS menu_images (
  tenant_id  TEXT NOT NULL DEFAULT 'legacy',
  id         TEXT NOT NULL,      -- 对应 menu_items 的 id
  mime       TEXT NOT NULL,      -- image/jpeg | image/png | image/webp
  data       TEXT NOT NULL,      -- 标准 base64（不带 data URL 前缀）
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
