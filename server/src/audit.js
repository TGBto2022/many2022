/**
 * 审计日志：所有关键操作（登录、创建/修改/删除直播间、开始/结束直播、
 * 关联/修改直播商品、录员工）必须落一条，含操作人、动作、对象、来源 IP、结果。
 */
'use strict';
const { run, all } = require('./db');

function write({ actor, action, targetType = '', targetId = '', detail = '', ip = '', result = 'ok' }) {
  try {
    run(
      `INSERT INTO audit_logs (actor_id, actor_name, action, target_type, target_id, detail, ip, result)
       VALUES (?,?,?,?,?,?,?,?)`,
      [actor ? actor.id : null, actor ? (actor.name || actor.username || '') : 'anonymous',
       action, targetType, String(targetId), detail, ip, result]
    );
  } catch (e) {
    // 审计失败不能吞掉主流程，但必须打到控制台
    console.error('[audit] 写入失败:', action, e.message);
  }
}

function query({ limit = 200, action = '', actorName = '' } = {}) {
  let sql = 'SELECT * FROM audit_logs WHERE 1=1';
  const p = [];
  if (action) { sql += ' AND action = ?'; p.push(action); }
  if (actorName) { sql += ' AND actor_name LIKE ?'; p.push('%' + actorName + '%'); }
  sql += ' ORDER BY id DESC LIMIT ?'; p.push(Number(limit) || 200);
  return all(sql, p);
}

module.exports = { write, query };
