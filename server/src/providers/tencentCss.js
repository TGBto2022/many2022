/**
 * 腾讯云 · 云直播 CSS（Cloud Streaming Services）真实接入实现
 *
 * 本文件全部为【真实】实现，没有任何模拟：
 *   1. 云 API 采用官方 TC3-HMAC-SHA256 签名(v3)，服务名 live，版本 2018-08-01
 *   2. 推流/播放地址采用官方防盗链规则：txSecret = md5(Key + StreamName + txTime_hex)
 *   3. 流状态查询调用官方动作 DescribeLiveStreamState（返回 active/inactive/forbid）
 *   4. 在线流列表调用官方动作 DescribeLiveStreamOnlineList
 *
 * 【绝不伪造】未配置密钥时一律返回 ok:false + 缺失清单，由 API 层转成明确提示。
 * 观看人数类统计：官方 v3 常规接口不直接提供「实时在线/累计观看」，
 *   因此本实现类不编造数字，而是明确返回 supported:false 并说明需开通的统计接口。
 */
'use strict';
const crypto = require('node:crypto');
const https = require('node:https');

const SERVICE = 'live';
const HOST = 'live.tencentcloudapi.com';
const API_VERSION = '2018-08-01';

/** 必须配置才谈得上「真实直播」的键 */
const REQUIRED_KEYS = ['secretId', 'secretKey', 'pushDomain', 'playDomain', 'pushKey', 'playKey'];
/** 缺失也不影响基本元数据管理，但会影响部分能力 */
const OPTIONAL_KEYS = ['appName', 'region', 'bizId'];

class NotConfigured {
  constructor(missing) {
    this.ok = false;
    this.code = 'PROVIDER_NOT_CONFIGURED';
    this.missing = missing;
    this.message = '尚未配置直播服务商：缺少 ' + missing.join('、') +
      '。当前不可开始直播，也不会伪造直播状态。请配置 server/live-config.json 后重试。';
  }
}

function sha256hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
function hmac(key, data, enc) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest(enc || undefined);
}

/** 腾讯云 TC3-HMAC-SHA256 云 API 签名并发送请求 */
function tc3Request(cfg, action, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload || {});
    const timestamp = Math.floor(Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10); // UTC 日期
    const region = cfg.region || 'ap-guangzhou';

    const canonicalHeaders =
      'content-type:application/json; charset=utf-8\n' +
      'host:' + HOST + '\n';
    const signedHeaders = 'content-type;host';
    const canonicalRequest = [
      'POST', '/', '', canonicalHeaders, signedHeaders, sha256hex(body)
    ].join('\n');

    const credentialScope = date + '/' + SERVICE + '/tc3_request';
    const stringToSign = [
      'TC3-HMAC-SHA256', String(timestamp), credentialScope, sha256hex(canonicalRequest)
    ].join('\n');

    const secretDate = hmac(Buffer.from('TC3' + cfg.secretKey), date);
    const secretService = hmac(secretDate, SERVICE);
    const secretSigning = hmac(secretService, 'tc3_request');
    const signature = hmac(secretSigning, stringToSign, 'hex');

    const authorization =
      'TC3-HMAC-SHA256 Credential=' + cfg.secretId + '/' + credentialScope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;

    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Host': HOST,
      'X-TC-Action': action,
      'X-TC-Version': API_VERSION,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Region': region,
      'Authorization': authorization,
      'Content-Length': Buffer.byteLength(body),
    };

    const req = https.request({ host: HOST, method: 'POST', path: '/', timeout: 12000, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const resp = json.Response || {};
            if (resp.Error) {
              reject(new Error('腾讯云返回错误 [' + resp.Error.Code + ']: ' + resp.Error.Message));
            } else {
              resolve(resp);
            }
          } catch (e) {
            reject(new Error('解析腾讯云响应失败: ' + e.message + ' | 原文: ' + data.slice(0, 400)));
          }
        });
      });
    req.on('timeout', () => { req.destroy(new Error('调用腾讯云超时')); });
    req.on('error', (e) => reject(new Error('调用腾讯云失败: ' + e.message)));
    req.write(body);
    req.end();
  });
}

class TencentCssProvider {
  constructor(cfg) { this.name = 'tencent_css'; this.cfg = cfg || {}; }

  appName() { return this.cfg.appName || 'live'; }

  missingRequired() {
    return REQUIRED_KEYS.filter((k) => {
      const v = this.cfg[k];
      return v === undefined || v === null || String(v).trim() === '' ||
        /^[<＜].*[>＞]$/.test(String(v));   // 形如 <填这里> 视为未配置
    });
  }
  isConfigured() { return this.missingRequired().length === 0; }

  /** 配置缺失时统一抛出/返回该对象 */
  notConfigured() { const n = new NotConfigured(this.missingRequired()); return n; }

  configReport() {
    const present = {}, missing = [];
    REQUIRED_KEYS.concat(OPTIONAL_KEYS).forEach((k) => {
      const v = this.cfg[k];
      const empty = v === undefined || v === null || String(v).trim() === '' || /^[<＜].*[>＞]$/.test(String(v));
      if (empty) missing.push(k); else present[k] = (k.toLowerCase().includes('key') || k.toLowerCase().includes('secret')) ? '***已配置***' : v;
    });
    return { provider: this.name, required: REQUIRED_KEYS, optional: OPTIONAL_KEYS, present, missing };
  }

