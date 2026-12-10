/**
 * 回滚「阶段一：员工登录与鉴权」
 *
 * 用法（在 server 目录下）：
 *   node src/rollback-employee-auth.js           # 执行回滚
 *   node src/rollback-employee-auth.js --dry     # 只看会删什么，不改数据
 *
 * 行为：
 *   1) 自动备份数据库到 data/yyt.db.bak_YYYYMMDD_HHMM
 *   2) 删除员工影子账号及其会话
 *   3) 删除 staff / admins 上新增的列
 * 回滚后系统账号 admin / yyt@2026 仍可正常登录（未被修改过）。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { db, all, DB_FILE } = require('./db');

const DRY = process.argv.includes('--dry');

function columnExists(table, col) {
  return db.prepare('PRAGMA table_info(' + table + ')').all().some((r) => r.name === col);
}

console.log('数据库：' + DB_FILE);
const shadows = all('SELECT id,username,name,role FROM admins WHERE staff_id > 0');
console.log('影子系统账号 ' + shadows.length + ' 个：' + (shadows.map((s) => s.name + '(' + s.username + ')').join('、') || '无'));

if (DRY) {
  console.log('\n[dry] 将执行：删除上述影子账号及其会话、删除 staff/admins 新增列。未做任何修改。');
  process.exit(0);
}

/* 1) 备份 */
const bak = path.join(path.dirname(DB_FILE), 'yyt.db.bak_' + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, ''));
try {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
} catch (e) { /* 忽略 */ }
fs.copyFileSync(DB_FILE, bak);
console.log('已备份到：' + bak + '（' + (fs.statSync(bak).size / 1024 / 1024).toFixed(1) + ' MB）');

/* 2) 清理影子账号 + 会话 */
db.exec('DELETE FROM sessions WHERE admin_id IN (SELECT id FROM admins WHERE staff_id > 0)');
const del = db.prepare('DELETE FROM admins WHERE staff_id > 0').run();
console.log('已删除影子账号 ' + (del.changes || 0) + ' 个');

/* 3) 删列 */
db.exec('DROP INDEX IF EXISTS idx_staff_login');
db.exec('DROP INDEX IF EXISTS idx_admins_staff');
const staffCols = ['job', 'login_name', 'pwd_hash', 'salt', 'admin_role', 'phone', 'enabled', 'last_login_at'];
let dropped = 0;
for (const c of staffCols) {
  if (columnExists('staff', c)) { db.exec('ALTER TABLE staff DROP COLUMN ' + c); dropped++; }
}
for (const c of ['staff_id', 'job']) {
  if (columnExists('admins', c)) { db.exec('ALTER TABLE admins DROP COLUMN ' + c); dropped++; }
}
console.log('已删除列 ' + dropped + ' 个');

/* 4) 自检 */
const admin = all("SELECT id,username,role,status FROM admins WHERE username='admin'")[0];
console.log('回滚后系统账号 admin：' + (admin ? admin.status + ' / ' + admin.role : '不存在（请立即排查）'));
console.log('✅ 回滚完成。重启后端即可用 admin / yyt@2026 登录。');
