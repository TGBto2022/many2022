/**
 * 认证与权限（零依赖实现，不引第三方 JWT 库）
 *
 * 口令存储：scrypt(password, salt, 64) -> hex，绝不明文。
 * 会话：服务端生成 32 字节随机令牌，落库 sessions 表并带过期时间；
 *       令牌只通过 Authorization: Bearer <token> 传递。
 * 角色：
 *   admin     超级管理员 — 全部权限（含员工管理）
 *   operator  运营 —— 直播/商品增删改、开始结束直播
 *   anchor    主播 —— 仅能管理自己名下直播间，不能删、不能改员工
 */
'use strict';
const crypto = require('node:crypto');
const { all, get, run } = require('./db');

const SESSION_TTL_HOURS = Number(process.env.YYT_SESSION_HOURS || 12);

/**
 * 应急后门：.env 里配置 ADMIN_BYPASS_TOKEN 后，带该令牌的请求直接视为超级管理员。
 * 用途仅限「登录系统出 bug 导致后台进不去时进去修数据」。
 * 每次使用都会写审计日志；生产环境请改成足够长的随机串或置空关闭。
 */
const BYPASS_TOKEN = String(process.env.ADMIN_BYPASS_TOKEN || '').trim();
const bypassEnabled = () => BYPASS_TOKEN.length > 0;

/** 工种定义（登录时选择） */
const JOBS = [
  { key: 'admin', name: '管理员', role: 'admin' },
  { key: 'doctor', name: '大夫', role: 'operator' },
  { key: 'pharmacy', name: '药房', role: 'pharmacy' },
];
const jobName = (k) => (JOBS.filter((j) => j.key === k)[0] || {}).name || k || '';

/**
 * 权限隔离开关
 *
 * 开启（默认）：按员工档案里的「角色」决定能用什么功能（见下面的 ROLE_ACTIONS）。
 * 关闭：所有人一律全部权限（应急用，比如角色配错了导致门店开不了单）。
 * 切换：server/.env 里设 ROLE_ISOLATION=off 后重启。
 */
const ROLE_ISOLATION = String(process.env.ROLE_ISOLATION || 'on').toLowerCase() !== 'off';

/** 工种（登录框三选，仅作身份标签） → 默认角色（老数据兜底） */
const JOB_DEFAULT_ROLE = { admin: 'boss', doctor: 'doctor', pharmacy: 'pharmacist' };

const jobRole = (k) => (ROLE_ISOLATION ? (JOB_DEFAULT_ROLE[k] || 'doctor') : 'admin');

