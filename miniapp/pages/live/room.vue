<template>
  <view class="stage">
    <!-- 微信原生直播播放器：小程序禁止 P2P 直连，只能播放云端拉流地址 -->
    <live-player
      v-if="playUrl"
      id="livePlayer"
      class="player"
      :src="playUrl"
      mode="live"
      autoplay
      :muted="false"
      @statechange="onStateChange"
      @error="onPlayerError"
    />

    <view v-else class="player placeholder">
      <text class="ph-title">{{ room && room.live ? '暂不可播放' : '主播未开播' }}</text>
      <text class="ph-hint">{{ (room && room.hint) || '开播后自动加载画面' }}</text>
    </view>

    <!-- 顶部信息 -->
    <view class="topbar">
      <view class="back" @tap="back">‹</view>
      <view class="top-info">
        <text class="title">{{ room ? room.title : '' }}</text>
        <text class="count">{{ room && room.live ? room.viewerCount + ' 人在线' : '未开播' }}</text>
      </view>
      <view class="shop-btn" @tap="toggleShop">
        <text>🛍 {{ (room && room.products ? room.products.length : 0) }}</text>
      </view>
    </view>

    <!-- 弹幕区 -->
    <view class="dm-area">
      <view v-for="(d, i) in danmaku" :key="i" class="dm-item" :class="{ me: d.me }">
        <text class="dm-name">{{ d.name }}：</text>
        <text>{{ d.text }}</text>
      </view>
    </view>

    <!-- 底部输入 -->
    <view class="bottom">
      <input
        class="dm-input"
        v-model="dmText"
        placeholder="发条弹幕，和主播互动…"
        maxlength="60"
        confirm-type="send"
        @confirm="sendDanmaku"
      />
      <view class="send" @tap="sendDanmaku">发送</view>
    </view>

    <!-- 商品抽屉 -->
    <view v-if="showShop" class="mask" @tap="showShop = false"></view>
    <view class="shop" :class="{ on: showShop }">
      <view class="shop-head">
        <text>直播商品</text>
        <text class="close" @tap="showShop = false">收起</text>
      </view>
      <scroll-view scroll-y class="shop-list">
        <view v-if="!products.length" class="empty">主播还没挂商品</view>
        <view v-for="p in products" :key="p.id" class="shop-row">
          <image v-if="p.image" class="thumb" :src="imgUrl(p.image)" mode="aspectFill" />
          <view v-else class="thumb ph"></view>
          <view class="shop-info">
            <text class="shop-name">{{ p.name }}</text>
            <text class="shop-meta">库存 {{ p.stock }}</text>
          </view>
          <view class="shop-buy">
            <text class="price">¥{{ p.price }}</text>
            <view class="buy-btn" :class="{ off: Number(p.stock) <= 0 }" @tap="buy(p)">
              {{ Number(p.stock) <= 0 ? '已售罄' : '购买' }}
            </view>
          </view>
        </view>
        <view class="shop-pad"></view>
      </scroll-view>
    </view>
  </view>
</template>

<script setup>
import { ref, computed } from 'vue'
import { onLoad, onUnload } from '@dcloudio/uni-app'
import { get } from '../../utils/request'
import { BASE_URL, WS_URL } from '../../utils/config'
import { getPhone, ensureLogin } from '../../utils/auth'

const room = ref(null)
const playUrl = ref('')
const danmaku = ref([])
const dmText = ref('')
const showShop = ref(false)
const products = computed(() => (room.value && room.value.products) || [])

let socket = null
let roomId = 0
let selfId = null

function imgUrl(path) {
  if (!path) return ''
  return /^https?:/.test(path) ? path : BASE_URL + path
}

function onStateChange(e) {
  const code = e && e.detail && e.detail.code
  const MAP = {
    2001: '已连接直播服务',
    2002: '正在加载画面…',
    2003: '画面渲染中',
    2004: '音视频播放中',
    2005: '播放缓冲中',
    2006: '结束播放',
    2007: '视频分辨率变化',
    2103: '网络断开，正在重连…',
    '-2301': '拉流失败：请检查播放地址是否有效'
  }
  const text = MAP[code]
  if (text && (code === 2103 || code === -2301)) {
    uni.showToast({ title: text, icon: 'none' })
  }
}

function onPlayerError(e) {
  const code = e && e.detail && e.detail.code
  uni.showToast({ title: '播放失败（' + (code || '未知') + '），请稍后重试', icon: 'none' })
}

function back() {
  uni.navigateBack()
}

function toggleShop() {
  showShop.value = !showShop.value
}

function buy(p) {
  if (Number(p.stock) <= 0) {
    uni.showToast({ title: '该商品已售罄', icon: 'none' })
    return
  }
  if (!ensureLogin()) return
  uni.navigateTo({ url: '/pages/product/detail?id=' + p.id })
}

/* ---------------- 弹幕：uni.connectSocket ---------------- */
function connectSocket() {
  socket = uni.connectSocket({ url: WS_URL, complete: () => {} })
  socket.onOpen(() => {
    socket.send({
      data: JSON.stringify({ type: 'join', role: 'viewer', roomId })
    })
  })
  socket.onMessage((res) => {
    let m = {}
    try { m = JSON.parse(res.data) } catch (e) { return }
    if (m.type === 'joined' && m.id != null) selfId = m.id
    if (m.type === 'danmaku') {
      pushDanmaku({
        name: m.name || (m.from === selfId ? '我' : '观众'),
        text: m.text,
        me: m.from === selfId
      })
    }
  })
  socket.onError(() => { /* 弹幕失败不影响看播 */ })
}

