/**
 * 微信支付 APIv3 · 封装层（配置化 + Mock 降级）
 *
 * 设计原则（不做假）：
 *  1) .env 缺少任一必需参数 → 进入 Mock 模式：unifiedOrder 返回 { mock:true, prepay_id:'mock_123' }
 *     并明确标记 mock，绝不冒充真实支付成功；前端据此走"模拟支付"分支。
 *  2) 参数齐全 → Mock 逻辑自动失效，真实调用微信 /v3/pay/transactions/jsapi。
 *  3) verifyNotify：Mock 模式直接返回 true；真实模式必须验签（平台证书），验不过一律 false（fail closed）。
 *
 * 依赖：wechatpay-node-v3（官方 SDK）。当平台证书未配置导致 SDK 无法实例化时，
 *      自动退回内置签名实现（仅用 node:crypto），保证「填了商户私钥就能下单」。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const config = require('../config');

const WXPAY_HOST = 'api.mch.weixin.qq.com';
const JSAPI_PATH = '/v3/pay/transactions/jsapi';
const MOCK_PREPAY_ID = 'mock_123';

/** 当前支付状态（供接口返回给前端 / 后台） */
function status() {
  return {
    configured: config.wechatPay.configured,
    mock: config.wechatPay.mock,
    missing: config.wechatPay.missing.slice(),
    warnings: config.wechatPay.warnings.slice(),
    appId: config.wx.appId,
    mchId: config.wx.mchId,
  };
}

const isMock = () => config.wechatPay.mock;

/* ---------------- 基础工具 ---------------- */
const nonce = (n) => crypto.randomBytes(n || 16).toString('hex');
const rsaSign = (message, privateKey) => crypto.createSign('RSA-SHA256').update(message, 'utf8').sign(privateKey, 'base64');

let _privateKey = null;
function privateKey() {
  if (_privateKey) return _privateKey;
  const p = config.wx.privateKeyPath;
  if (!p || !fs.existsSync(p)) throw new Error('商户私钥不存在：' + (p || '(未配置 WX_PRIVATE_KEY_PATH)'));
  _privateKey = fs.readFileSync(p, 'utf8');
  return _privateKey;
}

/** Authorization: WECHATPAY2-SHA256-RSA2048 ... */
function buildAuthorization(method, urlPath, bodyStr) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nc = nonce(16);
  const message = [method, urlPath, ts, nc, bodyStr || ''].join('\n') + '\n';
  const signature = rsaSign(message, privateKey());
  return 'WECHATPAY2-SHA256-RSA2048 ' + [
    'mchid="' + config.wx.mchId + '"',
    'nonce_str="' + nc + '"',
    'signature="' + signature + '"',
    'timestamp="' + ts + '"',
    'serial_no="' + config.wx.serialNo + '"',
  ].join(',');
}

function httpsPostJson(urlPath, bodyObj, headers) {
  const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: WXPAY_HOST,
      path: urlPath,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        Accept: 'application/json',
        'User-Agent': 'yingyitang-server/1.0',
      }, headers || {}),
      timeout: 15000,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch (e) { data = { raw: raw }; }
        resolve({ statusCode: res.statusCode, data });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('微信支付接口超时（15s）')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** 小程序 / JSAPI 调起支付所需的签名参数 */
function buildPayParams(prepayId) {
  const timeStamp = String(Math.floor(Date.now() / 1000));
  const nonceStr = nonce(16);
  const pkg = 'prepay_id=' + prepayId;
  const message = [config.wx.appId, timeStamp, nonceStr, pkg].join('\n') + '\n';
  return {
    appId: config.wx.appId,
    timeStamp,
    nonceStr,
    package: pkg,
    signType: 'RSA',
    paySign: rsaSign(message, privateKey()),
  };
}

/* ---------------- 可选：官方 SDK 路径 ---------------- */
let _sdk = null;
let _sdkTried = false;
let _sdkError = '';

/**
 * SDK 需要「平台证书/微信支付公钥」作为 publicKey 才能实例化；
 * 没有平台证书时返回 null，交由内置签名实现处理（下单不依赖平台证书）。
 */
function getSdk() {
  if (_sdkTried) return _sdk;
  _sdkTried = true;
  try {
    if (!config.wx.platformCertPath || !fs.existsSync(config.wx.platformCertPath)) {
      _sdkError = '未配置平台证书，跳过 SDK，使用内置签名';
      return null;
    }
    const WxPay = require('wechatpay-node-v3');
    _sdk = new WxPay({
      appid: config.wx.appId,
      mchid: config.wx.mchId,
      serial_no: config.wx.serialNo,           // 商户证书序列号（非平台证书序列号）
      publicKey: fs.readFileSync(config.wx.platformCertPath),
      privateKey: Buffer.from(privateKey()),
      key: config.wx.apiV3Key,                 // APIv3 密钥，用于解密回调
    });
    return _sdk;
  } catch (e) {
    _sdkError = e.message;
    _sdk = null;
    return null;
  }
}

