/**
 * 全局环境配置（配置化，禁止在代码里硬编码生产地址）
 *
 * 读取顺序：
 *   1) 构建期环境变量 VITE_API_BASE_URL / VITE_WS_BASE_URL（uni-app / vite，写在 miniapp/.env.local）
 *   2) 未配置时按运行环境回退：开发 → 本机 8788；生产 → 线上域名
 *
 * 微信小程序硬性限制（务必注意）：
 *  1) 正式环境只能用 HTTPS，不能用 IP / localhost
 *  2) 端口只能是 443（不能带 :3000）
 *  3) 域名必须在小程序后台「开发管理 → 服务器域名 → request 合法域名」里配置
 */
const env = (typeof import.meta !== 'undefined' && import.meta && import.meta.env) ? import.meta.env : {}
const ENV_BASE = String(env.VITE_API_BASE_URL || '').replace(/\/+$/, '')
const ENV_WS = String(env.VITE_WS_BASE_URL || '').replace(/\/+$/, '')

const DEV_URL = 'http://localhost:8788'           // 微信开发者工具勾选「不校验合法域名」时可用
const PROD_URL = 'https://39-105-228-98.sslip.io' // TODO: 换成已备案、走 443 的正式域名

const isDev = (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'development')

/** 后端 API 基址：环境变量优先，其次按开发/生产回退 */
export const BASE_URL = ENV_BASE || (isDev ? DEV_URL : PROD_URL)

/** WebSocket 基址（弹幕）：环境变量优先，否则由 BASE_URL 推导（http→ws / https→wss） */
export const WS_URL = ENV_WS || (BASE_URL.replace(/^http/i, 'ws') + '/ws')

/** 会员身份统一存本地（uni.setStorageSync，键名沿用 H5 的 yyt_my_phone） */
export const STORAGE_KEYS = {
  PHONE: 'yyt_my_phone',
  MEMBER: 'yyt_member',
  TOKEN: 'yyt_token'
}
