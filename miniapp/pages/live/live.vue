<template>
  <view class="yyt-page">
    <view v-if="loading" class="empty">加载中…</view>
    <view v-else-if="!rooms.length" class="empty">暂无直播间</view>

    <view v-for="r in rooms" :key="r.id" class="card room" @tap="enter(r)">
      <image v-if="r.cover" class="cover" :src="imgUrl(r.cover)" mode="aspectFill" />
      <view v-else class="cover ph"><text>直播封面</text></view>

      <view class="info">
        <view class="title-row">
          <text class="title">{{ r.title }}</text>
          <text v-if="r.live" class="tag red live">● 直播中</text>
          <text v-else class="tag gray">{{ statusText(r) }}</text>
        </view>
        <text class="intro">{{ r.intro || '暂无简介' }}</text>
        <view class="meta">
          <text>{{ r.anchorName || '中医养生' }}</text>
          <text v-if="r.live"> · {{ r.viewerCount }} 人在线</text>
          <text v-if="r.startedAt"> · 开播 {{ r.startedAt }}</text>
        </view>
      </view>
    </view>

    <view class="tip">提示：微信小程序只能播放云直播（FLV/RTMP/HLS）流；如果后台是本机 WebRTC 推流，请在 H5 页面观看。</view>
  </view>
</template>

<script setup>
import { ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { get } from '../../utils/request'
import { BASE_URL } from '../../utils/config'

const rooms = ref([])
const loading = ref(true)

function imgUrl(path) {
  if (!path) return ''
  return /^https?:/.test(path) ? path : BASE_URL + path
}
function statusText(r) {
  if (r.status === 'ended') return '已结束'
  return '未开播'
}
function enter(r) {
  if (r.live && r.mode === 'live-player' && r.playUrl) {
    uni.navigateTo({ url: '/pages/live/room?id=' + r.id })
    return
  }
  if (r.live && r.mode === 'web-only') {
    uni.showModal({
      title: '小程序暂不支持播放',
      content: r.hint || '当前直播为本机 WebRTC 推流，请用 H5 页面观看。',
      showCancel: false
    })
    return
  }
  if (r.live && r.mode === 'unavailable') {
    uni.showModal({ title: '暂不可播', content: r.hint || '尚未接入云直播', showCancel: false })
    return
  }
  uni.showToast({ title: '主播还没开播', icon: 'none' })
}

function load() {
  loading.value = true
  get('/api/app/live/now', null, { silent: true })
    .then((d) => { rooms.value = d.rooms || [] })
    .catch(() => {})
    .finally(() => { loading.value = false })
}

onShow(load)
</script>

<style scoped>
.room { padding: 0; overflow: hidden; margin-bottom: 24rpx; }
.cover { width: 100%; height: 320rpx; background: #2b1f1f; display: block; }
.cover.ph { display: flex; align-items: center; justify-content: center; color: #8a8a8a; font-size: 24rpx; }
.info { padding: 22rpx 24rpx; }
.title-row { display: flex; align-items: center; }
.title { font-size: 30rpx; font-weight: 600; flex: 1; }
.live { margin-left: 10rpx; }
.intro { display: block; font-size: 24rpx; color: #999; margin-top: 10rpx; }
.meta { font-size: 22rpx; color: #bbb; margin-top: 10rpx; }
.tip { padding: 10rpx 30rpx; font-size: 22rpx; color: #bbb; line-height: 1.8; }
</style>