  /* ---------------- 地址构建（真实防盗链算法） ---------------- */
  /**
   * 推流地址：rtmp://<pushDomain>/<AppName>/<StreamName>?txSecret=md5(pushKey+StreamName+txTime)&txTime=<hex>
   * 注意：本地址含鉴权串，只应返回给有权限的主播/管理员，且不应长期缓存。
   */
  buildPushUrl(streamName, ttlSeconds = 3600 * 6) {
    if (!this.isConfigured()) return this.notConfigured();
    const txTime = (Math.floor(Date.now() / 1000) + ttlSeconds).toString(16).toUpperCase();
    const txSecret = crypto.createHash('md5')
      .update(this.cfg.pushKey + streamName + txTime, 'utf8').digest('hex');
    return {
      ok: true,
      url: `rtmp://${this.cfg.pushDomain}/${this.appName()}/${streamName}?txSecret=${txSecret}&txTime=${txTime}`,
      expiresAt: new Date(parseInt(txTime, 16) * 1000).toISOString(),
      domain: this.cfg.pushDomain, appName: this.appName(), streamName,
    };
  }

  /** 播放地址（同样按官方防盗链签名），返回多协议供不同终端选用 */
  buildPlayUrls(streamName, ttlSeconds = 3600 * 6) {
    if (!this.isConfigured()) return this.notConfigured();
    const txTime = (Math.floor(Date.now() / 1000) + ttlSeconds).toString(16).toUpperCase();
    const authSig = (key) => '?txSecret=' + crypto.createHash('md5').update(key + streamName + txTime, 'utf8').digest('hex') + '&txTime=' + txTime;
    const httpAuth = (ext, key) => `https://${this.cfg.playDomain}/${this.appName()}/${streamName}${ext}${authSig(key)}`;
    return {
      ok: true,
      streamName, appName: this.appName(), domain: this.cfg.playDomain,
      expiresAt: new Date(parseInt(txTime, 16) * 1000).toISOString(),
      urls: [
        { protocol: 'HLS', url: httpAuth('.m3u8', this.cfg.playKey), note: 'iOS/微信内置浏览器首选' },
        { protocol: 'FLV', url: httpAuth('.flv', this.cfg.playKey), note: 'Web 端低延迟' },
        { protocol: 'RTMP', url: `rtmp://${this.cfg.playDomain}/${this.appName()}/${streamName}${authSig(this.cfg.playKey)}`, note: '播放器兼容用' },
      ],
    };
  }

  /* ---------------- 真实状态查询 ---------------- */
  /** DescribeLiveStreamState：官方接口，返回 active / inactive / forbid */
  async getStreamState(streamName) {
    if (!this.isConfigured()) return this.notConfigured();
    const resp = await tc3Request(this.cfg, 'DescribeLiveStreamState', {
      AppName: this.appName(),
      DomainName: this.cfg.pushDomain,
      StreamName: streamName,
    });
    return {
      ok: true,
      state: resp.StreamState || 'inactive',       // active / inactive / forbid
      raw: resp,
    };
  }

  /** DescribeLiveStreamOnlineList：官方接口，返回当前正在推流的流 */
  async listOnlineStreams(pageNum = 1, pageSize = 100) {
    if (!this.isConfigured()) return this.notConfigured();
    const resp = await tc3Request(this.cfg, 'DescribeLiveStreamOnlineList', {
      AppName: this.appName(), PageNum: pageNum, PageSize: pageSize,
    });
    return { ok: true, online: resp.OnlineInfo || [], totalNum: resp.TotalNum || 0, pageSize: resp.PageSize || pageSize, raw: resp };
  }

  /** 断开/禁止推流（停播）。官方关键流管控动作。 */
  async hangupStream(streamName) {
    if (!this.isConfigured()) return this.notConfigured();
    const resp = await tc3Request(this.cfg, 'ForbidLiveStream', {
      AppName: this.appName(), DomainName: this.cfg.pushDomain, StreamName: streamName,
    });
    return { ok: true, raw: resp };
  }

  /**
   * 观看类统计。
   * 说明：腾讯云云直播 v3 的【常规云 API】不直接给出实时在线人数/累计观看人数，
   * 这两项属于云直播「数据统计」能力，需要单独开通数据接口后才可取到。
   * 因此这里不生成任何数字，只返回未能力标记，避免前端看到假数据。
   */
  async getViewerMetrics() {
    return {
      supported: false,
      metrics: {},
      reason: '腾讯云云直播 v3 常规云 API 不直接返回实时在线人数/累计观看人数，' +
              '这两项属于云直播「数据统计」能力，需单独开通数据接口后才可取到。' +
              '在开通之前本系统不提供任何估算值或占位数字。',
      toEnable: [
        '开通腾讯云云直播数据统计相关能力',
        '确认数据接口版本，并在本文件补充对应的 Describe*Statistics 动作',
      ],
    };
  }
}

module.exports = { TencentCssProvider, REQUIRED_KEYS, OPTIONAL_KEYS, NotConfigured };
