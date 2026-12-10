/**
 * 直播服务商工厂 —— 面向接口，便于将来更换服务商（阿里云、网宿、自建 SRS 等）。
 *
 * 更换服务商只需：
 *   1. 在 providers/ 下新增一份实现，满足下面 LiveProvider 接口
 *   2. 在 PROVIDERS 里注册
 *   3. 把 live-config.json 的 provider 改成对应名字
 * 业务层（路由）完全不需要改动。
 *
 * 统一返回约定（不允许任何实现伪造数据）：
 *   成功：{ ok: true, ... }
 *   未配置：{ ok:false, code:'PROVIDER_NOT_CONFIGURED', missing:[...], message }
 *   失败：抛出 Error，由路由统一转成 5xx 并落审计
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { TencentCssProvider } = require('./tencentCss');
const { LocalProvider } = require('./local');

const CONFIG_FILE = path.join(__dirname, '..', '..', 'live-config.json');
const EXAMPLE_FILE = path.join(__dirname, '..', '..', 'live-config.example.json');

const PROVIDERS = {
  tencent_css: TencentCssProvider,
  local: LocalProvider,
};

let cached = null;

function loadConfig() {
  if (cached) return cached;
  let cfg = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch (e) { console.error('[live-config] 解析失败，按未配置处理:', e.message); cfg = {}; }
  } else {
    // 默认走本地 WebRTC 模式（零成本、零云服务即可真实开播），无需任何密钥
    cfg.provider = 'local';
  }
  cached = cfg;
  return cfg;
}

/** 清空缓存（修改配置后无需重启即可生效的管理接口会调用） */
function reloadConfig() { cached = null; return loadConfig(); }

function getProvider() {
  const cfg = Object.assign({ provider: 'local' }, loadConfig());
  const Impl = PROVIDERS[cfg.provider];
  if (!Impl) {
    throw new Error('未知的直播服务商: ' + cfg.provider + '，已注册: ' + Object.keys(PROVIDERS).join(', '));
  }
  return new Impl(cfg);
}

/** 当前是否为本地 WebRTC 模式（前端据此决定用 WebRTC 还是 HLS） */
function isLocal() {
  const cfg = Object.assign({ provider: 'local' }, loadConfig());
  return cfg.provider === 'local';
}

/** 给管理后台看的配置体检报告（不泄露密钥原文） */
function describe() {
  let cfg;
  try { cfg = Object.assign({ provider: 'tencent_css' }, loadConfig()); }
  catch (e) { return { provider: 'unknown', error: e.message }; }
  const Impl = PROVIDERS[cfg.provider];
  if (!Impl) return { provider: cfg.provider, error: '未注册的服务商实现' };
  const rep = new Impl(cfg).configReport();
  rep.configured = new Impl(cfg).isConfigured();
  rep.configFile = CONFIG_FILE;
  rep.configExists = fs.existsSync(CONFIG_FILE);
  return rep;
}

module.exports = { getProvider, describe, reloadConfig, loadConfig, isLocal, PROVIDERS, CONFIG_FILE, EXAMPLE_FILE };
