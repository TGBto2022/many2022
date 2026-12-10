-- =====================================================================
-- 阶段二：钱包流水 · 回滚脚本（SQLite）
-- 说明：
--   1) 本阶段**没有给 customers 加列**（principal/gift 是导入时就有的老字段），
--      因此回滚只需删掉 wallet_txns 表与索引。
--   2) 回滚**不会**撤销 reconcile() 对本金/赠额的重新划分：
--      那一步只调整「本金 vs 赠额」的归属，**余额总额一分未动**，
--      且每条调整都写在 wallet_txns 里（type='migrate'）可追溯。
--      如需精确还原，请先导出 wallet_txns 再执行本脚本。
--   3) 业务数据（会员/订单/处方/卡项）不受影响。
-- 用法：sqlite3 data/yyt.db < 本文件
--       或 node src/rollback-wallet.js
-- =====================================================================

BEGIN;

DROP INDEX IF EXISTS idx_wallet_phone;
DROP INDEX IF EXISTS idx_wallet_ref;
DROP INDEX IF EXISTS idx_wallet_created;
DROP TABLE IF EXISTS wallet_txns;

COMMIT;

-- 回滚后：所有余额接口仍能工作（读 customers.balance），
-- 但 /api/members/:phone/wallet 与 /api/app/wallet 会因缺表报错，
-- 因此回滚同时应把后端代码退回阶段二之前的版本。
