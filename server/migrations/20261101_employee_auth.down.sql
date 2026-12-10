-- =====================================================================
-- 阶段一：员工登录与鉴权 · 回滚脚本（SQLite 3.35+ 支持 DROP COLUMN）
-- ⚠️ 回滚会丢失「员工登录凭据」与「影子账号关联」：
--    - staff 表的 job / login_name / pwd_hash / salt / admin_role / phone / enabled / last_login_at
--    - admins 表的 staff_id / job
--    业务数据（处方、订单、会员、日志）不受影响。
-- 执行前请先备份：cp data/yyt.db data/yyt.db.bak_$(date +%Y%m%d_%H%M)
-- 用法：node src/rollback-employee-auth.js   或   sqlite3 data/yyt.db < 本文件
-- =====================================================================

BEGIN;

-- 先清理员工影子账号的会话，避免外键/脏数据
DELETE FROM sessions WHERE admin_id IN (SELECT id FROM admins WHERE staff_id > 0);
-- 再删除影子账号本身
DELETE FROM admins WHERE staff_id > 0;

DROP INDEX IF EXISTS idx_staff_login;
DROP INDEX IF EXISTS idx_admins_staff;

ALTER TABLE staff DROP COLUMN job;
ALTER TABLE staff DROP COLUMN login_name;
ALTER TABLE staff DROP COLUMN pwd_hash;
ALTER TABLE staff DROP COLUMN salt;
ALTER TABLE staff DROP COLUMN admin_role;
ALTER TABLE staff DROP COLUMN phone;
ALTER TABLE staff DROP COLUMN enabled;
ALTER TABLE staff DROP COLUMN last_login_at;

ALTER TABLE admins DROP COLUMN staff_id;
ALTER TABLE admins DROP COLUMN job;

COMMIT;

-- 回滚后：后台仍可用系统账号 admin / yyt@2026 登录（该账号从未被修改）
