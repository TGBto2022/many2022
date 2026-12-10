import { STORAGE_KEYS } from './config'
import { post } from './request'

/** 当前登录会员手机号（原 H5 的 MY_PHONE） */
export function getPhone() {
  return uni.getStorageSync(STORAGE_KEYS.PHONE) || ''
}
export function setPhone(phone) {
  uni.setStorageSync(STORAGE_KEYS.PHONE, String(phone || ''))
}
export function getMember() {
  const m = uni.getStorageSync(STORAGE_KEYS.MEMBER)
  return m && typeof m === 'object' ? m : null
}
export function setMember(member) {
  uni.setStorageSync(STORAGE_KEYS.MEMBER, member || {})
}
export function clearMember() {
  uni.removeStorageSync(STORAGE_KEYS.PHONE)
  uni.removeStorageSync(STORAGE_KEYS.MEMBER)
}

/**
 * 登录：手机号 → /api/app/login
 * 成功后把 phone / member 落到本地存储
 */
export function login(phone) {
  return post('/api/app/login', { phone }, { silent: true }).then((d) => {
    const m = d.member || {}
    setPhone(m.phone || phone)
    setMember(m)
    return m
  })
}

/** 启动时静默恢复登录态（对应 H5 的 autoLogin） */
export function autoLogin() {
  const phone = getPhone()
  if (!phone) return Promise.resolve(null)
  return login(phone).catch(() => null)
}

/** 需要登录才能继续的操作：未登录时弹确认框，引导去「我的」 */
export function ensureLogin() {
  const phone = getPhone()
  if (phone) return true
  uni.showModal({
    title: '请先登录',
    content: '该功能需要会员身份，是否现在登录？',
    confirmText: '去登录',
    success(res) {
      if (res.confirm) uni.switchTab({ url: '/pages/me/me' })
    }
  })
  return false
}