/* ---------------- 核心：下单 ---------------- */
function mockResult(order) {
  return {
    ok: true,
    mock: true,
    prepay_id: MOCK_PREPAY_ID,
    prepayId: MOCK_PREPAY_ID,
    payParams: {
      appId: 'mock_appid',
      timeStamp: String(Math.floor(Date.now() / 1000)),
      nonceStr: nonce(16),
      package: 'prepay_id=' + MOCK_PREPAY_ID,
      signType: 'RSA',
      paySign: 'mock_sign_' + nonce(8),
    },
    outTradeNo: order.outTradeNo || order.out_trade_no || '',
    amount: order.amount,
    message: '当前为 Mock 模式（.env 未配置 WX_MCHID 等参数），未发起真实微信支付',
  };
}

/**
 * 统一下单（JSAPI / 小程序）
 * @param {object} order { outTradeNo, amount, description, openid, attach }
 * @returns {Promise<object>} { ok, mock, prepay_id, payParams }
 */
async function unifiedOrder(order) {
  const o = order || {};
  const outTradeNo = String(o.outTradeNo || o.out_trade_no || '');
  const amount = Number(o.amount) || 0;

  // 未配置 → Mock
  if (isMock()) return mockResult({ outTradeNo, amount });

  if (!outTradeNo) return { ok: false, mock: false, message: '缺少商户订单号 outTradeNo' };
  if (amount <= 0) return { ok: false, mock: false, message: '支付金额必须大于 0' };
  if (!o.openid) {
    return {
      ok: false, mock: false,
      code: 'OPENID_REQUIRED',
      message: '真实微信支付需要 openid（小程序登录后由 wx.login 换取），当前请求未携带',
    };
  }

  const params = {
    description: String(o.description || '盈熠堂订单').slice(0, 120),
    out_trade_no: outTradeNo,
    notify_url: config.wx.notifyUrl,
    amount: { total: Math.round(amount * 100), currency: 'CNY' },
    payer: { openid: String(o.openid) },
  };
  if (o.attach) params.attach = String(o.attach).slice(0, 120);

  // 1) 优先官方 SDK
  const sdk = getSdk();
  if (sdk) {
    try {
      const r = await sdk.transactions_jsapi(params);
      if (r && r.status === 200 && r.data && r.data.package) {
        return {
          ok: true, mock: false, provider: 'sdk',
          prepay_id: String(r.data.package).replace('prepay_id=', ''),
          prepayId: String(r.data.package).replace('prepay_id=', ''),
          payParams: {
            appId: r.data.appId, timeStamp: r.data.timeStamp, nonceStr: r.data.nonceStr,
            package: r.data.package, signType: r.data.signType, paySign: r.data.paySign,
          },
        };
      }
      return {
        ok: false, mock: false, provider: 'sdk',
        code: (r && r.data && (r.data.code || r.data.error_code)) || 'WXPAY_ERROR',
        message: (r && r.data && (r.data.message || r.data.error_description)) || ('微信支付返回异常 HTTP ' + (r && r.status)),
      };
    } catch (e) {
      // SDK 不可用时回退内置实现（不因 SDK 的兼容问题阻断下单）
      _sdkError = e.message;
    }
  }

  // 2) 内置签名实现
  try {
    const bodyStr = JSON.stringify(params);
    const auth = buildAuthorization('POST', JSAPI_PATH, bodyStr);
    const r = await httpsPostJson(JSAPI_PATH, params, { Authorization: auth });
    if (r.statusCode === 200 && r.data && r.data.prepay_id) {
      return {
        ok: true, mock: false, provider: 'crypto',
        prepay_id: r.data.prepay_id, prepayId: r.data.prepay_id,
        payParams: buildPayParams(r.data.prepay_id),
      };
    }
    return {
      ok: false, mock: false, provider: 'crypto',
      code: (r.data && (r.data.code || r.data.error_code)) || 'WXPAY_ERROR',
      message: (r.data && (r.data.message || r.data.error_description)) || ('微信支付返回 HTTP ' + r.statusCode),
    };
  } catch (e) {
    return { ok: false, mock: false, provider: 'crypto', message: '调用微信支付失败：' + e.message };
  }
}

/* ---------------- 核心：回调验签 ---------------- */
/**
 * 校验微信支付回调签名。
 * @param {object} headers 原始请求头（需含 wechatpay-timestamp / nonce / signature / serial）
 * @param {string|object} body 原始请求体字符串（必须是未经重新序列化的原文）或对象
 * @returns {boolean} true=通过
 */
