-- =====================================================================
-- 阶段四：服务日志（诊疗记录）—— 向上迁移
-- 幂等：重复执行安全（IF NOT EXISTS / 列已存在则跳过 ALTER）
-- 执行：sqlite3 data/yyt.db < server/migrations/20261101_service_records.up.sql
--       （实际运行时 server/src/db.js 的 migrateServiceRecords() 会自动执行同样内容）
-- =====================================================================

-- 会员第二地址（日志 / 下单可直接复用；只加列，不改旧字段含义）
ALTER TABLE customers ADD COLUMN address2 TEXT NOT NULL DEFAULT '';

-- 诊疗服务日志主表
CREATE TABLE IF NOT EXISTS service_records (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  record_no       TEXT NOT NULL DEFAULT '',       -- FWRZ+日期+4位
  member_phone    TEXT NOT NULL DEFAULT '',
  member_name     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL DEFAULT '汤药',   -- 药茶/汤药/理疗/正骨
  chief_complaint TEXT NOT NULL DEFAULT '',       -- 主诉
  present_illness TEXT NOT NULL DEFAULT '',       -- 现病史
  past_history    TEXT NOT NULL DEFAULT '',       -- 既往病史
  diagnosis       TEXT NOT NULL DEFAULT '',       -- 诊断
  prescription    TEXT NOT NULL DEFAULT '',       -- 处方
  note            TEXT NOT NULL DEFAULT '',
  address         TEXT NOT NULL DEFAULT '',
  address2        TEXT NOT NULL DEFAULT '',
  images          TEXT NOT NULL DEFAULT '[]',
  rx_id           INTEGER NOT NULL DEFAULT 0,
  staff_id        INTEGER NOT NULL DEFAULT 0,     -- 登录员工（staff.id），服务端写入
  staff_name      TEXT NOT NULL DEFAULT '',
  staff_job       TEXT NOT NULL DEFAULT '',
  admin_id        INTEGER NOT NULL DEFAULT 0,
  version         INTEGER NOT NULL DEFAULT 1,
  deleted         INTEGER NOT NULL DEFAULT 0,     -- 软删除
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_by_id   INTEGER NOT NULL DEFAULT 0,
  updated_by_name TEXT NOT NULL DEFAULT ''
);

-- 修改留档：每次修改/删除都把「修改前快照」写一条
CREATE TABLE IF NOT EXISTS service_record_revisions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id       INTEGER NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1,
  action          TEXT NOT NULL DEFAULT 'update',  -- update / delete / restore
  snapshot        TEXT NOT NULL DEFAULT '{}',
  changed_by_id   INTEGER NOT NULL DEFAULT 0,
  changed_by_name TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_sr_phone   ON service_records(member_phone);
CREATE INDEX IF NOT EXISTS idx_sr_staff   ON service_records(staff_id);
CREATE INDEX IF NOT EXISTS idx_sr_cat     ON service_records(category);
CREATE INDEX IF NOT EXISTS idx_sr_created ON service_records(created_at);
CREATE INDEX IF NOT EXISTS idx_srr_record ON service_record_revisions(record_id);
