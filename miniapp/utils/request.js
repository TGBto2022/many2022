import { BASE_URL, STORAGE_KEYS } from './config'

/**
 * 统一请求封装（替换浏览器 fetch）
 * - 自动拼 BaseURL
 * - 请求拦截：本地有 token 时自动加 Authorization: Bearer <token>
 * - 响应拦截：statusCode !== 200 或 { ok:false } 时统一 toast
 *
 * 用法：
 *   request({ url:'/api/app/products' })
 *   request({ url:'/api/orders', method:'POST', data:{...}, silent:true }) // silent: 失败不弹 toast，由页面自行处理
 */
export default function request(options = {}) {
  const { url, method = 'GET', data = {}, silent = false, header = {} } = options
  const token = uni.getStorageSync(STORAGE_KEYS.TOKEN)

  const headers = Object.assign({ 'Content-Type': 'application/json' }, header)
  if (token) headers.Authorization = 'Bearer ' + token

  return new Promise((resolve, reject) => {
    uni.request({
      url: BASE_URL + url,
      method,
      data,
      header: headers,
      timeout: 20000,
      success(res) {
        const body = res.data || {}

        // HTTP 层失败
        if (res.statusCode !== 200) {
          const msg = (body && body.message) || ('请求失败（HTTP ' + res.statusCode + '）')
          if (!silent) uni.showToast({ title: msg, icon: 'none' })
          return reject(Object.assign(new Error(msg), { statusCode: res.statusCode, data: body }))
        }
        // 业务层失败：后端统一返回 { ok:false, message }
        if (body && body.ok === false) {
          if (!silent) uni.showToast({ title: body.message || '操作失败', icon: 'none' })
          return reject(Object.assign(new Error(body.message || '操作失败'), { data: body }))
        }
        resolve(body)
      },
      fail(err) {
        const msg = '网络异常，请检查后端是否启动'
        if (!silent) uni.showToast({ title: msg, icon: 'none' })
        reject(Object.assign(new Error(msg), { err }))
      }
    })
  })
}

/** GET 快捷方法 */
export function get(url, data, opts = {}) {
  return request(Object.assign({ url, method: 'GET', data }, opts))
}

/** POST 快捷方法 */
export function post(url, data, opts = {}) {
  return request(Object.assign({ url, method: 'POST', data }, opts))
}
