<template>
  <view class="yyt-page">
    <view v-if="loading" class="empty">加载中…</view>
    <view v-else-if="!list.length" class="empty">暂无会员卡</view>

    <view v-for="c in list" :key="c.id" class="card">
      <view class="head">
        <text class="name">{{ c.card_name }}</text>
        <text class="tag" :class="c.status === 'active' ? '' : 'gray'">{{ statusText(c.status) }}</text>
      </view>
      <view class="line">
        <text class="k">{{ c.card_type }}</text>
        <text class="v">剩余 <text class="strong">{{ c.remain_times }}</text> / {{ c.total_times }} 次</text>
      </view>
      <view v-if="c.start_date || c.expire_date" class="line">
        <text class="k">有效期</text>
        <text class="v">{{ c.start_date }} ~ {{ c.expire_date }}</text>
      </view>
      <view v-if="(c.rights || []).length" class="rights">
        <text v-for="(r, i) in c.rights" :key="i" class="right-item">
          {{ r.name }} 剩{{ r.remain }} / {{ r.total }}
        </text>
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
const MAP = { active: '有效', expired: '已过期', used: '已用完', void: '已作废' }

function statusText(s) {
  return MAP[s] || s
}

onShow(() => {
  const phone = getPhone()
  if (!phone) { loading.value = false; return }
  loading.value = true
  get('/api/app/cards', { phone }, { silent: true })
    .then((d) => { list.value = d.list || [] })
    .catch(() => {})
    .finally(() => { loading.value = false })
})
</script>

<style scoped>
.head { display: flex; align-items: center; justify-content: space-between; }
.name { font-size: 32rpx; font-weight: 600; }
.line { display: flex; justify-content: space-between; margin-top: 14rpx; font-size: 26rpx; }
.k { color: #999; }
.v { color: #444; }
.strong { color: #c0392b; font-weight: 700; }
.rights { margin-top: 16rpx; display: flex; flex-wrap: wrap; }
.right-item {
  background: #f7f4ef;
  color: #8a6d3b;
  font-size: 22rpx;
  border-radius: 8rpx;
  padding: 6rpx 14rpx;
  margin: 0 12rpx 12rpx 0;
}
</style>