/** 员工的实际角色：优先 role_key，老数据回退到工种映射 */
const staffRole = (st) => {
  if (!st) return 'admin';
  if (!ROLE_ISOLATION) return 'admin';
  return st.role_key || jobRole(st.job) || 'doctor';
};

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { hash, salt };
}
function verifyPassword(password, row) {
  if (!row || !row.pwd_hash || !row.salt) return false;
  const calc = crypto.scryptSync(String(password), row.salt, 64).toString('hex');
  const a = Buffer.from(calc, 'hex');
  const b = Buffer.from(row.pwd_hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ==================================================================
 * 角色与权限（2026-11-02 按老板/财务/医生/护士/收款/理疗师/药剂师/主管 划分）
 *
 * 设计：动作 -> 允许角色（由 ROLE_ACTIONS 反推），一个动作对应一个业务动作，
 *       路由里 requirePerm(req,res,'rx.pay') 这种细粒度校验才拦得住人。
 * ================================================================== */

const ROLES = [
  { key: 'boss', name: '老板', desc: '全部权限' },
  { key: 'admin', name: '管理员', desc: '全部权限（与老板同级，用于系统维护）' },
  { key: 'finance', name: '财务', desc: '查看全部、统计报表、订单修改' },
  { key: 'doctor', name: '医生', desc: '开处方、修改处方' },
  { key: 'nurse', name: '护士', desc: '患者信息登记与修改、理疗操作、发药' },
  { key: 'cashier', name: '收款', desc: '结算、开单、收款、充值、开卡' },
  { key: 'therapist', name: '理疗师', desc: '理疗操作' },
  { key: 'pharmacist', name: '药剂师', desc: '看方抓药、发药、入库、调拨' },
  { key: 'supervisor', name: '主管', desc: '会员卡、活动设置、门店库存调拨' },
];

const roleName = (k) => (ROLES.filter((r) => r.key === k)[0] || {}).name || k || '';

/** 角色 -> 可用动作。'*' 表示不限制 */
const ROLE_ACTIONS = {
  boss: ['*'],
  admin: ['*'],

  /* 财务：查看 + 统计 + 修改订单（不改处方、不收款、不动库存） */
  finance: [
    'member.read', 'wallet.read', 'rx.read', 'log.read', 'card.read',
    'order.read', 'order.edit',
    'finance.read', 'finance.stats', 'refund.read',
    'stock.read', 'coupon.read', 'stats.read', 'audit.read', 'room.read',
  ],

  /* 医生：开处方、修改处方（能看会员和库存，不能收款/发药） */
  doctor: [
    'member.read', 'rx.read', 'rx.create', 'rx.update',
    'log.read', 'log.write', 'card.read', 'stock.read', 'order.read', 'stats.read',
  ],

  /* 护士：患者信息登记与修改、理疗操作（记服务日志）、发药 */
  nurse: [
    'member.read', 'member.create', 'member.edit',
    'log.read', 'log.write',
    'rx.read', 'rx.dispense',
    'card.read', 'stock.read', 'order.read',
  ],

  /* 收款：结算、开单、收款、充值、开卡 */
  cashier: [
    'member.read', 'member.create',
    'wallet.read', 'wallet.recharge',
    'rx.read', 'rx.create', 'rx.pay',
    'card.read', 'card.open',
    'order.read', 'order.create',
  ],

  /* 理疗师：只做理疗操作（记服务日志、扣次） */
  therapist: [
    'member.read', 'log.read', 'log.write',
    'card.read', 'card.deduct', 'rx.read', 'order.read',
  ],

  /* 药剂师：看方抓药、发药、入库、调拨 */
  pharmacist: [
    'member.read', 'rx.read', 'rx.create', 'rx.dispense', 'rx.ship', 'log.read',
    'stock.read', 'stock.in', 'stock.transfer', 'order.read',
  ],

  /* 主管：会员卡、活动设置、门店库存调拨 */
  supervisor: [
    'member.read', 'member.edit', 'wallet.read',
    'card.read', 'card.write', 'card.open',
    'coupon.read', 'coupon.write', 'activity.write',
    'stock.read', 'stock.transfer', 'stock.write',
    'rx.read', 'log.read', 'order.read', 'order.create', 'stats.read',
  ],
};

/* 直播相关：老板/管理员全有；其余角色按需给（运营归管理员） */
['room.create', 'room.update', 'room.delete', 'room.start', 'room.stop',
 'room.product.link', 'room.product.update', 'room.product.unlink'].forEach((a) => {
  ROLE_ACTIONS.boss.push(a);
});

/* 按钮级细粒度动作（前端显隐用，范围与被替换的后端动作一致或更严）
   - catalog.create/update/delete ← 后端 product.write
   - coupon.issue                 ← 后端 coupon.write
   - card.create                  ← 后端 card.write
   - log.create/log.update        ← 后端 log.write
   老板/管理员是 ['*']，自动覆盖全部，这里不重复列 */
['supervisor'].forEach((r) => ROLE_ACTIONS[r].push('catalog.create', 'catalog.update', 'catalog.delete', 'coupon.create', 'coupon.issue', 'card.create'));
['doctor', 'nurse'].forEach((r) => ROLE_ACTIONS[r].push('log.create', 'log.update'));

/* 通用权限：所有角色都能看商品目录、看预约 */
Object.keys(ROLE_ACTIONS).forEach((r) => {
  if (ROLE_ACTIONS[r][0] !== '*') ROLE_ACTIONS[r].push('catalog.read', 'booking.read', 'auth.login');
});
/* 商品维护：老板/管理员/主管 */
['boss', 'admin', 'supervisor'].forEach((r) => ROLE_ACTIONS[r].push('product.write'));
/* 预约处理：老板/管理员/护士/收款/主管 */
['boss', 'admin', 'nurse', 'cashier', 'supervisor'].forEach((r) => ROLE_ACTIONS[r].push('booking.write'));

/** 动作 -> 允许角色（反向索引，兼容老的 Object.keys(PERMISSIONS) 用法） */
const PERMISSIONS = {};
Object.keys(ROLE_ACTIONS).forEach((role) => {
  ROLE_ACTIONS[role].forEach((action) => {
    if (action === '*') return;
    if (!PERMISSIONS[action]) PERMISSIONS[action] = [];
    PERMISSIONS[action].push(role);
  });
});
['auth.login', 'roster.read'].forEach((a) => { PERMISSIONS[a] = Object.keys(ROLE_ACTIONS); });

const _roleSets = {};
Object.keys(ROLE_ACTIONS).forEach((r) => { _roleSets[r] = new Set(ROLE_ACTIONS[r]); });

/** 角色能否执行某动作（隔离开关关闭时一律放行） */
function can(role, action) {
  if (!ROLE_ISOLATION) return true;
  const set = _roleSets[role];
  if (!set) return false;
  return set.has('*') || set.has(action);
}

/** 某角色能做的动作清单（返回给前端做按钮/菜单显隐）
 *  全局角色（老板/管理员）直接返回 ['*']，否则前端会因为"该动作没在任何角色的清单里"而误判为无权限 */
function permissionsOf(role) {
  if (!ROLE_ISOLATION) return ['*'];
  const set = _roleSets[role];
  if (!set) return [];
  if (set.has('*')) return ['*'];
  return Object.keys(PERMISSIONS).filter((k) => can(role, k));
}

/** 某角色可做的动作清单（前端画权限矩阵用） */
function actionsOf(role) {
  if (!ROLE_ISOLATION) return ['*'];
  const set = _roleSets[role];
  if (!set) return [];
  if (set.has('*')) return ['*'];
  return Array.from(set);
}

/** 主播能否操作该直播间：仅自己创建/作为主播的直播间 */
function scopeOwnerOk(admin, room) {
  if (!room) return false;
  if (admin.role !== 'anchor') return true;
  if (room.created_by && room.created_by === admin.id) return true;
  return !!admin.name && room.anchor_name === admin.name;
}

function createSession(adminId, role) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000)
    .toISOString().slice(0, 19).replace('T', ' ');
  run('INSERT INTO sessions (token, admin_id, expires_at, role) VALUES (?,?,?,?)',
    [token, adminId, expires, String(role || '')]);
  return { token, expires_at: expires };
}