function verifyNotify(headers, body) {
  // Mock 模式：没有真实回调，直接放行（配合 /api/pay/mock-pay 使用）
  if (isMock()) return true;

  const h = headers || {};
  const get = (k) => String(h[k] || h[k.toLowerCase()] || h[k.toUpperCase()] || '');
  const timestamp = get('wechatpay-timestamp');
  const nonceStr = get('wechatpay-nonce');
  const signature = get('wechatpay-signature');
  const serial = get('wechatpay-serial');

  if (!timestamp || !nonceStr || !signature) {
    lastVerifyError = '缺少微信支付签名头（wechatpay-timestamp/nonce/signature）';
    return false;
  }
  // 防重放：5 分钟之外的报文一律拒绝
  const skew = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(skew) || skew > 300) {
    lastVerifyError = '回调时间戳超出允许范围（' + timestamp + '）';
    return false;
  }

  const certPath = config.wx.platformCertPath;
  if (!certPath || !fs.existsSync(certPath)) {
    lastVerifyError = '未配置微信支付平台证书（WX_PLATFORM_CERT_PATH），无法验签，已拒绝该回调';
    return false;
  }

  const bodyStr = typeof body === 'string' ? body : JSON.stringify(body || {});
  const message = timestamp + '\n' + nonceStr + '\n' + bodyStr + '\n';
  try {
    const publicKey = fs.readFileSync(certPath, 'utf8');
    const okSign = crypto.createVerify('RSA-SHA256').update(message, 'utf8').verify(publicKey, signature, 'base64');
    if (!okSign) lastVerifyError = '签名校验不通过（serial=' + (serial || '未提供') + '）';
    return okSign;
  } catch (e) {
    lastVerifyError = '验签异常：' + e.message;
    return false;
  }
}

let lastVerifyError = '';
const verifyError = () => lastVerifyError;

/** 解密回调 resource（AEAD_AES_256_GCM） */
function decryptResource(resource) {
  const r = resource || {};
  const key = Buffer.from(config.wx.apiV3Key, 'utf8');
  const data = Buffer.from(String(r.ciphertext || ''), 'base64');
  const authTag = data.subarray(data.length - 16);
  const ciphertext = data.subarray(0, data.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(r.nonce || ''), 'utf8'));
  decipher.setAuthTag(authTag);
  decipher.setAAD(Buffer.from(String(r.associated_data || ''), 'utf8'));
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

/**
 * 解析回调内容（不负责验签；验签请先调用 verifyNotify）
 * @returns {object} { outTradeNo, transactionId, amount, success, tradeState, attach, raw }
 */
function decodeNotify(body) {
  const b = body || {};
  if (isMock()) {
    // Mock 模式：允许直接传字段（/api/pay/mock-pay 内部用）
    return {
      mock: true,
      outTradeNo: String(b.outTradeNo || b.out_trade_no || ''),
      transactionId: String(b.transactionId || b.transaction_id || ('MOCK' + Date.now())),
      amount: Number(b.amount) || 0,
      success: true,
      tradeState: 'SUCCESS',
      attach: String(b.attach || ''),
      raw: b,
    };
  }
  let payload = b;
  if (b.resource && b.resource.ciphertext) {
    try { payload = decryptResource(b.resource); }
    catch (e) { return { ok: false, message: '回调报文解密失败：' + e.message }; }
  }
  const amountTotal = payload.amount && (payload.amount.total != null ? payload.amount.total : payload.amount.payer_total);
  return {
    mock: false,
    outTradeNo: String(payload.out_trade_no || ''),
    transactionId: String(payload.transaction_id || ''),
    amount: amountTotal != null ? Number(amountTotal) / 100 : 0,
    success: String(payload.trade_state || '').toUpperCase() === 'SUCCESS',
    tradeState: String(payload.trade_state || ''),
    attach: String(payload.attach || ''),
    payerOpenid: payload.payer && payload.payer.openid,
    raw: payload,
  };
}

/** 查询订单（真实模式；Mock 返回 null 由调用方走本地状态） */
async function queryOrder(outTradeNo) {
  if (isMock()) return null;
  const sdk = getSdk();
  if (sdk) {
    try {
      const r = await sdk.query({ out_trade_no: outTradeNo });
      if (r && r.status === 200) return r.data;
      return null;
    } catch (e) { /* 落到内置实现 */ }
  }
  try {
    const urlPath = '/v3/pay/transactions/out-trade-no/' + encodeURIComponent(outTradeNo) + '?mchid=' + encodeURIComponent(config.wx.mchId);
    const auth = buildAuthorization('GET', urlPath, '');
    const body = await new Promise((resolve, reject) => {
      const req = https.request({
        host: WXPAY_HOST, path: urlPath, method: 'GET',
        headers: { Authorization: auth, Accept: 'application/json', 'User-Agent': 'yingyitang-server/1.0' },
        timeout: 15000,
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { raw += d; });
        res.on('end', () => resolve({ statusCode: res.statusCode, text: raw }));
      });
      req.on('timeout', () => req.destroy(new Error('查询超时')));
      req.on('error', reject);
      req.end();
    });
    if (body.statusCode !== 200) return null;
    return JSON.parse(body.text || '{}');
  } catch (e) {
    return null;
  }
}

module.exports = {
  MOCK_PREPAY_ID,
  isMock,
  status,
  unifiedOrder,
  verifyNotify,
  verifyError,
  decodeNotify,
  buildPayParams,
  queryOrder,
  decryptResource,
  _sdkInfo: () => ({ tried: _sdkTried, loaded: !!_sdk, error: _sdkError }),
};
