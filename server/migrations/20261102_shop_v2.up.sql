-- =====================================================================
-- 2026-11-02 门店收银与档案管理（会员删除/编辑、订单多明细、卡项流水、处方副数）
-- 幂等：重复执行安全
-- 回滚：20261102_shop_v2.down.sql
-- =====================================================================

ALTER TABLE customers ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN age INTEGER NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN province TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN city TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN district TEXT NOT NULL DEFAULT '';

ALTER TABLE prescriptions ADD COLUMN packs INTEGER NOT NULL DEFAULT 1;
ALTER TABLE prescriptions ADD COLUMN coupon_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prescriptions ADD COLUMN coupon_name TEXT NOT NULL DEFAULT '';
ALTER TABLE prescriptions ADD COLUMN points_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prescriptions ADD COLUMN pay_channel TEXT NOT NULL DEFAULT '';

ALTER TABLE orders ADD COLUMN order_type TEXT NOT NULL DEFAULT 'mall';
ALTER TABLE orders ADD COLUMN sale_staff TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN tech_staff TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN member_name TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN note TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN points_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN operator_name TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS order_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL,
  item_type  TEXT NOT NULL DEFAULT 'product',
  item_id    TEXT NOT NULL DEFAULT '',
  name       TEXT NOT NULL DEFAULT '',
  spec       TEXT NOT NULL DEFAULT '',
  qty        REAL NOT NULL DEFAULT 1,
  price      REAL NOT NULL DEFAULT 0,
  amount     REAL NOT NULL DEFAULT 0,
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS card_txns (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id       INTEGER NOT NULL,
  member_phone  TEXT NOT NULL DEFAULT '',
  card_name     TEXT NOT NULL DEFAULT '',
  type          TEXT NOT NULL DEFAULT 'open',
  delta_times   REAL NOT NULL DEFAULT 0,
  remain_after  REAL NOT NULL DEFAULT 0,
  expire_before TEXT NOT NULL DEFAULT '',
  expire_after  TEXT NOT NULL DEFAULT '',
  amount        REAL NOT NULL DEFAULT 0,
  note          TEXT NOT NULL DEFAULT '',
  operator_id   INTEGER NOT NULL DEFAULT 0,
  operator_name TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_oi_order    ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_ct_card     ON card_txns(card_id);
CREATE INDEX IF NOT EXISTS idx_ct_phone    ON card_txns(member_phone);
CREATE INDEX IF NOT EXISTS idx_mc_phone    ON member_cards(member_phone);
CREATE INDEX IF NOT EXISTS idx_cust_deleted ON customers(deleted);
