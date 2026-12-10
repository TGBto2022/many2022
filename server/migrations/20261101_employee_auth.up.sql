-- =====================================================================
-- 阶段一：员工登录与鉴权 · 升级脚本（SQLite）
-- 与 server/src/db.js 的 migrateEmployeeAuth() 完全等价；
-- 正常启动时后端会自动执行，无需手工跑（本文件用于审计 / 手工恢复环境）。
-- 全部为「加列 + 默认值」，幂等设计由 db.js 的 PRAGMA 判断实现；
-- 手工重复执行会报 duplicate column，属正常。
-- 回滚：20261101_employee_auth.down.sql
-- =====================================================================

-- 1) 员工表升级为「员工账号表」
ALTER TABLE staff ADD COLUMN job          TEXT    NOT NULL DEFAULT 'doctor';    -- admin / doctor / pharmacy
ALTER TABLE staff ADD COLUMN login_name   TEXT    NOT NULL DEFAULT '';          -- 登录名（工号）
ALTER TABLE staff ADD COLUMN pwd_hash     TEXT    NOT NULL DEFAULT '';          -- scrypt 哈希
ALTER TABLE staff ADD COLUMN salt         TEXT    NOT NULL DEFAULT '';
ALTER TABLE staff ADD COLUMN admin_role   TEXT    NOT NULL DEFAULT 'operator';  -- 映射到 RBAC：admin/operator/pharmacy
ALTER TABLE staff ADD COLUMN phone        TEXT    NOT NULL DEFAULT '';
ALTER TABLE staff ADD COLUMN enabled      INTEGER NOT NULL DEFAULT 1;
ALTER TABLE staff ADD COLUMN last_login_at TEXT   NOT NULL DEFAULT '';

-- 登录名唯一（空串不参与，允许多个未设置登录名的历史员工）
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_login ON staff(login_name) WHERE login_name <> '';

-- 2) 系统账号表新增「员工关联」，用于承接会话（sessions.admin_id 外键不变）
ALTER TABLE admins ADD COLUMN staff_id INTEGER NOT NULL DEFAULT 0;  -- >0 表示员工影子账号
ALTER TABLE admins ADD COLUMN job      TEXT    NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_admins_staff ON admins(staff_id);

-- 3) 数据初始化（口令哈希需由应用层生成，请用后端自动迁移；此处仅记录规则）
--    老员工 刘佳/高军/王溦/宋东华 → job=doctor、login_name=姓名、口令 123456
--    新增 系统管理员(admin) / 药房前台(yaofang) → job=admin / pharmacy、口令 123456
