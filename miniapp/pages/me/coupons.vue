<template>
  <view class="yyt-page">
    <view v-if="loading" class="empty">加载中…</view>
    <view v-else-if="!list.length" class="empty">暂无优惠券</view>

    <view
      v-for="c in list"
      :key="c.id"
      class="card cp"
      :class="{ dead: c.status !== 'unused' }"
    >
      <view class="cp-left">
        <text class="face">{{ face(c) }}</text>
        <text class="thres">{{ c.threshold > 0 ? '满' + c.threshold + '可用' : '无门槛' }}</text>
      </view>
      <view class="cp-right">
        <text class="name">{{ c.name }}</text>
        <text class="date">{{ c.start_date }} ~ {{ c.expire_date }}</text>
        <text class="stat" :class="c.status === 'unused' ? '' : 'off'">{{ statusText(c.status) }}</text>
      </view>
    </view>
  </view>
</template>

<script setup>
import { ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { get } from '../../utils/request'
import { getPhone } from '../../utils/auth'

const list = ref([])
const loading = ref(true)
const MAP = { unused: '可使用', used: '已使用', expired: '已过期' }

function face(c) {
  if (c.type === 'discount') return c.amount + '折'
  if (c.type === 'gift') return '赠品'
  return '¥' + c.amount
}
function statusText(s) {
  return MAP[s] || s
}

onShow(() => {
  const phone = getPhone()
  if (!phone) { loading.value = false; return }
  loading.value = true
  get('/api/app/coupons', { phone }, { silent: true })
    .then((d) => { list.value = d.list || [] })
    .catch(() => {})
    .finally(() => { loading.value = false })
})
</script>

<style scoped>
.cp { display: flex; padding: 0; overflow: hidden; }
.cp.dead { opacity: 0.5; }
.cp-left {
  width: 190rpx;
  flex: none;
  border-right: 1rpx dashed #e8ddc8;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 30rpx 10rpx;
}
.face { font-size: 40rpx; font-weight: 700; color: #c0392b; }
.thres { font-size: 22rpx; color: #a08a6a; margin-top: 8rpx; }
.cp-right { flex: 1; padding: 24rpx; display: flex; flex-direction: column; }
.name { font-size: 28rpx; font-weight: 600; }
.date { font-size: 22rpx; color: #999; margin-top: 8rpx; }
.stat { font-size: 22rpx; color: #c0392b; margin-top: auto; }
.stat.off { color: #aaa; }
</style>
