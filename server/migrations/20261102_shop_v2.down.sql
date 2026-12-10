-- =====================================================================
-- 回滚 2026-11-02 门店收银与档案管理
-- 风险：会删除 order_items / card_txns 全部数据（订单与卡项本身还在）
-- 建议先备份 data/yyt.db
-- =====================================================================

DROP TABLE IF EXISTS card_txns;
DROP TABLE IF EXISTS order_items;

-- SQLite 3.35+ 支持 DROP COLUMN；低版本会报错，可直接跳过（保留空列无副作用）
ALTER TABLE customers DROP COLUMN deleted;
ALTER TABLE customers DROP COLUMN age;
ALTER TABLE customers DROP COLUMN province;
ALTER TABLE customers DROP COLUMN city;
ALTER TABLE customers DROP COLUMN district;

ALTER TABLE prescriptions DROP COLUMN packs;
ALTER TABLE prescriptions DROP COLUMN coupon_id;
ALTER TABLE prescriptions DROP COLUMN coupon_name;
ALTER TABLE prescriptions DROP COLUMN points_used;

ALTER TABLE orders DROP COLUMN order_type;
ALTER TABLE orders DROP COLUMN sale_staff;
ALTER TABLE orders DROP COLUMN tech_staff;
ALTER TABLE orders DROP COLUMN member_name;
ALTER TABLE orders DROP COLUMN note;
ALTER TABLE orders DROP COLUMN points_used;
ALTER TABLE orders DROP COLUMN operator_name;