function pushDanmaku(d) {
  danmaku.value.push(d)
  if (danmaku.value.length > 30) danmaku.value.shift()
}

function sendDanmaku() {
  const text = String(dmText.value || '').trim()
  if (!text) return
  if (!socket) return
  const name = getPhone() ? '会员' + String(getPhone()).slice(-4) : '观众'
  socket.send({ data: JSON.stringify({ type: 'danmaku', text, name }) })
  dmText.value = ''
}

onLoad((opt) => {
  roomId = Number((opt && opt.id) || 0)
  if (!roomId) return
  get('/api/app/live/room/' + roomId, null, { silent: true })
    .then((d) => {
      room.value = d.room || null
      if (room.value && room.value.playUrl) playUrl.value = room.value.playUrl
      if (room.value && !room.value.live) {
        uni.showToast({ title: '主播还没开播', icon: 'none' })
      }
    })
    .catch((e) => {
      uni.showToast({ title: (e && e.message) || '直播间不存在', icon: 'none' })
    })
  connectSocket()
})

onUnload(() => {
  try { if (socket) socket.close({}) } catch (e) {}
  socket = null
})
</script>

<style scoped>
.stage {
  position: relative;
  width: 100vw;
  height: 100vh;
  background: #000;
  overflow: hidden;
}
.player {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: #c8b9a8;
}
.ph-title { font-size: 32rpx; }
.ph-hint { font-size: 24rpx; color: #8a8a8a; margin-top: 14rpx; text-align: center; padding: 0 60rpx; }

.topbar {
  position: absolute;
  top: env(safe-area-inset-top);
  left: 0;
  right: 0;
  height: 96rpx;
  display: flex;
  align-items: center;
  padding: 0 20rpx;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0.55), rgba(0, 0, 0, 0));
  z-index: 10;
}
.back { color: #fff; font-size: 48rpx; width: 60rpx; line-height: 1; }
.top-info { flex: 1; min-width: 0; padding: 0 10rpx; }
.title {
  display: block;
  color: #fff;
  font-size: 28rpx;
  font-weight: 600;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.count { color: #ffd9d9; font-size: 22rpx; }
.shop-btn {
  color: #fff;
  font-size: 26rpx;
  background: rgba(255, 255, 255, 0.16);
  border-radius: 30rpx;
  padding: 8rpx 22rpx;
}

.dm-area {
  position: absolute;
  left: 20rpx;
  right: 20rpx;
  bottom: 140rpx;
  max-height: 300rpx;
  overflow: hidden;
  z-index: 5;
}
.dm-item {
  font-size: 26rpx;
  color: #fff;
  line-height: 1.6;
  text-shadow: 0 1rpx 4rpx rgba(0, 0, 0, 0.9);
  margin-bottom: 4rpx;
}
.dm-item.me { color: #ffd76a; }
.dm-name { color: #9fd0ff; }
.dm-item.me .dm-name { color: #ffd76a; }

.bottom {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: calc(110rpx + env(safe-area-inset-bottom));
  padding: 16rpx 24rpx calc(16rpx + env(safe-area-inset-bottom));
  display: flex;
  align-items: center;
  background: rgba(0, 0, 0, 0.7);
  z-index: 10;
}
.dm-input {
  flex: 1;
  height: 68rpx;
  border-radius: 34rpx;
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
  padding: 0 26rpx;
  font-size: 26rpx;
}
.send {
  margin-left: 16rpx;
  background: #c0392b;
  color: #fff;
  border-radius: 34rpx;
  padding: 14rpx 32rpx;
  font-size: 26rpx;
}

.mask { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.4); z-index: 20; }
.shop {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -100vh;
  z-index: 30;
  background: rgba(18, 18, 18, 0.98);
  border-radius: 24rpx 24rpx 0 0;
  transition: bottom 0.25s;
  max-height: 70vh;
}
.shop.on { bottom: 0; }
.shop-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  color: #fff;
  font-size: 28rpx;
  font-weight: 600;
  padding: 24rpx 28rpx;
  border-bottom: 1rpx solid rgba(255, 255, 255, 0.1);
}
.close { font-size: 24rpx; color: #bbb; font-weight: 400; }
.shop-list { max-height: 58vh; }
.shop-row {
  display: flex;
  align-items: center;
  padding: 20rpx 28rpx;
  border-bottom: 1rpx solid rgba(255, 255, 255, 0.06);
}
.thumb { width: 110rpx; height: 110rpx; border-radius: 12rpx; background: #2a2a2a; flex: none; }
.thumb.ph { background: #333; }
.shop-info { flex: 1; min-width: 0; margin-left: 18rpx; }
.shop-name { color: #fff; font-size: 28rpx; }
.shop-meta { display: block; color: #8f8f8f; font-size: 22rpx; margin-top: 6rpx; }
.shop-buy { display: flex; flex-direction: column; align-items: flex-end; }
.shop-buy .price { font-size: 30rpx; color: #ff7a5c; }
.buy-btn {
  margin-top: 8rpx;
  background: #c0392b;
  color: #fff;
  font-size: 24rpx;
  border-radius: 28rpx;
  padding: 8rpx 26rpx;
}
.buy-btn.off { background: #555; color: #aaa; }
.shop-pad { height: calc(20rpx + env(safe-area-inset-bottom)); }
</style>
