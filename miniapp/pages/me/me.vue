<template>
  <view class="yyt-page">
    <!-- 会员卡 -->
    <view class="me-top">
      <view class="member-card" @tap="onCardTap">
        <view class="avatar"><text>头像</text></view>
        <text class="me-name">{{ member ? member.name : '盈熠堂' }}</text>
        <text class="me-meta">{{ member ? (member.phone + (member.level ? ' · ' + member.level : '')) : '点击登录 / 切换会员' }}</text>
        <view class="switch-btn">{{ member ? '切换会员' : '立即登录' }}</view>
      </view>
    </view>

    <!-- 统计 -->
    <view class="stat-grid">
      <view class="stat" @tap="go('/pages/me/balance')">
        <text class="stat-v">{{ member ? (member.balance || 0) : 0 }}</text>
        <text class="stat-k">余额(元)</text>
      </view>
      <view class="stat" @tap="go('/pages/me/balance')">
        <text class="stat-v">{{ member ? (member.points || 0) : 0 }}</text>
        <text class="stat-k">积分</text>
      </view>
      <view class="stat" @tap="go('/pages/me/cards')">
        <text class="stat-v">{{ cardCount }}</text>
        <text class="stat-k">卡项</text>
      </view>
      <view class="stat" @tap="go('/pages/me/coupons')">
        <text class="stat-v">{{ couponCount }}</text>
        <text class="stat-k">优惠券</text>
      </view>
    </view>

    <!-- 菜单 -->
    <view class="card menu">
      <view class="mi" @tap="go('/pages/me/orders')"><text>我的订单</text><text class="arrow">›</text></view>
      <view class="mi" @tap="go('/pages/me/cards')"><text>我的卡项</text><text class="arrow">›</text></view>
      <view class="mi" @tap="go('/pages/me/coupons')"><text>我的优惠券</text><text class="arrow">›</text></view>
      <view class="mi" @tap="go('/pages/me/logistics')"><text>物流查询</text><text class="arrow">›</text></view>
      <view class="mi" @tap="go('/pages/me/balance')"><text>余额 / 积分</text><text class="arrow">›</text></view>
    </view>

    <view v-if="member" class="card logout" @tap="logout">
      <text>退出登录</text>
    </view>

    <!-- 登录弹层 -->
    <view v-if="showLogin" class="mask" @tap="showLogin = false"></view>
    <view class="sheet" :class="{ on: showLogin }">
      <view class="sheet-head"><text>会员登录</text><text class="close" @tap="showLogin = false">关闭</text></view>
      <view class="sheet-body">
        <text class="tip">输入手机号登录为真实会员，下单与预约都会记入你的账户。</text>
        <input class="input" type="number" maxlength="11" v-model="phoneInput" placeholder="会员手机号" />
        <view class="btn-primary" @tap="doLogin">{{ logging ? '登录中…' : '登录' }}</view>
      </view>
    </view>
  </view>
</template>

<script setup>
import { ref, computed } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { get } from '../../utils/request'
import { getPhone, getMember, login, clearMember } from '../../utils/auth'

const member = ref(getMember())
const phoneInput = ref('')
const showLogin = ref(false)
const logging = ref(false)
const cards = ref([])
const coupons = ref([])

const cardCount = computed(() => cards.value.length)
const couponCount = computed(() => coupons.value.filter((c) => c.status === 'unused').length)

function go(url) {
  if (!getPhone()) {
    showLogin.value = true
    return
  }
  uni.navigateTo({ url })
}

function onCardTap() {
  phoneInput.value = getPhone()
  showLogin.value = true
}

function doLogin() {
  const phone = String(phoneInput.value || '').trim()
  if (!/^1\d{10}$/.test(phone)) {
    uni.showToast({ title: '请输入正确的手机号', icon: 'none' })
    return
  }
  logging.value = true
  login(phone)
    .then((m) => {
      member.value = m
      showLogin.value = false
      uni.showToast({ title: '已登录：' + (m.name || phone), icon: 'none' })
      refresh()
    })
    .catch((e) => {
      uni.showToast({ title: (e && e.message) || '登录失败', icon: 'none' })
    })
    .finally(() => { logging.value = false })
}

function logout() {
  uni.showModal({
    title: '退出登录',
    content: '确定要退出当前会员吗？',
    success(res) {
      if (!res.confirm) return
      clearMember()
      member.value = null
      cards.value = []
      coupons.value = []
      uni.showToast({ title: '已退出', icon: 'none' })
    }
  })
}

function refresh() {
  const phone = getPhone()
  member.value = getMember()
  if (!phone) return
  get('/api/app/cards', { phone }, { silent: true }).then((d) => { cards.value = d.list || [] }).catch(() => {})
  get('/api/app/coupons', { phone }, { silent: true }).then((d) => { coupons.value = d.list || [] }).catch(() => {})
  login(phone).then((m) => { member.value = m }).catch(() => {})
}

onShow(refresh)
</script>

<style scoped>
.me-top {
  background: linear-gradient(180deg, #6b5433, #8a6d3b);
  padding: 40rpx 24rpx 60rpx;
}
.member-card {
  background: linear-gradient(135deg, #3a2a1a, #5b452c);
  border-radius: 20rpx;
  padding: 32rpx 28rpx;
  color: #f3e3c8;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}
.avatar {
  width: 88rpx;
  height: 88rpx;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.15);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 22rpx;
  color: #e8d5b5;
}
.me-name { font-size: 36rpx; font-weight: 700; margin-top: 16rpx; color: #fff; }
.me-meta { font-size: 24rpx; color: #d9c3a0; margin-top: 8rpx; }
.switch-btn {
  margin-top: 18rpx;
  border: 1rpx solid rgba(255, 255, 255, 0.4);
  border-radius: 30rpx;
  padding: 8rpx 28rpx;
  font-size: 24rpx;
  color: #f3e3c8;
}

.stat-grid {
  display: flex;
  margin: -36rpx 24rpx 0;
  background: #fff;
  border-radius: 16rpx;
  padding: 24rpx 0;
}
.stat { flex: 1; display: flex; flex-direction: column; align-items: center; }
.stat-v { font-size: 34rpx; font-weight: 700; color: #2b2b2b; }
.stat-k { font-size: 22rpx; color: #999; margin-top: 6rpx; }

.menu { margin-top: 24rpx; padding: 0 24rpx; }
.mi {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 28rpx 0;
  border-bottom: 1rpx solid #f7f7f7;
  font-size: 28rpx;
}
.mi:last-child { border-bottom: none; }
.arrow { color: #c9c0b4; font-size: 32rpx; }

.logout { text-align: center; color: #999; font-size: 28rpx; }

.mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); z-index: 90; }
.sheet {
  position: fixed;
  left: 0; right: 0; bottom: -100vh;
  z-index: 100;
  background: #fff;
  border-radius: 24rpx 24rpx 0 0;
  transition: bottom 0.25s;
  padding-bottom: calc(24rpx + env(safe-area-inset-bottom));
}
.sheet.on { bottom: 0; }
.sheet-head {
  display: flex; justify-content: space-between; align-items: center;
  padding: 26rpx 28rpx; border-bottom: 1rpx solid #f0f0f0;
  font-size: 30rpx; font-weight: 600;
}
.close { font-size: 26rpx; color: #999; font-weight: 400; }
.sheet-body { padding: 28rpx; }
.tip { font-size: 24rpx; color: #888; }
.input {
  margin: 20rpx 0 26rpx;
  height: 88rpx;
  border: 1rpx solid #e2d8c8;
  border-radius: 12rpx;
  padding: 0 20rpx;
  font-size: 30rpx;
}
</style>
