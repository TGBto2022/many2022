<template>
  <view class="yyt-page">
    <view v-if="loading" class="empty">加载中…</view>
    <view v-else-if="!list.length" class="empty">暂无物流记录</view>

    <view v-for="(s, i) in list" :key="i" class="card">
      <view class="head">
        <text class="company">{{ s.company || (s.delivery === 'express' ? '快递' : '到店自取') }}</text>
        <text class="tag" :class="s.status === 'signed' ? 'gray' : 'red'">{{ s.statusText || statusMap[s.status] }}</text>
        <text class="mode">{{ s.deliveryText }}</text>
      </view>

      <view class="no-line">
        <text v-if="s.tracking_no">单号 {{ s.tracking_no }}</text>
        <text v-else class="mute">{{ s.delivery === 'express' ? '快递单号待药房录入' : '无需单号，凭手机号到店领取' }}</text>
      </view>

      <text class="info">{{ s.last_info }}</text>
      <text class="meta">处方 {{ s.rxNo || s.rx_no }} · 更新 {{ s.updated_at }}</text>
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
const statusMap = { created: '已建单', shipped: '已发货', transit: '运输中', signed: '已签收', returned: '已退回' }

onShow(() => {
  const phone = getPhone()
  if (!phone) { loading.value = false; return }
  loading.value = true
  get('/api/app/shipments', { phone }, { silent: true })
    .then((d) => { list.value = d.list || [] })
    .catch(() => {})
    .finally(() => { loading.value = false })
})
</script>

<style scoped>
.head { display: flex; align-items: center; }
.company { font-size: 30rpx; font-weight: 600; margin-right: 12rpx; }
.mode { margin-left: auto; font-size: 22rpx; color: #999; }
.no-line { margin-top: 12rpx; font-size: 28rpx; color: #333; letter-spacing: 1rpx; }
.mute { font-size: 24rpx; color: #aaa; letter-spacing: 0; }
.info { display: block; margin-top: 12rpx; font-size: 25rpx; color: #7a6a58; line-height: 1.6; }
.meta { display: block; margin-top: 10rpx; font-size: 22rpx; color: #bbb; }
</style>
