/**
 * 本地 WebRTC 信令中转 + 直播真实状态管理（零依赖，仅用 ws + node:sqlite）。
 *
 * 设计原则（绝不伪造直播）：
 *  - 直播间的 status 只由本模块根据【是否真有主播端连上信令并发来媒体协商】来翻转；
 *  - 主播端点击「开始直播」如果只是点了按钮、但摄像头没授权 / 没连上信令，后端绝不会标记为「直播中」；
 *  - 主播端断开（关摄像头、关页面、断网）即视为结束，后端把 status 切回 ended 并通知所有观众；
 *  - 观众人数直接来自真实在线的 WebSocket 连接计数。
 *
 * 角色：
 *  - broadcaster：后台 admin.html，凭管理员会话令牌接入，需通过 ownerGuard（主播只能推自己的直播间）
 *  - viewer：前端 index.html / index(2).html，凭 roomId 接入，无需登录（观看是公开的）
 *
 * 信令协议（JSON，经 /ws 转发，按 roomId + 目标 clientId 路由）：
 *  join {role, roomId, token?}
 *  joined {role, roomId, viewerCount, viewerList?}
 *  broadcaster-online / broadcaster-offline
 *  viewer-join {id} / viewer-leave {id}
 *  offer {toViewer, sdp} / answer {toBroadcaster, sdp} / ice {toViewer?|toBroadcaster?, candidate}
 *  danmaku {text, name} —— 房间内广播给所有观众和主播（≤60 字，≥300ms 一条）
 *  force-ended（后台点「结束直播」时主动通知主播端关闭）
 *  error {message}
 */
'use strict';
const { WebSocketServer } = require('ws');
const { get, all, run } = require('./db');
const Auth = require('./auth');

const rooms = new Map();   // roomId -> { broadcasters: Map(clientId -> ws), viewers: Map(clientId -> ws) }
let wss = null;
let nextId = 1;
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function setLive(roomId) {
  run(`UPDATE live_rooms SET status='live', started_at=COALESCE(started_at,?), updated_at=? WHERE id=?`,
    [now(), now(), roomId]);
}
function setEnded(roomId) {
  run(`UPDATE live_rooms SET status='ended', ended_at=?, updated_at=? WHERE id=?`, [now(), now(), roomId]);
}

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* 忽略单条发送失败 */ }
  }
}

/** 查询某直播间真实状态（供 provider.local 与公开接口使用） */
function roomState(streamName) {
  const r = get('SELECT id,status FROM live_rooms WHERE stream_name=?', [streamName]);
  if (!r) return { exists: false, live: false, viewerCount: 0 };
  const room = rooms.get(r.id);
  const live = !!(room && room.broadcasters.size > 0);
  const viewerCount = room ? room.viewers.size : 0;
  return { exists: true, live, viewerCount, status: r.status, roomId: r.id };
}

/** 全网真实在线观众总数（用于统计） */
function totalViewers() {
  let n = 0;
  for (const rm of rooms.values()) n += rm.viewers.size;
  return n;
}

function attach(httpServer) {
  wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname !== '/ws') {
      // 非信令请求：礼貌关闭，避免挂起
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnect(ws, u));
  });
  return wss;
}

function onConnect(ws, u) {
  ws._id = nextId++;
  ws._role = null;
  ws._roomId = null;
  ws._streamName = null;
  ws.on('message', (buf) => {
    let m;
    try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    handle(ws, m);
  });
  ws.on('close', () => onDisconnect(ws));
  ws.on('error', () => { /* 错误统一在 close 处理 */ });
}

/* ---------- 弹幕 ---------- */
const DM_MIN_MS = 300;          // 单连接最小发送间隔，防刷屏
const DM_MAX_LEN = 60;          // 单条弹幕最大字数
const dmLast = new WeakMap();   // ws -> 上次发言时间

/** 房间内广播弹幕：所有观众 + 所有主播都能收到（主播端用它在后台显示互动） */
function relayDanmaku(ws, room, m) {
  const text = String(m.text == null ? '' : m.text).trim();
  if (!text) return;
  if (text.length > DM_MAX_LEN) { send(ws, { type: 'error', message: '弹幕最多 ' + DM_MAX_LEN + ' 字' }); return; }
  const t = Date.now();
  const last = dmLast.get(ws) || 0;
  if (t - last < DM_MIN_MS) { send(ws, { type: 'error', message: '说得有点快，稍等一下' }); return; }
  dmLast.set(ws, t);

  const payload = {
    type: 'danmaku',
    text,
    name: String(m.name || ''),
    role: ws._role || 'viewer',
    from: ws._id,
    at: t
  };
  for (const v of room.viewers.values()) send(v, payload);
  for (const b of room.broadcasters.values()) send(b, payload);
}

