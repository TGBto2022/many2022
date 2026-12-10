-- =====================================================================
-- 阶段四：服务日志（诊疗记录）—— 回滚
-- 风险：会丢弃所有诊疗日志与其修改历史。回滚前请先备份 data/yyt.db。
-- 推荐用脚本（自动备份 + 二次确认）：
--   node server/src/rollback-service-records.js
-- =====================================================================

DROP TABLE IF EXISTS service_record_revisions;
DROP TABLE IF EXISTS service_records;

-- customers.address2：SQLite 3.35+ 支持 DROP COLUMN。
-- 若数据库版本较低会报错，可忽略（保留一个全空列不影响任何旧逻辑）。
ALTER TABLE customers DROP COLUMN address2;