function destroySession(token) {
  run('DELETE FROM sessions WHERE token = ?', [token]);
}

/** 从请求里取令牌：Bearer 优先，其次 X-Bypass-Token / X-Session-Token */
function tokenOf(req) {
  const raw = String(req.headers['authorization'] || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(raw);
  if (m) return m[1].trim();
  const b = String(req.headers['x-bypass-token'] || '').trim();
  if (b) return b;
  return String(req.headers['x-session-token'] || '').trim();
}

function bypassActor(token) {
  return {
    id: 0, username: 'bypass', name: '应急超级管理员', role: 'admin',
    job: 'admin', jobName: '管理员', staffId: 0, bypass: true, token,
  };
}

/** 用会话令牌换操作人；无效/过期/停用返回 null */
function sessionByToken(token) {
  if (!token) return null;
  const s = get(`
    SELECT s.token, s.expires_at, COALESCE(s.role,'') AS session_role,
           a.id, a.username, a.name, a.role, a.status,
           COALESCE(a.staff_id, 0) AS staff_id, COALESCE(a.job, '') AS job
    FROM sessions s JOIN admins a ON a.id = s.admin_id
    WHERE s.token = ?`, [token]);
  if (!s) return null;
  if (new Date(s.expires_at.replace(' ', 'T') + 'Z').getTime() < Date.now()) {
    destroySession(token);
    return null;
  }
  if (s.status !== 'active') return null;
  return {
    id: s.id, username: s.username, name: s.name,
    role: s.session_role || s.role, token: s.token,        // 登录时选的角色优先
    staffId: Number(s.staff_id) || 0, job: s.job || '', jobName: jobName(s.job), bypass: false,
  };
}

/** 从请求解析登录态；无效/过期返回 null（含应急后门） */
function resolveAdmin(req) {
  const token = tokenOf(req);
  if (!token) return null;
  if (bypassEnabled() && token === BYPASS_TOKEN) return bypassActor(token);
  return sessionByToken(token);
}

/** 仅从令牌解析登录态（供 WebSocket 等无法传 Header 的场景使用）；无效/过期返回 null */
function resolveAdminByToken(token) {
  if (!token) return null;
  if (bypassEnabled() && token === BYPASS_TOKEN) return bypassActor(token);
  return sessionByToken(token);
}

/* ==================== 员工账号（阶段一） ==================== */

/** 按登录名或姓名 + 工种查可用员工
 *  工种只作为「身份标签」：不隔离权限时，工种选错也能登录（回退按姓名/登录名全表匹配）。
 *  开启 ROLE_ISOLATION 后严格按工种匹配，恢复阶段一的隔离行为。 */
function findStaffForLogin(login, job) {
  const q = String(login || '').trim();
  if (!q) return null;
  if (job) {
    const exact = get('SELECT * FROM staff WHERE enabled = 1 AND (login_name = ? OR name = ?) AND job = ? ORDER BY id LIMIT 1', [q, q, String(job)]);
    if (exact) return exact;
    if (ROLE_ISOLATION) return null;
  }
  return get('SELECT * FROM staff WHERE enabled = 1 AND (login_name = ? OR name = ?) ORDER BY id LIMIT 1', [q, q]) || null;
}

/**
 * 员工 → 影子系统账号
 * 会话表 sessions.admin_id 有外键指向 admins，为了让员工也能开会话而又不改表结构，
 * 给每个员工建一条 admins 记录（staff_id>0），口令为随机值（不可用于口令登录）。
 */
function ensureShadowAdmin(staff) {
  if (!staff) return null;
  const role = staffRole(staff);
  const existing = get('SELECT * FROM admins WHERE staff_id = ? AND staff_id <> 0', [staff.id]);
  if (existing) {
    if (existing.name !== staff.name || existing.role !== role ||
        existing.status !== 'active' || existing.job !== (staff.job || '')) {
      run('UPDATE admins SET name=?, role=?, status=?, job=? WHERE id=?',
        [staff.name, role, 'active', staff.job || '', existing.id]);
      return get('SELECT * FROM admins WHERE id=?', [existing.id]);
    }
    return existing;
  }
  const { hash, salt } = hashPassword(crypto.randomBytes(24).toString('hex'));
  run(`INSERT INTO admins (username, pwd_hash, salt, name, role, status, staff_id, job)
       VALUES (?,?,?,?,?,?,?,?)`,
    ['staff:' + staff.id, hash, salt, staff.name, role, 'active', staff.id, staff.job || '']);
  return get('SELECT * FROM admins WHERE staff_id = ? AND staff_id <> 0', [staff.id]);
}

/** 员工可对外返回的字段（不含口令） */
function staffPublic(st) {
  if (!st) return null;
  const rk = staffRole(st);
  return {
    id: st.id,
    name: st.name,
    job: st.job || '',
    jobName: jobName(st.job),
    title: st.title || '',                       // 职务标签：开单 · 理疗师 / 正骨大夫 …
    roleKey: rk,                                 // 角色 key：boss/finance/doctor/nurse/…
    roleName: roleName(rk),                      // 角色名：老板/财务/医生/护士/…
    actions: actionsOf(rk),                      // 该角色能做的动作（前端展示用）
    loginName: st.login_name || st.name,
    phone: st.phone || '',
    role: rk,
    roleIsolated: ROLE_ISOLATION,
    enabled: Number(st.enabled) || 0,
    lastLoginAt: st.last_login_at || '',
  };
}

module.exports = {
  hashPassword, verifyPassword, PERMISSIONS, can, scopeOwnerOk,
  createSession, destroySession, resolveAdmin, resolveAdminByToken, SESSION_TTL_HOURS,
  JOBS, jobName, jobRole, staffRole, tokenOf, bypassEnabled, BYPASS_TOKEN, ROLE_ISOLATION,
  findStaffForLogin, ensureShadowAdmin, staffPublic,
  ROLES, roleName, ROLE_ACTIONS, actionsOf, permissionsOf,
};