function handle(ws, m) {
  if (m.type !== 'join') {
    const room = rooms.get(ws._roomId);
    if (!room) return;
    // 信令转发
    if (m.type === 'offer' && m.toViewer != null) {
      send(room.viewers.get(m.toViewer), { type: 'offer', fromBroadcaster: ws._id, sdp: m.sdp });
    } else if (m.type === 'answer' && m.toBroadcaster != null) {
      send(room.broadcasters.get(m.toBroadcaster), { type: 'answer', fromViewer: ws._id, sdp: m.sdp });
    } else if (m.type === 'ice') {
      if (m.toViewer != null) send(room.viewers.get(m.toViewer), { type: 'ice', fromBroadcaster: ws._id, candidate: m.candidate });
      if (m.toBroadcaster != null) send(room.broadcasters.get(m.toBroadcaster), { type: 'ice', fromViewer: ws._id, candidate: m.candidate });
    } else if (m.type === 'danmaku') {
      relayDanmaku(ws, room, m);
    }
    return;
  }

  // —— join ——
  const roomId = Number(m.roomId);
  const rm = get('SELECT * FROM live_rooms WHERE id=?', [roomId]);
  if (!rm) { send(ws, { type: 'error', message: '直播间不存在' }); return ws.terminate(); }
  ws._roomId = roomId;
  ws._streamName = rm.stream_name;

  let room = rooms.get(roomId);
  if (!room) { room = { broadcasters: new Map(), viewers: new Map() }; rooms.set(roomId, room); }

  if (m.role === 'broadcaster') {
    const admin = Auth.resolveAdminByToken(String(m.token || ''));
    if (!admin) { send(ws, { type: 'error', message: '未登录或会话已过期' }); return ws.terminate(); }
    if (!Auth.scopeOwnerOk(admin, rm)) { send(ws, { type: 'error', message: '主播只能推流自己名下的直播间' }); return ws.terminate(); }
    ws._role = 'broadcaster';
    // 先把新连接登记进去，再踢旧的：否则旧连接 close 时 broadcasters 为空，会误把房间置为 ended。
    room.broadcasters.set(ws._id, ws);
    // 同一房间只允许一条主播连接：把旧的「僵尸」踢掉。
    // 否则后台开关一次开播面板就会残留一条 ws，观众被路由到已死的那条 → 永远收不到 offer → 黑屏。
    for (const [oldId, oldWs] of [...room.broadcasters.entries()]) {
      if (oldId === ws._id) continue;
      send(oldWs, { type: 'force-ended', reason: 'replaced' });
      try { oldWs.close(); } catch (e) { /* 忽略 */ }
      room.broadcasters.delete(oldId);
    }
    setLive(roomId);           // 真正有主播连接上来，才标记为直播中
    send(ws, { type: 'joined', role: 'broadcaster', roomId, id: ws._id, viewerCount: room.viewers.size, viewerList: [...room.viewers.keys()] });
    // 新主播接管：通知所有观众重新协商（清掉指向旧连接的 PC）
    for (const v of room.viewers.values()) {
      send(v, { type: 'broadcaster-offline' });
      send(v, { type: 'broadcaster-online', viewerCount: room.viewers.size });
    }
  } else {
    ws._role = 'viewer';
    room.viewers.set(ws._id, ws);
    send(ws, { type: 'joined', role: 'viewer', roomId, id: ws._id, viewerCount: room.viewers.size });
    for (const b of room.broadcasters.values()) send(b, { type: 'viewer-join', id: ws._id });
    send(ws, { type: room.broadcasters.size > 0 ? 'broadcaster-online' : 'broadcaster-offline', viewerCount: room.viewers.size });
  }
}

function onDisconnect(ws) {
  const room = rooms.get(ws._roomId);
  if (!room) return;
  if (ws._role === 'broadcaster') {
    room.broadcasters.delete(ws._id);
    if (room.broadcasters.size === 0) {
      setEnded(ws._roomId);     // 主播全掉了 = 真结束
      for (const v of room.viewers.values()) send(v, { type: 'broadcaster-offline' });
    }
  } else if (ws._role === 'viewer') {
    room.viewers.delete(ws._id);
    for (const b of room.broadcasters.values()) send(b, { type: 'viewer-leave', id: ws._id });
  }
  if (room.broadcasters.size === 0 && room.viewers.size === 0) rooms.delete(ws._roomId);
}

/** 后台点「结束直播」或重启时对某直播间强制结束：踢掉主播、通知观众、置 ended */
function forceEnd(roomId) {
  const room = rooms.get(roomId);
  if (room) {
    for (const b of room.broadcasters.values()) send(b, { type: 'force-ended' });
    for (const v of room.viewers.values()) send(v, { type: 'broadcaster-offline' });
    rooms.delete(roomId);
  }
  setEnded(roomId);
}

/** 启动时把「库里是 live 但没有任何主播连接」的房间修正为 ended（防止数据库与内存不一致） */
function reconcile() {
  const live = all('SELECT id FROM live_rooms WHERE status=?', ['live']);
  for (const r of live) {
    const room = rooms.get(r.id);
    if (!room || room.broadcasters.size === 0) setEnded(r.id);
  }
}

module.exports = { attach, roomState, totalViewers, forceEnd, reconcile };
