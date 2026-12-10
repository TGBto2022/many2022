/**
 * 回滚「阶段四：服务日志（诊疗记录）」
 *
 * 用法（server 目录下）：
 *   node src/rollback-service-records.js --dry   # 只看会删什么
 *   node src/rollback-service-records.js         # 执行（自动备份数据库）
 *
 * 会删除：service_records（诊疗日志）、service_record_revisions（修改留档）
 * 会尝试删除：customers.address2 列（SQLite 3.35+；失败则保留空列，不影响旧逻辑）
 *
 * 注意：回滚后旧接口 /api/service-logs（模板提交通道）完全不受影响，仍在。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { db, all, DB_FILE } = require('./db');

const DRY = process.argv.includes('--dry');
const has = (t) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);

console.log('数据库：' + DB_FILE);
if (!has('service_records')) { console.log('service_records 不存在，无需回滚。'); process.exit(0); }

const n = all('SELECT COUNT(*) n FROM service_records')[0].n;
const live = all('SELECT COUNT(*) n FROM service_records WHERE deleted = 0')[0].n;
const rev = has('service_record_revisions') ? all('SELECT COUNT(*) n FROM service_record_revisions')[0].n : 0;
console.log('service_records 共 ' + n + ' 条（有效 ' + live + ' 条），修改留档 ' + rev + ' 条');

if (DRY) {
  console.log('\n[dry] 将 DROP TABLE service_record_revisions / service_records，并尝试 DROP COLUMN customers.address2。未做任何修改。');
  process.exit(0);
}

const bak = path.join(path.dirname(DB_FILE), 'yyt.db.bak_' + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, ''));
try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
fs.copyFileSync(DB_FILE, bak);
console.log('已备份到：' + bak);

db.exec('DROP INDEX IF EXISTS idx_srr_record');
db.exec('DROP INDEX IF EXISTS idx_sr_created');
db.exec('DROP INDEX IF EXISTS idx_sr_cat');
db.exec('DROP INDEX IF EXISTS idx_sr_staff');
db.exec('DROP INDEX IF EXISTS idx_sr_phone');
db.exec('DROP TABLE IF EXISTS service_record_revisions');
db.exec('DROP TABLE IF EXISTS service_records');
console.log('✅ 已删除 service_records / service_record_revisions');

try {
  const cols = db.prepare('PRAGMA table_info(customers)').all().map((r) => r.name);
  if (cols.includes('address2')) {
    db.exec('ALTER TABLE customers DROP COLUMN address2');
    console.log('✅ 已删除 customers.address2 列');
  }
} catch (e) {
  console.log('⚠️ 未能删除 customers.address2（' + e.message + '）——保留一个空列不影响任何旧逻辑');
}

console.log('请同时把后端代码退回阶段四之前的版本（admin.html / index.html / src/index.js 的日志部分）。');
