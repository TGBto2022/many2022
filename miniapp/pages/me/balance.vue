<template>
  <view class="yyt-page">
    <view class="card hero-card">
      <text class="label">{{ member ? member.name : '会员' }} · {{ phone }}</text>
      <text class="big">¥{{ Number(balance).toFixed(2) }}</text>
      <text class="sub">账户可用余额</text>
    </view>

    <view class="card rows">
      <view class="row"><text class="k">本金</text><text class="v">¥{{ Number(principal).toFixed(2) }}</text></view>
      <view class="row"><text class="k">赠额</text><text class="v">¥{{ Number(gift).toFixed(2) }}</text></view>
      <view class="row"><text class="k">积分</text><text class="v">{{ points }}</text></view>
      <view class="row"><text class="k">会员等级</text><text class="v">{{ (member && member.level) || '-' }}</text></view>
    </view>

    <view class="tip">充值、消费明细由门店收银记录，如需对账请联系门店或查看「我的订单」。</view>
  </view>
</template>

<script setup>
import { ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { login, getPhone, getMember } from '../../utils/auth'

const member = ref(getMember())
const phone = ref(getPhone())
const balance = ref(0)
const principal = ref(0)
const gift = ref(0)
const points = ref(0)

function apply(m) {
  member.value = m
  balance.value = Number(m.balance) || 0
  principal.value = Number(m.principal) || 0
  gift.value = Number(m.gift) || 0
  points.value = Number(m.points) || 0
}

onShow(() => {
  phone.value = getPhone()
  if (member.value) apply(member.value)
  if (!phone.value) return
  login(phone.value).then(apply).catch(() => {})
})
</script>

<style scoped>
.hero-card { display: flex; flex-direction: column; }
.label { font-size: 24rpx; color: #8a6d3b; }
.big { font-size: 64rpx; font-weight: 700; color: #c0392b; margin: 12rpx 0 4rpx; }
.sub { font-size: 22rpx; color: #999; }
.rows { padding: 8rpx 24rpx; }
.row {
  display: flex;
  justify-content: space-between;
  padding: 24rpx 0;
  border-bottom: 1rpx solid #f7f7f7;
  font-size: 28rpx;
}
.row:last-child { border-bottom: none; }
.k { color: #666; }
.v { font-weight: 600; }
.tip { padding: 10rpx 30rpx; font-size: 22rpx; color: #bbb; line-height: 1.8; }
</style>
