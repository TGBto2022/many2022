/**
 * 回滚「阶段二：钱包流水」
 *
 * 用法（server 目录下）：
 *   node src/rollback-wallet.js --dry   # 只看会删什么
 *   node src/rollback-wallet.js         # 执行（自动备份数据库）
 *
 * 注意：不会撤销本金/赠额的重新划分（余额总额未变），详见 migrations/20261101_wallet.down.sql
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { db, all, DB_FILE } = require('./db');

const DRY = process.argv.includes('--dry');
const tableExists = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='wallet_txns'").get();

console.log('数据库：' + DB_FILE);
if (!tableExists()) { console.log('wallet_txns 不存在，无需回滚。'); process.exit(0); }

const n = all('SELECT COUNT(*) n FROM wallet_txns')[0].n;
const mig = all("SELECT COUNT(*) n FROM wallet_txns WHERE type='migrate'")[0].n;
console.log('wallet_txns 共 ' + n + ' 条（其中 migrate 校正 ' + mig + ' 条）');

if (DRY) { console.log('\n[dry] 将 DROP TABLE wallet_txns 及其索引。未做任何修改。'); process.exit(0); }

const bak = path.join(path.dirname(DB_FILE), 'yyt.db.bak_' + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, ''));
try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
fs.copyFileSync(DB_FILE, bak);
console.log('已备份到：' + bak);

db.exec('DROP INDEX IF EXISTS idx_wallet_phone');
db.exec('DROP INDEX IF EXISTS idx_wallet_ref');
db.exec('DROP INDEX IF EXISTS idx_wallet_created');
db.exec('DROP TABLE IF EXISTS wallet_txns');
console.log('✅ 已删除 wallet_txns。请同时把后端代码退回阶段二之前的版本。');
