<template>
  <view class="yyt-page">
    <!-- Banner -->
    <view class="banner" @tap="goMall">
      <view class="banner-ph">
        <text class="banner-title">盈熠堂中医养生</text>
        <text class="banner-sub">辨证调理 · 一人一方 · 道地药材</text>
      </view>
    </view>

    <!-- 金刚区 -->
    <view class="grid">
      <view class="grid-item" v-for="g in grids" :key="g.text" @tap="goGrid(g)">
        <view class="grid-ic">{{ g.icon }}</view>
        <text class="grid-txt">{{ g.text }}</text>
      </view>
    </view>

    <!-- 直播横幅 -->
    <view v-if="liveRoom" class="live-bar" @tap="goLive">
      <text class="live-dot">●</text>
      <text class="live-txt">{{ liveRoom.title }}</text>
      <text class="live-go">进入 ›</text>
    </view>

    <!-- 热门商品 -->
    <view class="section-head">
      <text class="section-title">养生好物</text>
      <text class="more" @tap="goMall">全部 ›</text>
    </view>

    <view v-if="loading" class="empty">加载中…</view>
    <view v-else class="goods">
      <view v-for="p in hot" :key="p.id" class="goods-item" @tap="goDetail(p)">
        <image v-if="p.image" class="goods-img" :src="imgUrl(p.image)" mode="aspectFill" />
        <view v-else class="goods-img ph"></view>
        <text class="goods-name">{{ p.name }}</text>
        <view class="goods-bottom">
          <text class="price">¥{{ p.price }}</text>
          <text v-if="Number(p.stock) <= 0" class="sold">已售罄</text>
        </view>
      </view>
    </view>

    <view class="foot">© 盈熠堂中医养生</view>
  </view>
</template>

<script setup>
import { ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { get } from '../../utils/request'
import { BASE_URL } from '../../utils/config'
import { getPhone } from '../../utils/auth'

const hot = ref([])
const loading = ref(true)
const liveRoom = ref(null)

const grids = [
  { icon: '🩺', text: '预约服务', url: '/pages/book/book', tab: true },
  { icon: '🛒', text: '养生商城', url: '/pages/mall/mall', tab: true },
  { icon: '📺', text: '在线直播', url: '/pages/live/live', tab: true },
  { icon: '🎫', text: '我的卡项', url: '/pages/me/cards' },
  { icon: '🎟️', text: '优惠券', url: '/pages/me/coupons' },
  { icon: '🚚', text: '物流查询', url: '/pages/me/logistics' },
  { icon: '💰', text: '余额积分', url: '/pages/me/balance' },
  { icon: '📦', text: '我的订单', url: '/pages/me/orders' }
]

function imgUrl(path) {
  if (!path) return ''
  return /^https?:/.test(path) ? path : BASE_URL + path
}
function goTab(url) {
  uni.switchTab({ url })
}
function goPage(url) {
  uni.navigateTo({ url })
}
function goGrid(g) {
  if (g.tab) return goTab(g.url)
  if (!getPhone()) {
    uni.showToast({ title: '请先到「我的」登录会员', icon: 'none' })
    return
  }
  goPage(g.url)
}
function goMall() {
  goTab('/pages/mall/mall')
}
function goLive() {
  goTab('/pages/live/live')
}
function goDetail(p) {
  if (Number(p.stock) <= 0) {
    uni.showToast({ title: '该商品已售罄', icon: 'none' })
    return
  }
  goPage('/pages/product/detail?id=' + p.id)
}

function load() {
  loading.value = true
  get('/api/app/products?limit=500', null, { silent: true })
    .then((d) => {
      const rows = (d.list || []).slice()
      rows.sort((a, b) => (Number(b.sold) || 0) - (Number(a.sold) || 0))
      hot.value = rows.slice(0, 6).map((x) => ({
        ...x,
        price: Number(x.price) || 0,
        stock: Number(x.stock) || 0
      }))
    })
    .catch(() => {})
    .finally(() => { loading.value = false })

  get('/api/app/live/now', null, { silent: true })
    .then((d) => { liveRoom.value = d.liveRoom || null })
    .catch(() => {})
}

onShow(load)
</script>

<style scoped>
.yyt-page { padding-bottom: 30rpx; }

.banner { padding: 20rpx 24rpx 10rpx; }
.banner-img { width: 100%; height: 300rpx; border-radius: 16rpx; }
.banner-ph {
  width: 100%;
  height: 300rpx;
  border-radius: 16rpx;
  background: linear-gradient(135deg, #6b5433, #a08451);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}
.banner-title { color: #fff; font-size: 40rpx; font-weight: 700; letter-spacing: 4rpx; }
.banner-sub { color: #f0e3cb; font-size: 24rpx; margin-top: 14rpx; }

.grid {
  display: flex;
  flex-wrap: wrap;
  background: #fff;
  margin: 10rpx 24rpx 20rpx;
  border-radius: 16rpx;
  padding: 20rpx 0;
}
.grid-item {
  width: 25%;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 14rpx 0;
}
.grid-ic { font-size: 44rpx; }
.grid-txt { font-size: 22rpx; color: #555; margin-top: 8rpx; }

.live-bar {
  display: flex;
  align-items: center;
  margin: 0 24rpx 20rpx;
  background: #fdeceb;
  border-radius: 12rpx;
  padding: 20rpx 24rpx;
}
.live-dot { color: #c0392b; font-size: 22rpx; }
.live-txt { flex: 1; margin-left: 10rpx; font-size: 26rpx; color: #c0392b; }
.live-go { font-size: 24rpx; color: #c0392b; }

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6rpx 30rpx 16rpx;
}
.section-title { font-size: 30rpx; font-weight: 700; }
.more { font-size: 24rpx; color: #999; }

.goods { display: flex; flex-wrap: wrap; padding: 0 16rpx; }
.goods-item {
  width: 50%;
  padding: 8rpx;
}
.goods-img {
  width: 100%;
  height: 320rpx;
  border-radius: 12rpx;
  background: #efe7d8;
  display: block;
}
.goods-img.ph { background: #efe7d8; }
.goods-name {
  display: block;
  font-size: 26rpx;
  margin-top: 12rpx;
  line-height: 1.4;
  height: 72rpx;
  overflow: hidden;
}
.goods-bottom { display: flex; align-items: center; justify-content: space-between; margin-top: 6rpx; }
.sold { font-size: 22rpx; color: #aaa; }
.foot { text-align: center; font-size: 22rpx; color: #c2bcb2; padding: 30rpx 0; }
</style>
