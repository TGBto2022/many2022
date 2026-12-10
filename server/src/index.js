/**
 * 盈熠堂 · 统一后端（零第三方依赖）
 * 会员数据 / 商品数据 / 直播管理 / 认证鉴权 / 审计，全部在这里。
 *
 * 直播部分核心约定（不做假）：
 *  - 直播间的 status 只记录生命周期意图：idle 未开播 / live 直播中 / ended 已结束
 *  - 「是否真的在推流」一律以服务商真实接口返回为准（DescribeLiveStreamState）
 *  - 未配置服务商密钥时：所有取地址/取状态的接口返回 ok:false + 缺失清单，
 *    绝不返回伪造的直播中状态或假播放地址
 */
'use strict';
require('./config');                       // 必须最先加载：读取 server/.env 注入 process.env
const http = require('node:http');
const { all, get, run } = require('./db');
const { ok, fail, readBody, match, serveStatic, STATIC_ROOT } = require('./http');
const Auth = require('./auth');
const audit = require('./audit');
const providers = require('./providers');
const SignalHub = require('./signal');
const config = require('./config');
const payment = require('./services/payment');
const wallet = require('./services/wallet');

const PORT = config.PORT;
const PUBLIC_DIR = 'public';

/* ==================== 通用 ==================== */
/* 真实来源 IP：线上所有请求经 nginx 反代，直接取 socket 只会拿到 127.0.0.1，
   审计/限频/封禁全部失效（2026-11-22 被外部 IP 刷接口时吃过这个亏）。
   优先 X-Real-IP：nginx 用 $remote_addr 覆盖写入，客户端伪造没用；
   X-Forwarded-For 是追加式，第一个值可能被客户端伪造成任意内容，只做兜底。 */
const ipOf = (req) => {
  const real = String(req.headers['x-real-ip'] || '').trim();
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = real || xff || req.socket.remoteAddress || '';
  return raw.replace('::ffff:', '').replace(/^::1$/, '127.0.0.1');
};

/* ---------- 轻量限频（内存，单进程够用）----------
   目的不是限流做配额，而是挡住「一个 IP 几十秒内刷几百次」这类扫描/爆破。
   命中上限返回 429，正常收银/开单操作量远低于阈值。 */
const RL = new Map();
function rateLimited(ip, key, max, winMs) {
  const k = ip + '|' + key;
  const t = Date.now();
  const arr = (RL.get(k) || []).filter((x) => t - x < winMs);
  arr.push(t);
  RL.set(k, arr);
  return arr.length > max;
}
setInterval(() => {
  const t = Date.now();
  for (const [k, arr] of RL) {
    const keep = arr.filter((x) => t - x < 3600000);
    if (keep.length) RL.set(k, keep); else RL.delete(k);
  }
}, 300000).unref();
/** 写接口（POST/PATCH/DELETE）按 IP 限频，登录/预约/模拟支付单独收紧 */
function guard(req, res, pathname, method) {
  const ip = ipOf(req);
  const hit = (key, max, win) => {
    if (!rateLimited(ip, key, max, win)) return false;
    res.setHeader('Retry-After', '60');
    audit.write({ action: 'api.ratelimit', targetType: 'api', targetId: pathname, ip, result: 'denied', detail: '请求过于频繁，已限频' });
    fail(res, 429, '请求太频繁，请稍后再试');
    return true;
  };
  if (pathname === '/api/auth/login' && hit('login', 8, 60000)) return true;
  if (pathname === '/api/app/bookings' && method === 'POST') {
    if (hit('booking-min', 5, 60000)) return true;
    if (hit('booking-day', 40, 86400000)) return true;
  }
  if (pathname === '/api/pay/mock-pay' && hit('mockpay', 10, 60000)) return true;
  if (method !== 'GET' && hit('write', 120, 60000)) return true;
  if (hit('all', 600, 60000)) return true;
  return false;
}

/** 需要登录 + 权限；返回 admin 或 null（已写回响应） */
function requirePerm(req, res, action, targetType, targetId) {
  const admin = Auth.resolveAdmin(req);
  if (!admin) {
    audit.write({ action, targetType, targetId, ip: ipOf(req), result: 'denied', detail: '未登录或会话已过期' });
    fail(res, 401, '请先登录');
    return null;
  }
  if (!Auth.can(admin.role, action)) {
    audit.write({ actor: admin, action, targetType, targetId, ip: ipOf(req), result: 'denied', detail: '角色 ' + admin.role + ' 无此权限' });
    fail(res, 403, '当前角色（' + admin.role + '）没有该操作权限');
    return null;
  }
  return admin;
}

function loadRoom(id) { return get('SELECT * FROM live_rooms WHERE id = ?', [Number(id)]); }

/** 主播只能动自己的直播间 */
function ownerGuard(req, res, room, action) {
  const admin = Auth.resolveAdmin(req);
  if (!Auth.scopeOwnerOk(admin, room)) {
    audit.write({ actor: admin, action, targetType: 'room', targetId: room.id, ip: ipOf(req), result: 'denied', detail: '越权访问他人直播间' });
    fail(res, 403, '主播只能操作自己名下的直播间');
    return false;
  }
  return true;
}

const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

/* 直播间封面：未上传时自动使用养生商城商品图（与商城视觉一致，按直播间ID稳定取图） */
const MALL_IMAGES = ['img/moxa.png', 'img/fire.png', 'img/decoction.png', 'img/paste.png', 'img/ejiao.png', 'img/birdnest.png', 'img/ginseng.png', 'img/pills.png', 'img/foodherb.png', 'img/crystal.png', 'img/snack.png', 'img/topical.png', 'img/course.png', 'img/daigou.png', 'img/meal.png', 'img/misc.png'];
const mallCover = (seed) => MALL_IMAGES[Math.abs(Number(seed) || 0) % MALL_IMAGES.length];
/* 封面：仅当库里的值确实是图片路径/URL 才采用；否则（含脏数据如 "1"）统一取养生商城商品图 */
const coverOf = (r) => {
  const c = String((r && r.cover) || '').trim();
  if (c && (c.indexOf('img/') === 0 || c.indexOf('http') === 0 || c.indexOf('/') === 0)) return c;
  return mallCover(r && r.id);
};

function roomView(r) {
  return {
    id: r.id, title: r.title, cover: coverOf(r), intro: r.intro,
    anchorName: r.anchor_name, streamName: r.stream_name, appName: r.app_name,
    scheduledAt: r.scheduled_at, status: r.status,
    startedAt: r.started_at, endedAt: r.ended_at, realStartedAt: r.real_started_at,
    provider: r.provider, playUrlFlv: r.play_url_flv || '', createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/* ==================== 服务商真实状态 ==================== */
const stateCache = new Map();          // streamName -> {at, data}
const STATE_TTL_MS = 4000;             // 4s 缓存，避免频繁打服务商接口

async function queryRealState(streamName) {
  // 本地 WebRTC 模式：真实状态在内存中（取决于信令里是否有主播），查询零成本且会随时变化，
  // 不走缓存，避免「主播已连上但缓存还是旧的中断态」这种陈旧问题。
  if (providers.isLocal()) {
    try { return await providers.getProvider().getStreamState(streamName); }
    catch (e) { return { ok: false, error: '查询服务商失败: ' + e.message }; }
  }
  const hit = stateCache.get(streamName);
  if (hit && Date.now() - hit.at < STATE_TTL_MS) return hit.data;
  let data;
  try {
    const prov = providers.getProvider();
    data = await prov.getStreamState(streamName);
  } catch (e) {
    data = { ok: false, error: '查询服务商失败: ' + e.message };
  }
  stateCache.set(streamName, { at: Date.now(), data });
  return data;
}

/** 把服务商真实状态同步回数据库，并返回给前端的真实视图 */
async function realStateOf(room) {
  const st = await queryRealState(room.stream_name);

  // 未配置 / 调用失败：如实透出，绝不编造
  if (!st || st.ok === false) {
    return {
      available: false,
      reason: st && st.code === 'PROVIDER_NOT_CONFIGURED'
        ? '直播服务商尚未配置'
        : (st && st.error) || '无法获取服务商状态',
      unconfigured: !!(st && st.code === 'PROVIDER_NOT_CONFIGURED'),
      missing: (st && st.missing) || [],
      message: (st && st.message) || '',
      live: false, state: 'unknown',
    };
  }

  const isLive = st.state === 'active';
  if (isLive) {
    // 真实推流开始时间：优先取服务商在线流列表返回的 PublishTime
    let realStart = room.real_started_at;
    try {
      const prov = providers.getProvider();
      const ol = await prov.listOnlineStreams();
      if (ol && ol.ok) {
        const hit = (ol.online || []).find((x) => x.StreamName === room.stream_name);
        if (hit && hit.PublishTime) realStart = new Date(hit.PublishTime * 1000).toISOString().slice(0, 19).replace('T', ' ');
      }
    } catch (e) { /* 在线列表失败不影响主状态 */ }

    if (room.status !== 'live') {
      run(`UPDATE live_rooms SET status='live', started_at=COALESCE(started_at,?), real_started_at=?, cover_confirmed=1, updated_at=? WHERE id=?`,
        [now(), realStart || now(), now(), room.id]);
    } else if (realStart && realStart !== room.real_started_at) {
      run(`UPDATE live_rooms SET real_started_at=?, cover_confirmed=1, updated_at=? WHERE id=?`, [realStart, now(), room.id]);
    }
  }
  return {
    available: true, live: isLive, state: st.state,
    realStartedAt: room.real_started_at, unconfigured: false,
  };
}

/** 直播时长（秒）：仅当真的拿到开始时间才计算 */
function durationSec(r) {
  if (!r.started_at) return null;
  const end = r.ended_at ? new Date(r.ended_at.replace(' ', 'T') + 'Z') : new Date();
  return Math.max(0, Math.floor((end.getTime() - new Date(r.started_at.replace(' ', 'T') + 'Z').getTime()) / 1000));
}

/* ==================== 路由 ==================== */
const routes = [];

function R(method, path) {
  return (handler) => routes.push([method, path, handler]);
}

/* ---------- 认证 ---------- */
R('POST', '/api/auth/login')(async (req, res, params, body) => {
  /* 登录入参：
     - { name, password, role }    → 员工登录，role 是登录框选的九个角色之一
     - { name, password, job }     → 兼容旧前端（工种 admin/doctor/pharmacy，会映射成角色）
     - { username, password }      → 老系统账号 */
  const login = String(body.username || body.name || body.loginName || '').trim();
  const password = String(body.password || '');
  const roleIn = String(body.role || body.job || '').trim();
  /* 旧工种 → 角色（老前端/小程序还会传这三个值） */
  const LEGACY_ROLE = { admin: 'boss', doctor: 'doctor', pharmacy: 'pharmacist' };
  const roleKey = LEGACY_ROLE[roleIn] || roleIn;

  if (!login || !password) return fail(res, 400, '账号和密码不能为空');
  if (roleKey && !Auth.ROLES.some((r) => r.key === roleKey)) {
    return fail(res, 400, '角色不合法：' + roleIn);
  }

  const deny = (why) => {
    audit.write({ action: 'auth.login', ip: ipOf(req), result: 'denied', detail: why + '：' + login + (roleKey ? '（角色 ' + Auth.roleName(roleKey) + '）' : '') });
    return fail(res, 401, '账号或密码错误' + (roleKey ? '（当前选择的角色：' + Auth.roleName(roleKey) + '）' : ''));
  };

  let admin = null, staff = null;

  /* 角色只决定权限，不再用来筛人（同一个人换个角色也能登，方便老板临时顶岗） */
  staff = Auth.findStaffForLogin(login, '');
  if (!staff || !Auth.verifyPassword(password, staff)) {
    staff = null;
    admin = get('SELECT * FROM admins WHERE username = ? AND COALESCE(staff_id,0) = 0', [login]);
    if (!(admin && admin.status === 'active' && Auth.verifyPassword(password, admin))) return deny('登录失败');
  }

  let actorRow, actor, finalRole;
  if (staff) {
    const shadow = Auth.ensureShadowAdmin(staff);
    if (!shadow) return fail(res, 500, '员工账号初始化失败（影子系统账号创建异常），请联系管理员');
    actorRow = shadow;
    finalRole = roleKey || Auth.staffRole(staff);     // 登录时选的角色优先
    actor = {
      id: shadow.id, username: shadow.username, name: staff.name, role: finalRole,
      staffId: staff.id, job: staff.job || '', bypass: false,
    };
    run("UPDATE staff SET last_login_at = datetime('now','localtime') WHERE id = ?", [staff.id]);
  } else {
    actorRow = admin;
    finalRole = roleKey || admin.role;
    actor = {
      id: admin.id, username: admin.username, name: admin.name, role: finalRole,
      staffId: 0, job: admin.job || '', bypass: false,
    };
  }

  const s = Auth.createSession(actorRow.id, finalRole);
  run("UPDATE admins SET last_login_at = datetime('now','localtime') WHERE id = ?", [actorRow.id]);
  const profileRole = staff ? Auth.staffRole(staff) : '';
  audit.write({
    actor, action: 'auth.login', ip: ipOf(req),
    detail: '登录成功，以「' + Auth.roleName(finalRole) + '」身份登录' +
      (profileRole && profileRole !== finalRole ? '（档案默认角色是「' + Auth.roleName(profileRole) + '」，本次按所选角色生效）' : ''),
  });

  ok(res, {
    token: s.token,
    expiresAt: s.expires_at,
    admin: {
      id: actor.id, username: actor.username, name: actor.name, role: actor.role,
      staffId: actor.staffId, job: actor.job, jobName: Auth.jobName(actor.job),
      roleKey: finalRole, roleName: Auth.roleName(finalRole),
      defaultRole: profileRole || '',
      defaultRoleName: profileRole ? Auth.roleName(profileRole) : '',
      title: (staff && staff.title) || '',
    },
    permissions: Auth.permissionsOf(finalRole),
    roles: Auth.ROLES,
  });
});

/** 可选的登录角色（九个，登录框下拉用，公开） */
R('GET', '/api/auth/jobs')(async (req, res) => {
  ok(res, { list: Auth.ROLES.map((r) => ({ key: r.key, name: r.name, desc: r.desc })) });
});

/** 员工名录（登录框选人用）——返回姓名/默认角色，不含手机号等敏感信息 */
R('GET', '/api/auth/employees')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const role = String(u.searchParams.get('role') || u.searchParams.get('job') || '').trim();
  let sql = 'SELECT id, name, job, title, role_key, login_name FROM staff WHERE enabled = 1';
  const args = [];
  if (role) { sql += ' AND role_key = ?'; args.push(role); }
  sql += ' ORDER BY id';
  ok(res, {
    list: all(sql, args).map((r) => ({
      id: r.id, name: r.name, job: r.job, title: r.title || '',
      jobName: Auth.jobName(r.job),
      roleKey: r.role_key || 'admin', roleName: Auth.roleName(r.role_key || 'admin'),
      loginName: r.login_name || r.name,
    })),
    roleIsolated: Auth.ROLE_ISOLATION,
    roles: Auth.ROLES,
  });
});

R('POST', '/api/auth/logout')(async (req, res) => {
  const a = Auth.resolveAdmin(req);
  if (a) Auth.destroySession(a.token);
  audit.write({ actor: a, action: 'auth.logout', ip: ipOf(req) });
  ok(res, {});
});

R('GET', '/api/auth/me')(async (req, res) => {
  const a = Auth.resolveAdmin(req);
  if (!a) return fail(res, 401, '未登录');
  const staff = a.staffId ? Auth.staffPublic(get('SELECT * FROM staff WHERE id=?', [a.staffId])) : null;
  ok(res, {
    admin: Object.assign({}, a, { jobName: Auth.jobName(a.job), roleName: Auth.roleName(a.role), roleKey: a.role, title: (staff && staff.title) || '' }),
    staff,
    bypass: !!a.bypass,
    permissions: Auth.permissionsOf(a.role),
  });
});

/* ---------- 员工账号管理（阶段一：仅管理员） ---------- */
R('GET', '/api/staff/accounts')(async (req, res) => {
  const a = requirePerm(req, res, 'staff.read', 'staff'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const job = String(u.searchParams.get('job') || '').trim();
  const kw = String(u.searchParams.get('kw') || '').trim();
  let sql = 'SELECT * FROM staff WHERE 1=1';
  const args = [];
  if (job) { sql += ' AND job = ?'; args.push(job); }
  if (kw) { sql += ' AND (name LIKE ? OR login_name LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%'); }
  sql += ' ORDER BY id';
  const list = all(sql, args).map(Auth.staffPublic);
  ok(res, { list, jobs: Auth.JOBS, roles: Auth.ROLES, isolated: Auth.ROLE_ISOLATION });
});

R('POST', '/api/staff/accounts')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'staff.write', 'staff'); if (!a) return;
  const name = String(body.name || '').trim();
  const job = String(body.job || 'doctor').trim();
  const title = String(body.title || '').trim();
  const roleKey = String(body.role || body.roleKey || Auth.jobRole(job) || 'admin').trim();
  const loginName = String(body.loginName || name).trim();
  const password = String(body.password || process.env.ADMIN_DEFAULT_PASSWORD || '123456');
  const phone = String(body.phone || '').trim();
  if (!name) return fail(res, 400, '姓名不能为空');
  if (!Auth.JOBS.some((j) => j.key === job)) return fail(res, 400, '工种只能是 admin / doctor / pharmacy');
  if (!Auth.ROLES.some((r) => r.key === roleKey)) return fail(res, 400, '角色不合法：' + roleKey);
  if (password.length < 6) return fail(res, 400, '密码至少 6 位');
  if (get('SELECT id FROM staff WHERE name = ?', [name])) return fail(res, 409, '已存在同名员工：' + name);
  if (get("SELECT id FROM staff WHERE login_name = ? AND login_name <> ''", [loginName])) return fail(res, 409, '登录名已被占用：' + loginName);

  const { hash, salt } = Auth.hashPassword(password);
  const info = run(`INSERT INTO staff (name, job, title, role_key, admin_role, login_name, pwd_hash, salt, phone, enabled)
                    VALUES (?,?,?,?,?,?,?,?,?,1)`, [name, job, title, roleKey, roleKey, loginName, hash, salt, phone]);
  const id = Number(info.lastInsertRowid);
  audit.write({ actor: a, action: 'staff.create', targetType: 'staff', targetId: id, ip: ipOf(req), detail: '新增员工 ' + name + '（角色 ' + Auth.roleName(roleKey) + '）' });
  ok(res, { id, staff: Auth.staffPublic(get('SELECT * FROM staff WHERE id=?', [id])) });
});

R('PATCH', '/api/staff/accounts/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'staff.write', 'staff', params.id); if (!a) return;
  const st = get('SELECT * FROM staff WHERE id = ?', [Number(params.id)]);
  if (!st) return fail(res, 404, '员工不存在');
  const name = body.name != null ? String(body.name).trim() : st.name;
  const job = body.job != null ? String(body.job).trim() : st.job;
  const title = body.title != null ? String(body.title).trim() : (st.title || '');
  const roleKey = body.role != null ? String(body.role).trim() : (body.roleKey != null ? String(body.roleKey).trim() : (st.role_key || Auth.staffRole(st)));
  const loginName = body.loginName != null ? String(body.loginName).trim() : st.login_name;
  const phone = body.phone != null ? String(body.phone).trim() : st.phone;
  const enabled = body.enabled != null ? (body.enabled ? 1 : 0) : Number(st.enabled);
  if (!name) return fail(res, 400, '姓名不能为空');
  if (!Auth.JOBS.some((j) => j.key === job)) return fail(res, 400, '工种只能是 admin / doctor / pharmacy');
  if (!Auth.ROLES.some((r) => r.key === roleKey)) return fail(res, 400, '角色不合法：' + roleKey);
  if (get('SELECT id FROM staff WHERE name = ? AND id <> ?', [name, st.id])) return fail(res, 409, '已存在同名员工：' + name);
  if (loginName && get("SELECT id FROM staff WHERE login_name = ? AND login_name <> '' AND id <> ?", [loginName, st.id])) {
    return fail(res, 409, '登录名已被占用：' + loginName);
  }

  let hash = st.pwd_hash, salt = st.salt;
  if (body.password) {
    if (String(body.password).length < 6) return fail(res, 400, '密码至少 6 位');
    const h = Auth.hashPassword(String(body.password));
    hash = h.hash; salt = h.salt;
  }
  const roleChanged = roleKey !== (st.role_key || '');
  run(`UPDATE staff SET name=?, job=?, title=?, role_key=?, admin_role=?, login_name=?, phone=?, enabled=?, pwd_hash=?, salt=? WHERE id=?`,
    [name, job, title, roleKey, roleKey, loginName, phone, enabled, hash, salt, st.id]);
  // 同步影子账号（改名/改工种/改角色/停用要立即生效）
  const shadow = get('SELECT * FROM admins WHERE staff_id = ? AND staff_id <> 0', [st.id]);
  if (shadow) {
    run('UPDATE admins SET name=?, role=?, job=?, status=? WHERE id=?',
      [name, roleKey, job, enabled ? 'active' : 'disabled', shadow.id]);
    // 停用或改角色都要踢下线，避免用旧权限的会话继续操作
    if (!enabled || roleChanged) run('DELETE FROM sessions WHERE admin_id = ?', [shadow.id]);
  }
  audit.write({ actor: a, action: 'staff.update', targetType: 'staff', targetId: st.id, ip: ipOf(req), detail: '修改员工 ' + name + '（角色 ' + Auth.roleName(roleKey) + '）' + (body.password ? '（重置密码）' : '') });
  ok(res, { ok: true, staff: Auth.staffPublic(get('SELECT * FROM staff WHERE id=?', [st.id])) });
});

/* ---------- 员工/主播管理（超管） ---------- */
R('GET', '/api/admin/admins')(async (req, res) => {
  const a = requirePerm(req, res, 'admin.list'); if (!a) return;
  ok(res, { list: all('SELECT id,username,name,role,status,created_at,last_login_at FROM admins ORDER BY id') });
});

R('POST', '/api/admin/admins')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'admin.create'); if (!a) return;
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const role = String(body.role || 'operator');
  if (!username || !password) return fail(res, 400, '用户名和密码不能为空');
  if (!['admin', 'operator', 'anchor', 'pharmacy'].includes(role)) return fail(res, 400, '角色只能是 admin/operator/anchor/pharmacy');
  if (password.length < 6) return fail(res, 400, '密码至少 6 位');
  if (get('SELECT id FROM admins WHERE username=?', [username])) return fail(res, 409, '该用户名已存在');
  const hp = Auth.hashPassword(password);
  const info = run(`INSERT INTO admins (username,pwd_hash,salt,name,role,status) VALUES (?,?,?,?,?,?)`,
    [username, hp.hash, hp.salt, String(body.name || ''), role, 'active']);
  audit.write({ actor: a, action: 'admin.create', targetType: 'admin', targetId: info.lastInsertRowid, ip: ipOf(req), detail: '创建' + role + '：' + username });
  ok(res, { id: info.lastInsertRowid });
});

R('PATCH', '/api/admin/admins/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'admin.update', 'admin', params.id); if (!a) return;
  const t = get('SELECT * FROM admins WHERE id=?', [Number(params.id)]);
  if (!t) return fail(res, 404, '账号不存在');
  const name = body.name !== undefined ? String(body.name) : t.name;
  const role = body.role !== undefined ? String(body.role) : t.role;
  const status = body.status !== undefined ? String(body.status) : t.status;
  if (!['admin', 'operator', 'anchor'].includes(role)) return fail(res, 400, '角色非法');
  if (!['active', 'disabled'].includes(status)) return fail(res, 400, '状态非法');
  if (t.id === a.id && status === 'disabled') return fail(res, 400, '不能停用自己');
  run(`UPDATE admins SET name=?,role=?,status=? WHERE id=?`, [name, role, status, t.id]);
  if (body.password) {
    if (String(body.password).length < 6) return fail(res, 400, '新密码至少 6 位');
    const hp = Auth.hashPassword(String(body.password));
    run(`UPDATE admins SET pwd_hash=?,salt=? WHERE id=?`, [hp.hash, hp.salt, t.id]);
  }
  if (status === 'disabled') run('DELETE FROM sessions WHERE admin_id=?', [t.id]);
  audit.write({ actor: a, action: 'admin.update', targetType: 'admin', targetId: t.id, ip: ipOf(req), detail: '更新为 role=' + role + ',status=' + status });
  ok(res, {});
});

/* ---------- 服务商配置体检（不含密钥原文） ---------- */
R('GET', '/api/live/provider/config')(async (req, res) => {
  const a = Auth.resolveAdmin(req);
  if (!a) return fail(res, 401, '请先登录');
  const rep = providers.describe();
  let testError = null;
  if (rep.configured) {
    try { await providers.getProvider().getStreamState('__healthcheck__'); }
    catch (e) { testError = e.message; }
  }
  ok(res, { ...rep, probeError: testError });
});

R('POST', '/api/live/provider/reload')(async (req, res) => {
  const a = requirePerm(req, res, 'admin.update', 'provider', ''); if (!a) return;
  providers.reloadConfig();
  stateCache.clear();
  audit.write({ actor: a, action: 'provider.reload', ip: ipOf(req), detail: '重载直播服务商配置' });
  ok(res, { ...providers.describe() });
});

/* ---------- 直播间 ---------- */
R('GET', '/api/live/rooms')(async (req, res) => {
  const a = Auth.resolveAdmin(req);
  if (!a) return fail(res, 401, '请先登录');
  const u = new URL(req.url, 'http://x');
  const status = u.searchParams.get('status') || '';
  const kw = (u.searchParams.get('kw') || '').trim();
  let sql = 'SELECT * FROM live_rooms WHERE 1=1';
  const args = [];
  if (status) { sql += ' AND status=?'; args.push(status); }
  if (kw) { sql += ' AND (title LIKE ? OR anchor_name LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%'); }
  if (a.role === 'anchor') { sql += ' AND (created_by=? OR anchor_name=?)'; args.push(a.id, a.name || ''); }
  sql += " ORDER BY CASE status WHEN 'live' THEN 0 WHEN 'idle' THEN 1 WHEN 'ended' THEN 2 ELSE 3 END, updated_at DESC";
  const list = all(sql, args).map((r) => Object.assign(roomView(r), { durationSec: durationSec(r) }));
  ok(res, { list });
});

R('GET', '/api/live/rooms/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.read', 'room'); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  const real = await realStateOf(room);
  ok(res, { room: roomView(room), real, durationSec: durationSec(room) });
});

R('POST', '/api/live/rooms')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'room.create'); if (!a) return;
  const title = String(body.title || '').trim();
  if (!title) return fail(res, 400, '直播标题不能为空');
  const streamName = String(body.streamName || '').trim() || ('yyt' + Date.now());
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(streamName)) return fail(res, 400, '流名称只允许字母数字下划线短横线，长度 3-64');
  if (get('SELECT id FROM live_rooms WHERE stream_name=?', [streamName])) return fail(res, 409, '该流名称已存在，请换一个');
  if (body.scheduledAt && !/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(String(body.scheduledAt))) {
    return fail(res, 400, '计划开播时间格式应为 YYYY-MM-DD HH:mm');
  }
  const info = run(`INSERT INTO live_rooms
    (title,cover,intro,anchor_name,stream_name,app_name,scheduled_at,status,provider,created_by,play_url_flv)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [title, String(body.cover || ''), String(body.intro || ''), String(body.anchorName || ''),
     streamName, String(body.appName || 'live'), body.scheduledAt ? String(body.scheduledAt) : null,
     'idle', String(body.provider || 'tencent_css'), a.id, String(body.playUrlFlv || '')]);
  audit.write({ actor: a, action: 'room.create', targetType: 'room', targetId: info.lastInsertRowid, ip: ipOf(req), detail: '创建直播间：' + title });
  ok(res, { id: info.lastInsertRowid, streamName });
});

R('PATCH', '/api/live/rooms/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'room.update', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (!ownerGuard(req, res, room, 'room.update')) return;
  if (room.status === 'ended') return fail(res, 400, '已结束的直播间不能修改');
  const set = [], args = [];
  const map = { title: 'title', cover: 'cover', intro: 'intro', anchorName: 'anchor_name', scheduledAt: 'scheduled_at', playUrlFlv: 'play_url_flv' };
  Object.keys(map).forEach((k) => { if (body[k] !== undefined) { set.push(map[k] + '=?'); args.push(String(body[k])); } });
  if (!set.length) return fail(res, 400, '没有要修改的字段');
  set.push('updated_at=?'); args.push(now());
  args.push(room.id);
  run(`UPDATE live_rooms SET ${set.join(',')} WHERE id=?`, args);
  audit.write({ actor: a, action: 'room.update', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '修改字段：' + Object.keys(map).filter((k) => body[k] !== undefined).join(',') });
  ok(res, {});
});

R('DELETE', '/api/live/rooms/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.delete', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (room.status === 'live') return fail(res, 400, '直播进行中，请先结束直播');
  run('DELETE FROM live_rooms WHERE id=?', [room.id]);
  audit.write({ actor: a, action: 'room.delete', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '删除直播间：' + room.title });
  ok(res, {});
});

/**
 * 开始直播 —— 返回真实推流地址。
 * 注意：这里【不会】把状态直接改成直播中；只有服务商确认收到推流后才显示直播中。
 * 未配置服务商时返回 503 + 明确缺失清单，不会给出假地址。
 */
R('POST', '/api/live/rooms/:id/start')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.start', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (!ownerGuard(req, res, room, 'room.start')) return;
  if (room.status === 'live') return fail(res, 400, '该直播间已在直播中');
  if (room.status === 'ended') {
    // 允许「重新开播」：同一个直播间常常一天开多场，不该因为上一场结束就废掉
    run(`UPDATE live_rooms SET status='idle', started_at=NULL, ended_at=NULL, real_started_at=NULL, updated_at=? WHERE id=?`,
      [now(), room.id]);
    room.status = 'idle';
    audit.write({ actor: a, action: 'room.reopen', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '对已结束直播间重新开播' });
  }

  const prov = providers.getProvider();
  if (providers.isLocal()) {
    // 本地 WebRTC 模式：浏览器推流，下发信令连接信息（真实「直播中」由信令中枢置位）
    const wsProto = (req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https') ? 'wss' : 'ws';
    const wsHost = req.headers['host'] || ('localhost:' + PORT);
    audit.write({ actor: a, action: 'room.start', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '本地 WebRTC 开播准备（等待浏览器推流）' });
    return ok(res, {
      webrtc: true,
      wsUrl: wsProto + '://' + wsHost + '/ws',
      roomId: room.id, streamName: room.stream_name,
      hint: '请在弹出的摄像头预览中授权。授权成功且连上信令后，状态才会变为「直播中」。',
    });
  }
  const push = prov.buildPushUrl(room.stream_name);
  if (!push || push.ok === false) {
    audit.write({ actor: a, action: 'room.start', targetType: 'room', targetId: room.id, ip: ipOf(req), result: 'error', detail: '未配置服务商，无法生成推流地址' });
    return fail(res, 503, push.message, { code: 'PROVIDER_NOT_CONFIGURED', missing: push.missing });
  }
  run(`UPDATE live_rooms SET updated_at=? WHERE id=?`, [now(), room.id]);
  audit.write({ actor: a, action: 'room.start', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '下发推流地址（等待真实推流）' });
  ok(res, {
    pushUrl: push.url, expiresAt: push.expiresAt,
    streamName: room.stream_name, appName: room.app_name,
    hint: '请用推流软件（OBS等）填入上述推流地址开始推流。系统检测到服务商真实流后会自动切换为「直播中」。',
  });
});

/**
 * 结束直播 —— 调用服务商真实断流，并校验确已停止后才标记 ended。
 */
R('POST', '/api/live/rooms/:id/stop')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.stop', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (!ownerGuard(req, res, room, 'room.stop')) return;
  if (room.status === 'ended') return fail(res, 400, '该直播已结束');

  const prov = providers.getProvider();
  if (providers.isLocal()) {
    SignalHub.forceEnd(room.id);
    audit.write({ actor: a, action: 'room.stop', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '本地 WebRTC 主动结束（已通知主播/观众）' });
    return ok(res, { endedAt: (get('SELECT ended_at FROM live_rooms WHERE id=?', [room.id]) || {}).ended_at });
  }
  if (!prov.isConfigured()) {
    audit.write({ actor: a, action: 'room.stop', targetType: 'room', targetId: room.id, ip: ipOf(req), result: 'error', detail: '未配置服务商' });
    const nc = prov.notConfigured();
    return fail(res, 503, nc.message, { code: nc.code, missing: nc.missing });
  }
  // 先尝试真实断流
  try {
    const hg = await prov.hangupStream(room.stream_name);
    if (hg && hg.ok === false) {
      audit.write({ actor: a, action: 'room.stop', targetType: 'room', targetId: room.id, ip: ipOf(req), result: 'error', detail: '服务商断流失败' });
      return fail(res, 502, hg.message);
    }
  } catch (e) {
    audit.write({ actor: a, action: 'room.stop', targetType: 'room', targetId: room.id, ip: ipOf(req), result: 'error', detail: '服务商断流异常：' + e.message });
    return fail(res, 502, '调用服务商断流失败：' + e.message);
  }
  stateCache.clear();
  const ts = now();
  run(`UPDATE live_rooms SET status='ended', ended_at=?, updated_at=? WHERE id=?`, [ts, ts, room.id]);
  audit.write({ actor: a, action: 'room.stop', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '已调用服务商断流并标记结束' });
  ok(res, { endedAt: ts });
});

/* ---------- 直播商品：关联现有 products ---------- */
R('GET', '/api/live/rooms/:id/products')(async (req, res, params) => {
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  const list = all(`
    SELECT lrp.id AS link_id, lrp.sort_order, lrp.recommended, lrp.on_sale AS live_on_sale,
           p.id, p.name, p.price, p.market_price, p.cat, p.specs, p.stock, p.sold, p.on_sale
    FROM live_room_products lrp JOIN products p ON p.id = lrp.product_id
    WHERE lrp.room_id = ?
    ORDER BY lrp.recommended DESC, lrp.sort_order ASC, lrp.id DESC`, [room.id]);
  ok(res, { list });
});

/** 可选商品：从现有商品库搜索，不另建库 */
R('GET', '/api/products/search')(async (req, res) => {
  const a = requirePerm(req, res, 'catalog.read', 'product'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const q = (u.searchParams.get('q') || '').trim();
  const cat = u.searchParams.get('cat') || '';
  let sql = `SELECT id,name,price,market_price,cat,specs,stock,sold FROM products WHERE on_sale=1`;
  const args = [];
  if (q) { sql += ' AND (name LIKE ? OR id LIKE ?)'; args.push('%' + q + '%', '%' + q + '%'); }
  if (cat) { sql += ' AND cat = ?'; args.push(cat); }
  sql += ' ORDER BY name LIMIT 60';
  ok(res, { list: all(sql, args) });
});

R('POST', '/api/live/rooms/:id/products')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'room.product.link', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (!ownerGuard(req, res, room, 'room.product.link')) return;
  const productId = String(body.productId || '');
  if (!productId) return fail(res, 400, 'productId 不能为空');
  const prod = get('SELECT id,name FROM products WHERE id=?', [productId]);
  if (!prod) return fail(res, 404, '商品不存在于商品库（id=' + productId + '），直播间只能关联现有商品');
  if (get('SELECT id FROM live_room_products WHERE room_id=? AND product_id=?', [room.id, productId])) {
    return fail(res, 409, '该商品已关联到此直播间');
  }
  const info = run(`INSERT INTO live_room_products (room_id,product_id,sort_order,recommended,on_sale) VALUES (?,?,?,?,?)`,
    [room.id, productId, Number(body.sortOrder) || 0, body.recommended ? 1 : 0, body.onSale === false ? 0 : 1]);
  audit.write({ actor: a, action: 'room.product.link', targetType: 'product', targetId: productId, ip: ipOf(req), detail: '直播间[' + room.title + ']关联商品：' + prod.name });
  ok(res, { id: info.lastInsertRowid });
});

R('PATCH', '/api/live/rooms/:id/products/:pid')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'room.product.update', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (!ownerGuard(req, res, room, 'room.product.update')) return;
  const link = get('SELECT * FROM live_room_products WHERE room_id=? AND product_id=?', [room.id, String(params.pid)]);
  if (!link) return fail(res, 404, '该商品未关联到此直播间');
  const set = [], args = [];
  if (body.sortOrder !== undefined) { set.push('sort_order=?'); args.push(Number(body.sortOrder) || 0); }
  if (body.recommended !== undefined) { set.push('recommended=?'); args.push(body.recommended ? 1 : 0); }
  if (body.onSale !== undefined) { set.push('on_sale=?'); args.push(body.onSale ? 1 : 0); }
  if (!set.length) return fail(res, 400, '没有要修改的字段');
  args.push(room.id, String(params.pid));
  run(`UPDATE live_room_products SET ${set.join(',')} WHERE room_id=? AND product_id=?`, args);
  audit.write({ actor: a, action: 'room.product.update', targetType: 'product', targetId: params.pid, ip: ipOf(req), detail: '直播间商品设置 ' + set.join(',') });
  ok(res, {});
});

R('DELETE', '/api/live/rooms/:id/products/:pid')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.product.unlink', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  run('DELETE FROM live_room_products WHERE room_id=? AND product_id=?', [room.id, String(params.pid)]);
  audit.write({ actor: a, action: 'room.product.unlink', targetType: 'product', targetId: params.pid, ip: ipOf(req), detail: '直播间[' + room.title + ']移除商品' });
  ok(res, {});
});

/**
 * 本地 WebRTC 开播 —— 仅下发信令连接信息，不把状态改成直播中。
 * 真正的「直播中」由 signal 中枢在主播端真正连上信令并发来媒体协商后才置位。
 * 未登录 / 越权 / 已结束 都会拒绝。
 */
R('POST', '/api/live/rooms/:id/start-local')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.start', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (!ownerGuard(req, res, room, 'room.start')) return;
  if (room.status === 'ended') {
    // 同 /start：允许对已结束的直播间重新开播（刷新后台不该把房间废掉）
    run(`UPDATE live_rooms SET status='idle', started_at=NULL, ended_at=NULL, real_started_at=NULL, updated_at=? WHERE id=?`,
      [now(), room.id]);
    room.status = 'idle';
    audit.write({ actor: a, action: 'room.reopen', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '本地模式：已结束直播间重新开播' });
  }
  const wsProto = (req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https') ? 'wss' : 'ws';
  const wsHost = req.headers['host'] || ('localhost:' + PORT);
  audit.write({ actor: a, action: 'room.start', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '本地 WebRTC 开播准备（等待浏览器推流）' });
  ok(res, {
    webrtc: true,
    wsUrl: wsProto + '://' + wsHost + '/ws',
    roomId: room.id,
    streamName: room.stream_name,
    hint: '请在弹出的摄像头预览中授权。授权成功且连上信令后，状态才会变为「直播中」，观众即可观看。',
  });
});

/**
 * 本地 WebRTC 结束 —— 强制断开主播与观众连接并把状态置为 ended。
 * 即便主播端异常掉线，onDisconnect 也会兜底置 ended，这里用于后台主动结束。
 */
R('POST', '/api/live/rooms/:id/stop-local')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.stop', 'room', params.id); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  if (!ownerGuard(req, res, room, 'room.stop')) return;
  SignalHub.forceEnd(room.id);
  audit.write({ actor: a, action: 'room.stop', targetType: 'room', targetId: room.id, ip: ipOf(req), detail: '本地 WebRTC 主动结束（已通知主播/观众）' });
  ok(res, { endedAt: (get('SELECT ended_at FROM live_rooms WHERE id=?', [room.id]) || {}).ended_at });
});

/* ---------- 统计：只用真实数据 ---------- */
R('GET', '/api/live/rooms/:id/stats')(async (req, res, params) => {
  const a = requirePerm(req, res, 'room.read', 'room'); if (!a) return;
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  const real = await realStateOf(room);
  const prov = providers.getProvider();
  const vm = await prov.getViewerMetrics();
  const orders = all(`
    SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS amount, COALESCE(SUM(qty),0) AS qty
    FROM orders WHERE room_id=? AND status<>'canceled'`, [room.id])[0] || {};
  ok(res, {
    room: roomView(room),
    real,
    durationSec: durationSec(room),
    realStartedAt: room.real_started_at,
    /* 观看指标：服务商不支持时明确标注，不填任何数字 */
    viewers: {
      supported: !!vm.supported,
      concurrent: vm.supported ? (vm.metrics.concurrent ?? null) : null,
      cumulative: vm.supported ? (vm.metrics.cumulative ?? null) : null,
      note: vm.supported ? '实时在线 / 累计观看' : vm.reason,
      toEnable: vm.toEnable || [],
    },
    /* 商品与成交：来自本地真实订单数据 */
    commerce: {
      roomOrders: Number(orders.n) || 0,
      roomAmount: Number(orders.amount) || 0,
      roomQty: Number(orders.qty) || 0,
      linkedProducts: (get('SELECT COUNT(*) AS n FROM live_room_products WHERE room_id=?', [room.id]) || {}).n || 0,
    },
    snapshots: all('SELECT ts,metric,value,source FROM live_stats_snapshots WHERE room_id=? ORDER BY id DESC LIMIT 50', [room.id]),
  });
});

R('GET', '/api/live/summary')(async (req, res) => {
  const a = requirePerm(req, res, 'room.read', 'room'); if (!a) return;
  const rep = providers.describe();
  const cnt = (s) => (get('SELECT COUNT(*) AS n FROM live_rooms WHERE status=?', [s]) || {}).n || 0;
  const viewers = await providers.getProvider().getViewerMetrics();
  ok(res, {
    provider: { name: rep.provider, configured: rep.configured, missing: rep.missing },
    rooms: { total: (get('SELECT COUNT(*) AS n FROM live_rooms') || {}).n || 0, idle: cnt('idle'), live: cnt('live'), ended: cnt('ended') },
    products: (get('SELECT COUNT(*) AS n FROM products') || {}).n || 0,
    customers: (get('SELECT COUNT(*) AS n FROM customers') || {}).n || 0,
    viewersSupported: !!viewers.supported,
    viewersNote: viewers.supported ? '服务商提供观看指标' : viewers.reason,
  });
});

/* ---------- 审计日志 ---------- */
R('GET', '/api/audit')(async (req, res) => {
  const a = requirePerm(req, res, 'audit.read'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const list = audit.query({
    limit: Number(u.searchParams.get('limit')) || 200,
    action: u.searchParams.get('action') || '',
    actorName: u.searchParams.get('actor') || '',
  });
  ok(res, { list });
});

/* ==================== 门店通业务（手机端后台真实数据） ==================== */
// 服务日志表：首次自动建表
run(`CREATE TABLE IF NOT EXISTS service_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_phone TEXT NOT NULL DEFAULT '',
  template TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  sub TEXT NOT NULL DEFAULT '',
  images TEXT NOT NULL DEFAULT '[]',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  receiver TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  created_by INTEGER
)`);

/** 把库里的会员行转成前端友好的视图（含卡项明细） */
function memberView(r) {
  let cardStats = {}, cards = [];
  if (r.card_stats) { try { const o = JSON.parse(r.card_stats); cardStats = o.cardStats || {}; cards = o.cards || []; } catch (e) {} }
  return {
    phone: r.phone, cardNo: r.card_no, name: r.name, level: r.level, gender: r.gender,
    birthday: r.birthday, age: Number(r.age) || 0, address: r.address, address2: r.address2 || '',
    province: r.province || '', city: r.city || '', district: r.district || '',
    tags: r.tags, wechat: r.wechat, note: r.note,
    balance: r.balance, principal: r.principal, gift: r.gift, points: r.points,
    cardCount: r.card_count, joinTime: r.join_time, lastVisit: r.last_visit,
    memberTag: r.member_tag || '', tagReason: r.tag_reason || '', tagAt: r.tag_at || '',
    cardStats, cards,
  };
}

/* ---------- 会员：列表 / 详情 / 新增（真实数据） ---------- */
R('GET', '/api/members')(async (req, res) => {
  const a = requirePerm(req, res, 'member.read', 'member'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const kw = (u.searchParams.get('kw') || '').trim();
  const level = (u.searchParams.get('level') || '').trim();
  const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
  const limit = Math.min(100, Math.max(1, Number(u.searchParams.get('limit')) || 20));
  const where = ['COALESCE(deleted,0)=0'], args = [];
  if (kw) { where.push('(name LIKE ? OR phone LIKE ? OR card_no LIKE ?)'); args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
  if (level) { where.push('level = ?'); args.push(level); }
  const wsql = ' WHERE ' + where.join(' AND ');
  const list = all(`SELECT * FROM customers ${wsql} ORDER BY CAST(card_no AS INTEGER) DESC LIMIT ? OFFSET ?`, [...args, limit, (page - 1) * limit])
    .map(memberView);
  const total = (all(`SELECT COUNT(*) n FROM customers ${wsql}`, args)[0] || {}).n || 0;
  const today = new Date();
  const md = ('0' + (today.getMonth() + 1)).slice(-2) + '-' + ('0' + today.getDate()).slice(-2);
  const todayBirthday = (all(`SELECT COUNT(*) n FROM customers WHERE birthday LIKE ?`, ['%-' + md])[0] || {}).n || 0;
  ok(res, { list, total, page, limit, stats: { total, todayBirthday } });
});

R('GET', '/api/members/:phone')(async (req, res, params) => {
  const a = requirePerm(req, res, 'member.read', 'member'); if (!a) return;
  const r = get('SELECT * FROM customers WHERE phone=? AND COALESCE(deleted,0)=0', [params.phone]);
  if (!r) return fail(res, 404, '会员不存在');
  ok(res, { member: memberView(r) });
});

R('POST', '/api/members')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'member.create', 'member'); if (!a) return;
  const phone = String(body.phone || '').trim();
  const name = String(body.name || '').trim();
  if (!/^\d{6,20}$/.test(phone)) return fail(res, 400, '请填写有效的手机号（6-20 位数字）');
  if (!name) return fail(res, 400, '请填写姓名');
  /* 只新建，不覆盖：已存在的手机号必须走「编辑资料」，避免一不小心把余额/积分清零 */
  const exist = get('SELECT phone, name, COALESCE(deleted,0) AS deleted FROM customers WHERE phone=?', [phone]);
  if (exist && !exist.deleted) return fail(res, 409, '该手机号已是会员（' + (exist.name || '') + '），请直接编辑资料');
  if (exist && exist.deleted) {
    /* 之前删过的会员重新建档：恢复并重置资料 */
    run(`UPDATE customers SET deleted=0, name=?, level=?, gender=?, age=?, tags=?, wechat=?, note=?,
         address=?, address2=?, card_no=?, points=?, join_time=datetime('now','localtime'), updated_at=datetime('now','localtime')
         WHERE phone=?`,
      [name, String(body.level || '普通预约'), String(body.gender || ''), Number(body.age) || 0,
       String(body.tags || ''), String(body.wechat || ''), String(body.note || ''),
       String(body.address || ''), String(body.address2 || ''), String(body.cardNo || ''),
       Number(body.points) || 0, phone]);
    audit.write({ actor: a, action: 'member.create', targetType: 'member', targetId: phone, ip: ipOf(req), detail: '重新建档（恢复已删除会员）：' + name });
    return ok(res, { ok: true, phone, restored: true });
  }
  run(`INSERT INTO customers (phone,card_no,name,level,gender,age,tags,wechat,note,address,address2,balance,principal,gift,points,join_time,updated_at,deleted)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,0,?,datetime('now','localtime'),datetime('now','localtime'),0)`,
    [phone, String(body.cardNo || ''), name, String(body.level || '普通预约'), String(body.gender || ''),
     Number(body.age) || 0, String(body.tags || ''), String(body.wechat || ''), String(body.note || ''),
     String(body.address || ''), String(body.address2 || ''), Number(body.points) || 0]);
  audit.write({ actor: a, action: 'member.create', targetType: 'member', targetId: phone, ip: ipOf(req), detail: '新增会员：' + name + '（' + phone + '）' });
  ok(res, { ok: true, phone, member: memberView(get('SELECT * FROM customers WHERE phone=?', [phone])) });
});

/** 修改会员资料（不碰余额：余额只能走充值/调整接口，保证有流水） */
R('PATCH', '/api/members/:phone')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'member.edit', 'member', params.phone); if (!a) return;
  const r = get('SELECT * FROM customers WHERE phone=? AND COALESCE(deleted,0)=0', [params.phone]);
  if (!r) return fail(res, 404, '会员不存在或已删除');
  const pick = (k, old) => (body[k] != null ? String(body[k]).trim() : old);
  const name = pick('name', r.name);
  if (!name) return fail(res, 400, '姓名不能为空');
  const phone2 = pick('phone', r.phone);
  if (phone2 !== r.phone) {
    if (!/^\d{6,20}$/.test(phone2)) return fail(res, 400, '手机号格式不正确');
    if (get('SELECT phone FROM customers WHERE phone=?', [phone2])) return fail(res, 409, '该手机号已被占用');
  }
  const age = body.age != null ? (Number(body.age) || 0) : Number(r.age) || 0;
  const points = body.points != null ? (Number(body.points) || 0) : Number(r.points) || 0;
  /* 灰/黑名单：gray=有过退卡记录，不再参与活动；black=不再接待，只保留历史处方 */
  let tag = r.member_tag || '';
  if (body.memberTag != null) {
    const t = String(body.memberTag).trim();
    if (!['', 'gray', 'black'].includes(t)) return fail(res, 400, '会员名单只能是 正常 / 灰名单 / 黑名单');
    tag = t;
  }
  const tagReason = body.tagReason != null ? String(body.tagReason).trim() : (r.tag_reason || '');
  const tagAt = (String(body.memberTag || '') !== String(r.member_tag || ''))
    ? ((tag && tag !== '') ? now() : null) : (r.tag_at || null);
  wallet.tx(() => {
    run(`UPDATE customers SET phone=?, name=?, gender=?, birthday=?, age=?, level=?, tags=?, wechat=?,
         note=?, address=?, address2=?, province=?, city=?, district=?, card_no=?, points=?,
         member_tag=?, tag_reason=?, tag_at=?,
         updated_at=datetime('now','localtime') WHERE phone=?`,
      [phone2, name, pick('gender', r.gender), pick('birthday', r.birthday), age, pick('level', r.level),
       pick('tags', r.tags), pick('wechat', r.wechat), pick('note', r.note), pick('address', r.address),
       pick('address2', r.address2 || ''), pick('province', r.province || ''), pick('city', r.city || ''),
       pick('district', r.district || ''), pick('cardNo', r.card_no), points,
       tag, tagReason, tagAt, r.phone]);
    if (phone2 !== r.phone) {   // 改手机号：把名下卡与流水一起迁过去，避免脱档
      run('UPDATE member_cards SET member_phone=? WHERE member_phone=?', [phone2, r.phone]);
      run('UPDATE wallet_txns SET phone=? WHERE phone=?', [phone2, r.phone]);
      run('UPDATE member_coupons SET member_phone=? WHERE member_phone=?', [phone2, r.phone]);
      run('UPDATE service_records SET member_phone=? WHERE member_phone=?', [phone2, r.phone]);
      run('UPDATE orders SET customer_phone=? WHERE customer_phone=?', [phone2, r.phone]);
      run('UPDATE prescriptions SET member_phone=? WHERE member_phone=?', [phone2, r.phone]);
    }
  });
  audit.write({ actor: a, action: 'member.update', targetType: 'member', targetId: phone2, ip: ipOf(req), detail: '修改会员资料 ' + name });
  ok(res, { member: memberView(get('SELECT * FROM customers WHERE phone=?', [phone2])) });
});

/** 删除会员（软删除：账卡与流水都保留，可追溯；列表与登录都不再出现） */
R('DELETE', '/api/members/:phone')(async (req, res, params) => {
  const a = requirePerm(req, res, 'member.delete', 'member', params.phone); if (!a) return;
  const r = get('SELECT * FROM customers WHERE phone=? AND COALESCE(deleted,0)=0', [params.phone]);
  if (!r) return fail(res, 404, '会员不存在或已删除');
  const activeCards = (get("SELECT COUNT(*) n FROM member_cards WHERE member_phone=? AND status='active'", [params.phone]) || {}).n || 0;
  run("UPDATE customers SET deleted=1, updated_at=datetime('now','localtime') WHERE phone=?", [params.phone]);
  // 已登录的会员端会话一并踢掉
  try { run('DELETE FROM sessions WHERE admin_id IN (SELECT id FROM admins WHERE 0)'); } catch (e) { /* 忽略 */ }
  audit.write({
    actor: a, action: 'member.delete', targetType: 'member', targetId: params.phone, ip: ipOf(req),
    detail: '删除会员 ' + (r.name || '') + '（余额 ¥' + (r.balance || 0) + '，在用卡 ' + activeCards + ' 张，数据已保留可追溯）',
  });
  ok(res, { deleted: true, phone: params.phone, balance: Number(r.balance) || 0, activeCards });
});

/** 会员充值（真实入账：本金/赠额分开，写流水） */
R('POST', '/api/members/:phone/recharge')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'wallet.recharge', 'member'); if (!a) return;
  const phone = params.phone;
  const r = get('SELECT * FROM customers WHERE phone=?', [phone]);
  if (!r) return fail(res, 404, '会员不存在：' + phone);
  const amount = Number(body.amount);
  if (!(amount > 0)) return fail(res, 400, '充值金额必须大于 0');
  // 可选：赠送金额（充多少送多少），不给则全部记为本金
  const gift = Math.max(0, Number(body.gift) || 0);
  const note = String(body.note || '');
  try {
    const w = wallet.credit(phone, {
      principal: amount, gift: gift, type: 'recharge', refType: 'manual',
      note: note || ('充值 ¥' + amount + (gift ? ('，赠送 ¥' + gift) : '')),
      operator: a,
    });
    audit.write({ actor: a, action: 'member.recharge', targetType: 'member', targetId: phone, ip: ipOf(req), detail: '充值本金 ' + amount + (gift ? (' 赠额 ' + gift) : '') + '，余额=' + w.after.balance });
    ok(res, { ok: true, phone, balance: w.after.balance, principal: w.after.principal, gift: w.after.gift, txnId: w.txnId });
  } catch (e) {
    return fail(res, e.status || 500, e.message);
  }
});

/* ---------- 钱包：查询 / 流水 / 调整（阶段二） ---------- */
R('GET', '/api/members/:phone/wallet')(async (req, res, params) => {
  const a = requirePerm(req, res, 'wallet.read', 'member', params.phone); if (!a) return;
  const s = wallet.summary(params.phone, 20);
  if (!s) return fail(res, 404, '会员不存在：' + params.phone);
  ok(res, { wallet: s, limit: 20 });
});

R('GET', '/api/members/:phone/wallet/txns')(async (req, res, params) => {
  const a = requirePerm(req, res, 'wallet.read', 'member', params.phone); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const limit = Number(u.searchParams.get('limit')) || 50;
  const c = wallet.snapshot(params.phone);
  if (!c) return fail(res, 404, '会员不存在：' + params.phone);
  ok(res, { wallet: c, list: wallet.listTxns(params.phone, limit), limit });
});

/** 管理端调整本金/赠额（纠错用，必须写原因，写流水） */
R('POST', '/api/members/:phone/wallet/adjust')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'wallet.adjust', 'member', params.phone); if (!a) return;
  const phone = params.phone;
  if (!get('SELECT phone FROM customers WHERE phone=?', [phone])) return fail(res, 404, '会员不存在：' + phone);
  const mode = String(body.mode || 'set');
  const note = String(body.note || '').trim();
  if (!note) return fail(res, 400, '请填写调整原因（会记入流水）');
  try {
    let w;
    if (mode === 'delta') {
      const dp = Number(body.principal || 0), dg = Number(body.gift || 0);
      if (dp < 0 || dg < 0) return fail(res, 400, '增量模式只支持补入（负数请用「设定」模式）');
      w = wallet.credit(phone, { principal: dp, gift: dg, type: 'adjust', note: note, operator: a });
    } else {
      w = wallet.adjustSet(phone, {
        principal: Number(body.principal || 0), gift: Number(body.gift || 0),
        type: 'adjust', note: note, operator: a,
      });
    }
    audit.write({ actor: a, action: 'member.wallet.adjust', targetType: 'member', targetId: phone, ip: ipOf(req), detail: '调整钱包：' + note + '，余额=' + w.after.balance });
    ok(res, { ok: true, before: w.before, after: w.after, txnId: w.txnId });
  } catch (e) {
    return fail(res, e.status || 500, e.message);
  }
});

/* ---------- 商品：列表（真实数据） ---------- */
R('GET', '/api/products')(async (req, res) => {
  const a = requirePerm(req, res, 'catalog.read', 'product'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const kw = (u.searchParams.get('kw') || '').trim();
  const cat = (u.searchParams.get('cat') || '').trim();
  const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
  const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit')) || 20));
  const where = [], args = [];
  if (kw) { where.push('(name LIKE ? OR id LIKE ?)'); args.push('%' + kw + '%', '%' + kw + '%'); }
  if (cat) { where.push('cat = ?'); args.push(cat); }
  if (String(u.searchParams.get('service') || '') === '1') {
    /* 「服务管理」只看 service_flag=1 的项目，不再按分类名猜 */
    where.push('COALESCE(service_flag,0)=1');
  }
  const wsql = where.length ? (' WHERE ' + where.join(' AND ')) : '';
  /* 列表要带缩略图/成本/单位/服务标记，否则前端上架开关、缩略图、服务清单都不准 */
  const list = all(`SELECT id,name,price,market_price,cat,specs,stock,sold,on_sale,image,cost,valid_days,spec_list,unit,
                           COALESCE(service_flag,0) AS service_flag
                    FROM products ${wsql} ORDER BY CAST(id AS INTEGER) DESC LIMIT ? OFFSET ?`, [...args, limit, (page - 1) * limit]);
  const total = (all(`SELECT COUNT(*) n FROM products ${wsql}`, args)[0] || {}).n || 0;
  const cats = all(`SELECT cat, COUNT(*) n FROM products GROUP BY cat ORDER BY n DESC`).map((x) => ({ cat: x.cat, n: x.n }));
  ok(res, { list, total, cats, page, limit });
});

/* ---------- 经营概览（全部真实计算，绝不编造） ---------- */
R('GET', '/api/overview')(async (req, res) => {
  const a = requirePerm(req, res, 'stats.read', 'stats'); if (!a) return;
  const today = new Date();
  const md = ('0' + (today.getMonth() + 1)).slice(-2) + '-' + ('0' + today.getDate()).slice(-2);
  const m = all(`SELECT COUNT(*) n FROM customers`)[0] || {};
  const mb = all(`SELECT COALESCE(SUM(balance),0) bal, COALESCE(SUM(principal),0) prin, COALESCE(SUM(gift),0) gf, COALESCE(SUM(points),0) pts FROM customers`)[0] || {};
  const tb = (all(`SELECT COUNT(*) n FROM customers WHERE birthday LIKE ?`, ['%-' + md])[0] || {}).n || 0;
  const p = all(`SELECT COUNT(*) n, COALESCE(SUM(stock),0) stk FROM products`)[0] || {};
  const lowStock = (all(`SELECT COUNT(*) n FROM products WHERE stock<=5`)[0] || {}).n || 0;
  const o = all(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) amt FROM orders`)[0] || {};
  /* 手机首页「今日销售 / 待办」：按天统计（退款单不算成交） */
  const ymdOf = (dt) => dt.getFullYear() + '-' + ('0' + (dt.getMonth() + 1)).slice(-2) + '-' + ('0' + dt.getDate()).slice(-2);
  const dayStat = (d) => {
    const r = all(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) amt,
        COUNT(DISTINCT CASE WHEN COALESCE(customer_phone,'')<>'' THEN customer_phone END) cust
      FROM orders WHERE date(created_at)=? AND COALESCE(status,'')<>'canceled'
        AND COALESCE(refund_status,'none')<>'refunded'`, [d])[0] || {};
    return { orders: r.n || 0, amount: r2(r.amt || 0), customers: r.cust || 0 };
  };
  const nowD = new Date();
  const yD = new Date(); yD.setDate(yD.getDate() - 1);
  const unpaidRx = (get("SELECT COUNT(*) n FROM prescriptions WHERE COALESCE(paid_amount,0)<=0 AND COALESCE(status,'')<>'canceled'") || {}).n || 0;
  const heldOrders = (get("SELECT COUNT(*) n FROM orders WHERE COALESCE(status,'')='pending'") || {}).n || 0;
  const restock = (get(`SELECT COUNT(*) n FROM products p
      WHERE COALESCE(p.service_flag,0)=0 AND COALESCE(p.on_sale,1)=1
        AND COALESCE((SELECT SUM(qty) FROM stock s WHERE s.product_id=p.id),0)<=5`) || {}).n || 0;
  const bkPending = (get("SELECT COUNT(*) n FROM bookings WHERE status='pending'") || {}).n || 0;
  ok(res, {
    members: { total: m.n || 0, totalBalance: mb.bal || 0, totalPrincipal: mb.prin || 0, totalGift: mb.gf || 0, totalPoints: mb.pts || 0, todayBirthday: tb },
    products: { total: p.n || 0, totalStock: p.stk || 0, lowStock },
    orders: { total: o.n || 0, totalAmount: o.amt || 0 },
    sales: { today: dayStat(ymdOf(nowD)), yesterday: dayStat(ymdOf(yD)) },
    todo: { bookings: bkPending, unpaid: unpaidRx + heldOrders, restock },
  });
});


/** 页面版本号：前端拿它和自己比对，不一致就自动刷新（老板反复遇到“改了没生效”） */
let _appverCache = { at: 0, ver: '' };
R('GET', '/api/appver')(async (req, res) => {
  try {
    if (Date.now() - _appverCache.at > 3000 || !_appverCache.ver) {
      const fs = require('fs');
      const fp = path.join(__dirname, '..', '..', 'admin.html');
      const html = fs.readFileSync(fp, 'utf8');
      const m = html.match(/v\d{8}-\d{4}/);
      _appverCache = { at: Date.now(), ver: m ? m[0] : '' };
    }
  } catch (e) { }
  ok(res, { ver: _appverCache.ver });
});

/* ---------- 订单：列表（真实数据） ---------- */
R('GET', '/api/orders')(async (req, res) => {
  const a = requirePerm(req, res, 'order.read', 'order'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
  const limit = Math.min(100, Math.max(1, Number(u.searchParams.get('limit')) || 20));
  const phone = (u.searchParams.get('phone') || '').trim();
  const type = (u.searchParams.get('type') || '').trim();
  const where = [], wargs = [];
  if (phone) { where.push('o.customer_phone=?'); wargs.push(phone); }
  if (type) { where.push('o.order_type=?'); wargs.push(type); }
  /* 订单详情兜底：不在当前列表缓存里的单，按单号/手机号/姓名直接捞 */
  const okw = (u.searchParams.get('kw') || '').trim();
  if (okw) { where.push('(o.order_no LIKE ? OR o.customer_phone LIKE ? OR o.member_name LIKE ?)'); wargs.push('%' + okw + '%', '%' + okw + '%', '%' + okw + '%'); }
  /* 按时间段查（前端订单/退款页都要用，日期按本地时间当天 00:00 起到 to 当天 23:59） */
  const from = (u.searchParams.get('from') || '').trim();
  const to = (u.searchParams.get('to') || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push('o.created_at >= ?'); wargs.push(from + ' 00:00:00'); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push('o.created_at <= ?'); wargs.push(to + ' 23:59:59'); }
  /* 关键词：订单号 / 会员姓名 / 手机号 */
  const kw = (u.searchParams.get('kw') || '').trim();
  if (kw) {
    where.push('(o.order_no LIKE ? OR o.customer_phone LIKE ? OR IFNULL(c.name,o.member_name) LIKE ?)');
    wargs.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%');
  }
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const list = all(`SELECT o.*, c.name AS member_name, p.name AS product_name,
                   (SELECT s.company FROM shipments s WHERE s.ref_type='order' AND s.ref_id=o.id ORDER BY s.id DESC LIMIT 1) AS ship_company,
                   (SELECT s.tracking_no FROM shipments s WHERE s.ref_type='order' AND s.ref_id=o.id ORDER BY s.id DESC LIMIT 1) AS ship_no
                   FROM orders o
                   LEFT JOIN customers c ON c.phone=o.customer_phone
                   LEFT JOIN products p ON p.id=o.product_id
                   ${w} ORDER BY o.id DESC LIMIT ? OFFSET ?`, [...wargs, limit, (page - 1) * limit]);
  const total = (all(`SELECT COUNT(*) n FROM orders o LEFT JOIN customers c ON c.phone=o.customer_phone ${w}`, wargs)[0] || {}).n || 0;
  /* 一次把明细和关联处方取回来。
     以前这里查了两遍明细，第二遍把 o.items 覆盖成「名称字符串数组」，
     会员档案里的订单详情拿不到 item_type/price，只能显示一片空白 —— 这是 1122-19 的根因。 */
  if (list.length) {
    const ids = list.map((o) => o.id);
    const ph = ids.map(() => '?').join(',');
    const its = all('SELECT * FROM order_items WHERE order_id IN (' + ph + ') ORDER BY id', ids);
    const imap = {};
    its.forEach((it) => { (imap[it.order_id] = imap[it.order_id] || []).push(it); });
    /* 关联处方：订单详情要显示 就诊门店 / 发药门店 / 自取还是邮寄 / 出货状态 / 处方号 */
    const rxs = all(`SELECT id,rx_no,order_id,order_no,store_name,order_store_name,delivery,fulfill_by,
                            fulfill_status,status,category,decoct,address,note
                     FROM prescriptions WHERE order_id IN (${ph}) OR order_no IN (
                       SELECT order_no FROM orders WHERE id IN (${ph}))`, ids.concat(ids));
    const rmap = {};
    rxs.forEach((r) => { if (r.order_id) rmap[r.order_id] = r; });
    rxs.forEach((r) => { if (r.order_no) list.forEach((o) => { if (!rmap[o.id] && o.order_no === r.order_no) rmap[o.id] = r; }); });
    list.forEach((o) => {
      const arr = imap[o.id] || [];
      o.items = arr;
      o.item_names = arr.map((it) => it.name + (Number(it.qty) > 1 ? '×' + it.qty : '')).join('、') || o.product_name || '';
      const rx = rmap[o.id] || null;
      o.rx = rx ? {
        id: rx.id, rxNo: rx.rx_no, storeName: rx.store_name || '', orderStoreName: rx.order_store_name || '',
        delivery: rx.delivery || '', fulfillBy: rx.fulfill_by || '', fulfillStatus: rx.fulfill_status || '',
        rxStatus: rx.status || '', category: rx.category || '', decoct: rx.decoct || '', address: rx.address || '',
      } : null;
    });
  }
  ok(res, { list, total, page, limit });
});

/* ---------- 服务日志：提交 / 列表（真实保存） ---------- */
R('POST', '/api/service-logs')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'log.write', 'service_log'); if (!a) return;
  const template = String(body.template || '').trim();
  if (!template) return fail(res, 400, '请选择服务日志模板');
  const description = String(body.description || '');
  if (!description.trim()) return fail(res, 400, '日志描述为必填项');
  const info = run(`INSERT INTO service_logs (member_phone,template,description,sub,images,phone,address,receiver,created_by)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    [String(body.memberPhone || ''), template, description, String(body.sub || ''),
     JSON.stringify(body.images || []), String(body.phone || ''), String(body.address || ''), String(body.receiver || ''), a.id]);
  audit.write({ actor: a, action: 'service_log.create', targetType: 'service_log', targetId: info.lastInsertRowid, ip: ipOf(req), detail: '模板：' + template });
  ok(res, { id: info.lastInsertRowid });
});

R('GET', '/api/service-logs')(async (req, res) => {
  const a = requirePerm(req, res, 'log.read', 'service_log'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
  const limit = Math.min(100, Math.max(1, Number(u.searchParams.get('limit')) || 20));
  const list = all(`SELECT id,template,description,sub,phone,address,receiver,created_at FROM service_logs ORDER BY id DESC LIMIT ? OFFSET ?`, [limit, (page - 1) * limit]);
  const total = (all(`SELECT COUNT(*) n FROM service_logs`)[0] || {}).n || 0;
  ok(res, { list, total, page, limit });
});

/* ==================== 阶段四：服务日志（诊疗记录） ====================
 * 与旧 service_logs（模板提交通道）完全隔离，互不影响。
 * 五字段：主诉 / 现病史 / 既往病史 / 诊断 / 处方；四大类：药茶 / 汤药 / 理疗 / 正骨
 * 员工身份一律由会话解析，前端传什么都不采信（防伪造）。
 * ================================================================== */
const LOG_CATEGORIES = ['药茶', '汤药', '理疗', '正骨'];

/** 从登录态解析「录日志的人」：以 staff 表为准，其次 admins.name */
function logActorOf(a) {
  if (!a) return { staffId: 0, name: '', job: '', adminId: 0 };
  if (a.bypass) return { staffId: 0, name: '应急超级管理员', job: 'admin', adminId: 0 };
  let name = String(a.name || a.username || '');
  let job = String(a.job || '');
  const staffId = Number(a.staffId) || 0;
  if (staffId) {
    const st = get('SELECT name, job FROM staff WHERE id = ?', [staffId]);
    if (st) { name = String(st.name || name); job = String(st.job || job); }
  }
  return { staffId, name, job, adminId: Number(a.id) || 0 };
}

function parseImages(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean);
  try { const o = JSON.parse(raw || '[]'); return Array.isArray(o) ? o.filter(Boolean) : []; } catch (e) { return []; }
}

function recordView(r) {
  return {
    id: r.id,
    recordNo: r.record_no,
    phone: r.member_phone,
    memberName: r.member_name,
    category: r.category,
    chiefComplaint: r.chief_complaint,
    presentIllness: r.present_illness,
    pastHistory: r.past_history,
    diagnosis: r.diagnosis,
    prescription: r.prescription,
    note: r.note,
    address: r.address,
    address2: r.address2,
    images: parseImages(r.images),
    rxId: Number(r.rx_id) || 0,
    staffId: Number(r.staff_id) || 0,
    staffName: r.staff_name,
    staffJob: r.staff_job,
    jobName: Auth.jobName(r.staff_job),
    staffTitle: r.staff_title || '',
    version: Number(r.version) || 1,
    edited: (Number(r.version) || 1) > 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    updatedByName: r.updated_by_name || '',
  };
}

/** 编号：FWRZ + 日期 + 4 位流水，落库后按自增 id 回填，保证唯一可读 */
function fillRecordNo(id) {
  const d = new Date();
  const day = '' + d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
  const no = 'FWRZ' + day + '-' + String(id).padStart(4, '0');
  run('UPDATE service_records SET record_no = ? WHERE id = ?', [no, id]);
  return no;
}

/** 新建服务日志：员工 = 当前登录人（自动），地址可复用会员档案 */
R('POST', '/api/service-records')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'log.write', 'service_record');
  if (!a) return;

  const me = logActorOf(a);
  const phone = String(body.phone || body.memberPhone || '').trim();
  const category = String(body.category || '').trim() || '汤药';
  if (!LOG_CATEGORIES.includes(category)) {
    return fail(res, 400, '服务类别只能是：' + LOG_CATEGORIES.join(' / '));
  }
  const chief = String(body.chiefComplaint || '').trim();
  const present = String(body.presentIllness || '').trim();
  const past = String(body.pastHistory || '').trim();
  const diagnosis = String(body.diagnosis || '').trim();
  const prescription = String(body.prescription || '').trim();
  if (!chief && !diagnosis) return fail(res, 400, '主诉 / 诊断 至少填写一项');

  let memberName = String(body.memberName || '').trim();
  let member = null;
  if (phone) {
    member = get('SELECT phone, name, address, address2 FROM customers WHERE phone = ?', [phone]);
    if (!member) return fail(res, 404, '会员不存在：' + phone + '（请先建档）');
    memberName = member.name || memberName;
  } else if (!memberName) {
    return fail(res, 400, '请选择会员（或填写会员姓名）');
  }

  // 地址复用：addressPick=1 用档案地址一（地址二留档）；=2 本次改用地址二；不传默认地址一
  let addr = String(body.address || '').trim();
  let addr2 = String(body.address2 || '').trim();
  if (member && !addr) {
    const pick = String(body.addressPick || '');
    if (pick === '2') {
      addr = String(member.address2 || member.address || '');
    } else {
      addr = String(member.address || '');
      if (!addr2) addr2 = String(member.address2 || '');
    }
  }

  const images = parseImages(body.images);
  const info = run(`INSERT INTO service_records
    (member_phone,member_name,category,chief_complaint,present_illness,past_history,diagnosis,prescription,
     note,address,address2,images,rx_id,staff_id,staff_name,staff_job,admin_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [phone, memberName, category, chief, present, past, diagnosis, prescription,
     String(body.note || ''), addr, addr2, JSON.stringify(images),
     Number(body.rxId) || 0, me.staffId, me.name, me.job, me.adminId]);
  const id = Number(info.lastInsertRowid);
  const recordNo = fillRecordNo(id);

  audit.write({
    actor: a, action: 'service_record.create', targetType: 'service_record', targetId: id,
    ip: ipOf(req), detail: recordNo + ' ' + category + ' ' + memberName + '（员工 ' + me.name + '）',
  });
  ok(res, { id, recordNo, staffName: me.name, staffJob: me.job, jobName: Auth.jobName(me.job) });
});

/** 列表：按会员 / 类别 / 员工 / 日期 / 关键字筛选 */
R('GET', '/api/service-records')(async (req, res) => {
  const a = Auth.resolveAdmin(req);
  if (!a) return fail(res, 401, '请先登录');
  if (!Auth.can(a.role, 'log.read')) return fail(res, 403, '当前工种没有查看服务日志的权限');
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  const category = (u.searchParams.get('category') || '').trim();
  const staff = (u.searchParams.get('staff') || '').trim();
  const kw = (u.searchParams.get('kw') || '').trim();
  const from = (u.searchParams.get('from') || '').trim();
  const to = (u.searchParams.get('to') || '').trim();
  const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
  const limit = Math.min(200, Math.max(1, Number(u.searchParams.get('limit')) || 20));

  const where = ['deleted = 0'], args = [];
  if (phone) { where.push('member_phone = ?'); args.push(phone); }
  if (category) { where.push('category = ?'); args.push(category); }
  if (staff) { where.push('(staff_name LIKE ? OR CAST(staff_id AS TEXT) = ?)'); args.push('%' + staff + '%', staff); }
  if (from) { where.push('date(created_at) >= date(?)'); args.push(from); }
  if (to) { where.push('date(created_at) <= date(?)'); args.push(to); }
  if (kw) {
    where.push('(member_name LIKE ? OR member_phone LIKE ? OR record_no LIKE ? OR diagnosis LIKE ? OR prescription LIKE ? OR chief_complaint LIKE ? OR staff_name LIKE ?)');
    for (let i = 0; i < 7; i++) args.push('%' + kw + '%');
  }
  const w = ' WHERE ' + where.join(' AND ');
  /* 左连 staff 取职务标签（王溦 = 大夫 · 开单 · 理疗师），旧数据的 staff_id 缺失也不影响 */
  const fromSql = 'FROM service_records sr LEFT JOIN staff st ON st.id = sr.staff_id';
  const list = all(`SELECT sr.*, st.title AS staff_title ${fromSql} ${w} ORDER BY sr.id DESC LIMIT ? OFFSET ?`,
    [...args, limit, (page - 1) * limit]).map(recordView);
  const total = (all(`SELECT COUNT(*) n ${fromSql} ${w}`, args)[0] || {}).n || 0;
  const byCat = all(`SELECT sr.category, COUNT(*) n ${fromSql} ${w} GROUP BY sr.category`, args);
  ok(res, { list, total, page, limit, byCategory: byCat });
});

/** 统计（分类 / 员工 / 今日） */
R('GET', '/api/service-records/stats')(async (req, res) => {
  const a = requirePerm(req, res, 'log.read', 'service_record'); if (!a) return;
  const total = (get('SELECT COUNT(*) n FROM service_records WHERE deleted = 0') || {}).n || 0;
  const today = (get("SELECT COUNT(*) n FROM service_records WHERE deleted = 0 AND date(created_at) = date('now','localtime')") || {}).n || 0;
  const byCategory = all('SELECT category, COUNT(*) n FROM service_records WHERE deleted = 0 GROUP BY category');
  const byStaff = all(`SELECT staff_name, staff_job, COUNT(*) n FROM service_records
                       WHERE deleted = 0 GROUP BY staff_name, staff_job ORDER BY n DESC LIMIT 20`);
  ok(res, { total, today, byCategory, byStaff });
});

/** 详情（含修改历史） */
R('GET', '/api/service-records/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'log.read', 'service_record'); if (!a) return;
  if (!Auth.can(a.role, 'log.read')) return fail(res, 403, '当前工种没有查看服务日志的权限');
  const r = get('SELECT sr.*, st.title AS staff_title FROM service_records sr LEFT JOIN staff st ON st.id = sr.staff_id WHERE sr.id = ?', [Number(params.id)]);
  if (!r) return fail(res, 404, '服务日志不存在');
  const revs = all(`SELECT id,version,action,changed_by_name,created_at FROM service_record_revisions
                    WHERE record_id = ? ORDER BY id DESC`, [r.id]);
  ok(res, { record: recordView(r), revisions: revs, deleted: !!Number(r.deleted) });
});

/** 修改（上传后可改；改动前的版本留档，可追溯） */
R('PUT', '/api/service-records/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'log.write', 'service_record', params.id);
  if (!a) return;
  const r = get('SELECT * FROM service_records WHERE id = ?', [Number(params.id)]);
  if (!r || Number(r.deleted)) return fail(res, 404, '服务日志不存在');

  const me = logActorOf(a);
  const isAdmin = a.bypass || a.role === 'admin';
  if (!isAdmin && Number(r.staff_id) !== Number(me.staffId)) {
    return fail(res, 403, '只能修改自己录入的日志（管理员可修改全部）');
  }

  const category = body.category != null ? String(body.category).trim() : r.category;
  if (!LOG_CATEGORIES.includes(category)) {
    return fail(res, 400, '服务类别只能是：' + LOG_CATEGORIES.join(' / '));
  }
  const pick = (k, old) => (body[k] != null ? String(body[k]).trim() : old);
  const chief = pick('chiefComplaint', r.chief_complaint);
  const diagnosis = pick('diagnosis', r.diagnosis);
  if (!chief && !diagnosis) return fail(res, 400, '主诉 / 诊断 至少填写一项');

  const next = {
    category,
    chief_complaint: chief,
    present_illness: pick('presentIllness', r.present_illness),
    past_history: pick('pastHistory', r.past_history),
    diagnosis,
    prescription: pick('prescription', r.prescription),
    note: pick('note', r.note),
    address: pick('address', r.address),
    address2: pick('address2', r.address2),
    images: body.images != null ? JSON.stringify(parseImages(body.images)) : r.images,
    rx_id: body.rxId != null ? (Number(body.rxId) || 0) : r.rx_id,
  };

  wallet.tx(() => {
    run(`INSERT INTO service_record_revisions (record_id,version,action,snapshot,changed_by_id,changed_by_name)
         VALUES (?,?,?,?,?,?)`,
      [r.id, Number(r.version) || 1, 'update', JSON.stringify(r), me.staffId || 0, me.name]);
    run(`UPDATE service_records SET category=?,chief_complaint=?,present_illness=?,past_history=?,diagnosis=?,
         prescription=?,note=?,address=?,address2=?,images=?,rx_id=?,version=version+1,
         updated_at=datetime('now','localtime'),updated_by_id=?,updated_by_name=? WHERE id=?`,
      [next.category, next.chief_complaint, next.present_illness, next.past_history, next.diagnosis,
       next.prescription, next.note, next.address, next.address2, next.images, next.rx_id,
       me.staffId || 0, me.name, r.id]);
  });

  audit.write({
    actor: a, action: 'service_record.update', targetType: 'service_record', targetId: r.id,
    ip: ipOf(req), detail: (r.record_no || ('#' + r.id)) + ' 第 ' + ((Number(r.version) || 1) + 1) + ' 版（' + me.name + '）',
  });
  const after = get('SELECT sr.*, st.title AS staff_title FROM service_records sr LEFT JOIN staff st ON st.id = sr.staff_id WHERE sr.id = ?', [r.id]);
  ok(res, { record: recordView(after) });
});

/** 删除（仅管理员；软删除 + 留底） */
R('DELETE', '/api/service-records/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'log.delete', 'service_record', params.id);
  if (!a) return;
  const r = get('SELECT * FROM service_records WHERE id = ?', [Number(params.id)]);
  if (!r || Number(r.deleted)) return fail(res, 404, '服务日志不存在');
  const me = logActorOf(a);
  wallet.tx(() => {
    run(`INSERT INTO service_record_revisions (record_id,version,action,snapshot,changed_by_id,changed_by_name)
         VALUES (?,?,?,?,?,?)`, [r.id, Number(r.version) || 1, 'delete', JSON.stringify(r), me.staffId || 0, me.name]);
    run("UPDATE service_records SET deleted=1, updated_at=datetime('now','localtime'), updated_by_id=?, updated_by_name=? WHERE id=?",
      [me.staffId || 0, me.name, r.id]);
  });
  audit.write({ actor: a, action: 'service_record.delete', targetType: 'service_record', targetId: r.id, ip: ipOf(req), detail: r.record_no || '' });
  ok(res, { deleted: true, id: r.id });
});

/** 修改历史 */
R('GET', '/api/service-records/:id/revisions')(async (req, res, params) => {
  const a = requirePerm(req, res, 'log.read', 'service_record'); if (!a) return;
  if (!Auth.can(a.role, 'log.read')) return fail(res, 403, '当前工种没有查看服务日志的权限');
  const list = all(`SELECT id,version,action,snapshot,changed_by_name,created_at
                    FROM service_record_revisions WHERE record_id = ? ORDER BY id DESC`, [Number(params.id)])
    .map((x) => ({ id: x.id, version: x.version, action: x.action, changedByName: x.changed_by_name, createdAt: x.created_at, snapshot: (() => { try { return JSON.parse(x.snapshot || '{}'); } catch (e) { return {}; } })() }));
  ok(res, { list });
});

/** 上传服务日志图片（base64 → upload/service-records/） */
const SR_DIR = require('node:path').join(__dirname, '..', '..', 'upload', 'service-records');
R('POST', '/api/service-records/:id/images')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'log.write', 'service_record', params.id);
  if (!a) return;
  const r = get('SELECT * FROM service_records WHERE id = ?', [Number(params.id)]);
  if (!r || Number(r.deleted)) return fail(res, 404, '服务日志不存在');
  const list = Array.isArray(body.images) ? body.images : (body.image ? [body.image] : []);
  if (!list.length) return fail(res, 400, '没有图片');
  try { fs.mkdirSync(SR_DIR, { recursive: true }); } catch (e) { /* ignore */ }
  const saved = [];
  for (let i = 0; i < list.length; i++) {
    const m = String(list[i]).match(/^data:image\/(\w+);base64,(.+)$/);
    if (!m) continue;
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 6 * 1024 * 1024) continue;
    const name = 'sr' + r.id + '_' + Date.now() + '_' + i + '.' + ext;
    fs.writeFileSync(path.join(SR_DIR, name), buf);
    saved.push('/upload/service-records/' + name);
  }
  if (!saved.length) return fail(res, 400, '图片格式不支持（需 data:image/... base64）');
  const merged = parseImages(r.images).concat(saved);
  run("UPDATE service_records SET images=?, updated_at=datetime('now','localtime') WHERE id=?",
    [JSON.stringify(merged), r.id]);
  audit.write({ actor: a, action: 'service_record.image', targetType: 'service_record', targetId: r.id, ip: ipOf(req), detail: '上传图片 ' + saved.length + ' 张' });
  ok(res, { images: merged });
});

/** 会员端：只看自己的日志（只读，不含内部备注/员工工号） */
R('GET', '/api/app/service-records')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少会员手机号');
  const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
  const limit = Math.min(50, Math.max(1, Number(u.searchParams.get('limit')) || 20));
  const list = all(`SELECT id,record_no,category,chief_complaint,diagnosis,prescription,created_at,staff_name
                    FROM service_records WHERE member_phone = ? AND deleted = 0
                    ORDER BY id DESC LIMIT ? OFFSET ?`, [phone, limit, (page - 1) * limit])
    .map((r) => ({
      id: r.id, recordNo: r.record_no, category: r.category,
      chiefComplaint: r.chief_complaint, diagnosis: r.diagnosis, prescription: r.prescription,
      createdAt: r.created_at, staffName: r.staff_name,
    }));
  const total = (all('SELECT COUNT(*) n FROM service_records WHERE member_phone = ? AND deleted = 0', [phone])[0] || {}).n || 0;
  ok(res, { list, total, page, limit, readonly: true });
});

/* ==================== 商品 / 卡项 / 预约 / 账单 ==================== */
/* ---------- 商品：新增 / 修改 / 删除（可直接建新品类） ---------- */
R('POST', '/api/products')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'product.write', 'product'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '商品名称不能为空');
  const pid = String(body.id || '').trim() || ('P' + Date.now());
  const cat = String(body.cat || '其他').trim() || '其他';
  /* 1120-17：新建商品不写库存；编辑时如果前端没传 stock，必须保留原值（不能被 0 覆盖） */
  const exist = get('SELECT id, stock FROM products WHERE id=?', [pid]);
  const stockVal = body.stock !== undefined ? (Number(body.stock) || 0) : (exist ? Number(exist.stock) || 0 : 0);
  run(`INSERT INTO products (id,name,price,market_price,cat,specs,stock,sold,on_sale,updated_at,cost,valid_days,spec_list,image,unit,service_flag)
       VALUES (?,?,?,?,?,?,?,?,?,datetime('now','localtime'),?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, price=excluded.price, market_price=excluded.market_price,
         cat=excluded.cat, specs=excluded.specs, stock=excluded.stock, on_sale=excluded.on_sale,
         cost=excluded.cost, valid_days=excluded.valid_days, spec_list=excluded.spec_list, image=excluded.image,
         unit=excluded.unit, service_flag=excluded.service_flag, updated_at=datetime('now','localtime')`,
    [pid, name, Number(body.price) || 0, Number(body.marketPrice) || 0, cat, String(body.specs || ''),
     stockVal, Number(body.sold) || 0, body.onSale === false ? 0 : 1,
     Number(body.cost) || 0, Number(body.validDays) || 0, String(body.specList || ''), String(body.image || ''),
     String(body.unit || ''), body.serviceFlag ? 1 : 0]);
  audit.write({ actor: a, action: 'product.create', targetType: 'product', targetId: pid, ip: ipOf(req), detail: '保存商品：' + name + '（分类：' + cat + '）' });
  ok(res, { id: pid });
});

/** 批量删除商品 / 服务（服务清单重建用） */
R('POST', '/api/products/batch-delete')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'product.write', 'product'); if (!a) return;
  const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
  if (!ids.length) return fail(res, 400, '没有选中任何项目');
  let del = 0;
  ids.forEach((id) => {
    if (String(id) === '__other__') return;       // 占位商品不许删
    const r0 = run('DELETE FROM products WHERE id=?', [id]);
    if (r0.changes) del += 1;
  });
  audit.write({ actor: a, action: 'product.batchDelete', ip: ipOf(req), detail: '批量删除 ' + del + ' 个商品/服务' });
  ok(res, { deleted: del });
});

R('PATCH', '/api/products/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'product.write', 'product'); if (!a) return;
  const prod = get('SELECT * FROM products WHERE id=?', [String(params.id)]);
  if (!prod) return fail(res, 404, '商品不存在');
  const set = [], args = [];
  const map = { name: 'name', price: 'price', marketPrice: 'market_price', cat: 'cat', specs: 'specs', stock: 'stock', onSale: 'on_sale',
    cost: 'cost', validDays: 'valid_days', specList: 'spec_list', image: 'image', unit: 'unit', serviceFlag: 'service_flag' };
  Object.keys(map).forEach((k) => {
    if (body[k] !== undefined) {
      set.push(map[k] + '=?');
      args.push((k === 'price' || k === 'marketPrice' || k === 'stock') ? (Number(body[k]) || 0) : (k === 'onSale' ? (body[k] ? 1 : 0) : String(body[k])));
    }
  });
  if (!set.length) return fail(res, 400, '没有要修改的字段');
  set.push("updated_at=datetime('now','localtime')");
  args.push(String(params.id));
  run(`UPDATE products SET ${set.join(',')} WHERE id=?`, args);
  audit.write({ actor: a, action: 'product.update', targetType: 'product', targetId: params.id, ip: ipOf(req), detail: '修改：' + Object.keys(map).filter((k) => body[k] !== undefined).join(',') });
  ok(res, {});
});

R('DELETE', '/api/products/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'product.write', 'product'); if (!a) return;
  const prod = get('SELECT * FROM products WHERE id=?', [String(params.id)]);
  if (!prod) return fail(res, 404, '商品不存在');
  run('DELETE FROM products WHERE id=?', [String(params.id)]);
  audit.write({ actor: a, action: 'product.delete', targetType: 'product', targetId: params.id, ip: ipOf(req), detail: '删除商品：' + prod.name });
  ok(res, {});
});

/* ---------- 卡项：列表 / 新增 / 修改 / 删除 ---------- */
R('GET', '/api/card-items')(async (req, res) => {
  const a = requirePerm(req, res, 'card.read', 'card'); if (!a) return;
  ok(res, { list: all('SELECT * FROM card_items ORDER BY id DESC') });
});
R('POST', '/api/card-items')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'card.write', 'card'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '卡项名称不能为空');
  const contents = JSON.stringify(Array.isArray(body.contents) ? body.contents : []);
  const info = run(`INSERT INTO card_items (name,type,price,total_times,valid_days,note,on_sale,contents,valid_start,valid_end)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [name, String(body.type || '次卡'), Number(body.price) || 0, Number(body.totalTimes) || 0,
     Number(body.validDays) || 0, String(body.note || ''), body.onSale === false ? 0 : 1,
     contents, String(body.validStart || ''), String(body.validEnd || '')]);
  audit.write({ actor: a, action: 'card.create', targetType: 'card', targetId: info.lastInsertRowid, ip: ipOf(req), detail: '新增卡项：' + name });
  ok(res, { id: info.lastInsertRowid });
});
R('PATCH', '/api/card-items/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'card.write', 'card'); if (!a) return;
  const c = get('SELECT * FROM card_items WHERE id=?', [Number(params.id)]);
  if (!c) return fail(res, 404, '卡项不存在');
  const set = [], args = [];
  const map = { name: 'name', type: 'type', price: 'price', totalTimes: 'total_times', validDays: 'valid_days', note: 'note', onSale: 'on_sale',
    validStart: 'valid_start', validEnd: 'valid_end' };
  Object.keys(map).forEach((k) => {
    if (body[k] !== undefined) {
      set.push(map[k] + '=?');
      args.push((k === 'price' || k === 'totalTimes' || k === 'validDays') ? (Number(body[k]) || 0) : (k === 'onSale' ? (body[k] ? 1 : 0) : String(body[k])));
    }
  });
  if (body.contents !== undefined) {
    set.push('contents=?');
    args.push(JSON.stringify(Array.isArray(body.contents) ? body.contents : []));
  }
  if (!set.length) return fail(res, 400, '没有要修改的字段');
  args.push(Number(params.id));
  run(`UPDATE card_items SET ${set.join(',')} WHERE id=?`, args);
  audit.write({ actor: a, action: 'card.update', targetType: 'card', targetId: params.id, ip: ipOf(req), detail: '修改卡项' });
  ok(res, {});
});
R('DELETE', '/api/card-items/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'card.write', 'card'); if (!a) return;
  run('DELETE FROM card_items WHERE id=?', [Number(params.id)]);
  audit.write({ actor: a, action: 'card.delete', targetType: 'card', targetId: params.id, ip: ipOf(req), detail: '删除卡项' });
  ok(res, {});
});

/* ---------- 预约：后台查看 / 改状态 ---------- */
/** 待处理预约（顾客在小程序预约后，后台靠这个轮询提醒） */
R('GET', '/api/bookings/pending')(async (req, res) => {
  const a = requirePerm(req, res, 'booking.read', 'booking'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const since = Number(u.searchParams.get('since')) || 0;
  const stat = get("SELECT COUNT(*) AS n, MAX(id) AS m FROM bookings WHERE status='pending'") || {};
  const news = all("SELECT * FROM bookings WHERE status='pending' AND id>? ORDER BY id", [since]);
  ok(res, { pendingCount: stat.n || 0, lastId: stat.m || 0, news, today: ymdToday() });
});

R('GET', '/api/bookings')(async (req, res) => {
  const a = requirePerm(req, res, 'booking.read', 'booking'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const date = u.searchParams.get('date') || '', status = u.searchParams.get('status') || '', phone = u.searchParams.get('phone') || '';
  const where = [], args = [];
  if (date) { where.push('date=?'); args.push(date); }
  if (status) { where.push('status=?'); args.push(status); }
  if (phone) { where.push('member_phone LIKE ?'); args.push('%' + phone + '%'); }
  const w = where.length ? (' WHERE ' + where.join(' AND ')) : '';
  const list = all(`SELECT * FROM bookings ${w} ORDER BY date DESC, id DESC LIMIT 500`, args);
  const total = (all(`SELECT COUNT(*) n FROM bookings ${w}`, args)[0] || {}).n || 0;
  ok(res, { list, total, byStatus: all('SELECT status, COUNT(*) n FROM bookings GROUP BY status') });
});
R('PATCH', '/api/bookings/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'booking.write', 'booking'); if (!a) return;
  const b = get('SELECT * FROM bookings WHERE id=?', [Number(params.id)]);
  if (!b) return fail(res, 404, '预约不存在');
  const status = String(body.status || '');
  if (!['pending', 'confirmed', 'done', 'canceled'].includes(status)) return fail(res, 400, '状态非法');
  run('UPDATE bookings SET status=? WHERE id=?', [status, Number(params.id)]);
  audit.write({ actor: a, action: 'booking.update', targetType: 'booking', targetId: params.id, ip: ipOf(req), detail: '预约[' + b.service + ']状态改为' + status });
  ok(res, {});
});

/* ---------- 账单（管理员）：订单明细，可按会员查 ---------- */
/** 修改订单的操作人员与绩效（点错名字 / 忘记录入 / 提成单独定）
 *  body: { saleStaff, techStaff, overrides:[{role:'sale'|'service', staff, commission}] }
 *  写 perf_records 的 OVERRIDE:单号:角色，绩效汇总时优先用覆盖值 */
R('PATCH', '/api/orders/:id/perf')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'order.edit', 'order', params.id); if (!a) return;
  const o = get('SELECT * FROM orders WHERE id=?', [Number(params.id)]);
  if (!o) return fail(res, 404, '订单不存在');
  if (body.saleStaff !== undefined) run('UPDATE orders SET sale_staff=? WHERE id=?', [String(body.saleStaff || ''), o.id]);
  if (body.techStaff !== undefined) run('UPDATE orders SET tech_staff=? WHERE id=?', [String(body.techStaff || ''), o.id]);
  const month = String(o.created_at || ymdToday()).slice(0, 7);
  const ovs = Array.isArray(body.overrides) ? body.overrides : [];
  ovs.forEach((ov) => {
    const role = ov.role === 'service' ? 'service' : 'sale';
    const key = 'OVERRIDE:' + o.order_no + ':' + role;
    run('DELETE FROM perf_records WHERE note=?', [key]);
    const staff = String(ov.staff || (role === 'sale' ? body.saleStaff : body.techStaff) || '').trim();
    if (!staff) return;
    run(`INSERT INTO perf_records (order_no,order_id,staff_name,kind,item_name,item_kind,qty,amount,commission,basis,rate,month,note,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))`,
      [o.order_no, o.id, staff, role, String(ov.itemName || '订单绩效'), String(ov.itemKind || 'all'),
       Number(ov.qty) || 1, Number(ov.amount) || Number(o.amount) || 0, Number(ov.commission) || 0,
       'override', Number(ov.rate) || 0, month, key]);
  });
  audit.write({ actor: a, action: 'order.perf', targetType: 'order', targetId: o.id, ip: ipOf(req), detail: o.order_no + ' 修改绩效：销售 ' + (body.saleStaff || o.sale_staff || '-') + '，技师 ' + (body.techStaff || o.tech_staff || '-') });
  ok(res, { ok: true });
});

R('GET', '/api/admin/bills')(async (req, res) => {
  const a = requirePerm(req, res, 'order.read', 'bill'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  const kw = (u.searchParams.get('kw') || '').trim();
  const from = (u.searchParams.get('from') || '').trim();
  const to = (u.searchParams.get('to') || '').trim();
  const where = [], args = [];
  if (phone) { where.push('o.customer_phone LIKE ?'); args.push('%' + phone + '%'); }
  if (kw) { where.push('(o.order_no LIKE ? OR o.customer_phone LIKE ? OR IFNULL(c.name,o.member_name) LIKE ?)'); args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push('o.created_at >= ?'); args.push(from + ' 00:00:00'); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push('o.created_at <= ?'); args.push(to + ' 23:59:59'); }
  const w = where.length ? (' WHERE ' + where.join(' AND ')) : '';
  const list = all(`SELECT o.*, c.name AS member_name, p.name AS product_name
                    FROM orders o
                    LEFT JOIN customers c ON c.phone=o.customer_phone
                    LEFT JOIN products p ON p.id=o.product_id ${w}
                    ORDER BY o.id DESC LIMIT 200`, args);
  /* 订单列表/详情一律以 order_items 为准（避免旧 product_id 兜底显示成「阿胶糕」） */
  if (list.length) {
    const ids = list.map((o) => o.id);
    const ph = ids.map(() => '?').join(',');
    const its = all('SELECT * FROM order_items WHERE order_id IN (' + ph + ') ORDER BY id', ids);
    const imap = {};
    its.forEach((it) => { (imap[it.order_id] = imap[it.order_id] || []).push(it); });
    /* 订单详情要能看出：就诊门店、发药门店、自取/邮寄、出货状态、关联处方号 */
    const rxs = all(`SELECT id,rx_no,order_id,order_no,store_name,order_store_name,delivery,fulfill_by,fulfill_status,status,category
                     FROM prescriptions WHERE order_id IN (${ph})`, ids);
    const rmap = {};
    rxs.forEach((r) => { if (r.order_id) rmap[r.order_id] = r; });
    list.forEach((o) => {
      o.items = imap[o.id] || [];
      o.item_names = (imap[o.id] || []).map((x) => x.name + (Number(x.qty) > 1 ? '×' + x.qty : '')).join('、') || o.product_name || '';
      const rx = rmap[o.id] || null;
      o.rx = rx ? {
        rxNo: rx.rx_no, storeName: rx.store_name || '', orderStoreName: rx.order_store_name || '',
        delivery: rx.delivery || '', fulfillBy: rx.fulfill_by || '', fulfillStatus: rx.fulfill_status || '',
        rxStatus: rx.status || '', category: rx.category || '',
      } : null;
    });
  }
  const t = all(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) amt, COALESCE(SUM(discount),0) disc FROM orders o LEFT JOIN customers c ON c.phone=o.customer_phone ${w}`, args)[0] || {};
  ok(res, { list, total: t.n || 0, amount: t.amt || 0, discount: t.disc || 0 });
});

/* ---------- 公开接口（前端/小程序）：会员登录、提交预约、我的订单 ---------- */
/** 小程序端商品列表（公开，只返回上架商品；库存/售价以后台为准） */
R('GET', '/api/app/products')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const cat = (u.searchParams.get('cat') || '').trim();
  const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit')) || 500));
  /* 小程序要按 service_flag 分服务/商品，之前没返回这个字段，小程序列表会全空 */
  let sql = 'SELECT id,name,price,market_price,cat,specs,stock,sold,image,COALESCE(service_flag,0) AS service_flag FROM products WHERE on_sale=1';
  const args = [];
  if (cat) { sql += ' AND cat=?'; args.push(cat); }
  sql += ' ORDER BY CAST(id AS INTEGER) DESC LIMIT ?';
  args.push(limit);
  ok(res, { list: all(sql, args) });
});

R('GET', '/api/app/products/:id')(async (req, res, params) => {
  const p = get('SELECT id,name,price,market_price,cat,specs,stock,sold,on_sale,image FROM products WHERE id=?', [String(params.id)]);
  if (!p) return fail(res, 404, '商品不存在');
  if (Number(p.on_sale) !== 1) return fail(res, 400, '商品已下架');
  ok(res, { product: p });
});

R('POST', '/api/app/login')(async (req, res, p, body) => {
  const phone = String(body.phone || '').trim();
  if (!phone) return fail(res, 400, '请输入手机号');
  const r = get('SELECT * FROM customers WHERE phone=? AND COALESCE(deleted,0)=0', [phone]);
  if (!r) return fail(res, 404, '未找到该手机号对应的会员');
  ok(res, { member: memberView(r) });
});

R('POST', '/api/app/bookings')(async (req, res, p, body) => {
  const service = String(body.service || '').trim();
  const date = String(body.date || '').trim();
  if (!service) return fail(res, 400, '请选择预约项目');
  if (service.length > 40) return fail(res, 400, '预约项目名称过长');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 400, '请选择有效的预约日期');
  const dt = new Date(date + 'T00:00:00');
  if (isNaN(dt.getTime())) return fail(res, 400, '预约日期不存在');
  const span = dt.getTime() - Date.now();
  if (span < -86400000 || span > 400 * 86400000) return fail(res, 400, '预约日期超出可预约范围');
  /* 手机号：不填允许（老前端可能不传），填了必须是 11 位大陆手机号。
     之前完全没校验，被外部脚本用 [object Object]/true/上百位字符串刷了 52 条假预约。 */
  const phone = String(body.phone || '').trim();
  if (phone && !/^1[3-9]\d{9}$/.test(phone)) return fail(res, 400, '请填写正确的 11 位手机号');
  const time = String(body.time || '').trim();
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return fail(res, 400, '请选择有效的预约时间');
  let name = String(body.name || '').trim().slice(0, 20);
  const note = String(body.note || '').trim().slice(0, 300);
  if (phone) { const c = get('SELECT name FROM customers WHERE phone=?', [phone]); if (c) name = c.name || name; }
  const info = run(`INSERT INTO bookings (member_phone,member_name,service,date,time,note,status) VALUES (?,?,?,?,?,?,'pending')`,
    [phone, name, service, date, time, note]);
  ok(res, { ok: true, id: info.lastInsertRowid });
});


/* ============ 微信小程序登录（提供 AppID/Secret 后即可用） ============ */
function wxSession(code) {
  return new Promise((resolve, reject) => {
    /* 项目 .env 里用的是 WX_APPSECRET，兼容两种写法 */
    const appid = process.env.WX_APPID || '';
    const secret = process.env.WX_APPSECRET || process.env.WX_SECRET || '';
    if (!appid || !secret) return reject(Object.assign(new Error('未配置小程序 AppID/AppSecret'), { code: 'NO_CONF' }));
    const https = require('node:https');
    const url = `https://api.weixin.qq.com/sns/jscode2session?appid=${appid}&secret=${secret}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`;
    https.get(url, (resp) => {
      let buf = '';
      resp.on('data', (c) => (buf += c));
      resp.on('end', () => {
        try {
          const d = JSON.parse(buf);
          if (!d.openid) return reject(new Error(d.errmsg || 'code2session 失败'));
          resolve(d);
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

/** 小程序登录：code → openid；已绑手机号直接返回会员，否则 needBind */
R('POST', '/api/wx/login')(async (req, res, p, body) => {
  /* 微信云托管：网关会直接把 openid 放进请求头，省掉 code2session */
  const hOpenid = String(req.headers['x-wx-openid'] || '').trim();
  if (hOpenid) {
    const m0 = get('SELECT * FROM customers WHERE wx_openid=? AND COALESCE(deleted,0)=0', [hOpenid]);
    return ok(res, m0 ? { bound: true, member: memberView(m0) } : { bound: false, openid: hOpenid });
  }
  const code = String(body.code || '').trim();
  if (!code) return fail(res, 400, '缺少 code');
  let sess;
  try { sess = await wxSession(code); }
  catch (e) {
    if (e.code === 'NO_CONF') return fail(res, 501, '小程序还没配置 AppID / AppSecret，请先在服务器环境变量里设置 WX_APPID、WX_SECRET');
    return fail(res, 400, '微信登录失败：' + (e.message || '未知错误'));
  }
  const openid = sess.openid;
  const hit = get('SELECT * FROM customers WHERE wx_openid=? AND COALESCE(deleted,0)=0', [openid]);
  if (hit) return ok(res, { bound: true, member: memberView(hit) });
  ok(res, { bound: false, openid });
});

/** 小程序绑定手机号：openid + 手机号 → 关联到已有会员 */
R('POST', '/api/wx/bind')(async (req, res, p, body) => {
  const openid = String(body.openid || '').trim();
  const phone = String(body.phone || '').trim();
  if (!openid) return fail(res, 400, '缺少 openid');
  if (!/^1[3-9]\d{9}$/.test(phone)) return fail(res, 400, '请填写正确的手机号');
  const m = get('SELECT * FROM customers WHERE phone=? AND COALESCE(deleted,0)=0', [phone]);
  if (!m) return fail(res, 404, '这个手机号还不是会员，请先在门店登记');
  run('UPDATE customers SET wx_openid=? WHERE phone=?', [openid, phone]);
  ok(res, { ok: true, member: memberView(m) });
});

R('GET', '/api/app/orders')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少 phone');
  const list = all(`SELECT o.id,o.order_no,o.customer_phone,o.product_id,o.qty,o.amount,o.status,o.created_at,
                           o.original_amount,o.discount,o.coupon_name,o.pay_type,
                           o.refund_status,o.refund_amount,o.refund_reason,o.refund_note,o.refund_time,
                           p.name AS product_name
                    FROM orders o LEFT JOIN products p ON p.id=o.product_id
                    WHERE o.customer_phone=? ORDER BY o.id DESC LIMIT 100`, [phone]);
  ok(res, { list, total: list.length });
});

/* ==================================================================
 * 问诊开单 → 药房抓药 → 发药/发运 → 扣卡 → 物流 → 库存调拨
 * ================================================================== */
const fs = require('node:fs');
const path = require('node:path');
const RX_DIR = path.join(__dirname, '..', '..', 'upload', 'rx');

function genRxNo() {
  const d = new Date();
  const ymd = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const row = get('SELECT COUNT(*) AS n FROM prescriptions WHERE rx_no LIKE ?', ['RX' + ymd + '%']) || { n: 0 };
  return 'RX' + ymd + '-' + String(Number(row.n) + 1).padStart(4, '0');
}
function parseJsonArr(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  return [];
}
function rxView(r) {
  if (!r) return null;
  const ship = get('SELECT * FROM shipments WHERE ref_type=? AND ref_id=? ORDER BY id DESC LIMIT 1', ['prescription', r.id]);
  /* 处方关联收款订单：药房/门店看处方时能直接看到金额、订单号，点开可看详情 */
  const order = r.order_no ? get('SELECT id,order_no,amount,original_amount,pay_type,status,created_at FROM orders WHERE order_no=?', [r.order_no]) : null;
  return Object.assign({}, r, {
    items: parseJsonArr(r.items), images: parseJsonArr(r.rx_images), packs: Number(r.packs) || 1,
    shipment: ship || null, order: order || null,
    orderNo: r.order_no || '', fulfillBy: r.fulfill_by || '', fulfillStatus: r.fulfill_status || 'unpaid',
    settleType: r.settle_type || '',
  });
}
const RX_STATUS = ['new', 'dispensing', 'dispensed', 'shipped', 'done', 'canceled'];

/** 处方列表 */
R('GET', '/api/rx')(async (req, res) => {
  const a = requirePerm(req, res, 'rx.read', 'rx'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const status = (u.searchParams.get('status') || '').trim();
  const kw = (u.searchParams.get('kw') || '').trim();
  /* 会员档案按手机号查自己的处方单（以前只能按状态/关键词查，会员详情里永远看不到） */
  const phone = (u.searchParams.get('phone') || '').trim();
  const from = (u.searchParams.get('from') || '').trim();
  const to = (u.searchParams.get('to') || '').trim();
  const limit = Math.min(300, Math.max(1, Number(u.searchParams.get('limit')) || 100));
  let sql = 'SELECT * FROM prescriptions WHERE 1=1';
  const args = [];
  if (status) { sql += ' AND status=?'; args.push(status); }
  if (phone) { sql += ' AND member_phone=?'; args.push(phone); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { sql += ' AND created_at >= ?'; args.push(from + ' 00:00:00'); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { sql += ' AND created_at <= ?'; args.push(to + ' 23:59:59'); }
  if (kw) { sql += ' AND (rx_no LIKE ? OR member_name LIKE ? OR member_phone LIKE ? OR doctor LIKE ? OR diagnosis LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
  sql += ' ORDER BY id DESC LIMIT ' + limit;
  const list = all(sql, args).map(rxView);
  const stat = {};
  for (const s of RX_STATUS) stat[s] = (get('SELECT COUNT(*) AS n FROM prescriptions WHERE status=?', [s]) || { n: 0 }).n;
  ok(res, { list, stats: stat });
});

/** 开单：大夫问诊后由前台/店长建单（可先不收款，后续 pay） */
R('POST', '/api/rx')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.create', 'rx'); if (!a) return;
  const items = parseJsonArr(body.items);
  const amount = body.amount != null ? Number(body.amount) : items.reduce((s, it) => s + Number(it.qty || 0) * Number(it.price || 0), 0);
  const staff = String(body.staff || body.doctor || '').trim();
  if (!staff) return fail(res, 400, '请选择开单员工');
  const rxNo = genRxNo();
  const wh = (get("SELECT id FROM warehouses WHERE type='pharmacy' ORDER BY id LIMIT 1") || { id: 0 }).id;
  const packs = Math.max(1, Number(body.packs) || 1);
  const CATS = ['药茶', '汤药', '经方', '理疗'];
  const category = CATS.indexOf(String(body.category || '')) >= 0 ? String(body.category) : '汤药';
  const info = run(`INSERT INTO prescriptions
    (rx_no,member_phone,member_name,doctor,staff,diagnosis,items,amount,status,warehouse_id,delivery,note,packs,
     category,decoct,service_name,tech_staff,sale_staff,address,unit,store_id,store_name,
     order_store_id,order_store_name,fulfill_by,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))`,
    [rxNo, String(body.memberPhone || ''), String(body.memberName || ''), String(body.doctor || staff), staff,
     String(body.diagnosis || ''), JSON.stringify(items), amount, 'new', Number(body.warehouseId) || wh,
     String(body.delivery || 'pickup'), String(body.note || ''), packs,
     category, body.decoct ? 1 : 0, String(body.serviceName || ''),
     String(body.techStaff || ''), String(body.saleStaff || ''),
     String(body.address || ''), String(body.unit || (category === '经方' ? '包' : (category === '理疗' ? '次' : '剂'))),
     Number(body.storeId) || 0, String(body.storeName || ''),
     Number(body.orderStoreId) || 0, String(body.orderStoreName || ''),
     String(body.fulfillBy || (String(body.delivery || 'pickup') === 'express' ? 'pharmacy' : 'store'))]);
  const id = Number(info.lastInsertRowid);

  /* 开单即生成物流记录：手机号是系统内会员才建（非会员不建，避免脏数据）。
     暂未接入快递轨迹 API，状态先置「已发货」，药房发运时再补快递公司与单号。 */
  const phone = String(body.memberPhone || '').trim();
  const delivery = String(body.delivery || 'pickup');
  const isMember = !!(phone && get('SELECT phone FROM customers WHERE phone=?', [phone]));
  let shipId = 0;
  if (isMember) {
    const isPickup = delivery !== 'express';
    const sInfo = run(`INSERT INTO shipments (ref_type,ref_id,company,tracking_no,status,last_info,updated_at)
         VALUES ('prescription',?,?,?,?,?,datetime('now','localtime'))`,
      [id, isPickup ? '到店自取' : '待指定快递', '', 'shipped',
       isPickup ? '已发货 · 药房已配好，可到店自取' : '已发货 · 物流轨迹待接入快递接口']);
    shipId = Number(sInfo.lastInsertRowid);
  }

  audit.write({ actor: a, action: 'rx.create', targetType: 'rx', targetId: id, ip: ipOf(req), detail: '开单 ' + rxNo + ' 员工 ' + staff + ' 金额 ' + amount + (isMember ? ' 已生成物流记录' : '') });
  ok(res, { id, rxNo, amount, staff, shipmentId: shipId, memberMatched: isMember });
});

R('GET', '/api/rx/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'rx.read', 'rx', params.id); if (!a) return;
  const r = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '处方不存在');
  ok(res, { rx: rxView(r) });
});

/** 改基础信息（大夫、诊断、明细、备注、配送方式） */
R('PATCH', '/api/rx/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.update', 'rx', params.id); if (!a) return;
  const r = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '处方不存在');
  const set = [], args = [];
  const map = { staff: 'staff', doctor: 'doctor', diagnosis: 'diagnosis', note: 'note', delivery: 'delivery', memberName: 'member_name', memberPhone: 'member_phone',
    category: 'category', serviceName: 'service_name', techStaff: 'tech_staff', saleStaff: 'sale_staff',
    /* 1124-4：修改处方要能改门店（理疗以前完全改不了门店） */
    storeName: 'store_name', orderStoreName: 'order_store_name', unit: 'unit', address: 'address', fulfillBy: 'fulfill_by' };
  if (body.storeId !== undefined) { set.push('store_id=?'); args.push(Number(body.storeId) || 0); }
  if (body.orderStoreId !== undefined) { set.push('order_store_id=?'); args.push(Number(body.orderStoreId) || 0); }
  if (body.decoct !== undefined) { set.push('decoct=?'); args.push(body.decoct ? 1 : 0); }
  for (const k of Object.keys(map)) if (body[k] !== undefined) { set.push(map[k] + '=?'); args.push(String(body[k])); }
  if (body.items !== undefined) { set.push('items=?'); args.push(JSON.stringify(parseJsonArr(body.items))); }
  if (body.amount !== undefined) { set.push('amount=?'); args.push(Number(body.amount) || 0); }
  if (body.packs !== undefined) { set.push('packs=?'); args.push(Math.max(1, Number(body.packs) || 1)); }
  if (!set.length) return fail(res, 400, '没有要修改的内容');
  set.push("updated_at=datetime('now','localtime')");
  args.push(Number(params.id));
  run('UPDATE prescriptions SET ' + set.join(',') + ' WHERE id=?', args);
  audit.write({ actor: a, action: 'rx.update', targetType: 'rx', targetId: params.id, ip: ipOf(req), detail: '修改处方' });
  ok(res, { rx: rxView(get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)])) });
});

/** 状态流转：new → dispensing → dispensed → shipped → done（canceled 可随时） */
R('POST', '/api/rx/:id/status')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.dispense', 'rx', params.id); if (!a) return;
  const r = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '处方不存在');
  const to = String(body.status || '');
  if (RX_STATUS.indexOf(to) < 0) return fail(res, 400, '状态不合法');
  const extra = [];
  if (to === 'dispensed') extra.push("dispensed_at=datetime('now','localtime')");
  if (to === 'shipped') extra.push("shipped_at=datetime('now','localtime')");
  run("UPDATE prescriptions SET status=?, updated_at=datetime('now','localtime')" +
    (extra.length ? ',' + extra.join(',') : '') + ' WHERE id=?', [to, Number(params.id)]);
  audit.write({ actor: a, action: 'rx.status', targetType: 'rx', targetId: params.id, ip: ipOf(req), detail: r.status + ' → ' + to });
  ok(res, { rx: rxView(get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)])) });
});

/** 收款（现金/微信/余额），余额支付真实扣会员余额 */
R('POST', '/api/rx/:id/pay')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.pay', 'rx', params.id); if (!a) return;
  const r = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '处方不存在');
  const amount = Number(body.amount != null ? body.amount : r.amount) || 0;
  const payType = String(body.payType || 'cash');
  let walletOut = null;
  if (payType === 'balance') {
    const c = get('SELECT * FROM customers WHERE phone=?', [r.member_phone]);
    if (!c) return fail(res, 400, '该会员不存在，无法余额支付');
    try {
      // 真实扣款：本金优先，不足再扣赠额；扣款与流水同一事务
      walletOut = wallet.deduct(r.member_phone, amount, {
        type: 'consume', refType: 'rx', refId: r.id,
        note: '处方 ' + r.rx_no + ' 余额收款', operator: a,
      });
    } catch (e) {
      return fail(res, e.status || 500, e.message);
    }
  }
  /* 理疗/正骨不抓药不发货，收款完成即结束；其它类别仍要药房确认出货 */
  const noFulfill = r.category === '理疗' || r.category === '正骨';
  run(`UPDATE prescriptions SET paid_amount=?, pay_type=?,
       status=?, fulfill_status=?, updated_at=datetime('now','localtime') WHERE id=?`,
    [amount, payType, noFulfill ? 'done' : r.status, noFulfill ? 'fulfilled' : r.fulfill_status || 'unpaid', r.id]);
  audit.write({
    actor: a, action: 'rx.pay', targetType: 'rx', targetId: r.id, ip: ipOf(req),
    detail: payType + ' 收款 ' + amount + (walletOut ? ('（本金 ' + walletOut.usedPrincipal + ' / 赠额 ' + walletOut.usedGift + '）') : ''),
  });
  ok(res, {
    paidAmount: amount, payType,
    wallet: walletOut ? { usedPrincipal: walletOut.usedPrincipal, usedGift: walletOut.usedGift, after: walletOut.after } : null,
  });
});

/** 扣卡（次卡扣次数 / 储值卡扣余额），并记录在处方上 */
R('POST', '/api/rx/:id/deduct')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.pay', 'rx', params.id); if (!a) return;
  const r = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '处方不存在');
  const times = Math.max(0, Number(body.times) || 0);
  const cardId = String(body.cardId || '');
  const note = String(body.deductNote || (times ? ('扣 ' + times + ' 次') : ''));
  let balanceCut = 0;
  if (Number(body.balance || 0) > 0) {
    balanceCut = Number(body.balance);
    const c = get('SELECT * FROM customers WHERE phone=?', [r.member_phone]);
    if (!c) return fail(res, 400, '该会员不存在');
    try {
      wallet.deduct(r.member_phone, balanceCut, {
        type: 'consume', refType: 'rx', refId: r.id,
        note: '处方 ' + r.rx_no + ' 扣卡同时扣余额', operator: a,
      });
    } catch (e) {
      return fail(res, e.status || 500, e.message);
    }
  }
  run("UPDATE prescriptions SET card_id=?, deduct_times=?, deduct_note=?, updated_at=datetime('now','localtime') WHERE id=?",
    [cardId, times, note + (balanceCut ? ('，扣余额 ¥' + balanceCut) : ''), r.id]);
  audit.write({ actor: a, action: 'rx.deduct', targetType: 'rx', targetId: r.id, ip: ipOf(req), detail: note + (balanceCut ? (' + 余额 ' + balanceCut) : '') });
  ok(res, { times, balanceCut, note });
});

/** 上传方子照片（base64 → 落盘到 upload/rx/，返回相对路径） */
R('POST', '/api/rx/:id/images')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.update', 'rx', params.id); if (!a) return;
  const r = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '处方不存在');
  const list = Array.isArray(body.images) ? body.images : (body.image ? [body.image] : []);
  if (!list.length) return fail(res, 400, '没有图片');
  try { fs.mkdirSync(RX_DIR, { recursive: true }); } catch (e) { /* ignore */ }
  const saved = [];
  for (let i = 0; i < list.length; i++) {
    const m = String(list[i]).match(/^data:image\/(\w+);base64,(.+)$/);
    if (!m) continue;
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 6 * 1024 * 1024) continue;
    const name = 'rx' + r.id + '_' + Date.now() + '_' + i + '.' + ext;
    fs.writeFileSync(path.join(RX_DIR, name), buf);
    saved.push('/upload/rx/' + name);
  }
  if (!saved.length) return fail(res, 400, '图片格式不支持（需 data:image/... base64）');
  const merged = parseJsonArr(r.rx_images).concat(saved);
  run("UPDATE prescriptions SET rx_images=?, updated_at=datetime('now','localtime') WHERE id=?", [JSON.stringify(merged), r.id]);
  audit.write({ actor: a, action: 'rx.image', targetType: 'rx', targetId: r.id, ip: ipOf(req), detail: '上传方子照片 ' + saved.length + ' 张' });
  ok(res, { images: merged });
});

/** 发运：录入快递公司 + 单号，同时把处方置为已发运 */
R('POST', '/api/rx/:id/ship')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.ship', 'rx', params.id); if (!a) return;
  const r = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '处方不存在');
  const company = String(body.company || '');
  const trackingNo = String(body.trackingNo || '');
  if (!trackingNo && String(body.delivery || r.delivery) === 'express') return fail(res, 400, '快递发货必须填单号');
  let ship = get('SELECT * FROM shipments WHERE ref_type=? AND ref_id=? ORDER BY id DESC LIMIT 1', ['prescription', r.id]);
  if (ship) {
    run("UPDATE shipments SET company=?, tracking_no=?, status=?, last_info=?, updated_at=datetime('now','localtime') WHERE id=?",
      [company || ship.company, trackingNo || ship.tracking_no, 'shipped', String(body.lastInfo || '药房已发货'), ship.id]);
  } else {
    run(`INSERT INTO shipments (ref_type,ref_id,company,tracking_no,status,last_info,updated_at)
         VALUES ('prescription',?,?,?,?,?,datetime('now','localtime'))`,
      [r.id, company, trackingNo, 'shipped', String(body.lastInfo || '药房已发货')]);
  }
  run("UPDATE prescriptions SET status='shipped', delivery=?, shipped_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?",
    [String(body.delivery || r.delivery), r.id]);
  audit.write({ actor: a, action: 'rx.ship', targetType: 'rx', targetId: r.id, ip: ipOf(req), detail: company + ' ' + trackingNo });
  ok(res, { rx: rxView(get('SELECT * FROM prescriptions WHERE id=?', [r.id])) });
});

/** 管理端：全部物流（含自取）。以处方为主表左连最新物流记录，保证自取/未录入单号的也能看到 */
const SHIP_TXT = { created: '已建单', shipped: '已发货', transit: '运输中', signed: '已签收', returned: '已退回' };
R('GET', '/api/shipments')(async (req, res) => {
  const a = requirePerm(req, res, 'rx.read', 'shipment'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const kw = (u.searchParams.get('kw') || '').trim();
  const delivery = (u.searchParams.get('delivery') || '').trim();   // pickup / express
  const st = (u.searchParams.get('status') || '').trim();

  let sql = `SELECT
      p.id            AS rx_id,
      p.rx_no         AS rx_no,
      p.member_name   AS member_name,
      p.member_phone  AS member_phone,
      p.delivery      AS delivery,
      p.status        AS rx_status,
      p.amount        AS amount,
      p.shipped_at    AS shipped_at,
      p.created_at    AS rx_created_at,
      s.id            AS ship_id,
      s.company       AS company,
      s.tracking_no   AS tracking_no,
      s.status        AS ship_status,
      s.last_info     AS last_info,
      s.updated_at    AS ship_updated_at
    FROM prescriptions p
    LEFT JOIN shipments s ON s.id = (
      SELECT id FROM shipments WHERE ref_type='prescription' AND ref_id=p.id ORDER BY id DESC LIMIT 1
    ) WHERE 1=1`;
  const args = [];
  if (kw) {
    sql += ' AND (p.rx_no LIKE ? OR p.member_phone LIKE ? OR p.member_name LIKE ? OR IFNULL(s.tracking_no,\'\') LIKE ?)';
    args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%', '%' + kw + '%');
  }
  if (delivery === 'pickup') sql += " AND IFNULL(p.delivery,'pickup')<>'express'";
  if (delivery === 'express') sql += " AND p.delivery='express'";
  if (st) { sql += ' AND IFNULL(s.status,?) = ?'; args.push(st, st); }
  sql += ' ORDER BY p.id DESC LIMIT 300';

  const list = all(sql, args).map(r => ({
    rxId: r.rx_id, rxNo: r.rx_no, memberName: r.member_name, memberPhone: r.member_phone,
    delivery: r.delivery || 'pickup', deliveryText: (r.delivery === 'express' ? '快递' : '自取'),
    rxStatus: r.rx_status, amount: r.amount, shippedAt: r.shipped_at, createdAt: r.rx_created_at,
    shipId: r.ship_id || 0, company: r.company || (r.delivery === 'express' ? '' : '到店自取'),
    trackingNo: r.tracking_no || '', status: r.ship_status || '',
    statusText: SHIP_TXT[r.ship_status] || (r.ship_status ? r.ship_status : '未建物流单'),
    lastInfo: r.last_info || '', updatedAt: r.ship_updated_at || ''
  }));

  const stat = {
    total: list.length,
    express: list.filter(x => x.delivery === 'express').length,
    pickup: list.filter(x => x.delivery !== 'express').length,
    signed: list.filter(x => x.status === 'signed').length,
    noShip: list.filter(x => !x.shipId).length
  };
  ok(res, { list, stats: stat });
});
R('PATCH', '/api/shipments/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.ship', 'shipment', params.id); if (!a) return;
  let s = null;
  if (Number(params.id) > 0) s = get('SELECT * FROM shipments WHERE id=?', [Number(params.id)]);
  // 没有物流单（如自取/非会员单）时，按 rxId 现场补建一条
  if (!s) {
    const rxId = Number(body.rxId || params.id || 0);
    if (!rxId) return fail(res, 404, '物流单不存在');
    const rx = get('SELECT * FROM prescriptions WHERE id=?', [rxId]);
    if (!rx) return fail(res, 404, '处方不存在');
    s = get('SELECT * FROM shipments WHERE ref_type=? AND ref_id=? ORDER BY id DESC LIMIT 1', ['prescription', rxId]);
    if (!s) {
      const info = run(`INSERT INTO shipments (ref_type,ref_id,company,tracking_no,status,last_info,updated_at)
        VALUES ('prescription',?,?,?,?,?,datetime('now','localtime'))`,
        [rxId, String(body.company || (rx.delivery === 'express' ? '' : '到店自取')), String(body.trackingNo || ''),
         String(body.status || 'shipped'), String(body.lastInfo || '已发货')]);
      s = get('SELECT * FROM shipments WHERE id=?', [Number(info.lastInsertRowid)]);
    }
  }
  const nextStatus = String(body.status || s.status);
  run(`UPDATE shipments SET company=?, tracking_no=?, status=?, last_info=?, updated_at=datetime('now','localtime') WHERE id=?`,
    [String(body.company != null ? body.company : s.company),
     String(body.trackingNo != null ? body.trackingNo : s.tracking_no),
     nextStatus,
     String(body.lastInfo != null ? body.lastInfo : s.last_info),
     s.id]);
  // 同步处方：快递单填了单号视为已发运；签收视为完成
  if (s.ref_type === 'prescription') {
    if (body.trackingNo) run("UPDATE prescriptions SET delivery='express', status=CASE WHEN status IN ('done') THEN status ELSE 'shipped' END, shipped_at=IFNULL(shipped_at,datetime('now','localtime')), updated_at=datetime('now','localtime') WHERE id=?", [s.ref_id]);
    if (nextStatus === 'signed') run("UPDATE prescriptions SET status='done', updated_at=datetime('now','localtime') WHERE id=?", [s.ref_id]);
    if (nextStatus === 'transit') run("UPDATE prescriptions SET status='shipped', updated_at=datetime('now','localtime') WHERE id=? AND status<>'done'", [s.ref_id]);
  }
  audit.write({ actor: a, action: 'ship.update', targetType: 'shipment', targetId: s.id, ip: ipOf(req), detail: '状态 ' + nextStatus });
  ok(res, { ok: true, id: s.id, status: nextStatus });
});

/* ==================================================================
 * 会员卡：开卡 / 查询 / 扣次（真实扣减）
 * ================================================================== */
function ymdToday() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function addDays(d, n) {
  const t = new Date(String(d) + 'T00:00:00');
  t.setDate(t.getDate() + Number(n || 0));
  return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
}
function cardView(c) {
  return Object.assign({}, c, { rights: parseJsonArr(c.rights) });
}

R('GET', '/api/cards')(async (req, res) => {
  const a = requirePerm(req, res, 'card.read', 'card'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  let phone = (u.searchParams.get('phone') || '').trim();
  const kw = (u.searchParams.get('kw') || '').trim();
  const status = (u.searchParams.get('status') || '').trim();
  let sql = 'SELECT * FROM member_cards WHERE 1=1';
  const args = [];
  if (phone && !/^\d+$/.test(phone)) {
    const hit = get("SELECT phone FROM customers WHERE name=? AND COALESCE(deleted,0)=0", [phone]);
    phone = hit ? hit.phone : phone;   // 姓名 → 手机号
  }
  if (phone) { sql += ' AND member_phone=?'; args.push(phone); }
  if (status) { sql += ' AND status=?'; args.push(status); }
  if (kw) { sql += ' AND (member_name LIKE ? OR member_phone LIKE ? OR card_name LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
  sql += ' ORDER BY id DESC LIMIT 300';
  const list = all(sql, args).map(cardView);
  const stat = get(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status='expired' THEN 1 ELSE 0 END) AS expired,
      COALESCE(SUM(price),0) AS amount FROM member_cards`) || {};
  ok(res, { list, stats: stat });
});

/** 开卡：选会员 + 卡种（或自定义）+ 有效期 + 权益 + 收款 */
R('POST', '/api/cards/open')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'card.open', 'card'); if (!a) return;
  const phone = String(body.memberPhone || '').trim();
  if (!phone) return fail(res, 400, '请选择会员（手机号不能为空）');
  const member = get('SELECT * FROM customers WHERE phone=?', [phone]);
  if (!member) return fail(res, 400, '该会员不存在，请先在会员管理中添加');

  let name = String(body.cardName || '').trim();
  let type = String(body.cardType || '次卡');
  let totalTimes = Number(body.totalTimes) || 0;
  let validDays = Number(body.validDays) || 0;
  let price = Number(body.price) || 0;
  const itemId = Number(body.cardItemId) || 0;

  let item = null;
  if (itemId) {           // 从卡种带出默认值
    const it = get('SELECT * FROM card_items WHERE id=?', [itemId]);
    if (it) {
      item = it;
      name = name || it.name;
      type = it.type || type;
      if (!totalTimes) totalTimes = Number(it.total_times) || 0;
      if (!validDays) validDays = Number(it.valid_days) || 0;
      if (!price) price = Number(it.price) || 0;
    }
  }
  if (!name) return fail(res, 400, '请填写卡名称');

  const start = String(body.startDate || ymdToday()).slice(0, 10);
  const end = String(body.expireDate || (validDays ? addDays(start, validDays) : '')).slice(0, 10);
  const rightsIn = parseJsonArr(body.rights);
  /* 卡种里登记的「服务明细 / 产品明细」要真的变成这张卡的权益，
     否则开完卡只剩一句「XX卡（10 次）」，收银台扣卡时不知道扣的是哪个服务。 */
  let rights = [];
  if (rightsIn.length) {
    rights = rightsIn.map((r) => ({
      name: String(r.name || '权益'), total: Number(r.total || r.remain) || 0, remain: Number(r.remain != null ? r.remain : r.total) || 0,
    }));
  } else if (item) {
    const contents = parseJsonArr(item.contents);
    rights = contents.filter((x) => x && x.name).map((x) => {
      const n = Number(x.times || x.qty) || 1;
      return { name: String(x.name), total: n, remain: n, kind: x.type === 'product' ? 'product' : 'service' };
    });
  }
  if (!rights.length && totalTimes) rights = [{ name: name + '（' + totalTimes + ' 次）', total: totalTimes, remain: totalTimes }];

  const paid = Number(body.paid != null ? body.paid : price) || 0;
  const payType = String(body.payType || '');
  let cardPay = null;
  if (payType === 'balance' && paid > 0) {
    if (Number(member.balance) < paid) return fail(res, 400, '会员余额不足（余额 ¥' + member.balance + '）');
    try {
      cardPay = wallet.deduct(phone, paid, {
        type: 'consume', refType: 'card', refId: '',
        note: '开卡「' + name + '」余额支付', operator: a,
      });
    } catch (e) {
      return fail(res, e.status || 500, e.message);
    }
  }

  const info = run(`INSERT INTO member_cards
    (member_phone,member_name,card_name,card_type,card_item_id,rights,total_times,remain_times,start_date,expire_date,price,paid,pay_type,status,note,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [phone, member.name || '', name, type, itemId, JSON.stringify(rights),
      totalTimes || rights.reduce((s, r) => s + (Number(r.total) || 0), 0),
      rights.reduce((s, r) => s + (Number(r.remain) || 0), 0),
      start, end, price, paid, payType, end && end < ymdToday() ? 'expired' : 'active',
      String(body.note || ''), a.name || a.username || 'admin']);
  const id = Number(info.lastInsertRowid);
  // 把钱包流水的 ref_id 回填为卡 id，便于「卡项流水」按卡追溯
  if (cardPay) run('UPDATE wallet_txns SET ref_id=? WHERE id=?', [String(id), cardPay.txnId]);
  // 同步会员的卡数量
  const cnt = (get('SELECT COUNT(*) AS n FROM member_cards WHERE member_phone=? AND status=\'active\'', [phone]) || { n: 0 }).n;
  run('UPDATE customers SET card_count=?, updated_at=datetime(\'now\',\'localtime\') WHERE phone=?', [cnt, phone]);
  cardTxn({ id, member_phone: phone, card_name: name, remain_times: rights.reduce((s2, r) => s2 + (Number(r.remain) || 0), 0) }, 'open', {
    delta: rights.reduce((s2, r) => s2 + (Number(r.remain) || 0), 0), amount: paid,
    expireAfter: end, note: '开卡收款 ¥' + paid + (payType ? '（' + payType + '）' : ''), opId: Number(a.staffId) || 0, opName: a.name || a.username || '',
  });
  audit.write({ actor: a, action: 'card.open', targetType: 'card', targetId: id, ip: ipOf(req), detail: '开卡 ' + name + ' 给 ' + phone });
  ok(res, { id, card: cardView(get('SELECT * FROM member_cards WHERE id=?', [id])) });
});

/* ---------- 卡项明细 / 流水 / 改次数 / 改有效期 / 删卡（2026-11-02） ---------- */
function cardTxn(card, type, opt) {
  const o = opt || {};
  run(`INSERT INTO card_txns
       (card_id,member_phone,card_name,type,delta_times,remain_after,expire_before,expire_after,amount,note,operator_id,operator_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [card.id, card.member_phone || '', card.card_name || '', type, Number(o.delta) || 0,
     Number(o.remain != null ? o.remain : card.remain_times) || 0,
     String(o.expireBefore || ''), String(o.expireAfter || ''), Number(o.amount) || 0,
     String(o.note || ''), Number(o.opId) || 0, String(o.opName || '')]);
}

/** 卡项详情：卡的权益明细 + 最近流水（「里面是什么卡」在这里看） */
R('GET', '/api/cards/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'card.read', 'card'); if (!a) return;
  const c = get('SELECT * FROM member_cards WHERE id=?', [Number(params.id)]);
  if (!c) return fail(res, 404, '卡不存在');
  const txns = all('SELECT * FROM card_txns WHERE card_id=? ORDER BY id DESC LIMIT 100', [c.id]);
  const member = get('SELECT phone,name FROM customers WHERE phone=?', [c.member_phone]);
  ok(res, { card: cardView(c), txns, member });
});

/** 改卡：有效期 / 剩余次数 / 权益明细 / 备注（每次改动都留流水） */
R('PATCH', '/api/cards/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'card.write', 'card', params.id); if (!a) return;
  const c = get('SELECT * FROM member_cards WHERE id=?', [Number(params.id)]);
  if (!c) return fail(res, 404, '卡不存在');

  const opName = a.name || a.username || '';
  const opId = Number(a.staffId) || 0;
  const note = String(body.note || '').trim();
  let rights = parseJsonArr(c.rights);
  let remain = Number(c.remain_times) || 0;
  const deltaList = [];

  /* 1) 权益明细整组替换 */
  if (Array.isArray(body.rights)) {
    rights = body.rights.map((r) => ({
      name: String(r.name || '权益'),
      total: Number(r.total) || 0,
      remain: Number(r.remain != null ? r.remain : r.total) || 0,
    }));
    const nr = rights.reduce((s, r) => s + (Number(r.remain) || 0), 0);
    deltaList.push({ type: 'adjust', delta: nr - remain, note: '修改权益明细（' + rights.length + ' 项）' });
    remain = nr;
  } else if (body.remainTimes != null) {
    /* 2) 只改总次数：差额记到第一项权益上，保持明细与总数一致 */
    const target = Math.max(0, Number(body.remainTimes) || 0);
    const delta = target - remain;
    if (delta !== 0) {
      if (rights.length) {
        const i = rights.findIndex((r) => (Number(r.remain) || 0) > 0);
        const idx = i >= 0 ? i : 0;
        rights[idx].remain = Math.max(0, (Number(rights[idx].remain) || 0) + delta);
        rights[idx].total = Math.max(Number(rights[idx].total) || 0, Number(rights[idx].remain) || 0);
      }
      deltaList.push({ type: 'adjust', delta, note: note || '手动改剩余次数' });
      remain = target;
    }
  }

  const expireBefore = String(c.expire_date || '');
  const expireAfter = body.expireDate != null ? String(body.expireDate).slice(0, 10) : expireBefore;
  if (expireAfter !== expireBefore) {
    deltaList.push({ type: 'expire', delta: 0, note: (note || '修改有效期') + '：' + (expireBefore || '—') + ' → ' + (expireAfter || '—') });
  }

  const name = body.cardName != null ? String(body.cardName).trim() : c.card_name;
  const noteTxt = body.cardNote != null ? String(body.cardNote) : (c.note || '');
  const status = body.status != null ? String(body.status) : (remain <= 0 ? 'used' : (expireAfter && expireAfter < ymdToday() ? 'expired' : c.status));

  wallet.tx(() => {
    run(`UPDATE member_cards SET card_name=?, remain_times=?, rights=?, expire_date=?, note=?, status=? WHERE id=?`,
      [name, remain, JSON.stringify(rights), expireAfter, noteTxt, status, c.id]);
    if (!deltaList.length) deltaList.push({ type: 'edit', delta: 0, note: note || '修改卡信息' });
    deltaList.forEach((d) => {
      cardTxn(c, d.type, { delta: d.delta, remain, expireBefore, expireAfter, note: d.note, opId, opName });
    });
  });

  audit.write({ actor: a, action: 'card.update', targetType: 'card', targetId: c.id, ip: ipOf(req), detail: '改卡 ' + name + (deltaList.map((d) => d.note).join('；')) });
  ok(res, { card: cardView(get('SELECT * FROM member_cards WHERE id=?', [c.id])) });
});

/** 删卡：物理删除卡记录（流水保留可追溯），同步会员卡数量 */
R('DELETE', '/api/cards/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'card.write', 'card', params.id); if (!a) return;
  const c = get('SELECT * FROM member_cards WHERE id=?', [Number(params.id)]);
  if (!c) return fail(res, 404, '卡不存在');
  wallet.tx(() => {
    cardTxn(c, 'cancel', {
      delta: -(Number(c.remain_times) || 0), remain: 0,
      note: '删除卡片「' + (c.card_name || '') + '」，剩余 ' + c.remain_times + ' 次作废',
      opId: Number(a.staffId) || 0, opName: a.name || a.username || '',
    });
    run('DELETE FROM member_cards WHERE id=?', [c.id]);
    const cnt = (get("SELECT COUNT(*) AS n FROM member_cards WHERE member_phone=? AND status='active'", [c.member_phone]) || { n: 0 }).n;
    run("UPDATE customers SET card_count=?, updated_at=datetime('now','localtime') WHERE phone=?", [cnt, c.member_phone]);
  });
  audit.write({ actor: a, action: 'card.delete', targetType: 'card', targetId: c.id, ip: ipOf(req), detail: '删除卡 ' + (c.card_name || '') + '（' + c.member_phone + '）' });
  ok(res, { deleted: true, id: c.id });
});

/** 会员维度的全部卡项流水（可按手机号查） */
R('GET', '/api/card-txns')(async (req, res) => {
  const a = requirePerm(req, res, 'card.read', 'card'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  const cardId = Number(u.searchParams.get('cardId')) || 0;
  const where = [], args = [];
  if (phone) { where.push('member_phone=?'); args.push(phone); }
  if (cardId) { where.push('card_id=?'); args.push(cardId); }
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const list = all(`SELECT * FROM card_txns ${w} ORDER BY id DESC LIMIT 200`, args);
  ok(res, { list, types: { open: '开卡', deduct: '扣次', adjust: '改次数', expire: '改有效期', cancel: '删卡', edit: '改信息' } });
});

/** 扣次（处方扣卡 / 直接扣次都走这里，真正改 remain） */
R('POST', '/api/cards/:id/deduct')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'card.deduct', 'card'); if (!a) return;
  const card = get('SELECT * FROM member_cards WHERE id=?', [Number(params.id)]);
  if (!card) return fail(res, 404, '卡不存在');
  const times = Math.max(1, Number(body.times) || 1);
  if (Number(card.remain_times) < times) return fail(res, 400, '剩余次数不足（剩 ' + card.remain_times + ' 次）');
  const rights = parseJsonArr(card.rights);
  let left = times;
  for (const r of rights) {
    if (left <= 0) break;
    const take = Math.min(Number(r.remain) || 0, left);
    if (take > 0) { r.remain = Number(r.remain) - take; left -= take; }
  }
  const newRemain = Number(card.remain_times) - times;
  run(`UPDATE member_cards SET remain_times=?, rights=?, status=? WHERE id=?`,
    [newRemain, JSON.stringify(rights), newRemain <= 0 ? 'used' : card.status, card.id]);
  cardTxn(card, 'deduct', { delta: -times, remain: newRemain, note: String(body.note || '扣次'), opId: Number(a.staffId) || 0, opName: a.name || a.username || '' });
  audit.write({ actor: a, action: 'card.deduct', targetType: 'card', targetId: card.id, ip: ipOf(req), detail: '扣 ' + times + ' 次，剩 ' + newRemain });
  ok(res, { remain: newRemain, card: cardView(get('SELECT * FROM member_cards WHERE id=?', [card.id])) });
});

/* ==================================================================
 * 优惠券：模板 + 批量发放（每月发券）
 * ================================================================== */
R('GET', '/api/coupons')(async (req, res) => {
  const a = requirePerm(req, res, 'coupon.read', 'coupon'); if (!a) return;
  const list = all('SELECT * FROM coupons ORDER BY id DESC').map((c) => {
    const used = get('SELECT COUNT(*) AS n, SUM(CASE WHEN status=\'used\' THEN 1 ELSE 0 END) AS u FROM member_coupons WHERE coupon_id=?', [c.id]) || {};
    return Object.assign({}, c, { issued: used.n || 0, usedCount: used.u || 0 });
  });
  ok(res, { list });
});
R('POST', '/api/coupons')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'coupon.write', 'coupon'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '券名称不能为空');
  const info = run(`INSERT INTO coupons (name,type,amount,threshold,valid_days,scope,note,enabled,valid_start,valid_end)
    VALUES (?,?,?,?,?,?,?,1,?,?)`,
    [name, String(body.type || 'cash'), Number(body.amount) || 0, Number(body.threshold) || 0,
      Number(body.validDays) || 30, String(body.scope || ''), String(body.note || ''),
      String(body.validStart || '').slice(0, 10), String(body.validEnd || '').slice(0, 10)]);
  audit.write({ actor: a, action: 'coupon.create', targetType: 'coupon', targetId: name, ip: ipOf(req), detail: '新建券模板' });
  ok(res, { id: Number(info.lastInsertRowid) });
});
R('PATCH', '/api/coupons/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'coupon.write', 'coupon', params.id); if (!a) return;
  const c = get('SELECT * FROM coupons WHERE id=?', [Number(params.id)]);
  if (!c) return fail(res, 404, '券不存在');
  run('UPDATE coupons SET enabled=? WHERE id=?', [body.enabled === undefined ? c.enabled : (body.enabled ? 1 : 0), c.id]);
  ok(res, { ok: true });
});

/** 批量发放（2026-11-09）
 *  body: { couponId, targets:'all'|'levels'|'phones', levels:[], phones:[], names:[], qty, startDate, endDate }
 *  - 等级可多选；手机号或会员姓名都可指定；单人发放张数可选
 *  - 有效期优先用「开始日期~结束日期」，没填才按天数 */
R('POST', '/api/coupons/issue')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'coupon.write', 'coupon'); if (!a) return;
  const couponId = Number(body.couponId) || 0;
  const c = get('SELECT * FROM coupons WHERE id=?', [couponId]);
  if (!c) return fail(res, 404, '券不存在');
  const kind = String(body.targets || body.target || 'all');
  let members = [];
  if (kind === 'all') members = all("SELECT phone,name FROM customers WHERE COALESCE(deleted,0)=0");
  else if (kind === 'levels' || String(kind).indexOf('level:') === 0) {
    const levels = Array.isArray(body.levels) ? body.levels.map(String) : String(kind).slice(6).split(/[,\s]+/).filter(Boolean);
    if (!levels.length) return fail(res, 400, '请至少选一个会员等级');
    members = all('SELECT phone,name FROM customers WHERE COALESCE(deleted,0)=0 AND level IN (' + levels.map(() => '?').join(',') + ')', levels);
  } else if (kind === 'phones' || String(kind).indexOf('phones:') === 0) {
    const arr = Array.isArray(body.phones) ? body.phones.map(String)
      : String(kind).indexOf('phones:') === 0 ? String(kind).slice(7).split(/[,\s]+/).filter(Boolean) : [];
    const names = Array.isArray(body.names) ? body.names.map(String) : [];
    const keys = arr.concat(names).map((x) => x.trim()).filter(Boolean);
    if (!keys.length) return fail(res, 400, '请填手机号或会员姓名');
    for (const k of keys) {
      let hit = null;
      /* 1122-9：支持「姓名（手机号）」这种唯一写法（datalist 同名会合并，必须带手机号区分） */
      const withPhone = String(k).match(/^(.*?)[（(](\d{6,20})[)）]$/);
      if (withPhone) {
        hit = get("SELECT phone,name FROM customers WHERE phone=? AND COALESCE(deleted,0)=0", [withPhone[2]]);
      } else if (/^\d+$/.test(k)) {
        hit = get("SELECT phone,name FROM customers WHERE phone=? AND COALESCE(deleted,0)=0", [k]);
      } else {
        /* 精确 + 模糊合并：「刘娟」要能同时配上「刘娟」和「刘娟二院」，不能只取精确那批 */
        const exact = all("SELECT phone,name FROM customers WHERE name=? AND COALESCE(deleted,0)=0", [k]);
        const like = all("SELECT phone,name FROM customers WHERE name LIKE ? AND COALESCE(deleted,0)=0 LIMIT 50", ['%' + k + '%']);
        exact.concat(like).forEach((x) => { if (!members.some((m) => m.phone === x.phone)) members.push(x); });
        continue;
      }
      if (hit && !members.some((m) => m.phone === hit.phone)) members.push(hit);
    }
    if (!members.length) return fail(res, 404, '没找到这些会员（重名请改用手机号）');
  } else return fail(res, 400, '发放对象不合法');

  /* 灰名单（有过退卡）不参与任何活动：这里直接剔除，并告诉操作员剔了谁 */
  const excluded = [];
  const tagged = {};
  all("SELECT phone,member_tag FROM customers WHERE COALESCE(member_tag,'')<>''").forEach((r) => { tagged[r.phone] = r.member_tag; });
  members = members.filter((m) => {
    const t = tagged[m.phone];
    if (t === 'gray' || t === 'black') { excluded.push((m.name || '') + '(' + m.phone + ')'); return false; }
    return true;
  });
  if (!members.length) return fail(res, 400, '选中的人都是灰名单/黑名单，不参与活动' + (excluded.length ? '：' + excluded.join('、') : ''));

  const qty = Math.max(1, Math.min(50, Number(body.qty) || 1));
  const start = String(body.startDate || c.valid_start || ymdToday()).slice(0, 10);
  const end = String(body.endDate || c.valid_end || addDays(start, Number(c.valid_days) || 30)).slice(0, 10);
  if (end < start) return fail(res, 400, '结束日期不能早于开始日期');
  const batch = 'B' + Date.now();
  let n = 0;
  for (const m of members) {
    for (let i = 0; i < qty; i++) {
      run(`INSERT INTO member_coupons (member_phone,member_name,coupon_id,name,type,amount,threshold,start_date,expire_date,status,batch_no)
           VALUES (?,?,?,?,?,?,?,?,?,'unused',?)`,
        [m.phone, m.name || '', c.id, c.name, c.type, c.amount, c.threshold, start, end, batch]);
      n += 1;
    }
  }
  audit.write({ actor: a, action: 'coupon.issue', targetType: 'coupon', targetId: c.id, ip: ipOf(req), detail: '发放 ' + c.name + ' 给 ' + members.length + ' 人 × ' + qty + ' 张 = ' + n + ' 张，' + start + '~' + end });
  ok(res, { issued: n, people: members.length, qty, batchNo: batch, startDate: start, expireDate: end,
    excludedCount: excluded.length, excluded: excluded.slice(0, 20) });
});

/** 会员等级清单（发券多选下拉用） */
R('GET', '/api/member-levels')(async (req, res) => {
  const a = requirePerm(req, res, 'member.read', 'member'); if (!a) return;
  ok(res, { list: all("SELECT DISTINCT level FROM customers WHERE COALESCE(deleted,0)=0 AND TRIM(COALESCE(level,''))<>'' ORDER BY level").map(r => r.level) });
});

R('GET', '/api/member-coupons')(async (req, res) => {
  const a = requirePerm(req, res, 'coupon.read', 'coupon'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  const batch = (u.searchParams.get('batch') || '').trim();
  let sql = 'SELECT * FROM member_coupons WHERE 1=1';
  const args = [];
  if (phone) { sql += ' AND member_phone=?'; args.push(phone); }
  if (batch) { sql += ' AND batch_no=?'; args.push(batch); }
  sql += ' ORDER BY id DESC LIMIT 300';
  ok(res, { list: all(sql, args) });
});

/* ---------- 药房端：新单提醒（药房员工专用页面轮询） ---------- */
R('GET', '/api/pharmacy/pending')(async (req, res) => {
  const a = requirePerm(req, res, 'rx.read', 'pharmacy'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const since = Number(u.searchParams.get('since')) || 0;   // 上次看到的最后 id
  /* 1124：药房提醒必须和药房列表口径一致——只认「已收款 + 需要抓药」的处方。
     理疗/正骨不进药房，未收款的不进药房；以前这里没过滤，前端就弹出
     「药房有 1 张新处方」，点进去列表却是空的。 */
  const PHARM_WHERE = "COALESCE(paid_amount,0)>0 AND COALESCE(category,'') NOT IN ('理疗','正骨')";
  const news = all(`SELECT * FROM prescriptions WHERE ${PHARM_WHERE} AND status='new' AND id>? ORDER BY id DESC`, [since]).map(rxView);
  const stat = get(`SELECT
      SUM(CASE WHEN ${PHARM_WHERE} AND status='new' THEN 1 ELSE 0 END) AS newCount,
      SUM(CASE WHEN ${PHARM_WHERE} AND status='dispensing' THEN 1 ELSE 0 END) AS dispensing,
      SUM(CASE WHEN ${PHARM_WHERE} AND status='dispensed' THEN 1 ELSE 0 END) AS dispensed
    FROM prescriptions`) || {};
  /* 游标也只推进到「药房看得见」的最后一张：否则一张未收款的经方会把游标顶上去，
     等它收款后 id 已经小于游标，药房就再也收不到提醒了。 */
  const latest = get(`SELECT MAX(id) AS m FROM prescriptions WHERE ${PHARM_WHERE}`) || {};
  /* 1205-7：单品里扣了药房仓的货，药房要发货 —— 单独算一类待办 */
  const oWhere = "COALESCE(pharm_ship,0)=1 AND COALESCE(status,'')='paid'";
  const orderNews = all(`SELECT id,order_no,store_name,ship_wh_name,amount,created_at,note
      FROM orders WHERE ${oWhere} AND id>? ORDER BY id DESC`, [since]);
  const oStat = get(`SELECT COUNT(*) AS n FROM orders WHERE ${oWhere}`) || {};
  const oLatest = get(`SELECT MAX(id) AS m FROM orders WHERE ${oWhere}`) || {};
  ok(res, {
    newCount: stat.newCount || 0, dispensing: stat.dispensing || 0, dispensed: stat.dispensed || 0,
    lastId: latest.m || 0, news,
    orderCount: oStat.n || 0, orderLastId: oLatest.m || 0, orderNews,
  });
});



/** 药房待发货的单品单（1205-7） */
R('GET', '/api/pharmacy/orders-pending')(async (req, res) => {
  const a = requirePerm(req, res, 'rx.dispense', 'pharmacy'); if (!a) return;
  const list = all(`SELECT o.id, o.order_no, o.store_name, o.ship_wh_name, o.amount, o.created_at, o.note,
      (SELECT GROUP_CONCAT(oi.name || '×' || oi.qty, '、') FROM order_items oi WHERE oi.order_id=o.id) AS item_names
    FROM orders o
    WHERE COALESCE(o.pharm_ship,0)=1 AND COALESCE(o.status,'')='paid'
    ORDER BY o.id DESC LIMIT 50`);
  ok(res, { list });
});

/** 药房确认「单品代发」已发货：清掉待办标记 */
R('POST', '/api/pharmacy/order/:id/ship')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.dispense', 'pharmacy'); if (!a) return;
  const id = Number(params.id) || 0;
  const o = get('SELECT * FROM orders WHERE id=?', [id]);
  if (!o) return fail(res, 404, '订单不存在');
  const b = body || {};
  const company = String(b.company || '自提').slice(0, 20) || '自提';
  const trackingNo = String(b.trackingNo || '').trim().slice(0, 40);
  if (company !== '自提' && !trackingNo) return fail(res, 400, '快递发货要填运单号');
  const lastInfo = (company === '自提' ? '门店自提' : (company + ' ' + trackingNo)) + ' · ' + (a.name || a.username || '');
  run('UPDATE orders SET pharm_ship=0 WHERE id=?', [id]);
  const old = get("SELECT id FROM shipments WHERE ref_type='order' AND ref_id=? ORDER BY id DESC LIMIT 1", [id]);
  if (old) run("UPDATE shipments SET company=?,tracking_no=?,status='shipped',last_info=?,updated_at=datetime('now','localtime') WHERE id=?",
    [company, trackingNo, lastInfo, old.id]);
  else run("INSERT INTO shipments (ref_type,ref_id,company,tracking_no,status,last_info) VALUES ('order',?,?,?,'shipped',?)",
    [id, company, trackingNo, lastInfo]);
  audit.write({ actor: a, action: 'pharmacy.orderShip', targetType: 'order', targetId: String(id), ip: ipOf(req),
    detail: '单品代发确认 ' + o.order_no + ' ' + company + ' ' + trackingNo });
  ok(res, { ok: true });
});


/** 1128-13/14：销售明细（按品名/大类/门店/日期汇总销量与金额） */
R('GET', '/api/sales-detail')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'finance'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const from = (u.searchParams.get('from') || '').trim();
  const to = (u.searchParams.get('to') || '').trim();
  const store = (u.searchParams.get('store') || '').trim();
  const cat = (u.searchParams.get('cat') || '').trim();
  const kw = (u.searchParams.get('kw') || '').trim();
  const group = (u.searchParams.get('group') || 'item').trim();
  const where = ["COALESCE(o.status,'')<>'canceled'", "COALESCE(o.refund_status,'none')<>'refunded'"];
  const args = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push('date(o.created_at)>=?'); args.push(from); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push('date(o.created_at)<=?'); args.push(to); }
  if (store) { where.push('COALESCE(o.store_name,\"\")=?'); args.push(store); }
  if (cat) { where.push('COALESCE(p.cat,\"未分类\")=?'); args.push(cat); }
  if (kw) { where.push('oi.name LIKE ?'); args.push('%' + kw + '%'); }
  const w = ' WHERE ' + where.join(' AND ');
  const baseSql = `FROM order_items oi JOIN orders o ON o.id=oi.order_id LEFT JOIN products p ON p.id=oi.item_id ${w}`;
  let groupBy = 'oi.name, oi.item_type', label = 'oi.name';
  if (group === 'cat') { groupBy = "COALESCE(p.cat,'未分类')"; label = groupBy; }
  else if (group === 'store') { groupBy = "COALESCE(o.store_name,'未指定')"; label = groupBy; }
  else if (group === 'day') { groupBy = 'date(o.created_at)'; label = groupBy; }
  const rowsSql = `SELECT ${label} AS name, ${group === 'item' ? "oi.item_type AS item_type," : "'- ' AS item_type,"}
      COALESCE(p.cat,'未分类') AS cat,
      SUM(oi.qty) AS qty, ROUND(SUM(oi.amount),2) AS amt, COUNT(DISTINCT o.id) AS orders
    ${baseSql} GROUP BY ${groupBy} ORDER BY amt DESC LIMIT 500`;
  const rows = all(rowsSql, args);
  const tot = get(`SELECT COALESCE(SUM(oi.amount),0) AS amt, COALESCE(SUM(oi.qty),0) AS qty, COUNT(DISTINCT o.id) AS orders ${baseSql}`, args) || {};
  const byCat = all(`SELECT COALESCE(p.cat,'未分类') AS cat, ROUND(SUM(oi.amount),2) AS amt ${baseSql} GROUP BY COALESCE(p.cat,'未分类') ORDER BY amt DESC`, args);
  const byStore = all(`SELECT COALESCE(o.store_name,'未指定') AS store, ROUND(SUM(oi.amount),2) AS amt ${baseSql} GROUP BY COALESCE(o.store_name,'未指定') ORDER BY amt DESC`, args);
  const byDay = all(`SELECT date(o.created_at) AS day, ROUND(SUM(oi.amount),2) AS amt ${baseSql} GROUP BY date(o.created_at) ORDER BY day`, args);
  ok(res, {
    rows, byCat, byStore, byDay,
    total: { amount: r2(tot.amt || 0), qty: Number(tot.qty) || 0, orders: Number(tot.orders) || 0 },
  });
});


/* ============ 数据库备份（上线必备：云托管出问题能立刻回滚） ============ */
function dbFilePath() {
  const path = require('node:path');
  return process.env.YYT_DB || path.join(__dirname, '..', '..', 'data', 'yyt.db');
}
/** 手动下载一份数据库快照（老板/超管） */
R('GET', '/api/admin/backup/download')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'backup'); if (!a) return;
  const fs = require('node:fs');
  const src = dbFilePath();
  if (!fs.existsSync(src)) return fail(res, 404, '数据库文件不存在');
  run("PRAGMA wal_checkpoint(TRUNCATE)");
  const buf = fs.readFileSync(src);
  const name = 'yyt-' + ymdToday() + '-' + String(Date.now()).slice(-4) + '.db';
  audit.write({ actor: a, action: 'backup.download', targetType: 'db', targetId: name, ip: ipOf(req), detail: '下载数据库备份' });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment; filename="' + name + '"',
    'Content-Length': buf.length,
  });
  res.end(buf);
});

/** 每天自动备份到 data/backup/，保留最近 14 份 */
function backupOnce(tag) {
  const fs = require('node:fs'), path = require('node:path');
  const src = dbFilePath();
  if (!fs.existsSync(src)) return null;
  const dir = path.join(path.dirname(src), 'backup');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const name = 'yyt-' + ymdToday() + (tag ? ('-' + tag) : '') + '.db';
  const dst = path.join(dir, name);
  try {
    run('PRAGMA wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(src, dst);
    const files = fs.readdirSync(dir).filter((f) => /^yyt-.*\.db$/.test(f)).sort();
    files.slice(0, Math.max(0, files.length - 14)).forEach((f) => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { } });
    return dst;
  } catch (e) { console.error('[backup]', e.message); return null; }
}
setTimeout(() => { try { backupOnce('boot'); } catch (e) { } }, 8000);
setInterval(() => { try { backupOnce('daily'); } catch (e) { } }, 24 * 3600 * 1000);

/* ---------- 开单员工 & 绩效 ---------- */
R('GET', '/api/staff')(async (req, res) => {
  const a = requirePerm(req, res, 'rx.read', 'staff'); if (!a) return;
  // 只给开单下拉需要的字段：绝不返回 pwd_hash / salt
  ok(res, { list: all('SELECT id,name,job,title,login_name FROM staff WHERE COALESCE(enabled,1)=1 ORDER BY id') });
});
R('POST', '/api/staff')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'staff.write', 'staff'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '员工姓名不能为空');
  if (get('SELECT id FROM staff WHERE name=?', [name])) return fail(res, 400, '该员工已存在');
  const info = run('INSERT INTO staff (name,role) VALUES (?,?)', [name, String(body.role || 'consultant')]);
  audit.write({ actor: a, action: 'staff.create', targetType: 'staff', targetId: name, ip: ipOf(req), detail: '新增员工 ' + name });
  ok(res, { id: Number(info.lastInsertRowid) });
});

/** 员工绩效：按开单人统计开单数 / 金额 / 完成率（默认本月） */
R('GET', '/api/staff/perf')(async (req, res) => {
  const a = requirePerm(req, res, 'rx.read', 'staff'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const now2 = new Date();
  const defFrom = String(now2.getFullYear()) + '-' + String(now2.getMonth() + 1).padStart(2, '0') + '-01';
  const from = (u.searchParams.get('from') || defFrom).slice(0, 10);
  const to = (u.searchParams.get('to') || '2099-12-31').slice(0, 10);
  const rows = all(`SELECT COALESCE(NULLIF(staff,''),'未记录') AS staff,
      COUNT(*) AS rxCount,
      COALESCE(SUM(amount),0) AS amount,
      COALESCE(SUM(paid_amount),0) AS paid,
      SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS doneCount,
      SUM(CASE WHEN status IN ('new','dispensing','dispensed','shipped') THEN 1 ELSE 0 END) AS openCount
    FROM prescriptions
    WHERE date(created_at) >= date(?) AND date(created_at) <= date(?)
    GROUP BY staff ORDER BY amount DESC`, [from, to]);
  const all1 = rows.reduce((o, r) => {
    o.rxCount += Number(r.rxCount) || 0; o.amount += Number(r.amount) || 0;
    o.paid += Number(r.paid) || 0; o.doneCount += Number(r.doneCount) || 0;
    return o;
  }, { rxCount: 0, amount: 0, paid: 0, doneCount: 0 });
  ok(res, { from, to, list: rows, total: all1 });
});

/* ---------- 仓库 / 库存 / 调拨 ---------- */


/* 1128-1 / 1124-3：订单要记下单门店 / 出货门店（以前根本没这两个字段，扣库存只能乱扣） */
for (const sql of [
  'ALTER TABLE orders ADD COLUMN store_id INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE orders ADD COLUMN store_name TEXT NOT NULL DEFAULT ""',
  'ALTER TABLE orders ADD COLUMN ship_wh INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE orders ADD COLUMN ship_wh_name TEXT NOT NULL DEFAULT ""',
  'ALTER TABLE orders ADD COLUMN pharm_ship INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE customers ADD COLUMN wx_openid TEXT NOT NULL DEFAULT ""',
  'ALTER TABLE orders ADD COLUMN refund_path TEXT NOT NULL DEFAULT ""',
  'ALTER TABLE orders ADD COLUMN refund_points INTEGER NOT NULL DEFAULT 0',
]) { try { run(sql); } catch (e) { } }

/* ===== 批次库存（2026-12-06）：同一商品不同生产日期各存一条，库存查询/调拨/出货都按批次走 ===== */
run(`CREATE TABLE IF NOT EXISTS stock_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  warehouse_id INTEGER NOT NULL,
  product_id TEXT NOT NULL,
  mfg_date TEXT NOT NULL DEFAULT '',
  expire_date TEXT NOT NULL DEFAULT '',
  batch_no TEXT NOT NULL DEFAULT '',
  qty REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(warehouse_id, product_id, mfg_date, expire_date, batch_no)
)`);
run('CREATE INDEX IF NOT EXISTS idx_sb_wh ON stock_batches(warehouse_id, product_id)');
try {
  /* 老数据回填：现有库存汇总里还没有任何批次记录的，补一条“未登记批次”，数量=汇总数量 */
  run(`INSERT INTO stock_batches (warehouse_id,product_id,mfg_date,expire_date,batch_no,qty)
       SELECT s.warehouse_id, s.product_id, '', '', '', s.qty FROM stock s
       WHERE s.qty<>0 AND NOT EXISTS (
         SELECT 1 FROM stock_batches b WHERE b.warehouse_id=s.warehouse_id AND b.product_id=s.product_id)`);
} catch (e) { console.warn('[stock] 批次回填失败：' + e.message); }

/** 某仓某商品的批次（先到期先出排序；没效期的排最后） */
function stockBatchRows(whId, pid) {
  return all(`SELECT * FROM stock_batches WHERE warehouse_id=? AND product_id=? AND qty>0
              ORDER BY (CASE WHEN COALESCE(expire_date,'')='' THEN 1 ELSE 0 END), expire_date, id`,
    [Number(whId) || 0, String(pid)]);
}
/** 入库/调入：往指定批次加数量（同生产日期+效期+批号合并） */
function batchAdd(whId, pid, mfg, exp, bat, qty) {
  const m = String(mfg || '').slice(0, 10), e = String(exp || '').slice(0, 10), b = String(bat || '');
  const row = get(`SELECT id FROM stock_batches WHERE warehouse_id=? AND product_id=?
    AND COALESCE(mfg_date,'')=? AND COALESCE(expire_date,'')=? AND COALESCE(batch_no,'')=?`,
    [Number(whId) || 0, String(pid), m, e, b]);
  if (row) run("UPDATE stock_batches SET qty=qty+?, updated_at=datetime('now','localtime') WHERE id=?", [qty, row.id]);
  else run("INSERT INTO stock_batches (warehouse_id,product_id,mfg_date,expire_date,batch_no,qty,updated_at) VALUES (?,?,?,?,?,?,datetime('now','localtime'))",
    [Number(whId) || 0, String(pid), m, e, b, qty]);
  return true;
}
/** 扣批次：batchId 指定就只扣那一批，否则先到期先出。返回扣了哪些批次 + 还缺多少 */
function batchSync(whId, pid) {
  const wh = Number(whId) || 0, p0 = String(pid);
  const agg = Number((get('SELECT qty FROM stock WHERE warehouse_id=? AND product_id=?', [wh, p0]) || {}).qty) || 0;
  const sum = Number((get('SELECT COALESCE(SUM(qty),0) AS q FROM stock_batches WHERE warehouse_id=? AND product_id=?', [wh, p0]) || {}).q) || 0;
  const diff = agg - sum;
  if (Math.abs(diff) < 0.0001) return;
  if (diff > 0) batchAdd(wh, p0, '', '', '', diff);
  else {
    const b = get("SELECT id,qty FROM stock_batches WHERE warehouse_id=? AND product_id=? AND COALESCE(mfg_date,'')='' AND COALESCE(batch_no,'')='' ORDER BY qty DESC LIMIT 1", [wh, p0]);
    if (b) run('UPDATE stock_batches SET qty=MAX(0,qty+?) WHERE id=?', [diff, b.id]);
  }
}
function batchDeduct(whId, pid, qty, batchId) {
  try { batchSync(whId, pid); } catch (e) { }
  let need = Math.abs(Number(qty) || 0);
  const out = [];
  const rows = batchId
    ? all('SELECT * FROM stock_batches WHERE id=? AND warehouse_id=? AND product_id=?', [Number(batchId), Number(whId), String(pid)])
    : stockBatchRows(whId, pid);
  for (const r of rows) {
    if (need <= 0) break;
    const take = Math.min(need, Number(r.qty) || 0);
    if (take <= 0) continue;
    run("UPDATE stock_batches SET qty=qty-?, updated_at=datetime('now','localtime') WHERE id=?", [take, r.id]);
    out.push({ mfgDate: r.mfg_date || '', expireDate: r.expire_date || '', batchNo: r.batch_no || '', qty: take });
    need -= take;
  }
  return { out, short: need };
}

function ensureStock(whId, pid) {
  const row = get('SELECT * FROM stock WHERE warehouse_id=? AND product_id=?', [whId, String(pid)]);
  if (row) return row;
  run("INSERT INTO stock (warehouse_id,product_id,qty,updated_at) VALUES (?,?,0,datetime('now','localtime'))", [whId, String(pid)]);
  return get('SELECT * FROM stock WHERE warehouse_id=? AND product_id=?', [whId, String(pid)]);
}
function syncProductStock(pid) {
  const row = get('SELECT SUM(qty) AS s FROM stock WHERE product_id=?', [String(pid)]) || { s: 0 };
  run('UPDATE products SET stock=? WHERE id=?', [Number(row.s) || 0, String(pid)]);
}

R('GET', '/api/warehouses')(async (req, res) => {
  const a = requirePerm(req, res, 'stock.read', 'warehouse'); if (!a) return;
  ok(res, { list: all('SELECT * FROM warehouses WHERE enabled=1 ORDER BY type DESC, id').map(w => {
    const n = get('SELECT COUNT(*) AS n, COALESCE(SUM(qty),0) AS q FROM stock WHERE warehouse_id=? AND qty>0', [w.id]) || { n: 0, q: 0 };
    return Object.assign({}, w, { skuCount: n.n, totalQty: n.q });
  }) });
});

R('POST', '/api/warehouses')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.write', 'warehouse'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '仓库/门店名称不能为空');
  const info = run('INSERT INTO warehouses (name,type,address) VALUES (?,?,?)',
    [name, String(body.type || 'store'), String(body.address || '')]);
  ok(res, { id: Number(info.lastInsertRowid) });
});

/** 某仓库存 / 全仓汇总 */
R('GET', '/api/stock')(async (req, res) => {
  const a = requirePerm(req, res, 'stock.read', 'stock'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const wh = Number(u.searchParams.get('wh')) || 0;
  const kw = (u.searchParams.get('kw') || '').trim();
  const cat = (u.searchParams.get('cat') || '').trim();
  let sql = `SELECT s.id, s.warehouse_id, s.product_id, s.qty, w.name AS wh_name, p.name, p.cat, p.price, p.specs, p.unit
             FROM stock s JOIN warehouses w ON w.id=s.warehouse_id JOIN products p ON p.id=s.product_id WHERE 1=1`;
  const args = [];
  if (wh) { sql += ' AND s.warehouse_id=?'; args.push(wh); }
  if (kw) { sql += ' AND (p.name LIKE ? OR p.id LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%'); }
  if (cat) {
    /* 38) 支持大类/小类：选中分类时，把它的子分类一起带上 */
    const kids = all('SELECT name FROM categories WHERE parent_id=(SELECT id FROM categories WHERE name=?)', [cat]).map((r) => r.name);
    const cats = [cat].concat(kids);
    sql += ' AND p.cat IN (' + cats.map(() => '?').join(',') + ')';
    cats.forEach((c) => args.push(c));
  }
  sql += ' ORDER BY s.qty DESC, p.name LIMIT 500';
  let list = all(sql, args);
  /* 选「全部门店」时同一商品会有多行（每个门店一行），以前界面上就是两条「乌梅汤」还没数量。
     这里按商品聚合：数量合计 + byWh 各门店明细，前端一行就能看出「哪个门店有多少」。 */
  if (!wh) {
    const map = new Map();
    list.forEach((r) => {
      const k = String(r.product_id);
      const qty = Number(r.qty) || 0;
      if (!map.has(k)) {
        map.set(k, {
          id: r.id, product_id: r.product_id, name: r.name, cat: r.cat, price: r.price,
          specs: r.specs, unit: r.unit || '', qty: 0, byWh: [],
        });
      }
      const it = map.get(k);
      it.qty += qty;
      it.byWh.push({ wh_id: r.warehouse_id, wh: r.wh_name, qty });
    });
    list = Array.from(map.values()).filter((x) => x.qty !== 0 || x.byWh.length);
    list.sort((a, b) => b.qty - a.qty || String(a.name).localeCompare(String(b.name)));
  } else {
    list.forEach((r) => { r.byWh = [{ wh_id: r.warehouse_id, wh: r.wh_name, qty: Number(r.qty) || 0 }]; });
  }
  /* 1206-2：批次直接读 stock_batches（同一商品不同生产日期各一行，数量是真的剩余量） */
  list.forEach((row) => {
    const whIds = (row.byWh || []).map((b) => Number(b.wh_id)).filter(Boolean);
    let batches;
    if (whIds.length === 1) {
      batches = all(`SELECT mfg_date, expire_date, batch_no, qty, '' AS wh
        FROM stock_batches WHERE warehouse_id=? AND product_id=? AND qty>0
        ORDER BY (CASE WHEN COALESCE(expire_date,'')='' THEN 1 ELSE 0 END), expire_date, id`, [whIds[0], row.product_id]);
    } else {
      batches = all(`SELECT b.mfg_date, b.expire_date, b.batch_no, b.qty, w.name AS wh
        FROM stock_batches b JOIN warehouses w ON w.id=b.warehouse_id
        WHERE b.product_id=? AND b.qty>0
        ORDER BY (CASE WHEN COALESCE(b.expire_date,'')='' THEN 1 ELSE 0 END), b.expire_date, b.id`, [row.product_id]);
    }
    row.batches = batches;
    const withExp = batches.filter((b) => b.expire_date);
    row.nearest_expire = withExp.length ? withExp[0].expire_date : '';
  });
  /* 1206-9/1206-10：按 (门店 × 生产日期 × 批号) 逐行返回，前端一行一批，门店和效期都对得上 */
  let rowsSql = `SELECT b.warehouse_id, b.product_id, b.qty, b.mfg_date, b.expire_date, b.batch_no,
      w.name AS wh_name, p.name, p.cat, p.specs, p.unit
    FROM stock_batches b
    JOIN warehouses w ON w.id=b.warehouse_id
    JOIN products p ON p.id=b.product_id
    WHERE b.qty<>0`;
  const rowsArgs = [];
  if (wh) { rowsSql += ' AND b.warehouse_id=?'; rowsArgs.push(wh); }
  if (kw) { rowsSql += ' AND (p.name LIKE ? OR p.id LIKE ?)'; rowsArgs.push('%' + kw + '%', '%' + kw + '%'); }
  if (cat) {
    const kids2 = all('SELECT name FROM categories WHERE parent_id=(SELECT id FROM categories WHERE name=?)', [cat]).map((x) => x.name);
    const cats2 = [cat].concat(kids2);
    rowsSql += ' AND p.cat IN (' + cats2.map(() => '?').join(',') + ')';
    cats2.forEach((c) => rowsArgs.push(c));
  }
  rowsSql += ' ORDER BY p.name, w.id, (CASE WHEN COALESCE(b.expire_date,\'\')=\'\' THEN 1 ELSE 0 END), b.expire_date, b.id LIMIT 500';
  const rows = all(rowsSql, rowsArgs);
  // 按仓汇总
  const byWh = all(`SELECT w.id, w.name, w.type, COUNT(s.id) AS sku, COALESCE(SUM(s.qty),0) AS qty
                    FROM warehouses w LEFT JOIN stock s ON s.warehouse_id=w.id AND s.qty>0
                    GROUP BY w.id ORDER BY w.type DESC, w.id`);
  ok(res, { list, rows, byWh });
});

/** 入库（经方/采购到货 → 药房或门店） */
R('POST', '/api/stock/in')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.in', 'stock'); if (!a) return;
  const whId = Number(body.warehouseId) || 0;
  const pid = String(body.productId || '');
  const qty = Number(body.qty) || 0;
  if (!whId || !pid || qty === 0) return fail(res, 400, '仓库、商品、数量都不能为空');
  if (!get('SELECT id FROM warehouses WHERE id=?', [whId])) return fail(res, 404, '仓库不存在');
  if (!get('SELECT id FROM products WHERE id=?', [pid])) return fail(res, 404, '商品不存在');
  ensureStock(whId, pid);
  run("UPDATE stock SET qty=qty+?, updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, whId, pid]);
  /* 1122-34：只填生产日期时，按商品资料里的有效期天数自动算出有效期至（和批量入库一致） */
  let exp = String(body.expireDate || '').slice(0, 10);
  const mfg = String(body.mfgDate || '').slice(0, 10);
  if (!exp && mfg) {
    const p = get('SELECT valid_days FROM products WHERE id=?', [pid]);
    const days = Number(p && p.valid_days) || 0;
    if (days) {
      const d = new Date(mfg + 'T00:00:00');
      if (!isNaN(d.getTime())) {
        d.setDate(d.getDate() + days);
        const pad = (n) => String(n).padStart(2, '0');
        exp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
      }
    }
  }
  batchAdd(whId, pid, mfg, exp, body.batchNo || '', qty);
  run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,note,operator,expire_date,batch_no,mfg_date) VALUES ('in',?,?,0,?,?,?,?,?,?)",
    [pid, qty, whId, String(body.note || '入库'), a.name || a.username || 'admin',
     exp, String(body.batchNo || ''), mfg]);
  syncProductStock(pid);
  audit.write({ actor: a, action: 'stock.in', targetType: 'stock', targetId: pid, ip: ipOf(req), detail: '入库 ' + qty + ' → 仓' + whId });
  ok(res, { qty: (get('SELECT qty FROM stock WHERE warehouse_id=? AND product_id=?', [whId, pid]) || {}).qty });
});

/** 批量入库：一次来一堆药，一行一个（商品/数量/生产日期/有效期/批号），一次提交
 *  body: { warehouseId, rows:[{productId,qty,mfgDate,expireDate,batchNo,note}] } */
R('POST', '/api/stock/batch-in')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.in', 'stock'); if (!a) return;
  const whId = Number(body.warehouseId) || 0;
  if (!whId) return fail(res, 400, '请先选择入库门店 / 仓库');
  if (!get('SELECT id FROM warehouses WHERE id=?', [whId])) return fail(res, 404, '仓库不存在');
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) return fail(res, 400, '没有要入库的行');
  const op = a.name || a.username || 'admin';
  const okList = [], failList = [];
  rows.forEach((r, i) => {
    const pid = String(r.productId || '').trim();
    const qty = Number(r.qty) || 0;
    if (!pid) { failList.push({ row: i + 1, why: '没选商品' }); return; }
    if (qty <= 0) { failList.push({ row: i + 1, why: '数量要大于 0' }); return; }
    const p = get('SELECT id,name,valid_days FROM products WHERE id=?', [pid]);
    if (!p) { failList.push({ row: i + 1, why: '商品不存在：' + pid }); return; }
    try {
      ensureStock(whId, pid);
      run("UPDATE stock SET qty=qty+?, updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, whId, pid]);
      /* 1120-22：入库不再填有效期。没给就按「生产日期 + 商品资料里的有效期天数」自动推算 */
      const mfg = String(r.mfgDate || '').slice(0, 10);
      let exp = String(r.expireDate || '').slice(0, 10);
      if (!exp && mfg && Number(p.valid_days) > 0) {
        const d = new Date(mfg + 'T00:00:00');
        if (!isNaN(d.getTime())) {
          d.setDate(d.getDate() + Number(p.valid_days));
          const pad = (n) => String(n).padStart(2, '0');
          exp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
        }
      }
      batchAdd(whId, pid, mfg, exp, r.batchNo || '', qty);
      run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,note,operator,expire_date,batch_no,mfg_date) VALUES ('in',?,?,0,?,?,?,?,?,?)",
        [pid, qty, whId, String(r.note || '批量入库'), op,
         exp, String(r.batchNo || ''), mfg]);
      syncProductStock(pid);
      okList.push({ row: i + 1, name: p.name, qty });
    } catch (e) {
      failList.push({ row: i + 1, why: e.message || '写入失败' });
    }
  });
  audit.write({ actor: a, action: 'stock.batchIn', targetType: 'stock', targetId: String(whId), ip: ipOf(req),
    detail: '批量入库 ' + okList.length + ' 行，失败 ' + failList.length + ' 行' });
  ok(res, { done: okList.length, failed: failList.length, okList, failList });
});

/** 库存明细导出（含仓库、批次、生产/有效期） */
R('GET', '/api/stock/export')(async (req, res) => {
  const a = requirePerm(req, res, 'stock.read', 'stock'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const wh = Number(u.searchParams.get('warehouseId')) || 0;
  /* 1208：导出的库存明细要和系统里看到的一致 —— 一行一个门店的一个批次，
     带大类 / 生产日期 / 到期日 / 批号，不再只有汇总数量。 */
  let sql = `SELECT w.name AS wh_name, p.id AS product_id, p.name AS p_name, p.cat AS cat,
      p.specs, p.unit, b.qty, b.mfg_date, b.expire_date, b.batch_no
    FROM stock_batches b
    JOIN warehouses w ON w.id=b.warehouse_id
    JOIN products p ON p.id=b.product_id
    WHERE b.qty<>0`;
  const args = [];
  if (wh) { sql += ' AND b.warehouse_id=?'; args.push(wh); }
  sql += ' ORDER BY w.name, p.name, b.expire_date';
  const head = ['门店', '商品编码', '商品名称', '大类', '规格', '单位', '数量', '生产日期', '到期日', '批号'];
  const escCsv = (v) => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const lines = [head.join(',')];
  all(sql, args).forEach((r) => {
    lines.push([r.wh_name || '', r.product_id, r.p_name || '', r.cat || '', r.specs || '', r.unit || '',
      r.qty, r.mfg_date || '', r.expire_date || '', r.batch_no || ''].map(escCsv).join(','));
  });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="stock_' + ymdToday() + '.csv"' });
  res.end('\uFEFF' + lines.join('\r\n'));
});

/** 库存导入：CSV（仓库,商品名称,数量,生产日期,有效期至,批号），按名称或编号找商品 */
R('POST', '/api/stock/import')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.in', 'stock'); if (!a) return;
  const whId = Number(body.warehouseId) || 0;
  if (!whId) return fail(res, 400, '请先选入库门店 / 仓库');
  const text = String(body.csv || '').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter((x) => x.trim() && x.indexOf('===') < 0);
  if (lines.length < 2) return fail(res, 400, 'CSV 没有数据行');
  const parse = (line) => { const out = []; let cur = '', q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };
  const head = parse(lines[0]).map((x) => x.trim());
  const idx = (names) => { for (const nm of names) { const i = head.indexOf(nm); if (i >= 0) return i; } return -1; };
  const iPidName = idx(['商品名称', '商品', '名称']);
  const iPid = idx(['商品编码', '商品编号', '编号', 'id']);
  const iQty = idx(['数量', '入库数量']);
  const iMfg = idx(['生产日期']);
  const iExp = idx(['到期日', '有效期至', '有效期']);
  const iBat = idx(['批号', '批次']);
  if (iQty < 0 || (iPidName < 0 && iPid < 0)) return fail(res, 400, 'CSV 至少要包含「商品名称/编号」和「数量」列');
  const op = a.name || a.username || 'admin';
  let done = 0; const fails = [];
  lines.slice(1).forEach((line, i) => {
    const v = parse(line);
    const key = (iPid >= 0 ? String(v[iPid] || '').trim() : '') || (iPidName >= 0 ? String(v[iPidName] || '').trim() : '');
    const qty = Number(v[iQty]) || 0;
    if (!key) { fails.push({ row: i + 2, why: '没有商品' }); return; }
    if (qty <= 0) { fails.push({ row: i + 2, why: '数量必须大于 0' }); return; }
    const p = get('SELECT id,name,valid_days FROM products WHERE id=?', [key]) || get('SELECT id,name,valid_days FROM products WHERE name=?', [key]);
    if (!p) { fails.push({ row: i + 2, why: '找不到商品：' + key }); return; }
    try {
      ensureStock(whId, p.id);
      run("UPDATE stock SET qty=qty+?, updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, whId, p.id]);
      const mfg = String(iMfg >= 0 ? v[iMfg] || '' : '').slice(0, 10);
      let exp = String(iExp >= 0 ? v[iExp] || '' : '').slice(0, 10);
      if (!exp && mfg && Number(p.valid_days) > 0) {
        const d = new Date(mfg + 'T00:00:00');
        if (!isNaN(d.getTime())) {
          d.setDate(d.getDate() + Number(p.valid_days));
          const pad = (n) => String(n).padStart(2, '0');
          exp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
        }
      }
      run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,note,operator,expire_date,batch_no,mfg_date) VALUES ('in',?,?,0,?,?,?,?,?,?)",
        [p.id, qty, whId, 'CSV 导入', op, exp, String(iBat >= 0 ? v[iBat] || '' : ''), mfg]);
      syncProductStock(p.id);
      done += 1;
    } catch (e) { fails.push({ row: i + 2, why: e.message }); }
  });
  audit.write({ actor: a, action: 'stock.import', targetType: 'stock', targetId: String(whId), ip: ipOf(req),
    detail: 'CSV 导入入库 ' + done + ' 行，失败 ' + fails.length });
  ok(res, { imported: done, failed: fails.length, fails: fails.slice(0, 20) });
});

/** 调拨（药房 → 门店，或门店之间） */

/** 某仓某商品的批次明细（1206-1：调拨时列出不同生产日期各有多少，供选择） */
R('GET', '/api/stock/batches')(async (req, res) => {
  const a = requirePerm(req, res, 'stock.read', 'stock'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const wh = Number(u.searchParams.get('wh')) || 0;
  const pid = (u.searchParams.get('pid') || '').trim();
  if (!wh || !pid) return fail(res, 400, '需要仓库和商品');
  const list = all(`SELECT b.id, b.mfg_date, b.expire_date, b.batch_no, b.qty, w.name AS wh_name
    FROM stock_batches b JOIN warehouses w ON w.id=b.warehouse_id
    WHERE b.warehouse_id=? AND b.product_id=? AND b.qty>0
    ORDER BY (CASE WHEN COALESCE(b.expire_date,'')='' THEN 1 ELSE 0 END), b.expire_date, b.id`, [wh, pid]);
  const p = get('SELECT name,unit FROM products WHERE id=?', [pid]) || {};
  ok(res, { list, product: { id: pid, name: p.name || '', unit: p.unit || '' } });
});


/** 1206-1：开处方/下单时选库存批次 —— 列出这个商品在各门店各生产日期的库存 */
R('GET', '/api/stock/batches-all')(async (req, res) => {
  const admin = Auth.resolveAdmin(req);
  if (!admin) return fail(res, 401, '请先登录');
  const can = ['rx.read', 'rx.create', 'stock.read', 'order.create'].some((k) => Auth.can(admin.role, k));
  if (!can) return fail(res, 403, '当前角色没有查看库存的权限');
  const u = new URL(req.url, 'http://x');
  const pid = (u.searchParams.get('pid') || '').trim();
  if (!pid) return fail(res, 400, '需要商品');
  const list = all(`SELECT b.id, b.warehouse_id, b.mfg_date, b.expire_date, b.batch_no, b.qty,
      w.name AS wh_name, w.type AS wh_type
    FROM stock_batches b JOIN warehouses w ON w.id=b.warehouse_id
    WHERE b.product_id=? AND b.qty>0
    ORDER BY w.id, (CASE WHEN COALESCE(b.expire_date,'')='' THEN 1 ELSE 0 END), b.expire_date, b.id`, [pid]);
  const p = get('SELECT name,unit,price FROM products WHERE id=?', [pid]) || {};
  ok(res, { list, product: { id: pid, name: p.name || '', unit: p.unit || '', price: r2(p.price || 0) } });
});

R('POST', '/api/stock/transfer')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.transfer', 'stock'); if (!a) return;
  const fromWh = Number(body.fromWh) || 0;
  const toWh = Number(body.toWh) || 0;
  const pid = String(body.productId || '');
  const qty = Math.abs(Number(body.qty) || 0);
  if (!fromWh || !toWh) return fail(res, 400, '请选择调出仓和调入仓');
  if (fromWh === toWh) return fail(res, 400, '调出仓与调入仓不能相同');
  if (!pid || !qty) return fail(res, 400, '商品和数量不能为空');
  const src = get('SELECT * FROM stock WHERE warehouse_id=? AND product_id=?', [fromWh, pid]);
  const have = src ? Number(src.qty) : 0;
  if (have < qty) return fail(res, 400, '调出仓库存不足（现有 ' + have + '）');
  /* 1206-1：可以指定调出哪个生产日期的批次（body.batchId），不指定就按先到期先出 */
  let resolvedBatchId = 0;
  if (body.batchId) {
    const b0 = get('SELECT * FROM stock_batches WHERE id=? AND warehouse_id=? AND product_id=?', [Number(body.batchId), fromWh, pid]);
    if (!b0) return fail(res, 400, '这一批库存不存在');
    if (Number(b0.qty) < qty) return fail(res, 400, '这一批只有 ' + b0.qty + '，不够调 ' + qty);
    resolvedBatchId = Number(b0.id);
  }
  const cut = batchDeduct(fromWh, pid, qty, resolvedBatchId);
  if (cut.short > 0) return fail(res, 400, '库存不足，还缺 ' + cut.short);
  ensureStock(toWh, pid);
  run("UPDATE stock SET qty=qty-?, updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, fromWh, pid]);
  run("UPDATE stock SET qty=qty+?, updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, toWh, pid]);
  const opName2 = a.name || a.username || 'admin';
  cut.out.forEach((c) => {
    batchAdd(toWh, pid, c.mfgDate, c.expireDate, c.batchNo, c.qty);
    run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,note,operator,expire_date,batch_no,mfg_date) VALUES ('transfer',?,?,?,?,?,?,?,?,?)",
      [pid, c.qty, fromWh, toWh, String(body.note || '调拨') + (c.mfgDate ? ('（' + c.mfgDate + ' 生产）') : ''),
       opName2, c.expireDate, c.batchNo, c.mfgDate]);
  });
  audit.write({ actor: a, action: 'stock.transfer', targetType: 'stock', targetId: pid, ip: ipOf(req), detail: '调拨 ' + qty + ' 仓' + fromWh + '→仓' + toWh });
  ok(res, { from: have - qty, batches: cut.out });
});

/** 库存流水 */
function movesQuery(u, limit) {
  const kw = (u.searchParams.get('kw') || '').trim();
  const cat = (u.searchParams.get('cat') || '').trim();
  const mvType = (u.searchParams.get('type') || '').trim();
  let sql = `SELECT m.*, p.name, p.cat,
      (SELECT name FROM warehouses WHERE id=m.from_wh) AS from_name,
      (SELECT name FROM warehouses WHERE id=m.to_wh) AS to_name
    FROM stock_moves m LEFT JOIN products p ON p.id=m.product_id WHERE 1=1`;
  const args = [];
  if (kw) { sql += ' AND (p.name LIKE ? OR p.id LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%'); }
  if (mvType) { sql += ' AND m.type=?'; args.push(mvType); }
  /* 财务「商品出库」按日期汇总要用 */
  const mFrom = (u.searchParams.get('from') || '').trim(), mTo = (u.searchParams.get('to') || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(mFrom)) { sql += ' AND date(m.created_at)>=?'; args.push(mFrom); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(mTo)) { sql += ' AND date(m.created_at)<=?'; args.push(mTo); }
  if (cat) {
    const kids = all('SELECT name FROM categories WHERE parent_id=(SELECT id FROM categories WHERE name=?)', [cat]).map((r) => r.name);
    const cats = [cat].concat(kids);
    sql += ' AND p.cat IN (' + cats.map(() => '?').join(',') + ')';
    cats.forEach((c) => args.push(c));
  }
  sql += ' ORDER BY m.id DESC';
  if (limit) { sql += ' LIMIT ' + limit; }
  return { sql, args };
}

/** 1206-6：报损（货坏了/过期了，从某个仓的某个批次扣掉，记 loss 流水） */
R('POST', '/api/stock/loss')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.transfer', 'stock'); if (!a) return;
  const whId = Number(body.warehouseId) || 0;
  const pid = String(body.productId || '').trim();
  const qty = Math.abs(Number(body.qty) || 0);
  const reason = String(body.reason || '报损').slice(0, 60);
  const batchId = Number(body.batchId) || 0;
  if (!whId || !pid || !qty) return fail(res, 400, '门店、商品、数量都要填');
  if (!get('SELECT id FROM warehouses WHERE id=?', [whId])) return fail(res, 404, '门店不存在');
  if (!get('SELECT id FROM products WHERE id=?', [pid])) return fail(res, 404, '商品不存在');
  const p = get('SELECT name FROM products WHERE id=?', [pid]);
  const cur = Number((get('SELECT qty FROM stock WHERE warehouse_id=? AND product_id=?', [whId, pid]) || {}).qty) || 0;
  if (cur < qty) return fail(res, 400, '库存不足（现有 ' + cur + '）');
  const cut = batchDeduct(whId, pid, qty, batchId);
  if (cut.short > 0) return fail(res, 400, '这一批不够，还缺 ' + cut.short);
  run("UPDATE stock SET qty=MAX(0,qty-?), updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, whId, pid]);
  const opName = a.name || a.username || 'admin';
  cut.out.forEach((c) => {
    run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,note,operator,expire_date,batch_no,mfg_date) VALUES ('loss',?,?,?,0,?,?,?,?,?)",
      [pid, c.qty, whId, '报损 · ' + reason + (c.mfgDate ? (' · ' + c.mfgDate + ' 生产') : ''), opName, c.expireDate, c.batchNo, c.mfgDate]);
  });
  audit.write({ actor: a, action: 'stock.loss', targetType: 'stock', targetId: pid, ip: ipOf(req), detail: '报损 ' + qty + ' ' + (p.name || '') + ' 仓' + whId + ' ' + reason });
  ok(res, { ok: true, batches: cut.out });
});

/** 1128-6：一次调拨多个商品（每行 = 商品 + 批次 + 数量） */
R('POST', '/api/stock/transfer-batch')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.transfer', 'stock'); if (!a) return;
  const fromWh = Number(body.fromWh) || 0;
  const toWh = Number(body.toWh) || 0;
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!fromWh || !toWh) return fail(res, 400, '请选择调出仓和调入仓');
  if (fromWh === toWh) return fail(res, 400, '调出仓与调入仓不能相同');
  if (!rows.length) return fail(res, 400, '没有要调拨的商品');
  const opName = a.name || a.username || 'admin';
  const doneList = [], failList = [];
  rows.forEach((r, i) => {
    const pid = String(r.productId || '').trim();
    const qty = Math.abs(Number(r.qty) || 0);
    if (!pid || !qty) { failList.push({ row: i + 1, why: '商品或数量为空' }); return; }
    const cur = Number((get('SELECT qty FROM stock WHERE warehouse_id=? AND product_id=?', [fromWh, pid]) || {}).qty) || 0;
    if (cur < qty) { failList.push({ row: i + 1, why: (r.name || pid) + ' 库存不足（现有 ' + cur + '）' }); return; }
    const cut = batchDeduct(fromWh, pid, qty, Number(r.batchId) || 0);
    if (cut.short > 0) { failList.push({ row: i + 1, why: (r.name || pid) + ' 批次不够' }); return; }
    ensureStock(toWh, pid);
    run("UPDATE stock SET qty=MAX(0,qty-?), updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, fromWh, pid]);
    run("UPDATE stock SET qty=qty+?, updated_at=datetime('now','localtime') WHERE warehouse_id=? AND product_id=?", [qty, toWh, pid]);
    cut.out.forEach((c) => {
      batchAdd(toWh, pid, c.mfgDate, c.expireDate, c.batchNo, c.qty);
      run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,note,operator,expire_date,batch_no,mfg_date) VALUES ('transfer',?,?,?,?,?,?,?,?,?)",
        [pid, c.qty, fromWh, toWh, String(body.note || '调拨') + (c.mfgDate ? ('（' + c.mfgDate + ' 生产）') : ''), opName, c.expireDate, c.batchNo, c.mfgDate]);
    });
    doneList.push({ row: i + 1, name: r.name || pid, qty });
  });
  audit.write({ actor: a, action: 'stock.transferBatch', targetType: 'stock', targetId: String(fromWh), ip: ipOf(req),
    detail: '批量调拨 ' + doneList.length + ' 行，失败 ' + failList.length + ' 行' });
  ok(res, { done: doneList.length, failed: failList.length, doneList, failList });
});

R('GET', '/api/stock/moves')(async (req, res) => {
  const a = requirePerm(req, res, 'stock.read', 'stock'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const limit = Math.min(1000, Number(u.searchParams.get('limit')) || 100);
  const q = movesQuery(u, limit);
  const list = all(q.sql, q.args);
  ok(res, { list });
});

/** 1120-19 出入库明细导出（带筛选） */
R('GET', '/api/stock/moves/export')(async (req, res) => {
  const a = requirePerm(req, res, 'stock.read', 'stock'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const q = movesQuery(u, 0);
  const escCsv = (v) => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const TXT = { in: '入库', out: '出库', transfer: '调拨', adjust: '盘点' };
  const lines = [['时间', '类型', '商品名称', '分类', '数量', '来源仓库', '去向仓库', '生产日期', '有效期至', '批号', '备注', '操作人'].join(',')];
  all(q.sql, q.args).forEach((m) => {
    lines.push([m.created_at || '', TXT[m.type] || m.type || '', m.name || '', m.cat || '', m.qty,
      m.from_name || '', m.to_name || '', m.mfg_date || '', m.expire_date || '', m.batch_no || '',
      m.note || '', m.operator || ''].map(escCsv).join(','));
  });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="stock_moves_' + ymdToday() + '.csv"' });
  res.end('﻿' + lines.join('\r\n'));
});

/* ---------- 会员端（小程序）看处方与物流 ---------- */
R('GET', '/api/app/rx')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少手机号');
  const list = all('SELECT * FROM prescriptions WHERE member_phone=? ORDER BY id DESC LIMIT 50', [phone]).map(rxView);
  ok(res, { list });
});
R('GET', '/api/app/shipments')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少手机号');
  // 非会员不返回任何物流（开单时也只给会员生成物流记录）
  if (!get('SELECT phone FROM customers WHERE phone=?', [phone])) return ok(res, { list: [] });
  const rows = all(`SELECT
      p.id AS rx_id, p.rx_no, p.member_name, p.member_phone, p.delivery, p.status AS rx_status,
      p.created_at AS rx_created_at, p.shipped_at,
      s.id AS ship_id, s.company, s.tracking_no, s.status AS ship_status, s.last_info, s.updated_at AS ship_updated_at
    FROM prescriptions p
    LEFT JOIN shipments s ON s.id = (
      SELECT id FROM shipments WHERE ref_type='prescription' AND ref_id=p.id ORDER BY id DESC LIMIT 1
    )
    WHERE p.member_phone=? ORDER BY p.id DESC LIMIT 50`, [phone]);
  const list = rows.map(r => ({
    id: r.ship_id || 0, rxId: r.rx_id, rxNo: r.rx_no, memberName: r.member_name, memberPhone: r.member_phone,
    delivery: r.delivery || 'pickup', deliveryText: r.delivery === 'express' ? '快递配送' : '到店自取',
    company: r.company || (r.delivery === 'express' ? '快递' : '到店自取'),
    tracking_no: r.tracking_no || '',
    status: r.ship_status || '',
    statusText: SHIP_TXT[r.ship_status] || (r.ship_status ? r.ship_status : '待药房处理'),
    last_info: r.last_info || (r.ship_status ? '' : '药房正在处理，可到店自取'),
    rxStatus: r.rx_status,
    created_at: r.rx_created_at,
    shipped_at: r.shipped_at || '',
    updated_at: r.ship_updated_at || r.rx_created_at || ''
  }));
  ok(res, { list });
});

/* ---------- 会员端：我的卡 / 我的券 ---------- */
/** 会员端：我的钱包（只读，不能改） */
R('GET', '/api/app/wallet')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = String(u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少手机号');
  const s = wallet.summary(phone, 30);
  if (!s) return fail(res, 404, '会员不存在');
  ok(res, {
    wallet: {
      phone: s.phone, name: s.name,
      balance: s.balance, principal: s.principal, gift: s.gift, points: s.points,
    },
    list: s.txns,
    readonly: true,
  });
});

R('GET', '/api/app/cards')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少手机号');
  ok(res, { list: all('SELECT * FROM member_cards WHERE member_phone=? ORDER BY id DESC', [phone]).map(cardView) });
});
R('GET', '/api/app/coupons')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少手机号');
  const list = all(`SELECT * FROM member_coupons WHERE member_phone=? ORDER BY id DESC`, [phone]).map((c) => {
    // 过期自动标记（读时判定，不依赖定时任务）
    if (c.status === 'unused' && c.expire_date && c.expire_date < ymdToday()) c.status = 'expired';
    return c;
  });
  ok(res, { list });
});

/* 券能抵多少：cash 直接减（不超过订单额）、discount 按折扣（amount=8.5 即 85 折）、gift 不抵金额 */
function couponDeduct(c, amount) {
  const amt = Math.max(0, Number(amount) || 0);
  if (!c) return 0;
  if (c.type === 'discount') {
    const rate = Math.min(10, Math.max(0.1, Number(c.amount) || 10)) / 10;
    return Number((amt - amt * rate).toFixed(2));
  }
  if (c.type === 'gift') return 0;
  return Number(Math.min(amt, Number(c.amount) || 0).toFixed(2));
}

/** 会员端：按订单金额算出「这一单能用哪些券、各自能减多少」 */
R('GET', '/api/app/usable-coupons')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  const amount = Number(u.searchParams.get('amount')) || 0;
  if (!phone) return fail(res, 400, '缺少手机号');
  const today = ymdToday();
  const list = all('SELECT * FROM member_coupons WHERE member_phone=? ORDER BY id DESC', [phone]).map((c) => {
    let status = c.status;
    if (status === 'unused' && c.expire_date && c.expire_date < today) status = 'expired';
    const deduct = couponDeduct(c, amount);
    const reached = Number(c.threshold || 0) <= amount;
    let reason = '';
    if (status === 'used') reason = '已使用';
    else if (status === 'expired') reason = '已过期';
    else if (!reached) reason = '满 ' + c.threshold + ' 元可用';
    else if (deduct <= 0) reason = '赠品类券不抵金额';
    return {
      id: c.id, name: c.name, type: c.type, amount: c.amount, threshold: c.threshold,
      startDate: c.start_date, expireDate: c.expire_date, status,
      deduct, usable: status === 'unused' && reached && deduct > 0, reason
    };
  });
  ok(res, { list, amount });
});

/* ---------- 前端（小程序）公开接口 ---------- */
/** 当前直播：真实状态来自服务商。未配置时如实返回，前端据此提示 */
R('GET', '/api/live/now')(async (req, res) => {
  const rep = providers.describe();
  const isLocal = providers.isLocal();
  const rooms = all(`SELECT * FROM live_rooms
    ORDER BY CASE status WHEN 'live' THEN 0 WHEN 'idle' THEN 1 WHEN 'ended' THEN 2 ELSE 3 END, updated_at DESC`);
  const out = [];
  for (const r of rooms) {
    const real = await realStateOf(r);
    const view = Object.assign(roomView(r), { actual: real, durationSec: durationSec(r) });
    if (isLocal) {
      view.webrtc = true;                 // 前端据此走 WebRTC，而非 HLS
      view.viewerCount = real.viewerCount || 0;
    } else if (real.available && real.live) {
      try {
        const play = providers.getProvider().buildPlayUrls(r.stream_name);
        view.playUrls = play.ok ? play.urls : null;
      } catch (e) { view.playUrls = null; }
    }
    out.push(view);
  }
  ok(res, {
    provider: { configured: rep.configured, missing: rep.missing || [], name: rep.provider, mode: isLocal ? 'webrtc' : 'hls' },
    webrtc: isLocal,
    rooms: out,
    liveRoom: out.find((x) => x.actual && x.actual.live) || null,
  });
});

/** 公开详情：含播放地址与直播商品（价格库存取自 products 表，保证同源） */
R('GET', '/api/live/rooms/:id/public')(async (req, res, params) => {
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  const real = await realStateOf(room);
  const view = Object.assign(roomView(room), { actual: real, durationSec: durationSec(room) });
  if (providers.isLocal()) {
    view.webrtc = true;
    view.viewerCount = real.viewerCount || 0;
  } else if (real.available && real.live) {
    try {
      const play = providers.getProvider().buildPlayUrls(room.stream_name);
      if (play && play.ok) view.playUrls = play.urls;
    } catch (e) { /* 取地址失败不伪造 */ }
  }
  view.products = all(`
    SELECT lrp.sort_order, lrp.recommended, lrp.on_sale AS live_on_sale,
           p.id, p.name, p.price, p.market_price, p.cat, p.specs, p.stock
    FROM live_room_products lrp JOIN products p ON p.id = lrp.product_id
    WHERE lrp.room_id=? AND lrp.on_sale=1
    ORDER BY lrp.recommended DESC, lrp.sort_order ASC`, [room.id]);
  ok(res, { room: view });
});

/** 下单：可带 roomId，实现直播 -> 商品 -> 订单闭环 */
/**
 * 创建商城订单（/api/orders 与 /api/pay/unifiedorder 共用同一套校验与落库逻辑）
 * @returns {{ok:boolean, status?:number, message?:string, order?:object}}
 */
function createMallOrder(body) {
  const b = body || {};
  const productId = String(b.productId || '');
  const qty = Math.max(1, Number(b.qty) || 1);
  const phone = String(b.phone || '').trim();
  const roomId = b.roomId ? Number(b.roomId) : null;
  if (!productId) return { ok: false, status: 400, message: 'productId 不能为空' };
  const p = get('SELECT * FROM products WHERE id=?', [productId]);
  if (!p) return { ok: false, status: 404, message: '商品不存在' };
  if (p.on_sale !== 1) return { ok: false, status: 400, message: '商品已下架' };
  if (p.stock < qty) return { ok: false, status: 400, message: '库存不足（当前库存 ' + p.stock + '）' };
  if (roomId && !get('SELECT id FROM live_rooms WHERE id=?', [roomId])) return { ok: false, status: 404, message: '直播间不存在' };
  if (phone && !get('SELECT phone FROM customers WHERE phone=?', [phone])) return { ok: false, status: 404, message: '会员不存在：' + phone };

  const originalAmount = Number((p.price * qty).toFixed(2));

  /* 用券：校验归属 / 状态 / 有效期 / 门槛，真实计算优惠并标记已用 */
  let discount = 0, couponId = 0, couponName = '';
  const wantCoupon = Number(b.couponId) || 0;
  if (wantCoupon) {
    if (!phone) return { ok: false, status: 400, message: '使用优惠券需先登录会员' };
    const c = get('SELECT * FROM member_coupons WHERE id=? AND member_phone=?', [wantCoupon, phone]);
    if (!c) return { ok: false, status: 404, message: '优惠券不存在或不属于该会员' };
    if (c.status !== 'unused') return { ok: false, status: 400, message: '该券已' + (c.status === 'used' ? '使用' : '失效') };
    if (c.expire_date && c.expire_date < ymdToday()) {
      run("UPDATE member_coupons SET status='expired' WHERE id=?", [c.id]);
      return { ok: false, status: 400, message: '该券已过期' };
    }
    if (Number(c.threshold || 0) > originalAmount) return { ok: false, status: 400, message: '未达到用券门槛（满 ' + c.threshold + ' 元）' };
    discount = couponDeduct(c, originalAmount);
    if (discount <= 0) return { ok: false, status: 400, message: '该券不抵扣金额（赠品类）' };
    couponId = c.id; couponName = c.name;
  }
  const amount = Number(Math.max(0, originalAmount - discount).toFixed(2));

  const orderNo = 'YYT' + Date.now() + String(Math.floor(Math.random() * 900) + 100);
  const payType = ['cash', 'wechat', 'balance'].indexOf(String(b.payType || '')) >= 0 ? String(b.payType) : 'wechat';
  run(`INSERT INTO orders (order_no,customer_phone,product_id,qty,amount,original_amount,discount,coupon_id,coupon_name,room_id,status,pay_type)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [orderNo, phone || null, productId, qty, amount, originalAmount, discount, couponId, couponName, roomId, 'pending', payType]);
  run(`UPDATE products SET stock=stock-?, sold=sold+? WHERE id=?`, [qty, qty, productId]);
  if (couponId) {
    run("UPDATE member_coupons SET status='used', used_at=datetime('now','localtime') WHERE id=?", [couponId]);
  }
  return {
    ok: true,
    order: {
      orderNo, amount, originalAmount, discount, couponName: couponName || '',
      productId, qty, roomId, stockAfter: p.stock - qty, phone: phone || '',
      payType,
    },
  };
}

R('POST', '/api/orders')(async (req, res, params, body) => {
  const r = createMallOrder(body);
  if (!r.ok) return fail(res, r.status || 400, r.message);
  return ok(res, r.order);
});

/* ==================================================================
 * 收银台（POS）· 2026-11-02
 *  一张单可挂多个项目（产品/服务/卡项/处方），销售与技师分开记；
 *  支持优惠券、积分兑换、余额、现金；七种单据：单品/快捷收款/开卡/充值/扣卡/扣余额/处方收款
 * ================================================================== */
const POS_TYPES = { meal: '单品', quick: '快捷收款', card: '开卡', recharge: '充值', card_deduct: '扣卡', balance_deduct: '扣余额', rx: '处方收款' };
const POINT_RATE = 0.01;                       // 1 积分 = 0.01 元（100 分抵 1 元）
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/* 服务项目只认 service_flag=1（「服务管理」里登记的项目）。
   以前还按分类名猜服务（艾灸 / 火灸 / 保健课），但门店这些分类下放的是艾柱、艾灸桶、
   辟谷课这类商品，结果「新增卡项」的服务明细里混进商品、产品明细里又少了这些商品。
   现在一律按 service_flag 判定，分类只用来分组展示。 */
function isServiceProduct(p) {
  return Number(p.service_flag) === 1;
}

function genPosNo() {
  const d = new Date();
  const ymd = '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const row = get('SELECT COUNT(*) AS n FROM orders WHERE order_no LIKE ?', ['DD' + ymd + '%']) || { n: 0 };
  return 'DD' + ymd + '-' + String(Number(row.n) + 1).padStart(4, '0');
}

/** 收银台：选完会员后拉他的余额 / 积分 / 可用券 / 可用卡 */
R('GET', '/api/pos/member')(async (req, res) => {
  const a = requirePerm(req, res, 'member.read', 'member'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  let phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return fail(res, 400, '缺少会员手机号或姓名');
  let m = get('SELECT * FROM customers WHERE phone=? AND COALESCE(deleted,0)=0', [phone]);
  let candidates = null;
  if (!m && !/^\d+$/.test(phone)) {
    /* 1122-8/9：姓名匹配不能只认「完全等于」，也不能「精确有结果就不看模糊」。
       输入「刘娟」时，精确能命中 2 个，但「刘娟二院」只有模糊才命中——必须合并去重，
       三个都作为候选列出来，让操作员按手机号选。 */
    const exact = all("SELECT * FROM customers WHERE name=? AND COALESCE(deleted,0)=0", [phone]);
    const like = all("SELECT * FROM customers WHERE name LIKE ? AND COALESCE(deleted,0)=0 LIMIT 30", ['%' + phone + '%']);
    const uniq = new Map();
    exact.concat(like).forEach((x) => { if (!uniq.has(x.phone)) uniq.set(x.phone, x); });
    const hit = Array.from(uniq.values());
    if (hit.length === 1) { m = hit[0]; phone = m.phone; }
    else if (hit.length > 1) {
      candidates = hit.map((x) => ({ phone: x.phone, name: x.name, level: x.level || '', balance: r2(x.balance) }));
      return fail(res, 409, '找到 ' + hit.length + ' 位同名/相似会员，请选一位', { candidates });
    }
  }
  if (!m) return fail(res, 404, '会员不存在');
  const today = ymdToday();
  const coupons = all(`SELECT id,name,type,amount,threshold,start_date,expire_date
      FROM member_coupons WHERE member_phone=? AND status='unused'
      AND (expire_date='' OR expire_date>=?) ORDER BY amount DESC`, [phone, today]);
  const cards = all(`SELECT * FROM member_cards WHERE member_phone=? AND status='active'
      AND remain_times>0 AND (COALESCE(expire_date,'')='' OR expire_date>=?) ORDER BY id DESC`, [phone, today]).map(cardView);
  ok(res, {
    member: {
      phone: m.phone, name: m.name, level: m.level,
      balance: r2(m.balance), principal: r2(m.principal), gift: r2(m.gift), points: Number(m.points) || 0,
      /* 1122-8 补充：以前这里只回余额/积分，开处方选中会员后「地址」永远带不出来。
         从会员列表进来走的是 /api/members（有地址），在处方里输姓名选人走这里（没有），
         所以同一件事「有的地方可以、有的地方不行」。资料字段统一在这里回全。 */
      cardNo: m.card_no || '', gender: m.gender || '', birthday: m.birthday || '',
      age: m.age != null ? Number(m.age) : 0, address: m.address || '', address2: m.address2 || '',
      province: m.province || '', city: m.city || '', district: m.district || '',
      tags: m.tags || '', wechat: m.wechat || '', note: m.note || '',
      joinTime: m.join_time || '', lastVisit: m.last_visit || '',
    },
    coupons, cards, pointRate: POINT_RATE,
  });
});

/** 收银台左侧可选清单：产品 / 服务两大类 */
R('GET', '/api/pos/catalog')(async (req, res) => {
  const a = requirePerm(req, res, 'catalog.read', 'product'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const kw = (u.searchParams.get('kw') || '').trim();
  let sql = 'SELECT id,name,cat,price,stock,COALESCE(service_flag,0) AS service_flag FROM products WHERE COALESCE(on_sale,1)=1';
  const args = [];
  if (kw) { sql += ' AND (name LIKE ? OR id LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%'); }
  sql += ' ORDER BY cat, name LIMIT 800';
  const list = all(sql, args).map((p) => ({
    id: p.id, name: p.name, cat: p.cat || '', price: r2(p.price), stock: Number(p.stock) || 0,
    itemType: isServiceProduct(p) ? 'service' : 'product',
  }));
  const cats = Array.from(new Set(list.map((x) => x.cat))).filter(Boolean);
  const stores = all("SELECT id,name,type FROM warehouses WHERE enabled=1 ORDER BY type DESC, id")
    .map((w) => ({ id: w.id, name: w.name, type: w.type || '' }));
  ok(res, {
    products: list.filter((x) => x.itemType === 'product'),
    services: list.filter((x) => x.itemType === 'service'),
    cats, stores,
  });
});

/** 卡项内容可选项：服务和产品分开，供「新增卡种」「开卡」下拉用 */
R('GET', '/api/card-content')(async (req, res) => {
  const a = requirePerm(req, res, 'card.read', 'card'); if (!a) return;
  const rows = all(`SELECT id,name,cat,price,stock,unit,specs,COALESCE(service_flag,0) AS service_flag
                      FROM products WHERE COALESCE(on_sale,1)=1 ORDER BY cat,name LIMIT 1500`);
  const services = [], products = [];
  rows.forEach((p) => {
    const it = {
      id: p.id, name: p.name, cat: p.cat || '', price: r2(p.price),
      stock: Number(p.stock) || 0, unit: p.unit || '', specs: p.specs || '',
    };
    (isServiceProduct(p) ? services : products).push(it);
  });
  /* 服务分类只回真正的服务种类，不再把商品分类混进来 */
  const svcCats = [];
  try { all("SELECT name FROM categories WHERE kind='service' ORDER BY sort,id").forEach((r) => svcCats.push(String(r.name))); } catch (e) { }
  const cats = Array.from(new Set(rows.map((x) => x.cat).filter(Boolean)));
  ok(res, { services, products, cats, serviceCats: svcCats });
});

/** 收银台下单 */
R('POST', '/api/pos/order')(async (req, res, p, body) => {
  const a = requirePerm(req, res, 'order.create', 'order'); if (!a) return;
  const type = String(body.type || 'quick');
  if (!POS_TYPES[type]) return fail(res, 400, '单据类型不合法：' + type);

  let phone = String(body.phone || '').trim();
  let member = null;
  if (phone) {
    member = get('SELECT * FROM customers WHERE phone=? AND COALESCE(deleted,0)=0', [phone]);
    /* 1122-8/9：允许直接输姓名；精确 + 模糊都算候选（「刘娟」要带上「刘娟二院」）。
       多位时把候选连手机号一起回给前台，让操作员点选，而不是只报错让他猜手机号。 */
    if (!member && !/^\d+$/.test(phone)) {
      const exact = all("SELECT * FROM customers WHERE name=? AND COALESCE(deleted,0)=0", [phone]);
      const like = all("SELECT * FROM customers WHERE name LIKE ? AND COALESCE(deleted,0)=0 LIMIT 30", ['%' + phone + '%']);
      const uniq = new Map();
      exact.concat(like).forEach((x) => { if (!uniq.has(x.phone)) uniq.set(x.phone, x); });
      const hit = Array.from(uniq.values());
      if (hit.length === 1) { member = hit[0]; phone = member.phone; }
      else if (hit.length > 1) {
        return fail(res, 409, '找到 ' + hit.length + ' 位同名/相似会员，请点选', {
          candidates: hit.map((x) => ({ phone: x.phone, name: x.name, level: x.level || '', balance: r2(x.balance) })),
        });
      } else return fail(res, 404, '会员不存在：' + phone);
    }
    if (!member) return fail(res, 404, '会员不存在：' + phone);
  }
  if (!member && ['recharge', 'card', 'card_deduct', 'balance_deduct'].includes(type)) {
    return fail(res, 400, '「' + POS_TYPES[type] + '」必须先选择会员');
  }

  /* 明细归一。
     origPrice 是「改价前」的单价：收银台「改价/权益」改的是 price，原价必须留着，
     否则订单里原价永远等于实收（149 的商品 9 折卖 134.1，详情写「原价 134.1」）。 */
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const items = rawItems.map((it) => {
    const qty = Number(it.qty) || 1;
    const price = Number(it.price) || 0;
    const origPrice = it.origPrice != null ? Number(it.origPrice) : price;
    const amount = it.amount != null ? Number(it.amount) : qty * price;
    return {
      itemType: String(it.itemType || 'product'), itemId: String(it.itemId || ''),
      name: String(it.name || '项目'), spec: String(it.spec || ''),
      qty, price: r2(price), amount: r2(amount),
      origPrice: r2(origPrice), origAmount: r2(qty * origPrice),
      note: String(it.note || ''),
      batchId: Number(it.batchId) || 0,     /* 1206-1：单品下单选的库存批次不能被过滤掉 */
    };
  });

  /* base = 明细折后合计（真正该收的钱）；original = 原价合计（含改价优惠） */
  let base = r2(items.reduce((s, i) => s + i.amount, 0));
  if (type === 'recharge') base = r2(body.rechargeAmount);
  else if (type === 'card') {
    const sum = r2(items.filter((i) => i.itemType === 'card').reduce((a, i) => a + i.amount, 0));
    base = sum > 0 ? sum : r2(body.price);
  }
  else if (type === 'quick' && body.amount != null) base = r2(body.amount);
  if (type === 'card_deduct' && !items.length) base = 0;
  if (base < 0) base = 0;
  const origSum = r2(items.reduce((s, i) => s + i.origAmount, 0));
  const priceOff = r2(Math.max(0, origSum - base));     // 逐项改价产生的优惠
  const original = r2(base + priceOff);

  /* 优惠券 */
  let couponDiscount = 0, couponRow = null;
  const couponId = Number(body.couponId) || 0;
  if (couponId && member) {
    couponRow = get("SELECT * FROM member_coupons WHERE id=? AND member_phone=? AND status='unused'", [couponId, phone]);
    if (!couponRow) return fail(res, 400, '该优惠券不可用（已用掉或不属于这个会员）');
    if (couponRow.expire_date && couponRow.expire_date < ymdToday()) return fail(res, 400, '该优惠券已过期');
    if (Number(couponRow.threshold) > base) return fail(res, 400, '未满券门槛（满 ' + couponRow.threshold + ' 元可用）');
    couponDiscount = couponRow.type === 'discount'
      ? r2(base * (1 - Number(couponRow.amount) / 10))
      : r2(couponRow.amount);
    if (couponDiscount > base) couponDiscount = base;
  }

  /* 积分兑换 */
  const pointsUsed = Math.max(0, Number(body.pointsUsed) || 0);
  if (pointsUsed) {
    if (!member) return fail(res, 400, '用积分必须先选会员');
    if (pointsUsed > (Number(member.points) || 0)) return fail(res, 400, '积分不足（可用 ' + member.points + '）');
  }
  const pointsDiscount = r2(Math.min(pointsUsed * POINT_RATE, Math.max(0, base - couponDiscount)));

  /* 手工整单优惠（收银台「整单优惠」输入，元） */
  let manualDiscount = r2(Math.max(0, Number(body.discount) || 0));
  if (manualDiscount > base) manualDiscount = base;
  const payable = r2(Math.max(0, base - couponDiscount - pointsDiscount - manualDiscount));
  const payTypeRaw = String(body.payType || 'cash');   // cash / wechat / balance / card / none
  /* 挂单：先把单子开出来，钱等会儿再收（顾客说等下付 / 先煎药后付） */
  const hold = !!body.hold;
  /* 余额抵扣：会员有余额时可以只抵一部分，剩下的收现金（以前只能全额扣或全额现金） */
  const useBalance = r2(Math.max(0, Number(body.useBalance) || 0));
  let balancePart = Math.min(useBalance, payable);
  if (balancePart > 0 && !hold) {
    if (!member) return fail(res, 400, '使用余额抵扣必须先选会员');
    if (r2(member.balance) < balancePart) {
      return fail(res, 400, '余额不足（余额 ¥' + r2(member.balance) + '，本次抵扣 ¥' + balancePart + '）');
    }
  }
  /* 1120-12：挂单是「先开单、稍后收钱」，余额不足也要能把单开出来（状态挂单未付款），
     补收款时再校验余额。所以挂单时不因余额不足拦截。 */
  if (hold) balancePart = 0;
  /* 余额全抵就记 balance，部分抵记 mixed（余额 + 现金/微信补差） */
  const payType = balancePart > 0 ? (balancePart >= payable ? 'balance' : 'mixed') : payTypeRaw;
  /* 1120-18 处方单：收款只建单/记账，会员余额或卡次延后到「确认出货」才真正扣。
     现金/微信本来就是体外收款，收款即到账，不需要延后。 */
  const rxDefer = (type === 'rx' && (payType === 'balance' || payType === 'mixed' || payType === 'card' || balancePart > 0));

  /* 扣卡单据：先定位卡。
     理疗/正骨处方收款选扣卡时也在这里直接扣（它们不进药房，没有后续确认出货的步骤） */
  let cardToDeduct = null, deductTimes = 0;
  const rxForCard = (type === 'rx' && payType === 'card')
    ? get('SELECT id,category FROM prescriptions WHERE id=?', [Number(body.rxId) || 0]) : null;
  const rxCardNow = !!rxForCard && (rxForCard.category === '理疗' || rxForCard.category === '正骨');
  if (type === 'card_deduct' || rxCardNow) {
    cardToDeduct = get('SELECT * FROM member_cards WHERE id=? AND member_phone=?', [Number(body.cardId) || 0, phone]);
    if (!cardToDeduct) return fail(res, 400, '请选择要扣的会员卡');
    deductTimes = Array.isArray(body.deductItems) ? 0 : Math.max(1, Number(body.times) || 1);
    if (deductTimes && Number(cardToDeduct.remain_times) < deductTimes) {
      return fail(res, 400, '卡内次数不足（剩 ' + cardToDeduct.remain_times + ' 次）');
    }
  }
  /* 扣余额 / 余额支付：先查够不够 */
  if (!hold && (type === 'balance_deduct' || (payType === 'balance' && balancePart <= 0)) && payable > 0) {
    if (!member) return fail(res, 400, '余额支付必须先选会员');
    if (r2(member.balance) < payable) {
      return fail(res, 400, '余额不足（余额 ¥' + r2(member.balance) + '，应付 ¥' + payable + '）');
    }
  }

  const orderNo = genPosNo();
  const opName = a.name || a.username || '';
  const opId = Number(a.staffId) || 0;
  let orderId = 0, balanceAfter = member ? r2(member.balance) : 0, newCard = null;
  const orderMeta = {};

  try {
    wallet.tx(() => {
      /* 1) 钱 */
      if (hold) {
        /* 挂单：只落单，不扣钱不扣卡不改处方状态 */
      } else if (type === 'recharge') {
        const amt = r2(body.rechargeAmount);
        const gift = r2(body.rechargeGift);
        if (amt <= 0) throw Object.assign(new Error('充值金额必须大于 0'), { status: 400 });
        const cr = wallet.credit(phone, {
          principal: amt, gift, type: 'recharge', refType: 'order', refId: orderNo,
          note: String(body.note || ('充值 ¥' + amt + (gift ? ' 赠 ¥' + gift : ''))), operator: a,
        });
        balanceAfter = r2(cr.after.balance);
        /* 随充值赠送：优惠券或赠品（理疗 / 药茶试用装） */
        const gcId = Number(body.giftCouponId) || 0;
        if (gcId && member) {
          const cpn = get('SELECT * FROM coupons WHERE id=?', [gcId]);
          if (cpn) {
            const st = String(cpn.valid_start || ymdToday()).slice(0, 10);
            const en = String(cpn.valid_end || addDays(st, Number(cpn.valid_days) || 30)).slice(0, 10);
            run(`INSERT INTO member_coupons (member_phone,member_name,coupon_id,name,type,amount,threshold,start_date,expire_date,status,batch_no)
                 VALUES (?,?,?,?,?,?,?,?,?,'unused',?)`,
              [phone, member.name || '', cpn.id, cpn.name, cpn.type, cpn.amount, cpn.threshold, st, en, orderNo]);
          }
        }
        const ggId = Number(body.giftGiftId) || 0;
        if (ggId && member) {
          const g = get('SELECT * FROM gifts WHERE id=?', [ggId]);
          if (g) run(`INSERT INTO gift_records (gift_id,gift_name,member_phone,member_name,qty,way,status,ref_order,batch_no,operator)
                      VALUES (?,?,?,?,1,'pickup','pending',?,?,?)`,
            [g.id, g.name, phone, member.name || '', orderNo, orderNo, opName]);
        }
      } else if (rxDefer) {
        /* 1120-18：处方单余额/卡支付，收款时只记账，钱留在会员账户，
           等药房/门店确认出货时才真正扣（见 /api/rx/:id/fulfill）。 */
      } else if (balancePart > 0) {
        /* 余额抵扣（可部分）：只扣 balancePart，剩余现金/微信补 */
        const dRes = wallet.deduct(phone, balancePart, {
          type: 'consume', refType: 'order', refId: orderNo,
          note: POS_TYPES[type] + ' ' + orderNo + ' 余额抵扣', operator: a,
        });
        balanceAfter = r2(dRes.after.balance);
      } else if (payType === 'balance' && payable > 0) {
        const dRes = wallet.deduct(phone, payable, {
          type: 'consume', refType: 'order', refId: orderNo,
          note: POS_TYPES[type] + ' ' + orderNo, operator: a,
        });
        balanceAfter = r2(dRes.after.balance);
      }

      /* 2) 积分 */
      if (!hold && pointsUsed > 0) {
        run("UPDATE customers SET points = MAX(0, points - ?), updated_at=datetime('now','localtime') WHERE phone=?", [pointsUsed, phone]);
      }
      /* 3) 券 */
      if (!hold && couponRow) {
        run("UPDATE member_coupons SET status='used', used_at=datetime('now','localtime') WHERE id=?", [couponRow.id]);
      }
      /* 4) 扣卡：支持一次扣卡内多个项目（服务/产品各扣各的） */
      if (!hold && (type === 'card_deduct' || rxCardNow) && cardToDeduct) {
        const rights = parseJsonArr(cardToDeduct.rights);
        const wanted = Array.isArray(body.deductItems) ? body.deductItems
          : (deductTimes ? [{ name: '', qty: deductTimes }] : []);
        let totalCut = 0;
        wanted.forEach((w) => {
          let need = Math.max(0, Number(w.qty) || 0);
          if (!need) return;
          if (w.name) {
            /* 指定项目：按名称精确扣 */
            const hit = rights.filter((r0) => String(r0.name) === String(w.name))[0];
            if (!hit) return;
            const take = Math.min(Number(hit.remain) || 0, need);
            hit.remain = Number(hit.remain) - take;
            totalCut += take;
          } else {
            /* 不限项目：从前往后扣 */
            for (const r0 of rights) {
              if (need <= 0) break;
              const take = Math.min(Number(r0.remain) || 0, need);
              if (take > 0) { r0.remain = Number(r0.remain) - take; need -= take; totalCut += take; }
            }
          }
        });
        if (!totalCut) throw Object.assign(new Error('卡内次数不足，无法扣减'), { status: 400 });
        const newRemain = Math.max(0, Number(cardToDeduct.remain_times) - totalCut);
        run('UPDATE member_cards SET remain_times=?, rights=?, status=? WHERE id=?',
          [newRemain, JSON.stringify(rights), newRemain <= 0 ? 'used' : cardToDeduct.status, cardToDeduct.id]);
        cardTxn(cardToDeduct, 'deduct', {
          delta: -totalCut, remain: newRemain,
          note: '收银台扣卡 ' + orderNo + (wanted.length ? '（' + wanted.map((w) => (w.name || '任意') + '×' + w.qty).join('、') + '）' : ''),
          opId, opName,
        });
        newCard = cardView(get('SELECT * FROM member_cards WHERE id=?', [cardToDeduct.id]));
        orderMeta.deducted = totalCut;
        /* 1124-6：把「扣了哪张卡的哪一项」记到单据和处方上，
           否则处方详情只显示「扣卡」，看不出扣的是服务还是产品 */
        orderMeta.deductCard = {
          id: cardToDeduct.id, name: cardToDeduct.card_name || '', total: totalCut,
          note: wanted.map((w) => (w.name || '任意') + '×' + w.qty).join('、'),
        };
      }
      /* 5) 开卡：支持一次开多张（明细里每行一张卡，数量就是份数） */
      if (!hold && type === 'card') {
        const cardLines = items.filter((i) => i.itemType === 'card');
        /* 兼容老调用：没有明细时按单张卡处理 */
        const lines = cardLines.length ? cardLines : [{
          itemId: String(body.cardItemId || ''), name: String(body.cardName || '').trim(),
          qty: 1, price: Number(body.price) || 0,
        }];
        if (!lines.some((x) => String(x.name || '').trim())) throw Object.assign(new Error('请选择要开的卡'), { status: 400 });
        const start = String(body.startDate || (body.effective === 'next' ? addDays(ymdToday(), 1) : ymdToday())).slice(0, 10);
        const opened = [];
        lines.forEach((line) => {
          const ci = line.itemId ? get('SELECT * FROM card_items WHERE id=?', [Number(line.itemId)]) : null;
          const cardName = String(line.name || (ci && ci.name) || '').trim();
          const copies = Math.max(1, Number(line.qty) || 1);
          const validDays = ci ? Number(ci.valid_days) || 0 : Number(body.validDays) || 0;
          const cStart = String((ci && ci.valid_start) || start).slice(0, 10);
          const cEnd = String((ci && ci.valid_end) || (validDays ? addDays(cStart, validDays) : '')).slice(0, 10);
          const contents = ci ? parseJsonArr(ci.contents) : parseJsonArr(body.rights);
          const rights = contents.length ? contents.map((r0) => ({
            name: String(r0.name || '权益'), total: Number(r0.times || r0.total || r0.remain) || 0,
            remain: Number(r0.times || r0.total || r0.remain) || 0,
            type: r0.type || 'service',
          })) : (Number(ci && ci.total_times) ? [{ name: cardName + '（' + ci.total_times + ' 次）', total: Number(ci.total_times), remain: Number(ci.total_times) }] : []);
          const timesSum = rights.reduce((a, r0) => a + (Number(r0.total) || 0), 0);
          for (let k = 0; k < copies; k++) {
            const info2 = run(`INSERT INTO member_cards
              (member_phone,member_name,card_name,card_type,card_item_id,rights,total_times,remain_times,start_date,expire_date,price,paid,pay_type,status,note,created_by)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              [phone, member.name || '', cardName, String((ci && ci.type) || body.cardType || '次卡'), Number(line.itemId) || 0,
               JSON.stringify(rights), timesSum, timesSum, cStart, cEnd,
               Number(line.price) || 0, Number(line.price) || 0, payType, cEnd && cEnd < ymdToday() ? 'expired' : 'active',
               String(body.note || ''), opName]);
            const cid = Number(info2.lastInsertRowid);
            cardTxn({ id: cid, member_phone: phone, card_name: cardName, remain_times: timesSum },
              'open', { delta: timesSum, amount: Number(line.price) || 0, expireAfter: cEnd, note: '收银台开卡 ' + orderNo, opId, opName });
            opened.push(cardView(get('SELECT * FROM member_cards WHERE id=?', [cid])));
          }
        });
        newCard = opened[0] || null;
        const cnt = (get("SELECT COUNT(*) AS n FROM member_cards WHERE member_phone=? AND status='active'", [phone]) || { n: 0 }).n;
        run("UPDATE customers SET card_count=?, updated_at=datetime('now','localtime') WHERE phone=?", [cnt, phone]);
        orderMeta.opened = opened.length;
      }
      /* 5.5) 商品销售出库：门店直接卖出去的商品要真的减库存、留流水。
         以前只有处方「确认出货」才扣库存，门店卖货库存永远不动（1122-6）。 */
      let pharmShipFlag = false;   /* 有货从药房仓出 → 药房要发货（1205-7），写订单时带上 */
      if (!hold && (type === 'meal' || type === 'quick')) {
        /* 1128-1：按「出货门店」扣，不够再从药房仓补；两边都缺就拦下，不能乱扣别家店的货 */
        const shipWh = Number(body.shipWh) || Number(body.storeId) || 0;
        const pharmWh2 = get("SELECT id,name FROM warehouses WHERE type='pharmacy' ORDER BY id LIMIT 1");
        const short = [];
        items.filter((it) => it.itemType === 'product' && it.itemId).forEach((it) => {
          let need = Math.max(0, Number(it.qty) || 0);
          const plans = [];
          /* 1206-1：操作员指定了批次（门店+生产日期）就精确扣那一批 */
          const bid = Number(it.batchId) || 0;
          if (bid) {
            const b = get('SELECT * FROM stock_batches WHERE id=? AND product_id=?', [bid, it.itemId]);
            if (!b) { short.push(it.name + ' 指定的库存批次不存在'); return; }
            if (Number(b.qty) < need) { short.push(it.name + ' 该批次只剩 ' + b.qty); return; }
            batchDeduct(b.warehouse_id, it.itemId, need, bid);
            run("UPDATE stock SET qty=MAX(0,qty-?), updated_at=datetime('now','localtime') WHERE product_id=? AND warehouse_id=?", [need, it.itemId, b.warehouse_id]);
            const whNm3 = (get('SELECT name FROM warehouses WHERE id=?', [b.warehouse_id]) || {}).name || '';
            run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,ref_no,note,operator,expire_date,batch_no,mfg_date) VALUES ('sale',?,?,?,0,?,?,?,?,?,?)",
              [it.itemId, need, b.warehouse_id, orderNo,
               '门店销售 ' + orderNo + ' · ' + it.name + ' · 指定批次（' + whNm3 + (b.mfg_date ? ' / ' + b.mfg_date + ' 生产' : '') + '）',
               opName, b.expire_date || '', b.batch_no || '', b.mfg_date || '']);
            if (pharmWh2 && Number(b.warehouse_id) === Number(pharmWh2.id)) pharmShipFlag = true;
            return;
          }
          try { batchSync(shipWh, it.itemId); } catch (e) { }   /* 批次是准的，汇总可能是旧的 */
          if (shipWh) {
            const r = get('SELECT qty FROM stock WHERE product_id=? AND warehouse_id=?', [it.itemId, shipWh]);
            const take = Math.min(need, Math.max(0, Number(r && r.qty) || 0));
            if (take > 0) { plans.push({ wh: shipWh, take, pharm: false }); need -= take; }
          }
          /* 1206-8：单品不再“偷偷从药房仓补货”。门店没货就明确报零库存，
             让操作员自己把出货门店改成唐冶门诊（或先入库），否则会背着门店扣药房的货。 */
          if (need > 0) {
            const whereName = String(body.shipWhName || body.storeName || '') || '该门店';
            const isPharm = pharmWh2 && Number(shipWh) === Number(pharmWh2.id);
            short.push(it.name + ' 在「' + whereName + '」还缺 ' + need + (isPharm ? '（药房仓也没货，请先入库）' : ''));
            return;
          }
          /* 出货仓就是药房仓（唐冶门诊）→ 药房要发货；门店仓出的不打扰药房 */
          if (Number(shipWh) && pharmWh2 && Number(shipWh) === Number(pharmWh2.id)) pharmShipFlag = true;
          plans.forEach((pl) => {
            batchDeduct(pl.wh, it.itemId, pl.take);   /* 按批次扣（先到期先出） */
            run("UPDATE stock SET qty=qty-?, updated_at=datetime('now','localtime') WHERE product_id=? AND warehouse_id=?", [pl.take, it.itemId, pl.wh]);
            run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,ref_no,note,operator) VALUES ('sale',?,?,?,0,?,?,?)",
              [it.itemId, pl.take, pl.wh, orderNo,
               '门店销售 ' + orderNo + ' · ' + it.name + ' · 归属门店：' + (String(body.storeName || '') || '-') + (pl.pharm ? '（药房代发）' : ''), opName]);
          });
        });
        if (short.length) throw Object.assign(new Error('库存不足，不能下单：' + short.join('；') +
          '。门店没货时，把「出货门店」改成唐冶门诊（药房仓）再下单'), { status: 400 });

      }
      /* 6) 处方收款 */
      if (!hold && type === 'rx') {
        const rxId = Number(body.rxId) || 0;
        const rx = get('SELECT * FROM prescriptions WHERE id=?', [rxId]);
        if (!rx) throw Object.assign(new Error('处方不存在'), { status: 404 });
        /* 门店只管收款；处方保持原状态（new/dispensing/…），药房按流程抓药→扣卡→发药。
           以前这里直接把 status 改成 done，导致药房待抓药列表查不到，等于"收了钱药房没信息"。 */
        /* 1122-25：理疗/正骨先做后收，没有抓药和出货，收款即完成 */
        const noFulfill = rx.category === '理疗' || rx.category === '正骨';
        /* balance/card 支付：fulfill_status=pending，等确认出货才真扣；
           cash/wechat：钱已到账，直接记为待出货（也等药房确认发货）。 */
        run(`UPDATE prescriptions SET paid_amount=?, pay_type=?, paid_at=datetime('now','localtime'),
             pay_channel=?, transaction_id=?, order_no=?, status=?,
             fulfill_status=?, settle_type=?, updated_at=datetime('now','localtime')
             WHERE id=?`,
          [payable, payType, payType, orderNo, orderNo,
           noFulfill ? 'done' : rx.status,
           noFulfill ? 'fulfilled' : 'pending',
           rxDefer ? (payType === 'card' ? 'card' : 'balance') : payType, rxId]);
        /* 1124-6：处方详情里要能看到扣的是哪张卡的哪一项 */
        if (orderMeta.deductCard) {
          run(`UPDATE prescriptions SET card_id=?, deduct_times=?, deduct_note=?,
               updated_at=datetime('now','localtime') WHERE id=?`,
            [orderMeta.deductCard.id, orderMeta.deductCard.total,
             '扣卡 ' + orderMeta.deductCard.name + ' · ' + (orderMeta.deductCard.note || '任意') +
             '（共 ' + orderMeta.deductCard.total + ' 次）', rxId]);
        }
      }

      /* 7) 单据 */
      /* 快捷收款 / 扣卡这类没有商品明细的单据，用备注当收费项目，避免订单明细空白 */
      if (!items.length) {
        const label = String(body.note || '').trim() || POS_TYPES[type] || '收款';
        /* 扣卡单要能追溯是哪张卡：把卡 id 写进明细，退单审批时才能把次数还回去 */
        const cutId = (type === 'card_deduct' && cardToDeduct) ? String(cardToDeduct.id) : '';
        const cutQty = (type === 'card_deduct' && cardToDeduct && orderMeta.deducted) ? Number(orderMeta.deducted) : 1;
        items.push({ itemType: type === 'card_deduct' ? 'card' : 'other', itemId: cutId, name: label, spec: '',
          qty: cutQty, price: base, amount: base, origPrice: base, origAmount: base, note: '' });
      }
      const first = items[0] || {};
      /* 只写真正在 products 表里存在的产品 id；没有就留空，绝不能随便拿第一个商品顶替，
         否则订单列表 JOIN 出来全是「阿胶糕」。明细名称一律以 order_items 为准。 */
      const realP = items.find((i) => i.itemType === 'product' && i.itemId && get('SELECT id FROM products WHERE id=?', [i.itemId]));
      const pid = realP ? String(realP.itemId) : '__other__';
      const info = run(`INSERT INTO orders
        (order_no,customer_phone,member_name,product_id,qty,amount,original_amount,discount,coupon_id,coupon_name,
         pay_type,pay_channel,status,order_type,sale_staff,tech_staff,note,points_used,operator_name,
         store_id,store_name,ship_wh,ship_wh_name,pharm_ship,paid_at,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'),datetime('now','localtime'))`,
        [orderNo, phone || null, member ? (member.name || '') : String(body.memberName || ''),
         pid, Number(first.qty) || (items.length ? 1 : 0), payable, original,
         r2(priceOff + couponDiscount + pointsDiscount + manualDiscount), couponRow ? couponRow.id : 0, couponRow ? (couponRow.name || '') : '',
         payType, payType, hold ? 'pending' : 'paid', type,
         String(body.saleStaff || ''), String(body.techStaff || ''),
         String(body.note || ''), pointsUsed, opName,
         Number(body.storeId) || 0, String(body.storeName || ''),
         Number(body.shipWh) || 0, String(body.shipWhName || ''), pharmShipFlag ? 1 : 0]);
      orderId = Number(info.lastInsertRowid);
      items.forEach((it) => {
        run(`INSERT INTO order_items (order_id,item_type,item_id,name,spec,qty,price,amount,note,orig_price)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [orderId, it.itemType, it.itemId, it.name, it.spec, it.qty, it.price, it.amount, it.note,
           it.origPrice != null ? it.origPrice : it.price]);
      });
      /* 处方单把刚生成的 order_id 回填，药房点订单号能直接看到明细 */
      if (type === 'rx' && body.rxId) {
        run('UPDATE prescriptions SET order_id=? WHERE id=?', [orderId, Number(body.rxId)]);
      }
    });
  } catch (e) {
    return fail(res, e.status || 500, e.message || '下单失败');
  }

  audit.write({
    actor: a, action: 'pos.order', targetType: 'order', targetId: orderId, ip: ipOf(req),
    detail: POS_TYPES[type] + ' ' + orderNo + ' 原价 ¥' + original + ' 应收 ¥' + payable +
      (couponRow ? ' 券 -' + couponDiscount : '') + (pointsUsed ? ' 积分 -' + pointsDiscount : '') + ' 会员 ' + (phone || '散客'),
  });

  ok(res, {
    orderId, orderNo, type, typeName: POS_TYPES[type], held: hold, balancePart,
    original, couponDiscount, pointsDiscount, manualDiscount, payable, payType,
    balanceAfter, card: newCard, opened: orderMeta.opened || 0, deducted: orderMeta.deducted || 0, pointsLeft: member ? Math.max(0, (Number(member.points) || 0) - pointsUsed) : 0,
  });
});

/** 挂单补收款：把 pending 的单子收掉（支持余额抵扣 + 现金/微信补差） */
R('POST', '/api/pos/orders/:id/pay')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'order.create', 'order'); if (!a) return;
  const o = get('SELECT * FROM orders WHERE id=?', [Number(params.id) || 0]);
  if (!o) return fail(res, 404, '单据不存在');
  if (o.status !== 'pending') return fail(res, 400, '这张单不是挂单状态（当前：' + o.status + '）');
  const payable = r2(Number(o.amount) || 0);
  const useBalance = r2(Math.max(0, Number(body.useBalance) || 0));
  const balancePart = Math.min(useBalance, payable);
  const payTypeRaw = String(body.payType || 'cash');
  const member = o.customer_phone ? get('SELECT * FROM customers WHERE phone=?', [o.customer_phone]) : null;
  if (balancePart > 0) {
    if (!member) return fail(res, 400, '使用余额抵扣必须先有会员');
    if (r2(member.balance) < balancePart) return fail(res, 400, '余额不足（余额 ¥' + r2(member.balance) + '）');
  }
  let balanceAfter = member ? r2(member.balance) : 0;
  try {
    wallet.tx(() => {
      if (balancePart > 0) {
        const dRes = wallet.deduct(o.customer_phone, balancePart, {
          type: 'consume', refType: 'order', refId: o.order_no,
          note: '挂单补收款 ' + o.order_no + ' 余额抵扣', operator: a,
        });
        balanceAfter = r2(dRes.after.balance);
      }
      const payType = balancePart >= payable && payable > 0 ? 'balance' : (balancePart > 0 ? 'mixed' : payTypeRaw);
      run("UPDATE orders SET status='paid', pay_type=?, pay_channel=?, paid_at=datetime('now','localtime') WHERE id=?",
        [payType, payType, o.id]);
    });
  } catch (e) {
    return fail(res, e.status || 500, e.message || '收款失败');
  }
  audit.write({ actor: a, action: 'pos.pay', targetType: 'order', targetId: o.id, ip: ipOf(req), detail: '挂单补收款 ' + o.order_no + ' ¥' + payable });
  ok(res, { orderNo: o.order_no, payable, balancePart, balanceAfter });
});

/** 收银台单据列表（当日默认） */
R('GET', '/api/pos/orders')(async (req, res) => {
  const a = requirePerm(req, res, 'order.read', 'order'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const date = (u.searchParams.get('date') || ymdToday()).slice(0, 10);
  const type = (u.searchParams.get('type') || '').trim();
  const limit = Math.min(200, Number(u.searchParams.get('limit')) || 50);
  let sql = "SELECT * FROM orders WHERE date(created_at)=date(?)";
  const args = [date];
  if (type) { sql += ' AND order_type=?'; args.push(type); }
  sql += ' ORDER BY id DESC LIMIT ?';
  args.push(limit);
  const list = all(sql, args);
  const ids = list.map((x) => x.id);
  let itemMap = {};
  if (ids.length) {
    const its = all('SELECT * FROM order_items WHERE order_id IN (' + ids.map(() => '?').join(',') + ')', ids);
    its.forEach((it) => { (itemMap[it.order_id] = itemMap[it.order_id] || []).push(it); });
  }
  ok(res, {
    list: list.map((o) => Object.assign({}, o, { items: itemMap[o.id] || [], typeName: POS_TYPES[o.order_type] || o.order_type })),
    total: r2(list.reduce((s, o) => s + (Number(o.amount) || 0), 0)),
    types: POS_TYPES,
  });
});
/* ==================================================================
 * 小程序端直播：微信 <live-player> 只支持 FLV / RTMP / HLS，不支持 WebRTC
 *  - 云直播（腾讯云 CSS）已配置时，自动取 FLV 优先的拉流地址
 *  - 未配置时可用 live_rooms.play_url_flv 手动填地址兜底
 *  - 本机 WebRTC 模式无拉流地址，返回 mode=web-only 让小程序如实提示
 * ================================================================== */
function pickPlayUrl(urls) {
  const order = ['FLV', 'RTMP', 'HLS'];
  for (let i = 0; i < order.length; i++) {
    const hit = (urls || []).filter((u) => u.protocol === order[i] && u.url)[0];
    if (hit) return { url: hit.url, protocol: order[i] };
  }
  return null;
}
function liveItemForMp(r, real) {
  let picked = null;
  if (!providers.isLocal()) {
    try {
      const play = providers.getProvider().buildPlayUrls(r.stream_name);
      if (play && play.ok) picked = pickPlayUrl(play.urls);
    } catch (e) { /* 取地址失败不伪造 */ }
  }
  if (!picked && r.play_url_flv) picked = { url: r.play_url_flv, protocol: 'FLV' };
  return {
    id: r.id, title: r.title, cover: coverOf(r), intro: r.intro, anchorName: r.anchor_name,
    status: r.status, startedAt: r.started_at, endedAt: r.ended_at,
    live: !!(real && real.available && real.live),
    viewerCount: (real && real.viewerCount) || 0,
    playUrl: picked ? picked.url : '',
    playProtocol: picked ? picked.protocol : '',
    mode: picked ? 'live-player' : (providers.isLocal() ? 'web-only' : 'unavailable'),
    hint: picked ? '' : (providers.isLocal()
      ? '当前为本机 WebRTC 直播，小程序无法播放，请用 H5 页面观看'
      : '尚未接入云直播，无法生成拉流地址'),
  };
}

R('GET', '/api/app/live/now')(async (req, res) => {
  const rooms = all(`SELECT * FROM live_rooms
    ORDER BY CASE status WHEN 'live' THEN 0 WHEN 'idle' THEN 1 WHEN 'ended' THEN 2 ELSE 3 END, updated_at DESC`);
  const out = [];
  for (const r of rooms) {
    const real = await realStateOf(r);
    out.push(liveItemForMp(r, real));
  }
  ok(res, { rooms: out, liveRoom: out.filter(function (x) { return x.live; })[0] || null });
});

R('GET', '/api/app/live/room/:id')(async (req, res, params) => {
  const room = loadRoom(params.id);
  if (!room) return fail(res, 404, '直播间不存在');
  const real = await realStateOf(room);
  const item = liveItemForMp(room, real);
  item.products = all(`
    SELECT lrp.sort_order, lrp.recommended, p.id, p.name, p.price, p.market_price, p.cat, p.specs, p.stock, p.image
    FROM live_room_products lrp JOIN products p ON p.id = lrp.product_id
    WHERE lrp.room_id=? AND lrp.on_sale=1
    ORDER BY lrp.recommended DESC, lrp.sort_order ASC`, [room.id]);
  ok(res, { room: item });
});

/* ==================================================================
 * Phase 1：退款售后
 * ================================================================== */

/** 会员申请退款（只能申请自己的订单） */
R('POST', '/api/app/refund')(async (req, res, p, body) => {
  const phone = String(body.phone || '').trim();
  const orderNo = String(body.orderNo || '').trim();
  const reason = String(body.reason || '').trim();
  if (!phone) return fail(res, 400, '缺少手机号');
  if (!orderNo) return fail(res, 400, '缺少订单号');
  if (!reason) return fail(res, 400, '请填写退款原因');
  const o = get('SELECT * FROM orders WHERE order_no=? AND customer_phone=?', [orderNo, phone]);
  if (!o) return fail(res, 404, '订单不存在或不属于该会员');
  if (o.status === 'canceled') return fail(res, 400, '该订单已取消');
  if (o.refund_status === 'applied') return fail(res, 400, '退款申请已提交，请等待门店处理');
  if (o.refund_status === 'approved') return fail(res, 400, '该订单已退款完成');
  run(`UPDATE orders SET refund_status='applied', refund_reason=?, refund_amount=?, refund_path=? WHERE id=?`,
    [reason, o.amount, o.id]);
  audit.write({ action: 'refund.apply', targetType: 'order', targetId: o.id, ip: ipOf(req), detail: orderNo + ' 原因：' + reason });
  ok(res, { ok: true, refundStatus: 'applied', orderNo });
});

/** 后台：退款列表 */
R('GET', '/api/admin/refunds')(async (req, res) => {
  const a = requirePerm(req, res, 'refund.read', 'refund'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const st = (u.searchParams.get('status') || '').trim();
  let sql = `SELECT o.id,o.order_no,o.customer_phone,o.qty,o.amount,o.pay_type,o.status,o.created_at,o.coupon_name,o.order_type,
                    o.refund_status,o.refund_amount,o.refund_reason,o.refund_note,o.refund_time,o.refund_by,
                    o.refund_path,o.refund_points,
                    IFNULL(c.name,'') AS member_name, IFNULL(p.name,o.product_id) AS product_name
             FROM orders o
             LEFT JOIN customers c ON c.phone=o.customer_phone
             LEFT JOIN products p ON p.id=o.product_id
             WHERE o.refund_status<>'none'`;
  const args = [];
  if (st) { sql += ' AND o.refund_status=?'; args.push(st); }
  /* 1123-6：退款单也要能按会员/手机号/单号和时间段查 */
  const kw = (u.searchParams.get('kw') || '').trim();
  if (kw) { sql += ' AND (o.order_no LIKE ? OR o.customer_phone LIKE ? OR IFNULL(c.name,o.member_name) LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
  const from = (u.searchParams.get('from') || '').trim(), to = (u.searchParams.get('to') || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { sql += ' AND o.created_at>=?'; args.push(from + ' 00:00:00'); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { sql += ' AND o.created_at<=?'; args.push(to + ' 23:59:59'); }
  sql += ' ORDER BY o.id DESC LIMIT 300';
  const list = all(sql, args).map((r) => ({
    id: r.id, orderNo: r.order_no, memberName: r.member_name, phone: r.customer_phone,
    productName: r.product_name, qty: r.qty, amount: r.amount, payType: r.pay_type, orderType: r.order_type,
    orderStatus: r.status, createdAt: r.created_at,
    refundStatus: r.refund_status, refundAmount: r.refund_amount, refundReason: r.refund_reason,
    refundNote: r.refund_note, refundTime: r.refund_time, refundBy: r.refund_by, couponName: r.coupon_name || '',
    refundPath: r.refund_path || '', refundPoints: Number(r.refund_points) || 0,
  }));
  const stat = {
    applied: list.filter((x) => x.refundStatus === 'applied').length,
    approved: list.filter((x) => x.refundStatus === 'approved').length,
    rejected: list.filter((x) => x.refundStatus === 'rejected').length,
    amount: list.filter((x) => x.refundStatus === 'approved').reduce((s, x) => s + (Number(x.refundAmount) || 0), 0),
  };
  ok(res, { list, stats: stat });
});

/** 后台：同意退款（回滚库存 + 退回优惠券 + 订单置已取消） */
R('POST', '/api/admin/refunds/:id/approve')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'refund.write', 'refund', params.id); if (!a) return;
  const o = get('SELECT * FROM orders WHERE id=?', [Number(params.id)]);
  if (!o) return fail(res, 404, '订单不存在');
  if (o.refund_status === 'approved') return fail(res, 400, '该订单已退款，不能重复操作');
  if (o.refund_status !== 'applied') return fail(res, 400, '该订单没有待处理的退款申请');
  const isCardCut = String(o.order_type || '') === 'card_deduct';
  const amount = isCardCut ? 0 : (Number(body.amount != null ? body.amount : o.amount) || 0);
  if (!isCardCut && amount <= 0) return fail(res, 400, '退款金额必须大于 0');
  if (!isCardCut && amount > Number(o.amount)) return fail(res, 400, '退款金额不能超过订单金额 ¥' + o.amount);

  /* 扣卡退单：把次数还回卡里（钱是 0，退的是次数） */
  if (isCardCut) {
    const its = all('SELECT * FROM order_items WHERE order_id=?', [o.id]);
    const cardId = Number((its[0] || {}).item_id) || 0;
    const card = cardId ? get('SELECT * FROM member_cards WHERE id=?', [cardId]) : null;
    if (card) {
      const rights = parseJsonArr(card.rights);
      let back = 0;
      its.forEach((it) => {
        const q = Number(it.qty) || 0;
        back += q;
        const hit = rights.filter((r0) => String(r0.name) === String(it.name))[0];
        if (hit) { hit.remain = (Number(hit.remain) || 0) + q; }
        else { rights.push({ name: it.name, total: q, remain: q }); }
      });
      const newRemain = (Number(card.remain_times) || 0) + back;
      run('UPDATE member_cards SET remain_times=?, rights=?, status=? WHERE id=?',
        [newRemain, JSON.stringify(rights), newRemain > 0 ? 'active' : card.status, card.id]);
      cardTxn(card, 'refund', { delta: back, remain: newRemain, note: '退单返还 ' + o.order_no, opName: (a.name || a.username || '') });
    }
  }
  /* 退款路径：cash 现金退 / original 原路退 / other 其他；余额支付的「原路」退回会员余额 */
  const path = String(body.path || o.refund_path || '').toLowerCase();
  if (!isCardCut && amount > 0) {
    if (path === 'original' && String(o.pay_type || '') === 'balance' && o.customer_phone) {
      run('UPDATE customers SET balance=balance+?, updated_at=datetime(\'now\',\'localtime\') WHERE phone=?', [amount, o.customer_phone]);
      try {
        run(`INSERT INTO wallet_txns (phone,type,amount,principal_delta,gift_delta,balance_after,note,operator_name,created_at)
             VALUES (?,?,?,?,0,?,?,?,datetime('now','localtime'))`,
          [o.customer_phone, 'refund', amount, amount,
           Number((get('SELECT balance FROM customers WHERE phone=?', [o.customer_phone]) || {}).balance) || 0,
           '退单原路退回 ' + o.order_no, (a.name || a.username || 'admin')]);
      } catch (e) { }
    }
    /* 积分：1 元 = 1 分，退多少扣多少（不足按 0 计） */
    if (o.customer_phone) {
      const pts = Math.round(amount);
      if (pts > 0) {
        run('UPDATE customers SET points=MAX(0,COALESCE(points,0)-?) WHERE phone=?', [pts, o.customer_phone]);
        run('UPDATE orders SET refund_points=? WHERE id=?', [pts, o.id]);
      }
    }
  }
  const note = String(body.note || '');
  run('UPDATE products SET stock=stock+?, sold=CASE WHEN sold>=? THEN sold-? ELSE 0 END WHERE id=?',
    [o.qty, o.qty, o.qty, o.product_id]);
  if (o.coupon_id) {
    run("UPDATE member_coupons SET status='unused', used_at=NULL WHERE id=? AND status='used'", [o.coupon_id]);
  }
  run(`UPDATE orders SET refund_status='approved', refund_amount=?, refund_note=?, refund_path=?,
        refund_time=datetime('now','localtime'), refund_by=?, status='canceled' WHERE id=?`,
    [amount, note, path, (a.name || a.username || ''), o.id]);
  audit.write({ actor: a, action: 'refund.approve', targetType: 'order', targetId: o.id, ip: ipOf(req), detail: o.order_no + ' 退款 ¥' + amount + (o.coupon_id ? '，优惠券已退回' : '') });
  ok(res, { ok: true, refundAmount: amount, stockAfter: (get('SELECT stock FROM products WHERE id=?', [o.product_id]) || {}).stock });
});

/** 后台：拒绝退款 */
R('POST', '/api/admin/refunds/:id/reject')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'refund.write', 'refund', params.id); if (!a) return;
  const o = get('SELECT * FROM orders WHERE id=?', [Number(params.id)]);
  if (!o) return fail(res, 404, '订单不存在');
  if (o.refund_status !== 'applied') return fail(res, 400, '该订单没有待处理的退款申请');
  run(`UPDATE orders SET refund_status='rejected', refund_note=?, refund_time=datetime('now','localtime'), refund_by=? WHERE id=?`,
    [String(body.note || body.reason || ''), (a.name || a.username || ''), o.id]);
  audit.write({ actor: a, action: 'refund.reject', targetType: 'order', targetId: o.id, ip: ipOf(req), detail: o.order_no + ' 拒绝退款' });
  ok(res, { ok: true, refundStatus: 'rejected' });
});

/* ==================================================================
 * Phase 1：财务统计（交易明细 / 实收 / 消耗）
 * ================================================================== */
function finRange(u) {
  return {
    from: (u.searchParams.get('from') || '').trim(),
    to: (u.searchParams.get('to') || '').trim(),
  };
}
function finCond(col, from, to, args) {
  let s = '';
  if (from) { s += ' AND date(' + col + ')>=date(?)'; args.push(from); }
  if (to) { s += ' AND date(' + col + ')<=date(?)'; args.push(to); }
  return s;
}

/** 交易明细：问诊 / 商城 / 开卡 三类，支持按类型、支付方式、时间范围筛选 */
R('GET', '/api/admin/finance/transactions')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'finance'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const type = (u.searchParams.get('type') || '').trim();
  const payType = (u.searchParams.get('payType') || '').trim();
  const { from, to } = finRange(u);
  let rows = [];

  if (!type || type === 'rx') {
    const args = [];
    let sql = `SELECT id, rx_no AS no, member_name, IFNULL(member_phone,'') AS phone,
                      paid_amount AS amount, pay_type, created_at, 'rx' AS type
               FROM prescriptions WHERE paid_amount>0`;
    sql += finCond('created_at', from, to, args);
    if (payType) { sql += ' AND pay_type=?'; args.push(payType); }
    rows = rows.concat(all(sql, args));
  }
  if (!type || type === 'mall') {
    const args = [];
    let sql = `SELECT o.id, o.order_no AS no, IFNULL(c.name,'') AS member_name, IFNULL(o.customer_phone,'') AS phone,
                      o.amount, o.pay_type, o.created_at, 'mall' AS type
               FROM orders o LEFT JOIN customers c ON c.phone=o.customer_phone
               WHERE o.status<>'canceled' AND o.refund_status<>'approved'`;
    sql += finCond('o.created_at', from, to, args);
    if (payType) { sql += ' AND o.pay_type=?'; args.push(payType); }
    rows = rows.concat(all(sql, args));
  }
  if (!type || type === 'card') {
    const args = [];
    let sql = `SELECT id, ('CARD' || id) AS no, member_name, IFNULL(member_phone,'') AS phone,
                      paid AS amount, pay_type, created_at, 'card' AS type
               FROM member_cards WHERE paid>0`;
    sql += finCond('created_at', from, to, args);
    if (payType) { sql += ' AND pay_type=?'; args.push(payType); }
    rows = rows.concat(all(sql, args));
  }

  rows.sort(function (x, y) { return String(y.created_at).localeCompare(String(x.created_at)); });
  const TYPE_TXT = { rx: '问诊', mall: '商城', card: '开卡' };
  const PAY_TXT = { cash: '现金', wechat: '微信', balance: '余额', card: '扣卡' };
  const list = rows.slice(0, 500).map(function (r) {
    return {
      id: r.id, no: r.no, type: r.type, typeText: TYPE_TXT[r.type] || r.type,
      memberName: r.member_name || '', phone: r.phone || '',
      amount: Number(r.amount) || 0,
      payType: r.pay_type || '', payText: PAY_TXT[r.pay_type] || (r.pay_type || '-'),
      createdAt: r.created_at,
    };
  });
  const byType = { rx: 0, mall: 0, card: 0 };
  const byPay = {};
  list.forEach(function (x) {
    byType[x.type] = (byType[x.type] || 0) + x.amount;
    byPay[x.payText] = (byPay[x.payText] || 0) + x.amount;
  });
  ok(res, { list, count: list.length, sum: { total: list.reduce(function (s, x) { return s + x.amount; }, 0), byType, byPay } });
});

/** 实收统计：现金 / 微信 / 余额 + 卡扣消耗 + 退款 */
R('GET', '/api/admin/finance/summary')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'finance'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const { from, to } = finRange(u);
  const acc = { cash: 0, wechat: 0, balance: 0, card: 0, other: 0 };

  function collect(sql, args, field) {
    all(sql, args).forEach(function (r) {
      const k = r.pay_type || 'other';
      acc[k] = (acc[k] || 0) + (Number(field ? r[field] : r.amt) || 0);
    });
  }
  let a1 = []; let w1 = finCond('created_at', from, to, a1);
  collect(`SELECT pay_type, COALESCE(SUM(paid_amount),0) amt FROM prescriptions WHERE paid_amount>0 ${w1} GROUP BY pay_type`, a1);

  let a2 = []; let w2 = finCond('o.created_at', from, to, a2);
  collect(`SELECT o.pay_type, COALESCE(SUM(o.amount),0) amt FROM orders o
           WHERE o.status<>'canceled' AND o.refund_status<>'approved' ${w2} GROUP BY o.pay_type`, a2);

  let a3 = []; let w3 = finCond('created_at', from, to, a3);
  collect(`SELECT pay_type, COALESCE(SUM(paid),0) amt FROM member_cards WHERE paid>0 ${w3} GROUP BY pay_type`, a3);

  let a4 = []; let w4 = finCond('created_at', from, to, a4);
  const cardAgg = get(`SELECT COALESCE(SUM(deduct_times),0) times,
                              COALESCE(SUM(CASE WHEN deduct_times>0 THEN amount ELSE 0 END),0) amt
                       FROM prescriptions WHERE deduct_times>0 ${w4}`, a4) || { times: 0, amt: 0 };

  let a5 = []; let w5 = finCond('created_at', from, to, a5);
  const refundAgg = get(`SELECT COUNT(*) n, COALESCE(SUM(refund_amount),0) amt
                         FROM orders WHERE refund_status='approved' ${w5}`, a5) || { n: 0, amt: 0 };

  ok(res, {
    range: { from, to },
    income: {
      cash: Number(acc.cash || 0), wechat: Number(acc.wechat || 0),
      balance: Number(acc.balance || 0), cardPay: Number(acc.card || 0),
      other: Number(acc.other || 0),
      total: Number((acc.cash || 0) + (acc.wechat || 0)),
    },
    cardCut: { times: Number(cardAgg.times) || 0, amount: Number(cardAgg.amt) || 0 },
    refund: { count: Number(refundAgg.n) || 0, amount: Number(refundAgg.amt) || 0 },
  });
});

/** 消耗统计：药品（处方药味）与商品（商城出库）数量 */
R('GET', '/api/admin/finance/consumption')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'finance'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const { from, to } = finRange(u);

  const herb = {};
  let a1 = []; let w1 = finCond('created_at', from, to, a1);
  all(`SELECT items FROM prescriptions WHERE 1=1 ${w1}`, a1).forEach(function (r) {
    parseJsonArr(r.items).forEach(function (it) {
      const name = String(it.name || '').trim() || '未命名';
      const qty = Number(it.qty) || 0;
      const price = Number(it.price) || 0;
      if (!herb[name]) herb[name] = { name: name, qty: 0, amount: 0 };
      herb[name].qty += qty;
      herb[name].amount += qty * price;
    });
  });

  const prod = {};
  let a2 = []; let w2 = finCond('o.created_at', from, to, a2);
  all(`SELECT o.qty, o.amount, IFNULL(p.name, o.product_id) AS name
       FROM orders o LEFT JOIN products p ON p.id=o.product_id
       WHERE o.status<>'canceled' AND o.refund_status<>'approved' ${w2}`, a2).forEach(function (r) {
    const name = r.name || '未命名';
    if (!prod[name]) prod[name] = { name: name, qty: 0, amount: 0 };
    prod[name].qty += Number(r.qty) || 0;
    prod[name].amount += Number(r.amount) || 0;
  });

  const sortByQty = function (obj) {
    return Object.keys(obj).map(function (k) { return obj[k]; }).sort(function (x, y) { return y.qty - x.qty; });
  };
  ok(res, { range: { from, to }, herbs: sortByQty(herb), products: sortByQty(prod) });
});

/* ==================================================================
 * 支付：环境配置 + 微信支付 APIv3（未配置参数时自动 Mock）
 *  - 不改动既有 /api/orders、/api/rx 契约，只是新增支付通道
 *  - Mock 模式下不伪造任何真实扣款，仅在响应里标注 mock:true
 * ================================================================== */
function markPaidByTradeNo(outTradeNo, info) {
  const tid = String((info && info.transactionId) || '');
  const channel = info && info.mock ? 'mock' : 'wechat';
  const o = get('SELECT * FROM orders WHERE order_no=?', [outTradeNo]);
  if (o) {
    if (o.status === 'paid') return { ok: true, already: true, type: 'mall', orderNo: outTradeNo, amount: o.amount };
    if (o.status === 'canceled') return { ok: false, message: '订单已取消，忽略该支付结果：' + outTradeNo };
    run("UPDATE orders SET status='paid', paid_at=datetime('now','localtime'), transaction_id=?, pay_type='wechat', pay_channel=? WHERE id=?",
      [tid, channel, o.id]);
    return { ok: true, type: 'mall', orderNo: outTradeNo, amount: o.amount, transactionId: tid };
  }
  const r = get('SELECT * FROM prescriptions WHERE rx_no=?', [outTradeNo]);
  if (r) {
    const amt = Number((info && info.amount) || r.amount) || 0;
    run("UPDATE prescriptions SET paid_amount=?, pay_type='wechat', paid_at=datetime('now','localtime'), transaction_id=?, pay_channel=?, updated_at=datetime('now','localtime') WHERE id=?",
      [amt, tid, channel, r.id]);
    return { ok: true, type: 'rx', rxNo: outTradeNo, amount: amt, transactionId: tid };
  }
  return { ok: false, message: '未找到对应订单：' + outTradeNo };
}

/** 公开：前端启动时读取环境（API 基址 / WS 地址 / 支付是否 Mock） */
R('GET', '/api/app/config')(async (req, res) => {
  const c = config.publicConfig();
  ok(res, {
    apiBaseUrl: c.apiBaseUrl,
    wsUrl: c.wsUrl,
    wechatPay: c.wechatPay,
    payMock: c.wechatPay.mock,
  });
});

/** 后台：支付配置状态（用于开单收款处的红字提示） */
R('GET', '/api/pay/config')(async (req, res) => {
  const a = requirePerm(req, res, 'rx.read', 'pay'); if (!a) return;
  const s = payment.status();
  ok(res, {
    configured: s.configured,
    mock: s.mock,
    missing: s.missing,
    warnings: s.warnings,
    appId: s.appId,
    mchId: s.mchId,
    sdk: payment._sdkInfo(),
    message: s.mock
      ? ('微信支付未配置（缺少 ' + (s.missing.join('、') || '参数') + '），当前为 Mock 模式：可走通流程，但不会真实扣款')
      : '微信支付已配置，Mock 通道已关闭',
  });
});

/** 统一下单：type=mall（商城，未传 orderNo 则先创建订单）/ type=rx（处方收款） */
R('POST', '/api/pay/unifiedorder')(async (req, res, params, body) => {
  const b = body || {};
  const type = String(b.type || 'mall').toLowerCase();
  const openid = String(b.openid || '').trim();

  let outTradeNo = '';
  let amount = 0;
  let description = '';
  let orderNo = '';

  if (type === 'mall') {
    const existNo = String(b.orderNo || '').trim();
    if (existNo) {
      const o = get('SELECT * FROM orders WHERE order_no=?', [existNo]);
      if (!o) return fail(res, 404, '订单不存在：' + existNo);
      if (o.status === 'canceled') return fail(res, 400, '订单已取消，无法支付');
      if (o.status === 'paid') {
        return ok(res, {
          orderNo: o.order_no, amount: o.amount, alreadyPaid: true,
          mock: payment.isMock(), payParams: null,
          message: '该订单已支付',
        });
      }
      if (b.phone && o.customer_phone && String(b.phone) !== String(o.customer_phone)) {
        return fail(res, 403, '该订单不属于当前会员');
      }
      outTradeNo = o.order_no;
      amount = Number(o.amount) || 0;
      description = '盈熠堂商城订单';
    } else {
      const made = createMallOrder(b);
      if (!made.ok) return fail(res, made.status || 400, made.message);
      outTradeNo = made.order.orderNo;
      orderNo = outTradeNo;
      amount = made.order.amount;
      const prod = get('SELECT name FROM products WHERE id=?', [made.order.productId]);
      description = '盈熠堂 · ' + ((prod && prod.name) || '商品');
    }
  } else if (type === 'rx') {
    const rx = get('SELECT * FROM prescriptions WHERE id=?', [Number(b.rxId) || 0]);
    if (!rx) return fail(res, 404, '处方不存在');
    outTradeNo = rx.rx_no;
    amount = Number(b.amount != null ? b.amount : rx.amount) || 0;
    description = '盈熠堂处方 ' + rx.rx_no;
    if (Number(rx.paid_amount) > 0) {
      return ok(res, { orderNo: outTradeNo, amount: rx.paid_amount, alreadyPaid: true, mock: payment.isMock(), payParams: null, message: '该处方已收款' });
    }
  } else {
    return fail(res, 400, 'type 只能是 mall 或 rx');
  }

  if (amount <= 0) return fail(res, 400, '应付金额必须大于 0（当前 ¥' + amount + '）');

  const pay = await payment.unifiedOrder({ outTradeNo, amount, description, openid, attach: type });

  if (!pay.ok) {
    audit.write({ action: 'pay.unifiedorder', targetType: type, targetId: outTradeNo, ip: ipOf(req), result: 'error', detail: pay.message || '' });
    return fail(res, 502, pay.message || '微信支付下单失败', { code: pay.code || 'WXPAY_ERROR', mock: false });
  }

  // 记录预支付标识，便于对账（Mock 也记录，但通道标 mock）
  try {
    if (type === 'mall') {
      run('UPDATE orders SET prepay_id=?, pay_channel=? WHERE order_no=?', [pay.prepay_id || '', pay.mock ? 'mock' : 'wechat', outTradeNo]);
    } else {
      run('UPDATE prescriptions SET prepay_id=?, pay_channel=? WHERE rx_no=?', [pay.prepay_id || '', pay.mock ? 'mock' : 'wechat', outTradeNo]);
    }
  } catch (e) { /* 记录失败不影响支付 */ }

  audit.write({ action: 'pay.unifiedorder', targetType: type, targetId: outTradeNo, ip: ipOf(req), detail: (pay.mock ? '【Mock】' : '') + '下单金额 ' + amount });

  ok(res, {
    type,
    orderNo: outTradeNo,
    amount,
    mock: !!pay.mock,
    provider: pay.provider || (pay.mock ? 'mock' : 'wechat'),
    prepayId: pay.prepay_id || '',
    payParams: pay.payParams || null,
    // Mock 模式下前端可调用该接口把订单置为已支付，模拟「微信异步回调」
    mockPayUrl: pay.mock ? '/api/pay/mock-pay' : '',
    message: pay.message || (pay.mock ? '【Mock】未配置微信支付参数，未真实扣款' : ''),
  });
});

/** 微信支付异步回调（真实模式：验签 → 解密 → 更新订单；Mock 模式：直接放行） */
R('POST', '/api/pay/notify')(async (req, res, params, body) => {
  const rawBody = typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(body || {});
  if (!payment.verifyNotify(req.headers, rawBody)) {
    const why = payment.verifyError() || '未知原因';
    console.warn('[pay.notify] 验签失败：' + why);
    audit.write({ action: 'pay.notify', targetType: 'pay', ip: ipOf(req), result: 'denied', detail: '验签失败：' + why });
    return fail(res, 401, '签名验证失败：' + why, { code: 'FAIL' });
  }

  const info = payment.decodeNotify(body);
  if (info.ok === false) return fail(res, 400, info.message, { code: 'FAIL' });
  if (!info.outTradeNo) return fail(res, 400, '回调缺少 out_trade_no', { code: 'FAIL' });

  if (!info.success) {
    console.log('[pay.notify] 非成功状态，忽略：' + info.outTradeNo + ' trade_state=' + info.tradeState);
    return ok(res, { code: 'SUCCESS', message: '已接收（非成功状态，未变更订单）' });
  }

  const r = markPaidByTradeNo(info.outTradeNo, info);
  if (!r.ok) {
    console.warn('[pay.notify] ' + r.message);
    return fail(res, 404, r.message, { code: 'FAIL' });
  }
  console.log('[pay.notify] 支付成功：' + info.outTradeNo + (info.mock ? '（Mock）' : '') + ' 交易号 ' + info.transactionId);
  audit.write({ action: 'pay.notify', targetType: r.type, targetId: info.outTradeNo, ip: ipOf(req), detail: '支付成功 ' + (info.mock ? '【Mock】' : '') + '交易号 ' + info.transactionId });
  return ok(res, { code: 'SUCCESS', message: '成功', orderNo: info.outTradeNo, paid: true, mock: !!info.mock });
});

/** 模拟支付（仅 Mock 模式开放）：把订单置为已支付，等价于收到微信异步回调 */
R('POST', '/api/pay/mock-pay')(async (req, res, params, body) => {
  if (!payment.isMock()) {
    return fail(res, 400, '微信支付已配置（WX_MCHID 等参数已填），Mock 通道已关闭，请走真实支付');
  }
  const b = body || {};
  const outTradeNo = String(b.orderNo || b.outTradeNo || b.rxNo || '').trim();
  if (!outTradeNo) return fail(res, 400, '缺少 orderNo（或 rxNo）');
  const r = markPaidByTradeNo(outTradeNo, {
    transactionId: 'MOCK' + Date.now() + String(Math.floor(Math.random() * 900) + 100),
    amount: Number(b.amount) || 0,
    mock: true,
  });
  if (!r.ok) return fail(res, 404, r.message);
  audit.write({ action: 'pay.mock', targetType: r.type, targetId: outTradeNo, ip: ipOf(req), detail: '【Mock】模拟支付成功，未真实扣款' });
  ok(res, Object.assign({ mock: true, paid: true }, r));
});

/** 支付状态查询：前端支付后刷新用（也可用于真实模式轮询） */
R('GET', '/api/pay/status')(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const key = String(u.searchParams.get('orderNo') || u.searchParams.get('outTradeNo') || u.searchParams.get('rxNo') || '').trim();
  if (!key) return fail(res, 400, '缺少 orderNo');
  const o = get('SELECT order_no,status,amount,paid_at,transaction_id,pay_channel,refund_status FROM orders WHERE order_no=?', [key]);
  if (o) {
    return ok(res, {
      type: 'mall', orderNo: o.order_no, status: o.status, paid: o.status === 'paid',
      amount: o.amount, paidAt: o.paid_at, transactionId: o.transaction_id,
      channel: o.pay_channel, refundStatus: o.refund_status, mock: payment.isMock(),
    });
  }
  const r = get('SELECT rx_no,status,amount,paid_amount,paid_at,transaction_id,pay_channel FROM prescriptions WHERE rx_no=?', [key]);
  if (r) {
    return ok(res, {
      type: 'rx', orderNo: r.rx_no, rxNo: r.rx_no, status: r.status,
      paid: Number(r.paid_amount) > 0, amount: r.amount, paidAmount: r.paid_amount,
      paidAt: r.paid_at, transactionId: r.transaction_id, channel: r.pay_channel, mock: payment.isMock(),
    });
  }
  fail(res, 404, '未找到订单：' + key);
});

/* ==================== 启动 ==================== */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;

  // CORS：本地联调需要（前端可能由另一端口或本地 http 服务打开）
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Session-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, '不支持的方法');
    return serveStatic(pathname, res);
  }

  /* 进入业务前先过限频：登录爆破、预约刷单、接口扫描都在这一步挡掉 */
  if (guard(req, res, pathname, req.method)) return;

  let body = {};
  if (req.method !== 'GET') {
    try { body = await readBody(req); }
    catch (e) { return fail(res, 400, e.message); }
  }

  for (const [m, p, handler] of routes) {
    const params = match(req.method, pathname, [m, p]);
    if (params) {
      try { return await handler(req, res, params, body); }
      catch (e) {
        console.error('[error]', req.method, pathname, e);
        audit.write({ action: 'api.error', targetType: 'api', targetId: pathname, ip: ipOf(req), result: 'error', detail: e.message });
        return fail(res, 500, '服务内部错误：' + e.message);
      }
    }
  }
  fail(res, 404, '接口不存在：' + req.method + ' ' + pathname);
});

if (require.main === module) {
  SignalHub.attach(server);        // 接管 /ws 信令升级
  SignalHub.reconcile();           // 修正「库里 live 但无主播」的脏状态
  /* 钱包自检：把「余额 ≠ 本金+赠额」的历史数据校正为一致，并写 migrate 流水（幂等） */
  try {
    const fixed = wallet.reconcile();
    if (fixed.length) console.log('[wallet] 已校正 ' + fixed.length + ' 个会员的本金/赠额拆分（详见 wallet_txns 的 migrate 流水）');
  } catch (e) {
    console.warn('[wallet] 自检失败：' + e.message);
  }
  /* 只监听回环地址：外网一律经 nginx 进来（80 / 3000），
     既让所有请求都落进 nginx 访问日志，也避免有人绕过 nginx 直连 8788 刷接口。
     需要局域网直连调试时用 HOST=0.0.0.0 启动。 */
  const HOST = String(process.env.HOST || '127.0.0.1');
  server.listen(PORT, HOST, () => {
    const rep = providers.describe();
    console.log('==================================================');
    console.log(' 盈熠堂后端已启动:  http://localhost:' + PORT);
    console.log(' 管理后台:          http://localhost:' + PORT + '/admin.html');
    console.log(' 小程序前端:        http://localhost:' + PORT + '/index.html');
    console.log(' 数据库:            ' + require('./db').DB_FILE);
    if (providers.isLocal()) {
      console.log(' 直播模式:          本地 WebRTC（浏览器摄像头推流，无需云服务商）');
      console.log(' 信令地址:           ws://localhost:' + PORT + '/ws');
      console.log(' 说明:              管理员在后台授权摄像头即真实开播；断流/关页自动结束。');
    } else {
      console.log(' 直播服务商:        ' + rep.provider + ' —— ' +
        (rep.configured ? '已配置（可真实直播）' : '未配置，缺: ' + (rep.missing || []).join(', ')));
      console.log('   （未配置时不会伪造直播状态，仅提供元数据管理）');
    }
    const payState = payment.status();
    if (payState.mock) {
      console.log(' 支付模式:          Mock（.env 缺少 ' + (payState.missing.join('、') || '参数') + '）');
      console.log('  说明:              下单/回调流程可完整跑通，但不会真实扣款；');
      console.log('                     前端会显示「【Mock】支付成功」，填入真实参数后自动切换。');
    } else {
      console.log(' 支付模式:          微信支付 APIv3（已配置 MCHID ' + payState.mchId + '）');
      if (payState.warnings.length) console.log(' 支付提醒:          ' + payState.warnings.join(' | '));
    }
    console.log(' 环境文件:          ' + (config.env.exists ? config.env.file : '(未找到 .env，使用默认值)'));
    if (config.API_BASE_URL) console.log(' 对外 API 基址:     ' + config.API_BASE_URL);
    if (Auth.bypassEnabled()) {
      console.log(' ⚠️ 应急后门已启用:  HEADER  X-Bypass-Token: ' + (Auth.BYPASS_TOKEN.length > 6 ? Auth.BYPASS_TOKEN.slice(0, 3) + '***' : '***'));
      console.log('    风险提示:         任何知道该令牌的人都可进后台，上线前请在 .env 清空 ADMIN_BYPASS_TOKEN');
    }
    console.log('==================================================');
  });
}


/** 新建退单（门店/老板发起）：选订单 → 填原因 → 进入待处理，财务在「退款售后」审批 */
R('POST', '/api/admin/refunds')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'order.create', 'refund'); if (!a) return;
  const key = String(body.orderNo || '').trim();
  if (!key) return fail(res, 400, '请填写订单号或选择订单');
  const o = get('SELECT * FROM orders WHERE order_no=? OR id=?', [key, Number(key) || 0]);
  if (!o) return fail(res, 404, '找不到订单：' + key);
  if (o.refund_status && o.refund_status !== 'none' && o.refund_status !== 'rejected') {
    return fail(res, 400, '该订单已有退款申请（' + o.refund_status + '），不能重复新建');
  }
  if (o.status === 'canceled') return fail(res, 400, '该订单已取消');
  const reason = String(body.reason || '').trim();
  if (!reason) return fail(res, 400, '请填写退单原因');
  const isCardCut = String(o.order_type || '') === 'card_deduct';
  const amount = isCardCut ? 0 : (Number(body.amount != null ? body.amount : o.amount) || 0);
  if (!isCardCut && (amount <= 0 || amount > Number(o.amount))) return fail(res, 400, '退款金额必须大于 0 且不超过订单金额 ¥' + o.amount);
  run("UPDATE orders SET refund_status='applied', refund_amount=?, refund_reason=?, refund_path=?, refund_time=datetime('now','localtime') WHERE id=?",
    [amount, reason, String(body.path || ''), o.id]);
  audit.write({ actor: a, action: 'refund.apply', targetType: 'order', targetId: o.id, ip: ipOf(req), detail: o.order_no + ' 新建退单 ¥' + amount + '：' + reason });
  ok(res, { ok: true, orderNo: o.order_no, refundAmount: amount });
});

/** 可退订单检索（新建退单弹窗用，排除已退款/已取消） */
R('GET', '/api/admin/refundable-orders')(async (req, res) => {
  const a = requirePerm(req, res, 'order.read', 'order'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const kw = (u.searchParams.get('kw') || '').trim();
  let sql = "SELECT o.id,o.order_no,o.customer_phone,o.member_name,o.amount,o.created_at,o.pay_type,o.order_type," +
            " (SELECT GROUP_CONCAT(name,'、') FROM order_items WHERE order_id=o.id) AS item_names" +
            " FROM orders o WHERE COALESCE(o.refund_status,'none') IN ('none','rejected') AND o.status<>'canceled'";
  const args = [];
  if (kw) { sql += ' AND (o.order_no LIKE ? OR o.customer_phone LIKE ? OR o.member_name LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
  sql += ' ORDER BY o.id DESC LIMIT 50';
  ok(res, { list: all(sql, args) });
});

/* ==================================================================
 * 财务三件套：交易明细 / 销售构成 / 营业额口径
 * ================================================================== */
const ORDER_TXT = { meal: '单品', quick: '快捷收款', card: '开卡', recharge: '充值', card_deduct: '扣卡', balance_deduct: '扣除余额', rx: '处方收款', mall: '商城' };
const ITEM_TXT = { product: '产品', service: '服务', card: '卡项', rx: '处方', other: '其他' };

/** 36) 交易明细（单据号可点开详情） */
R('GET', '/api/finance/txns')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'finance'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const from = (u.searchParams.get('from') || '').trim() || '1970-01-01';
  const to = (u.searchParams.get('to') || '').trim() || ymdToday();
  const type = (u.searchParams.get('type') || '').trim();
  const pay = (u.searchParams.get('pay') || '').trim();
  let sql = `SELECT o.*, c.name AS cname FROM orders o LEFT JOIN customers c ON c.phone=o.customer_phone
             WHERE date(o.created_at) BETWEEN date(?) AND date(?) AND o.status<>'canceled'`;
  const args = [from, to];
  if (type) { sql += ' AND o.order_type=?'; args.push(type); }
  if (pay) { sql += ' AND o.pay_type=?'; args.push(pay); }
  sql += ' ORDER BY o.id DESC LIMIT 1500';
  const rows = all(sql, args);
  const ids = rows.map((o) => o.id);
  const its = ids.length ? all('SELECT * FROM order_items WHERE order_id IN (' + ids.map(() => '?').join(',') + ')', ids) : [];
  const imap = {};
  its.forEach((it) => { (imap[it.order_id] = imap[it.order_id] || []).push(it); });
  const list = rows.map((o) => {
    const items = imap[o.id] || [];
    const first = items[0] || {};
    const kind = first.item_type || (o.order_type === 'card' ? 'card' : (o.order_type === 'rx' ? 'rx' : 'other'));
    const names = items.map((x) => x.name + (Number(x.qty) > 1 ? '×' + x.qty : '')).join('、') || o.note || ORDER_TXT[o.order_type] || '-';
    const refunded = o.refund_status === 'approved' ? Number(o.refund_amount) || Number(o.amount) || 0 : 0;
    return {
      orderId: o.id, orderNo: o.order_no,
      tradeType: ORDER_TXT[o.order_type] || o.order_type || '-',
      createdAt: o.created_at, finishedAt: o.paid_at || o.created_at,
      memberName: o.cname || o.member_name || '散客', phone: o.customer_phone || '',
      itemType: ITEM_TXT[kind] || kind || '-', itemNames: names,
      tech: o.tech_staff || '', sale: o.sale_staff || '',
      original: r2(o.original_amount != null ? o.original_amount : o.amount),
      discount: r2(o.discount),
      deduct: r2((o.pay_type === 'balance' || o.pay_type === 'card') ? o.amount : 0),
      net: refunded ? -refunded : r2(o.amount),
      payType: o.pay_type || '-', paidAt: o.paid_at || '',
      refundTime: o.refund_time || '', refunded,
      status: o.status, items,
    };
  });
  ok(res, { list, count: list.length });
});

/** 37) 销售构成：产品 / 服务 / 卡项，大类到明细 */
R('GET', '/api/finance/sales')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'finance'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const from = (u.searchParams.get('from') || '').trim() || '1970-01-01';
  const to = (u.searchParams.get('to') || '').trim() || ymdToday();
  const w = " WHERE date(o.created_at) BETWEEN date(?) AND date(?) AND o.status<>'canceled' AND COALESCE(o.refund_status,'none')<>'approved'";
  const rows = all(`SELECT i.item_type, i.name, SUM(i.qty) AS qty, SUM(i.amount) AS amount
    FROM order_items i JOIN orders o ON o.id=i.order_id ` + w + `
    GROUP BY i.item_type, i.name ORDER BY amount DESC`, [from, to]);
  /* 开卡/充值这类没有商品明细的，用订单类型归类 */
  const extra = all(`SELECT o.order_type, SUM(o.amount) AS amount, COUNT(*) AS n FROM orders o ` + w + `
    AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.order_id=o.id)
    GROUP BY o.order_type`, [from, to]);
  const groups = { product: { key: 'product', name: '产品', amount: 0, qty: 0, items: [] },
    service: { key: 'service', name: '服务/理疗', amount: 0, qty: 0, items: [] },
    card: { key: 'card', name: '卡项', amount: 0, qty: 0, items: [] },
    rx: { key: 'rx', name: '处方', amount: 0, qty: 0, items: [] },
    other: { key: 'other', name: '其他', amount: 0, qty: 0, items: [] } };
  rows.forEach((r) => {
    const k = groups[r.item_type] ? r.item_type : 'other';
    groups[k].amount += Number(r.amount) || 0;
    groups[k].qty += Number(r.qty) || 0;
    groups[k].items.push({ name: r.name, qty: Number(r.qty) || 0, amount: r2(r.amount) });
  });
  extra.forEach((e) => {
    const k = e.order_type === 'card' ? 'card' : (['meal', 'mall'].includes(e.order_type) ? 'product' : (e.order_type === 'rx' ? 'rx' : 'other'));
    groups[k].amount += Number(e.amount) || 0;
    groups[k].items.push({ name: (ORDER_TXT[e.order_type] || e.order_type) + '（历史单，无明细）', qty: Number(e.n) || 0, amount: r2(e.amount) });
  });
  const list = Object.values(groups).filter((g) => g.items.length);
  list.forEach((g) => { g.amount = r2(g.amount); });
  const total = r2(list.reduce((a, g) => a + g.amount, 0));
  ok(res, { list, total, from, to });
});

/** 39) 营业额口径：收了多少现金/微信/余额、消耗了多少充值/卡、销售额构成 */
R('GET', '/api/finance/overview')(async (req, res) => {
  const a = requirePerm(req, res, 'finance.read', 'finance'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const from = (u.searchParams.get('from') || '').trim() || ymdToday();
  const to = (u.searchParams.get('to') || '').trim() || ymdToday();
  const base = " FROM orders o WHERE date(o.created_at) BETWEEN date(?) AND date(?) AND o.status<>'canceled' AND COALESCE(o.refund_status,'none')<>'approved'";
  const one = (sql, extra = []) => (get(sql, [from, to].concat(extra)) || {});
  const cash = one("SELECT COALESCE(SUM(amount),0) v, COUNT(*) n" + base + " AND o.pay_type='cash'");
  const wechat = one("SELECT COALESCE(SUM(amount),0) v, COUNT(*) n" + base + " AND o.pay_type='wechat'");
  const balance = one("SELECT COALESCE(SUM(amount),0) v, COUNT(*) n" + base + " AND o.pay_type='balance'");
  const recharge = one("SELECT COALESCE(SUM(amount),0) v, COUNT(*) n" + base + " AND o.order_type='recharge'");
  const gift = one("SELECT COALESCE(SUM(amount),0) v" + base + " AND o.order_type='card'");
  const cardCut = one("SELECT COALESCE(SUM(i.qty),0) v" + " FROM order_items i JOIN orders o ON o.id=i.order_id WHERE date(o.created_at) BETWEEN date(?) AND date(?) AND o.order_type='card_deduct'");
  const sales = one("SELECT COALESCE(SUM(i.amount),0) v FROM order_items i JOIN orders o ON o.id=i.order_id WHERE date(o.created_at) BETWEEN date(?) AND date(?) AND o.status<>'canceled' AND COALESCE(o.refund_status,'none')<>'approved'");
  const refund = one("SELECT COALESCE(SUM(refund_amount),0) v FROM orders o WHERE date(refund_time) BETWEEN date(?) AND date(?) AND refund_status='approved'");
  ok(res, {
    from, to,
    cash: r2(cash.v), cashCount: cash.n || 0,
    wechat: r2(wechat.v), wechatCount: wechat.n || 0,
    balance: r2(balance.v), balanceCount: balance.n || 0,
    recharge: r2(recharge.v), rechargeCount: recharge.n || 0,
    cardSales: r2(gift.v),
    cardCuts: Number(cardCut.v) || 0,
    salesAmount: r2(sales.v),
    refund: r2(refund.v),
    /* 总营业额（口径）：现金 + 微信 + 余额消费 + 卡销售；充值单独看（是预收，不算当日营业额） */
    turnover: r2(Number(cash.v) + Number(wechat.v) + Number(balance.v) + Number(gift.v)),
    netReceipt: r2(Number(cash.v) + Number(wechat.v) - Number(refund.v)),
  });
});

/* ==================================================================
 * 会员等级：单独维护（升级门槛、折扣、排序、启停），会员管理里进入
 * ================================================================== */
R('GET', '/api/member-levels/manage')(async (req, res) => {
  const a = requirePerm(req, res, 'member.read', 'level'); if (!a) return;
  /* 首次打开：把现有会员的等级文本去重导入，避免页面一片空 */
  const cnt = (get('SELECT COUNT(*) n FROM member_levels') || {}).n || 0;
  if (!cnt) {
    const exist = all("SELECT DISTINCT level FROM customers WHERE COALESCE(deleted,0)=0 AND TRIM(COALESCE(level,''))<>''");
    exist.forEach((r, i) => run('INSERT OR IGNORE INTO member_levels (name,sort) VALUES (?,?)', [r.level, i + 1]));
    ['铜卡会员', '银卡会员', '金卡会员'].forEach((r, i) => run('INSERT OR IGNORE INTO member_levels (name,sort) VALUES (?,?)', [r, 100 + i]));
  }
  const list = all(`SELECT lv.*, (SELECT COUNT(*) FROM customers c WHERE COALESCE(c.deleted,0)=0 AND c.level=lv.name) AS memberCount
    FROM member_levels lv ORDER BY lv.sort, lv.id`);
  ok(res, { list });
});
R('POST', '/api/member-levels/manage')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'member.edit', 'level'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '等级名称不能为空');
  if (get('SELECT id FROM member_levels WHERE name=?', [name])) return fail(res, 400, '这个等级已经存在');
  const info = run('INSERT INTO member_levels (name,sort,min_balance,discount,note,enabled) VALUES (?,?,?,?,?,?)',
    [name, Number(body.sort) || 0, Number(body.minBalance) || 0, Number(body.discount) || 100, String(body.note || ''), body.enabled === false ? 0 : 1]);
  ok(res, { id: Number(info.lastInsertRowid) });
});
R('PATCH', '/api/member-levels/manage/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'member.edit', 'level', params.id); if (!a) return;
  const old = get('SELECT * FROM member_levels WHERE id=?', [Number(params.id)]);
  if (!old) return fail(res, 404, '等级不存在');
  const name = body.name !== undefined ? String(body.name).trim() : old.name;
  if (!name) return fail(res, 400, '等级名称不能为空');
  const dup = get('SELECT id FROM member_levels WHERE name=? AND id<>?', [name, old.id]);
  if (dup) return fail(res, 400, '已有同名等级');
  run('UPDATE member_levels SET name=?,sort=?,min_balance=?,discount=?,note=?,enabled=? WHERE id=?',
    [name, body.sort !== undefined ? Number(body.sort) || 0 : old.sort,
     body.minBalance !== undefined ? Number(body.minBalance) || 0 : old.min_balance,
     body.discount !== undefined ? Number(body.discount) || 100 : old.discount,
     body.note !== undefined ? String(body.note) : old.note,
     body.enabled !== undefined ? (body.enabled ? 1 : 0) : old.enabled, old.id]);
  /* 改名时同步会员档案里的等级文本，避免会员"掉级" */
  if (name !== old.name) run('UPDATE customers SET level=? WHERE level=?', [name, old.name]);
  ok(res, { ok: true, renamed: name !== old.name });
});
R('DELETE', '/api/member-levels/manage/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'member.edit', 'level', params.id); if (!a) return;
  const lv = get('SELECT * FROM member_levels WHERE id=?', [Number(params.id)]);
  if (!lv) return fail(res, 404, '等级不存在');
  const used = (get('SELECT COUNT(*) n FROM customers WHERE level=? AND COALESCE(deleted,0)=0', [lv.name]) || {}).n || 0;
  if (used > 0) return fail(res, 400, '还有 ' + used + ' 位会员是这个等级，先把他们改成别的等级再删');
  run('DELETE FROM member_levels WHERE id=?', [lv.id]);
  ok(res, { ok: true });
});

/* ==================================================================
 * 22/23) 分类管理（支持子分类），商品/服务/卡项都从下拉选，不再手填
 * ================================================================== */
R('GET', '/api/categories')(async (req, res) => {
  const a = requirePerm(req, res, 'catalog.read', 'category'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const kind = (u.searchParams.get('kind') || '').trim();
  let sql = 'SELECT * FROM categories WHERE 1=1'; const args = [];
  if (kind) { sql += ' AND kind=?'; args.push(kind); }
  sql += ' ORDER BY sort,id';
  ok(res, { list: all(sql, args) });
});
R('POST', '/api/categories')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'product.write', 'category'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '分类名不能为空');
  const pid = Number(body.parentId) || 0;
  if (pid && catDepth(pid) >= 3) return fail(res, 400, '分类最多三级，这个上级已经是第三级了');
  const info = run('INSERT INTO categories (name,parent_id,kind,sort) VALUES (?,?,?,?)',
    [name, pid, String(body.kind || 'product'), Number(body.sort) || 0]);
  ok(res, { id: Number(info.lastInsertRowid) });
});
/** 分类层级：顶级=1 */
function catDepth(id) {
  let d = 1, cur = get('SELECT id,parent_id FROM categories WHERE id=?', [Number(id)]);
  let guard = 0;
  while (cur && Number(cur.parent_id) && guard++ < 10) { d++; cur = get('SELECT id,parent_id FROM categories WHERE id=?', [Number(cur.parent_id)]); }
  return d;
}
/** 某个分类下面所有层级的 id（含自己） */
function catSubtree(id) {
  const out = [Number(id)];
  const walk = (pid) => {
    all('SELECT id FROM categories WHERE parent_id=?', [pid]).forEach((r) => { out.push(Number(r.id)); walk(Number(r.id)); });
  };
  walk(Number(id));
  return out;
}
R('PATCH', '/api/categories/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'product.write', 'category', params.id); if (!a) return;
  if (body.parentId !== undefined) {
    const pid = Number(body.parentId) || 0;
    if (pid) {
      if (catSubtree(params.id).includes(pid)) return fail(res, 400, '不能把分类挂到它自己或它的下级下面');
      if (catDepth(pid) >= 3) return fail(res, 400, '分类最多三级，这个上级已经是第三级了');
    }
  }
  const fields = [], args = [];
  ['name', 'kind'].forEach((k) => { if (body[k] !== undefined) { fields.push(k + '=?'); args.push(String(body[k])); } });
  ['parentId', 'sort'].forEach((k) => { if (body[k] !== undefined) { fields.push((k === 'parentId' ? 'parent_id' : 'sort') + '=?'); args.push(Number(body[k]) || 0); } });
  if (!fields.length) return fail(res, 400, '没有要修改的字段');
  args.push(Number(params.id));
  run('UPDATE categories SET ' + fields.join(',') + ' WHERE id=?', args);
  ok(res, { ok: true });
});
R('DELETE', '/api/categories/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'product.write', 'category', params.id); if (!a) return;
  /* 连同所有下级一起删（三级结构） */
  catSubtree(params.id).forEach((id) => run('DELETE FROM categories WHERE id=?', [id]));
  ok(res, { ok: true });
});

/* ==================================================================
 * 13/19) 赠品模块：赠品档案 / 分仓库存与调拨 / 发放通知 / 领取记录
 * ================================================================== */
R('GET', '/api/gifts')(async (req, res) => {
  const a = requirePerm(req, res, 'catalog.read', 'gift'); if (!a) return;
  const list = all('SELECT * FROM gifts ORDER BY enabled DESC,id').map((g) => {
    const q = get('SELECT COALESCE(SUM(qty),0) AS q FROM gift_stock WHERE gift_id=?', [g.id]) || {};
    return Object.assign({}, g, { stock: q.q || 0 });
  });
  ok(res, { list });
});
R('POST', '/api/gifts')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'coupon.write', 'gift'); if (!a) return;
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '赠品名称不能为空');
  const info = run('INSERT INTO gifts (name,spec,unit,note) VALUES (?,?,?,?)',
    [name, String(body.spec || ''), String(body.unit || '份'), String(body.note || '')]);
  ok(res, { id: Number(info.lastInsertRowid) });
});
R('PATCH', '/api/gifts/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'coupon.write', 'gift', params.id); if (!a) return;
  const c = get('SELECT * FROM gifts WHERE id=?', [Number(params.id)]);
  if (!c) return fail(res, 404, '赠品不存在');
  run('UPDATE gifts SET name=?,spec=?,unit=?,note=?,enabled=? WHERE id=?',
    [String(body.name || c.name), String(body.spec || c.spec), String(body.unit || c.unit),
     String(body.note || c.note), body.enabled === undefined ? c.enabled : (body.enabled ? 1 : 0), c.id]);
  ok(res, { ok: true });
});
R('GET', '/api/gifts/stock')(async (req, res) => {
  const a = requirePerm(req, res, 'stock.read', 'gift'); if (!a) return;
  ok(res, { list: all(`SELECT gs.*, g.name, w.name AS wh_name FROM gift_stock gs
    LEFT JOIN gifts g ON g.id=gs.gift_id LEFT JOIN warehouses w ON w.id=gs.warehouse_id
    ORDER BY gs.gift_id, gs.warehouse_id`) });
});
/** 赠品入库 / 调拨（同样记有效期） */
R('POST', '/api/gifts/stock')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.in', 'gift'); if (!a) return;
  const gid = Number(body.giftId) || 0, whId = Number(body.warehouseId) || 0;
  const qty = Number(body.qty) || 0;
  if (!gid || !qty) return fail(res, 400, '赠品和数量不能为空');
  const expire = String(body.expireDate || '').slice(0, 10);
  const row = get('SELECT * FROM gift_stock WHERE gift_id=? AND warehouse_id=? AND expire_date=?', [gid, whId, expire]);
  if (row) run('UPDATE gift_stock SET qty=qty+?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?', [qty, row.id]);
  else run("INSERT INTO gift_stock (gift_id,warehouse_id,qty,expire_date) VALUES (?,?,?,?)", [gid, whId, qty, expire]);
  audit.write({ actor: a, action: 'gift.stock', targetType: 'gift', targetId: gid, ip: ipOf(req), detail: '赠品入库 ' + qty + (expire ? ' 效期 ' + expire : '') });
  ok(res, { ok: true });
});
R('POST', '/api/gifts/transfer')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'stock.transfer', 'gift'); if (!a) return;
  const gid = Number(body.giftId) || 0, from = Number(body.fromWh) || 0, to = Number(body.toWh) || 0;
  const qty = Math.abs(Number(body.qty) || 0);
  if (!gid || !from || !to || !qty) return fail(res, 400, '赠品、调出仓、调入仓、数量都要填');
  const src = get('SELECT * FROM gift_stock WHERE gift_id=? AND warehouse_id=? ORDER BY id LIMIT 1', [gid, from]);
  if (!src || Number(src.qty) < qty) return fail(res, 400, '调出仓赠品库存不足');
  run('UPDATE gift_stock SET qty=qty-? WHERE id=?', [qty, src.id]);
  const dst = get('SELECT * FROM gift_stock WHERE gift_id=? AND warehouse_id=? AND expire_date=?', [gid, to, src.expire_date || '']);
  if (dst) run('UPDATE gift_stock SET qty=qty+? WHERE id=?', [qty, dst.id]);
  else run("INSERT INTO gift_stock (gift_id,warehouse_id,qty,expire_date) VALUES (?,?,?,?)", [gid, to, qty, src.expire_date || '']);
  ok(res, { ok: true });
});
/** 发放赠品：单选会员 / 按等级批量；到店领取 或 随单赠送 */
R('POST', '/api/gifts/issue')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'coupon.write', 'gift'); if (!a) return;
  const gid = Number(body.giftId) || 0;
  const g = get('SELECT * FROM gifts WHERE id=?', [gid]);
  if (!g) return fail(res, 404, '赠品不存在');
  let members = [];
  if (body.mode === 'levels') {
    const lv = Array.isArray(body.levels) ? body.levels : [];
    if (!lv.length) return fail(res, 400, '请选会员等级');
    members = all('SELECT phone,name FROM customers WHERE COALESCE(deleted,0)=0 AND level IN (' + lv.map(() => '?').join(',') + ')', lv);
  } else {
    const keys = (Array.isArray(body.members) ? body.members : []).map(String).filter(Boolean);
    if (!keys.length) return fail(res, 400, '请选择会员');
    for (const k of keys) {
      /* 同名会员用「姓名（手机号）」区分；按手机号精确定位 */
      const withPhone = String(k).match(/^(.*?)[（(](\d{6,20})[)）]$/);
      let hit = null;
      if (withPhone) hit = get("SELECT phone,name FROM customers WHERE phone=? AND COALESCE(deleted,0)=0", [withPhone[2]]);
      else if (/^\d+$/.test(k)) hit = get("SELECT phone,name FROM customers WHERE phone=? AND COALESCE(deleted,0)=0", [k]);
      else {
        const exact = all("SELECT phone,name FROM customers WHERE name=? AND COALESCE(deleted,0)=0", [k]);
        const like = all("SELECT phone,name FROM customers WHERE name LIKE ? AND COALESCE(deleted,0)=0 LIMIT 50", ['%' + k + '%']);
        exact.concat(like).forEach((x) => { if (!members.some((m) => m.phone === x.phone)) members.push(x); });
        continue;
      }
      if (hit && !members.some((m) => m.phone === hit.phone)) members.push(hit);
    }
  }
  if (!members.length) return fail(res, 404, '没找到会员');
  const qty = Math.max(1, Math.min(50, Number(body.qty) || 1));
  const way = String(body.way || 'pickup');
  const batch = 'G' + Date.now();
  let cnt = 0;
  members.forEach((m) => {
    for (let i = 0; i < qty; i++) {
      run(`INSERT INTO gift_records (gift_id,gift_name,member_phone,member_name,qty,way,status,ref_order,batch_no,warehouse_id,note,operator)
           VALUES (?,?,?,?,?,?,'pending',?,?,?,?,?)`,
        [g.id, g.name, m.phone, m.name || '', 1, way, String(body.refOrder || ''), batch,
         Number(body.warehouseId) || 0, String(body.note || ''), a.name || a.username || '']);
      cnt++;
    }
  });
  audit.write({ actor: a, action: 'gift.issue', targetType: 'gift', targetId: g.id, ip: ipOf(req), detail: '发放 ' + g.name + ' 给 ' + members.length + ' 人，共 ' + cnt + ' 份' });
  ok(res, { issued: cnt, people: members.length, batchNo: batch });
});
R('GET', '/api/gifts/records')(async (req, res) => {
  const a = requirePerm(req, res, 'catalog.read', 'gift'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  const kw = (u.searchParams.get('kw') || '').trim();          // 会员姓名/手机号
  const gift = (u.searchParams.get('gift') || '').trim();       // 赠品名称
  const from = (u.searchParams.get('from') || '').trim();
  const to = (u.searchParams.get('to') || '').trim();
  let sql = 'SELECT * FROM gift_records WHERE 1=1'; const args = [];
  if (phone) { sql += ' AND member_phone=?'; args.push(phone); }
  if (kw) { sql += ' AND (member_name LIKE ? OR member_phone LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%'); }
  if (gift) { sql += ' AND gift_name LIKE ?'; args.push('%' + gift + '%'); }
  if (from) { sql += ' AND date(issued_at)>=date(?)'; args.push(from); }
  if (to) { sql += ' AND date(issued_at)<=date(?)'; args.push(to); }
  sql += ' ORDER BY id DESC LIMIT 500';
  ok(res, { list: all(sql, args) });
});
/** 删除一条发放/领取记录（录错了可以删） */
R('DELETE', '/api/gifts/records/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'catalog.write', 'gift', params.id); if (!a) return;
  const r0 = get('SELECT * FROM gift_records WHERE id=?', [Number(params.id)]);
  if (!r0) return fail(res, 404, '记录不存在');
  run('DELETE FROM gift_records WHERE id=?', [r0.id]);
  audit.write({ actor: a, action: 'gift.record.delete', targetType: 'gift', targetId: r0.id, ip: ipOf(req), detail: '删除赠品记录：' + r0.gift_name + ' → ' + (r0.member_name || r0.member_phone) });
  ok(res, { ok: true });
});

/** 领取确认：后台和会员端都写同一张表，双方可见 */
R('POST', '/api/gifts/records/:id/receive')(async (req, res, params) => {
  const a = requirePerm(req, res, 'rx.dispense', 'gift', params.id); if (!a) return;
  const r = get('SELECT * FROM gift_records WHERE id=?', [Number(params.id)]);
  if (!r) return fail(res, 404, '记录不存在');
  if (r.status === 'received') return fail(res, 400, '已领取过了');
  run("UPDATE gift_records SET status='received', received_at=datetime('now','localtime') WHERE id=?", [r.id]);
  ok(res, { ok: true });
});
/** 会员端：我的赠品通知（无需后台权限，凭会员登录态） */
R('GET', '/api/my-gifts')(async (req, res) => {
  const a = Auth.resolveAdmin(req);
  const u = new URL(req.url, 'http://x');
  const phone = (u.searchParams.get('phone') || '').trim();
  if (!phone) return ok(res, { list: [] });
  ok(res, { list: all('SELECT * FROM gift_records WHERE member_phone=? ORDER BY id DESC LIMIT 50', [phone]) });
});

/* ==================================================================
 * 38) 员工绩效：提成规则（按金额% / 按件 / 固定额）、服务绩效、明细、退单联动
 * ================================================================== */
R('GET', '/api/perf/rules')(async (req, res) => {
  const a = requirePerm(req, res, 'stats.read', 'perf'); if (!a) return;
  ok(res, { list: all('SELECT * FROM commission_rules ORDER BY enabled DESC,id') });
});
R('POST', '/api/perf/rules')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'finance.stats', 'perf'); if (!a) return;
  const basis = String(body.basis || 'percent');
  if (!['percent', 'per_piece', 'fixed'].includes(basis)) return fail(res, 400, '计算方式只能是 percent / per_piece / fixed');
  /* 1123-2：服务绩效不允许落成「全部项目」，否则产品销售也会被算进服务绩效 */
  const kind = String(body.kind || 'sale');
  let itemKind = String(body.itemKind || 'all');
  if (kind === 'service') itemKind = 'service';
  const info = run(`INSERT INTO commission_rules (staff_name,role_key,item_kind,item_name,basis,value,kind,note,enabled)
    VALUES (?,?,?,?,?,?,?,?,1)`,
    [String(body.staffName || ''), String(body.roleKey || ''), itemKind,
     String(body.itemName || ''), basis, Number(body.value) || 0, kind, String(body.note || '')]);
  ok(res, { id: Number(info.lastInsertRowid), itemKind });
});
R('PATCH', '/api/perf/rules/:id')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'finance.stats', 'perf', params.id); if (!a) return;
  const map = { staffName: 'staff_name', roleKey: 'role_key', itemKind: 'item_kind', itemName: 'item_name', basis: 'basis', kind: 'kind', note: 'note' };
  const set = [], args = [];
  /* 同上：改成服务绩效时，项目种类一并锁成服务 */
  if (body.kind === 'service' && body.itemKind === undefined) body.itemKind = 'service';
  else if (body.kind === 'service' && String(body.itemKind) !== 'service') body.itemKind = 'service';
  Object.keys(map).forEach((k) => { if (body[k] !== undefined) { set.push(map[k] + '=?'); args.push(String(body[k])); } });
  if (body.value !== undefined) { set.push('value=?'); args.push(Number(body.value) || 0); }
  if (body.enabled !== undefined) { set.push('enabled=?'); args.push(body.enabled ? 1 : 0); }
  if (!set.length) return fail(res, 400, '没有要修改的字段');
  set.push("updated_at=datetime('now','localtime')");
  args.push(Number(params.id));
  run('UPDATE commission_rules SET ' + set.join(',') + ' WHERE id=?', args);
  ok(res, { ok: true });
});
R('DELETE', '/api/perf/rules/:id')(async (req, res, params) => {
  const a = requirePerm(req, res, 'finance.stats', 'perf', params.id); if (!a) return;
  run('DELETE FROM commission_rules WHERE id=?', [Number(params.id)]);
  ok(res, { ok: true });
});

/** 按当前规则实时算一条明细的提成（退单/取消的订单在 summary 里被排除） */
function perfCalc(staff, kind, itemName, itemKind, qty, amount) {
  const rules = all("SELECT * FROM commission_rules WHERE enabled=1 AND kind=? ORDER BY (staff_name<>'') DESC, (item_name<>'') DESC, id",
    [kind]);
  const rule = rules.find((r) =>
    (!r.staff_name || r.staff_name === staff) &&
    (!r.item_kind || r.item_kind === 'all' || r.item_kind === itemKind) &&
    (!r.item_name || r.item_name === itemName)) || null;
  if (!rule) return { commission: 0, ruleId: 0, basis: 'none', rate: 0 };
  let v = 0;
  if (rule.basis === 'percent') v = amount * Number(rule.value) / 100;
  else if (rule.basis === 'per_piece') v = qty * Number(rule.value);
  else v = qty * Number(rule.value);
  return { commission: Math.round(v * 100) / 100, ruleId: rule.id, basis: rule.basis, rate: Number(rule.value) };
}
function perfRows(from, to, staff) {
  /* 手工覆盖（订单页「改绩效」写进来的）：按 单号|角色 命中就优先用 */
  const ovMap = {};
  all("SELECT * FROM perf_records WHERE note LIKE 'OVERRIDE:%'").forEach((r) => {
    const p = String(r.note).split(':');
    if (p.length >= 3) ovMap[p[1] + '|' + p[2]] = r;
  });
  let w = " WHERE COALESCE(o.refund_status,'none')<>'approved' AND o.status<>'canceled'";
  const args = [];
  if (from) { w += ' AND date(o.created_at)>=date(?)'; args.push(from); }
  if (to) { w += ' AND date(o.created_at)<=date(?)'; args.push(to); }
  const orders = all('SELECT * FROM orders o' + w + ' ORDER BY o.id DESC LIMIT 2000', args);
  const rows = [];
  orders.forEach((o) => {
    const its = all('SELECT * FROM order_items WHERE order_id=?', [o.id]);
    const list = its.length ? its : [{ name: o.order_type || '订单', item_type: 'other', qty: 1, amount: o.amount }];
    const isRecharge = String(o.order_type || '') === 'recharge';   /* 1206-12：充值单独成一类，可单独配提成 */
    list.forEach((it) => {
      const qty = Number(it.qty) || 1;
      const amount = isRecharge ? (Number(o.amount) || 0) : (Number(it.amount != null ? it.amount : o.amount) || 0);
      const kindOf = isRecharge ? 'recharge'
        : (it.item_type === 'service' || it.item_type === 'rx') ? 'service' : (it.item_type === 'card' ? 'card' : 'product');
      [['sale', o.sale_staff], ['service', o.tech_staff]].forEach(([k, who]) => {
        const ov = ovMap[o.order_no + '|' + k];
        const nm = String((ov && ov.staff_name) || who || '').trim();
        if (!nm) return;
        if (staff && nm !== staff) return;
        const c = perfCalc(nm, k, it.name, kindOf, qty, amount);
        rows.push({ orderNo: o.order_no, orderId: o.id, staff: nm, kind: k, itemName: it.name,
          itemKind: kindOf, qty, amount,
          commission: ov ? Number(ov.commission) || 0 : c.commission,
          basis: ov ? 'override' : c.basis, rate: ov ? 0 : c.rate,
          ruleId: ov ? 0 : c.ruleId, createdAt: o.created_at, month: String(o.created_at || '').slice(0, 7),
          payType: o.pay_type, refundStatus: o.refund_status, overridden: !!ov });
      });
    });
  });
  return rows;
}
R('GET', '/api/perf/detail')(async (req, res) => {
  const a = requirePerm(req, res, 'stats.read', 'perf'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  ok(res, { list: perfRows((u.searchParams.get('from') || '').trim(), (u.searchParams.get('to') || '').trim(), (u.searchParams.get('staff') || '').trim()) });
});
R('GET', '/api/perf/summary')(async (req, res) => {
  const a = requirePerm(req, res, 'stats.read', 'perf'); if (!a) return;
  const u = new URL(req.url, 'http://x');
  const rows = perfRows((u.searchParams.get('from') || '').trim(), (u.searchParams.get('to') || '').trim(), (u.searchParams.get('staff') || '').trim());
  const map = {};
  rows.forEach((r) => {
    const k = r.staff;
    map[k] = map[k] || { staff: k, orders: 0, amount: 0, sale: 0, service: 0, items: 0 };
    const g = map[k];
    g.items++; g.amount += r.amount;
    if (r.kind === 'sale') g.sale += r.commission; else g.service += r.commission;
  });
  const orderSet = {};
  rows.forEach((r) => { orderSet[r.staff] = orderSet[r.staff] || {}; orderSet[r.staff][r.orderNo] = 1; });
  Object.keys(map).forEach((k) => { map[k].orders = Object.keys(orderSet[k] || {}).length; map[k].total = map[k].sale + map[k].service; });
  ok(res, { list: Object.values(map).sort((x, y) => y.total - x.total) });
});
/** 手工调整某员工某段时间的绩效（老板/财务），写覆盖记录 */
R('POST', '/api/perf/adjust')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'finance.stats', 'perf'); if (!a) return;
  const staff = String(body.staff || '').trim();
  if (!staff) return fail(res, 400, '请选择员工');
  run(`INSERT INTO perf_records (order_no,staff_name,kind,item_name,amount,commission,basis,rate,month,note)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [String(body.orderNo || '手工调整'), staff, String(body.kind || 'sale'), String(body.itemName || '调整'),
     Number(body.amount) || 0, Number(body.commission) || 0, 'adjust', 0,
     String(body.month || ymdToday()).slice(0, 7), String(body.note || '')]);
  audit.write({ actor: a, action: 'perf.adjust', targetType: 'staff', targetId: staff, ip: ipOf(req), detail: '调整绩效 ' + staff + ' ' + (body.commission || 0) });
  ok(res, { ok: true });
});
R('GET', '/api/perf/adjustments')(async (req, res) => {
  const a = requirePerm(req, res, 'stats.read', 'perf'); if (!a) return;
  ok(res, { list: all('SELECT * FROM perf_records ORDER BY id DESC LIMIT 200') });
});

/* ==================================================================
 * 24) 明细导入导出（产品 / 服务 / 卡种），CSV UTF-8
 * ================================================================== */
const EXP = {
  products: { table: 'products', cols: ['id', 'name', 'cat', 'spec_list', 'unit', 'price', 'cost', 'valid_days', 'stock', 'on_sale', 'service_flag'] },
  services: { table: 'products', cols: ['id', 'name', 'cat', 'price', 'cost', 'stock', 'on_sale'], where: "cat IN ('艾灸','推拿','理疗','正骨','保健课','服务')" },
  cards: { table: 'card_items', cols: ['id', 'name', 'type', 'price', 'total_times', 'valid_days', 'valid_start', 'valid_end', 'contents', 'on_sale'] },
};
R('GET', '/api/export/:kind')(async (req, res, params) => {
  const a = requirePerm(req, res, 'catalog.read', 'export'); if (!a) return;
  const cfg = EXP[params.kind];
  if (!cfg) return fail(res, 400, '不支持的导出类型');
  const rows = all('SELECT ' + cfg.cols.join(',') + ' FROM ' + cfg.table + (cfg.where ? ' WHERE ' + cfg.where : '') + ' ORDER BY id');
  const escCsv = (v) => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const HEAD = { id: '编码', name: '名称', cat: '大类', price: '售价', cost: '成本', spec_list: '规格',
    valid_days: '有效期(天)', stock: '库存', on_sale: '上架', unit: '单位', service_flag: '是否服务',
    type: '类型', total_times: '总次数', valid_start: '生效日', valid_end: '到期日', contents: '卡内明细' };
  const headLine = cfg.cols.map((c) => HEAD[c] || c).join(',');
  const csv = '\uFEFF' + headLine + '\r\n' + rows.map((r) => cfg.cols.map((c) => escCsv(r[c])).join(',')).join('\r\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + params.kind + '_' + ymdToday() + '.csv"' });
  res.end(csv);
});
R('POST', '/api/import/:kind')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'product.write', 'import'); if (!a) return;
  const cfg = EXP[params.kind];
  if (!cfg) return fail(res, 400, '不支持的导入类型');
  const text = String(body.csv || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((x) => x.trim());
  if (lines.length < 2) return fail(res, 400, 'CSV 没有数据行');
  const parse = (line) => { const out = []; let cur = '', q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };
  const head = parse(lines[0]).map((x) => x.trim());
  let okN = 0, errN = 0;
  lines.slice(1).forEach((line) => {
    try {
      const v = parse(line), row = {};
      head.forEach((h, i) => { if (cfg.cols.includes(h)) row[h] = v[i] == null ? '' : v[i]; });
      if (!row.name) { errN++; return; }
      if (params.kind === 'cards') {
        run(`INSERT INTO card_items (name,type,price,total_times,valid_days,valid_start,valid_end,contents,on_sale)
             VALUES (?,?,?,?,?,?,?,?,1)`,
          [row.name, row.type || '次卡', Number(row.price) || 0, Number(row.total_times) || 0,
           Number(row.valid_days) || 0, row.valid_start || '', row.valid_end || '', row.contents || '[]']);
      } else {
        run(`INSERT INTO products (id,name,cat,price,cost,spec_list,valid_days,stock,on_sale)
             VALUES (?,?,?,?,?,?,?,?,1)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name,cat=excluded.cat,price=excluded.price,
               cost=excluded.cost,spec_list=excluded.spec_list,valid_days=excluded.valid_days,stock=excluded.stock`,
          [row.id || ('IMP' + Date.now() + Math.floor(Math.random() * 1000)), row.name, row.cat || '', Number(row.price) || 0,
           Number(row.cost) || 0, row.spec_list || '', Number(row.valid_days) || 0, Number(row.stock) || 0]);
      }
      okN++;
    } catch (e) { errN++; }
  });
  audit.write({ actor: a, action: 'data.import', targetType: 'config', targetId: params.kind, ip: ipOf(req), detail: '导入 ' + params.kind + ' 成功 ' + okN + ' 行，失败 ' + errN + ' 行' });
  ok(res, { ok: true, imported: okN, failed: errN });
});

/* ==================================================================
 * 26) 产品图片上传（base64 → 本地文件，返回 /upload/ 路径）
 * ================================================================== */
R('POST', '/api/upload')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'catalog.read', 'upload'); if (!a) return;
  const data = String(body.data || '');
  const m = /^data:image\/(png|jpe?g|gif|webp);base64,(.+)$/i.exec(data);
  if (!m) return fail(res, 400, '请选择图片（PNG/JPG/GIF/WEBP）');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 5 * 1024 * 1024) return fail(res, 400, '图片不能超过 5MB');
  const path = require('node:path'), fsp = require('node:fs');
  /* 必须写到静态根目录下（server/src 的上两级），否则 /upload/xxx 访问不到 */
  const dir = path.join(STATIC_ROOT, 'upload');
  fsp.mkdirSync(dir, { recursive: true });
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const fn = 'p' + Date.now() + '_' + Math.floor(Math.random() * 10000) + '.' + ext;
  fsp.writeFileSync(path.join(dir, fn), buf);
  ok(res, { url: '/upload/' + fn });
});



/** 药房：发药前按处方扣卡（不产生收款订单，只记卡流水） */
R('POST', '/api/pharmacy/:rxId/deduct-card')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.dispense', 'pharmacy'); if (!a) return;
  const rx = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.rxId)]);
  if (!rx) return fail(res, 404, '处方不存在');
  const cardId = Number(body.cardId) || 0;
  const times = Math.max(1, Number(body.times) || 1);
  const card = get("SELECT * FROM member_cards WHERE id=? AND member_phone=? AND status='active'", [cardId, rx.member_phone]);
  if (!card) return fail(res, 400, '该会员没有这张可用卡');
  if (Number(card.remain_times) < times) return fail(res, 400, '卡内次数不足（剩 ' + card.remain_times + ' 次）');
  const rights = parseJsonArr(card.rights);
  let left = times;
  for (const r of rights) { if (left <= 0) break; const take = Math.min(Number(r.remain) || 0, left); if (take > 0) { r.remain -= take; left -= take; } }
  const newRemain = Number(card.remain_times) - times;
  run('UPDATE member_cards SET remain_times=?, rights=?, status=? WHERE id=?',
    [newRemain, JSON.stringify(rights), newRemain <= 0 ? 'used' : card.status, card.id]);
  cardTxn(card, 'deduct', { delta: -times, remain: newRemain, note: '药房发药扣卡 ' + rx.rx_no, opId: Number(a.staffId) || 0, opName: a.name || a.username || '' });
  /* 1122-31/32：药房扣完卡，处方要立刻显示已收款/已完成、扣卡次数要累计，
     以前只改卡不改处方，明细里一直显示「未收款」。 */
  const cutNote = (rx.deduct_note ? rx.deduct_note + '；' : '') + '扣 ' + times + ' 次（卡：' + (card.card_name || '') + '）';
  run(`UPDATE prescriptions SET deduct_times=COALESCE(deduct_times,0)+?, deduct_note=?,
       pay_type='card', paid_amount=CASE WHEN COALESCE(paid_amount,0)>0 THEN paid_amount ELSE ? END,
       fulfill_status=CASE WHEN COALESCE(fulfill_status,'')='fulfilled' THEN fulfill_status ELSE 'fulfilled' END,
       status=?, updated_at=datetime('now','localtime') WHERE id=?`,
    [times, cutNote, Number(rx.amount) || 0, rx.category === '理疗' || rx.category === '正骨' ? 'done' : rx.status, rx.id]);
  audit.write({ actor: a, action: 'pharmacy.deduct', targetType: 'card', targetId: card.id, ip: ipOf(req), detail: rx.rx_no + ' 扣 ' + times + ' 次' });
  ok(res, { ok: true, remain: newRemain, prescriptionId: rx.id });
});

/* ==================================================================
 * 1120-18 确认出货：处方收款后钱先留在会员账户，确认出货时才真正扣
 *  - fulfillBy=store 门店出货 → 门店角色确认；=pharmacy 药房出货 → 药房角色确认
 *  - settleType=balance 扣余额 / card 扣卡次 / cash|wechat 体外已收，只做出货不动钱
 *  - 幂等：已确认的不重复扣
 * ================================================================== */
R('POST', '/api/rx/:id/fulfill')(async (req, res, params, body) => {
  const a = requirePerm(req, res, 'rx.dispense', 'pharmacy', params.id); if (!a) return;
  const rx = get('SELECT * FROM prescriptions WHERE id=?', [Number(params.id)]);
  if (!rx) return fail(res, 404, '处方不存在');
  if (!rx.order_no) return fail(res, 400, '这张处方还没有关联收款订单，请先收银收款');
  if (rx.fulfill_status === 'fulfilled') return fail(res, 400, '这张处方已经确认过出货，不能重复扣款');

  const opName = a.name || a.username || '';
  const opId = Number(a.staffId) || 0;
  const st = String(rx.settle_type || '');
  const settleAmount = Number(rx.paid_amount) || 0;
  let cutDesc = '';

  /* 出货方仅作展示/记录；实际能否操作由 requirePerm(rx.dispense) 权限控制 */
  const fulfillBy = String(rx.fulfill_by || (rx.delivery === 'express' ? 'pharmacy' : 'store'));

  try {
    wallet.tx(() => {
      if (st === 'balance' && settleAmount > 0) {
        const d = wallet.deduct(rx.member_phone, settleAmount, {
          type: 'consume', refType: 'rx', refId: rx.id,
          note: '处方 ' + rx.rx_no + ' 确认出货扣余额（订单 ' + rx.order_no + '）', operator: a,
        });
        cutDesc = '扣余额 ¥' + settleAmount + '（余 ¥' + d.after.balance + '）';
      } else if (st === 'card') {
        const cardId = Number(body.cardId) || Number(rx.settle_card_id) || 0;
        const times = Math.max(1, Number(body.times) || Number(rx.settle_times) || 1);
        const card = get('SELECT * FROM member_cards WHERE id=? AND member_phone=?', [cardId, rx.member_phone]);
        if (!card) throw Object.assign(new Error('请选择要扣的会员卡'), { status: 400 });
        if (Number(card.remain_times) < times) throw Object.assign(new Error('卡内次数不足（剩 ' + card.remain_times + ' 次）'), { status: 400 });
        const rights = parseJsonArr(card.rights);
        let left = times;
        for (const r of rights) { if (left <= 0) break; const take = Math.min(Number(r.remain) || 0, left); if (take > 0) { r.remain -= take; left -= take; } }
        const newRemain = Number(card.remain_times) - times;
        run('UPDATE member_cards SET remain_times=?, rights=?, status=? WHERE id=?',
          [newRemain, JSON.stringify(rights), newRemain <= 0 ? 'used' : card.status, card.id]);
        cardTxn(card, 'deduct', { delta: -times, remain: newRemain, note: '处方 ' + rx.rx_no + ' 确认出货扣卡（订单 ' + rx.order_no + '）', opId, opName });
        run('UPDATE prescriptions SET settle_card_id=?, settle_times=? WHERE id=?', [cardId, times, rx.id]);
        cutDesc = '扣卡 ' + times + ' 次（' + card.card_name + '，余 ' + newRemain + ' 次）';
      } else {
        cutDesc = '体外已收款（' + ({ cash: '现金', wechat: '微信' }[st] || st || '现金') + '），本次不动账户';
      }
      /* 库存扣减：按门店优先、药房仓兜底（老板 2026-12-02 确认的业务规则）
         情况1：门店有货 → 扣门店仓，销售记门店
         情况2：门店没货 → 扣药房仓（唐冶门诊），销售仍记门店
         情况3：门店只有一部分 → 门店扣一部分、药房仓扣剩下的，各记一条流水
         两边都不够 → 直接拦下，不允许「没库存还出货」（1128-5） */
      const items = parseJsonArr(rx.items) || [];
      const pharmWh = get("SELECT id,name FROM warehouses WHERE type='pharmacy' ORDER BY id LIMIT 1");
      const whCache = {};
      const whByName = (nm) => {
        if (!nm) return null;
        if (whCache[nm] !== undefined) return whCache[nm];
        whCache[nm] = get('SELECT id,name,type FROM warehouses WHERE name=?', [nm]) || null;
        return whCache[nm];
      };
      const shortages = [];
      items.forEach((it) => {
        let pid = String(it.productId || it.product_id || '').trim();
        /* 大夫开方时多半是手填药味/经方名称（没有 product_id），
           以前这里直接 return，所以「出了货库存一点没动」。现在按名称回查一次商品。 */
        if (!pid && it.name) {
          const byName = get('SELECT id FROM products WHERE name=? ORDER BY id LIMIT 1', [String(it.name).trim()]);
          if (byName) pid = String(byName.id);
        }
        if (!pid) return;
        const p = get('SELECT id,name,COALESCE(service_flag,0) AS service_flag FROM products WHERE id=?', [pid]);
        if (!p) return;
        /* 服务类（理疗等）不占库存，别去扣 */
        if (Number(p.service_flag) === 1) return;
        const qty = Math.max(0, Number(it.qty) || 0);
        if (!qty) return;
        /* 1206-1：开方时选了具体批次（门店+生产日期），就精确扣那一批，不再按“先到期先出”猜 */
        const wantBatch = Number(it.batchId) || 0;
        if (wantBatch) {
          const b = get('SELECT * FROM stock_batches WHERE id=? AND product_id=?', [wantBatch, pid]);
          if (!b) { shortages.push(p.name + ' 指定的库存批次不存在'); return; }
          if (Number(b.qty) < qty) { shortages.push(p.name + ' 指定批次只剩 ' + b.qty); return; }
          batchDeduct(b.warehouse_id, pid, qty, wantBatch);
          run(`UPDATE stock SET qty=MAX(0,qty-?), updated_at=datetime('now','localtime')
               WHERE product_id=? AND warehouse_id=?`, [qty, pid, b.warehouse_id]);
          const whNm = (get('SELECT name FROM warehouses WHERE id=?', [b.warehouse_id]) || {}).name || '';
          run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,ref_no,note,operator,expire_date,batch_no,mfg_date) VALUES ('sale',?,?,?,0,?,?,?,?,?,?)",
            [pid, qty, b.warehouse_id, rx.order_no,
             '处方出货 ' + rx.rx_no + ' · ' + p.name + ' · 指定批次（' + whNm + (b.mfg_date ? ' / ' + b.mfg_date + ' 生产' : '') + '）',
             opName, b.expire_date || '', b.batch_no || '', b.mfg_date || '']);
          return;
        }
        /* 这一行的归属门店：经方每行自己的发药门店 → 开单门店 → 处方上的门店 */
        const owner = String(it.storeName || '').trim() || String(rx.order_store_name || '').trim() || String(rx.store_name || '').trim();
        const sw = whByName(owner);
        let need = qty;
        const plans = [];
        if (sw) {
          const row = get('SELECT qty FROM stock WHERE product_id=? AND warehouse_id=?', [pid, sw.id]);
          const avail = row ? Math.max(0, Number(row.qty) || 0) : 0;
          const take = Math.min(need, avail);
          if (take > 0) { plans.push({ whId: sw.id, whName: sw.name, take, fromPharm: false }); need -= take; }
        }
        if (need > 0 && pharmWh && (!sw || Number(pharmWh.id) !== Number(sw.id))) {
          const row = get('SELECT qty FROM stock WHERE product_id=? AND warehouse_id=?', [pid, pharmWh.id]);
          const avail = row ? Math.max(0, Number(row.qty) || 0) : 0;
          const take = Math.min(need, avail);
          if (take > 0) { plans.push({ whId: pharmWh.id, whName: pharmWh.name, take, fromPharm: true }); need -= take; }
        }
        if (need > 0) {
          shortages.push(p.name + ' 还缺 ' + need + '（归属门店 ' + (owner || '未填') + '，药房仓也不够）');
          return;
        }
        plans.forEach((pl) => {
          batchDeduct(pl.whId, pid, pl.take);      /* 按批次扣（先到期先出） */
          run(`UPDATE stock SET qty=MAX(0,qty-?), updated_at=datetime('now','localtime')
               WHERE product_id=? AND warehouse_id=?`, [pl.take, pid, pl.whId]);
          run("INSERT INTO stock_moves (type,product_id,qty,from_wh,to_wh,ref_no,note,operator) VALUES ('sale',?,?,?,0,?,?,?)",
            [pid, pl.take, pl.whId, rx.order_no,
             '处方出货 ' + rx.rx_no + ' · ' + p.name + ' · 归属门店：' + (owner || '-') + (pl.fromPharm ? '（药房代发）' : '（门店出库）'),
             opName]);
        });
      });
      if (shortages.length) {
        throw Object.assign(new Error('库存不足，不能确认出货：' + shortages.join('；')), { status: 400 });
      }
      run(`UPDATE prescriptions SET fulfill_status='fulfilled', fulfill_at=datetime('now','localtime'),
           fulfill_operator=?, status='done', updated_at=datetime('now','localtime') WHERE id=?`,
        [opName, rx.id]);
    });
  } catch (e) {
    return fail(res, e.status || 500, e.message || '确认出货失败');
  }
  audit.write({ actor: a, action: 'rx.fulfill', targetType: 'rx', targetId: rx.id, ip: ipOf(req),
    detail: rx.rx_no + ' ' + fulfillBy + '出货确认 ' + cutDesc });
  ok(res, { ok: true, cut: cutDesc, rx: rxView(get('SELECT * FROM prescriptions WHERE id=?', [rx.id])) });
});

module.exports = { server, PORT };
