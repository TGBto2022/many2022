/**
 * 极简 HTTP 层（仅用 node:http，零依赖）：JSON 输出、请求体解析、静态文件、路由匹配。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const STATIC_ROOT = path.join(__dirname, '..', '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
const ok = (res, data, extra) => sendJson(res, 200, Object.assign({ ok: true }, data, extra || {}));
const fail = (res, status, message, extra) => sendJson(res, status, Object.assign({ ok: false, message }, extra || {}));

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD') return resolve({});
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      // 放宽到 10MB：处方照片以 base64 上传（前端已压缩），2MB 不够用
      if (raw.length > 10 * 1024 * 1024) { reject(new Error('请求体过大（上限 10MB）')); req.destroy(); }
    });
    req.on('end', () => {
      req.rawBody = raw;          // 微信支付回调验签需要「原始报文」，不能被重新序列化
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch (e) { reject(new Error('请求 JSON 解析失败: ' + e.message)); }
    });
    req.on('error', reject);
  });
}

/** 路由匹配：['GET','/api/x/:id'] */
function match(method, urlPathname, route) {
  const [m, p] = route;
  if (m !== method) return null;
  const rs = p.split('/').filter(Boolean);
  const us = urlPathname.split('/').filter(Boolean);
  if (rs.length !== us.length) return null;
  const params = {};
  for (let i = 0; i < rs.length; i++) {
    if (rs[i].startsWith(':')) params[rs[i].slice(1)] = decodeURIComponent(us[i]);
    else if (rs[i] !== us[i]) return null;
  }
  return params;
}

/* 静态服务禁止访问的目录/文件：
   - server/  ：源码 + .env（含微信支付密钥）+ 依赖
   - data/    ：SQLite 业务库（会员手机号、余额等隐私）
   - 所有点号开头的文件/目录（.env / .git / .gitignore ...）
   只允许 upload/ 对外开放（处方照片、课件）。 */
const DENY_DIRS = ['/server', '/data', '/test', '/logs'];

function isDenied(rel) {
  const segs = rel.split('/').filter(Boolean);
  if (!segs.length) return false;
  if (segs.some((s) => s.charAt(0) === '.')) return true;
  const p = '/' + segs.join('/').toLowerCase();
  return DENY_DIRS.some((d) => p === d || p.startsWith(d + '/'));
}

function serveStatic(urlPathname, res) {
  let rel = decodeURIComponent(urlPathname);
  if (rel === '/' || rel === '') rel = '/admin.html';
  // 免后缀别名：/index、/admin、/m-admin → .html；/products、/customers、/stats → .js
  rel = rel.replace(/^\/(index|admin|m-admin|pharmacy)\/?$/i, '/$1.html')
           .replace(/^\/(products|customers|stats)\/?$/i, '/$1.js');
  // 敏感路径一律 404（不暴露是否存在，避免被探测）
  if (isDenied(rel)) { fail(res, 404, '未找到'); return; }
  // 防目录穿越
  const full = path.normalize(path.join(STATIC_ROOT, rel));
  if (!full.startsWith(STATIC_ROOT)) { fail(res, 403, '禁止访问'); return; }
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) { fail(res, 404, '未找到: ' + rel); return; }
  const ext = path.extname(full).toLowerCase();
  const body = fs.readFileSync(full);
  // HTML/JS 严禁缓存：否则改完页面刷新还是旧代码，排查时极容易被误导（这个坑踩过一次）
  const noCache = (ext === '.html' || ext === '.js' || ext === '.css');
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': noCache ? 'no-store, no-cache, must-revalidate' : 'public, max-age=86400',
    ...(noCache ? { Pragma: 'no-cache', Expires: '0' } : {})
  });
  res.end(body);
}

module.exports = { sendJson, ok, fail, readBody, match, serveStatic, STATIC_ROOT };
