/**
 * 环境配置（零依赖）：读取 server/.env，合并到 process.env。
 *
 * 约定：
 *  - 进程环境变量优先于 .env（便于 systemd / Docker 注入覆盖）
 *  - 所有「生产参数」都允许留空；留空时对应能力自动降级（如微信支付 → Mock 模式）
 *  - 本模块必须在其它模块读取 process.env 之前 require（index.js 第一行）
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ENV_FILE = path.join(__dirname, '..', '.env');
const ENV_EXAMPLE = path.join(__dirname, '..', '.env.example');
const BASE_DIR = path.join(__dirname, '..');

/** 解析 KEY=VALUE 文本；支持 # 注释、空行、单双引号包裹 */
function parseEnvText(text) {
  const out = {};
  String(text || '').split(/\r?\n/).forEach((line) => {
    const s = line.trim();
    if (!s || s.charAt(0) === '#') return;
    const i = s.indexOf('=');
    if (i <= 0) return;
    const k = s.slice(0, i).trim();
    let v = s.slice(i + 1).trim();
    if (v.length >= 2) {
      const a = v.charAt(0), b = v.charAt(v.length - 1);
      if ((a === '"' && b === '"') || (a === "'" && b === "'")) v = v.slice(1, -1);
    }
    out[k] = v;
  });
  return out;
}

const fileVars = (() => {
  try { return parseEnvText(fs.readFileSync(ENV_FILE, 'utf8')); } catch (e) { return {}; }
})();

Object.keys(fileVars).forEach((k) => {
  if (process.env[k] === undefined || process.env[k] === '') process.env[k] = fileVars[k];
});

const str = (k, d) => String(process.env[k] === undefined ? (d === undefined ? '' : d) : process.env[k]).trim();
const pick = (...keys) => { for (const k of keys) { const v = str(k); if (v) return v; } return ''; };

/** 相对路径按 server/ 目录解析（.env 里写 ./certs/apiclient_key.pem 即可） */
function resolvePath(p) {
  if (!p) return '';
  return path.isAbsolute(p) ? p : path.join(BASE_DIR, p);
}

const WX = {
  appId: pick('WX_APPID'),
  appSecret: pick('WX_APPSECRET'),
  mchId: pick('WX_MCHID'),
  serialNo: pick('WX_MCH_SERIAL_NO'),
  privateKeyPath: resolvePath(pick('WX_PRIVATE_KEY_PATH')),
  platformCertPath: resolvePath(pick('WX_PLATFORM_CERT_PATH')),
  apiV3Key: pick('WX_API_V3_KEY'),
  notifyUrl: pick('WX_NOTIFY_URL'),
};

/** 真实微信支付是否可用（缺任何一项都算未配置 → Mock） */
const missing = [];
if (!WX.appId) missing.push('WX_APPID');
if (!WX.mchId) missing.push('WX_MCHID');
if (!WX.serialNo) missing.push('WX_MCH_SERIAL_NO');
if (!WX.privateKeyPath || !fs.existsSync(WX.privateKeyPath)) missing.push('WX_PRIVATE_KEY_PATH');
if (!WX.apiV3Key) missing.push('WX_API_V3_KEY');
if (!WX.notifyUrl) missing.push('WX_NOTIFY_URL');

/**
 * 平台证书不是「发起支付」的必需项（下单只需商户私钥），
 * 但回调验签必须有它；缺失时单独给出警告，不阻止进入真实模式。
 */
const warnings = [];
if (!WX.platformCertPath) warnings.push('WX_PLATFORM_CERT_PATH：未配置平台证书，支付回调验签会失败（下单仍可用）');
else if (!fs.existsSync(WX.platformCertPath)) warnings.push('WX_PLATFORM_CERT_PATH：文件不存在 ' + WX.platformCertPath);

const wxConfigured = missing.length === 0;

const API_BASE_URL = str('API_BASE_URL').replace(/\/+$/, '');

/** 由 API 基址推导 WebSocket 基址；为空则前端自行同源推导 */
const WS_BASE_URL = API_BASE_URL ? API_BASE_URL.replace(/^http/i, 'ws') : '';

const config = {
  PORT: Number(str('PORT', '8788')) || 8788,
  API_BASE_URL,
  WS_BASE_URL,
  env: {
    file: ENV_FILE,
    exampleFile: ENV_EXAMPLE,
    exists: Object.keys(fileVars).length > 0,
    keys: Object.keys(fileVars),
  },
  wx: WX,
  wechatPay: {
    configured: wxConfigured,
    mock: !wxConfigured,
    missing: missing.slice(),
    warnings: warnings.slice(),
    notifyUrl: WX.notifyUrl,
  },
};

/** 对外可公开的配置（不含任何密钥），供前端 /api/app/config 使用 */
config.publicConfig = () => ({
  apiBaseUrl: API_BASE_URL,
  wsUrl: WS_BASE_URL,
  wechatPay: {
    configured: wxConfigured,
    mock: !wxConfigured,
  },
});

module.exports = config;
