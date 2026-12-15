-- 001_multi_tenant.sql
-- 把现有单店 nyc-orders 数据库升级为多租户（Phase 2）。
-- ⚠️ 注意升级顺序（非零停机窗口，仅需几秒钟完成切换）：
--   因为复合主键会把旧 Worker 的 ON CONFLICT(key) / ON CONFLICT(id) 打挂，请按顺序连贯执行：
--   1. 先备份：npx wrangler d1 export nyc-orders --remote --output backup-before-mt.sql
--   2. 跑迁移：npx wrangler d1 execute nyc-orders --file=./migrations/001_multi_tenant.sql --remote
--   3. 立即部署新 Worker：npx wrangler deploy && npx wrangler secret put ADMIN_KEY
-- 一次性迁移：SQLite/D1 不支持 ADD COLUMN IF NOT EXISTS，请不要重复执行（Cloudflare D1 也不允许脚本内 BEGIN/COMMIT）。
-- 不动已有真实订单 / 设置 / 命令 / 菜品图片，全部归到 tenant_id = 'legacy'（即原来的 Store 1）。

-- 1. 店铺/租户表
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

-- 2. orders：加 tenant_id，旧数据默认归 legacy，重建复合索引
ALTER TABLE orders ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'legacy';
DROP INDEX IF EXISTS idx_orders_status;
DROP INDEX IF EXISTS idx_orders_created;
CREATE INDEX IF NOT EXISTS idx_orders_tenant_status ON orders(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_tenant_created ON orders(tenant_id, created_at);

-- 3. settings：原主键 key 改成复合主键 (tenant_id, key)，拷贝旧数据到 legacy 后换表
DROP TABLE IF EXISTS settings_v2;
CREATE TABLE settings_v2 (
  tenant_id TEXT NOT NULL DEFAULT 'legacy',
  key       TEXT NOT NULL,
  value     TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
INSERT OR IGNORE INTO settings_v2 (tenant_id, key, value)
  SELECT 'legacy', key, value FROM settings;
DROP TABLE settings;
ALTER TABLE settings_v2 RENAME TO settings;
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

-- 4. commands：加 tenant_id，旧命令归 legacy
ALTER TABLE commands ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'legacy';
CREATE INDEX IF NOT EXISTS idx_commands_tenant_status ON commands(tenant_id, status, created_at);

-- 5. menu_images：不同店菜品 id 会重叠，主键改成复合 (tenant_id, id)，拷贝旧图到 legacy 后换表
DROP TABLE IF EXISTS menu_images_v2;
CREATE TABLE menu_images_v2 (
  tenant_id  TEXT NOT NULL DEFAULT 'legacy',
  id         TEXT NOT NULL,
  mime       TEXT NOT NULL,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
INSERT OR IGNORE INTO menu_images_v2 (tenant_id, id, mime, data, updated_at)
  SELECT 'legacy', id, mime, data, updated_at FROM menu_images;
DROP TABLE menu_images;
ALTER TABLE menu_images_v2 RENAME TO menu_images;
