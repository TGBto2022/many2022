/**
 * 本地 WebRTC 直播服务商实现（零依赖）。
 *
 * 与腾讯云不同，本地模式没有「云端推流/播放地址」——画面由后台浏览器
 * getUserMedia 采集、经 WebRTC 直传观众，信令由本进程 signal.js 中转。
 *
 * 所以本 provider 只负责：
 *  - configReport / isConfigured：统一返回「本地模式已就绪」
 *  - getStreamState：向 signal 中枢查询该直播间是否真有主播在推流（真实状态，不编造）
 *  - getViewerMetrics：返回真实在线观众数（来自信令连接计数）
 *  - buildPushUrl / buildPlayUrls：返回 LOCAL_WEBRTC，明确告知无云地址
 *
 * 绝不会返回假的直播中状态或假人数。
 */
'use strict';
const SignalHub = require('../signal');

class LocalProvider {
  constructor() {
    this.mode = 'webrtc';
  }
  isConfigured() { return true; }

  configReport() {
    return {
      provider: 'local',
      mode: 'webrtc',
      configured: true,
      message: '本地浏览器 WebRTC 推流模式（无需任何云服务商，画面由后台摄像头经 WebRTC 直传观众）',
      missing: [],
    };
  }

  notConfigured() {
    return { ok: false, code: 'LOCAL_WEBRTC', message: '本地 WebRTC 模式：画面由浏览器推流，无云播放地址' };
  }

  /** 真实状态：取决于 signal 中枢里是否真有主播连接 */
  async getStreamState(streamName) {
    const st = SignalHub.roomState(streamName);
    return { ok: true, state: st.live ? 'active' : 'inactive', live: st.live, viewerCount: st.viewerCount };
  }

  async listOnlineStreams() {
    // 本地模式暂无独立在线流列表接口，返回空（hub 已按房间追踪）
    return { ok: true, online: [] };
  }

  buildPushUrl() { return { ok: false, code: 'LOCAL_WEBRTC', message: '本地模式：由后台浏览器（getUserMedia）直接采集并推流，无云端推流地址' }; }
  buildPlayUrls() { return { ok: false, code: 'LOCAL_WEBRTC', message: '本地模式：观众通过 WebRTC 接收媒体流，无 HLS/FLV 播放地址' }; }

  /** 本地模式结束直播：交由 signal.forceEnd（也会断开主播与观众连接）。 */
  async hangupStream(streamName) {
    const st = SignalHub.roomState(streamName);
    if (st.exists) SignalHub.forceEnd(st.roomId);
    return { ok: true };
  }

  /** 真实在线观众总数（来自信令连接计数） */
  async getViewerMetrics() {
    return { supported: true, metrics: { concurrent: SignalHub.totalViewers() }, reason: '' };
  }
}

module.exports = { LocalProvider };
