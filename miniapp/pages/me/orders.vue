<template>
  <view class="yyt-page">
    <view v-if="!phone" class="empty">
      <text>请先在「我的」登录会员</text>
      <view class="btn-primary login-btn" @tap="goMe">去登录</view>
    </view>

    <template v-else>
      <view v-if="loading" class="empty">加载中…</view>
      <view v-else-if="!list.length" class="empty">暂无订单</view>

      <view v-for="o in list" :key="o.id" class="card order">
        <view class="o-head">
          <text class="o-name">{{ o.product_name || o.product_id }} ×{{ o.qty }}</text>
          <text v-if="refundText(o)" class="tag red">{{ refundText(o) }}</text>
          <text v-else class="tag" :class="o.status === 'paid' ? 'ok' : 'gray'">{{ statusText(o) }}</text>
        </view>
        <view class="o-line">
          <text class="o-no">{{ o.order_no }}</text>
          <text class="price">¥{{ o.amount }}</text>
        </view>
        <view v-if="Number(o.discount) > 0" class="o-sub">
          原价 ¥{{ Number(o.original_amount || o.amount).toFixed(2) }} · 券抵 ¥{{ Number(o.discount).toFixed(2) }}
        </view>
        <view v-if="o.coupon_name" class="o-sub">用券：{{ o.coupon_name }}</view>
        <view v-if="o.refund_status === 'rejected' && o.refund_note" class="o-sub">
          门店说明：{{ o.refund_note }}
        </view>
        <view class="o-foot">
          <text class="o-time">{{ o.created_at }}</text>
          <view
            v-if="canRefund(o)"
            class="refund-btn"
            @tap="openRefund(o)"
          >申请退款</view>
        </view>
      </view>
    </template>

    <!-- 退款申请弹层 -->
    <view v-if="showRefund" class="mask" @tap="showRefund = false"></view>
    <view class="sheet" :class="{ on: showRefund }">
      <view class="sheet-head"><text>申请退款</text><text class="close" @tap="showRefund = false">关闭</text></view>
      <view class="sheet-body">
        <view class="kv"><text>订单号</text><text class="kv-v">{{ cur && cur.order_no }}</text></view>
        <view class="kv"><text>退款金额</text><text class="kv-v price">¥{{ cur && cur.amount }}</text></view>
        <text class="label">退款原因</text>
        <textarea
          class="textarea"
          v-model="reason"
          maxlength="120"
          placeholder="请说明退款原因，例如：拍错 / 不需要了 / 与描述不符"
        />
        <view class="btn-primary" @tap="submitRefund">{{ submitting ? '提交中…' : '提交退款申请' }}</view>
      </view>
    </view>
  </view>
</template>

<script setup>
import { ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { get, post } from '../../utils/request'
import { getPhone } from '../../utils/auth'

const phone = ref(getPhone())
const list = ref([])
const loading = ref(true)
const showRefund = ref(false)
const cur = ref(null)
const reason = ref('')
const submitting = ref(false)

function refundText(o) {
  return { applied: '退款审核中', approved: '已退款', rejected: '退款被拒绝' }[o.refund_status] || ''
}
const STATUS_TXT = { pending: '待支付', paid: '已支付', canceled: '已取消', done: '已完成' }
function statusText(o) {
  return STATUS_TXT[o.status] || o.status || ''
}
function canRefund(o) {
  return (!o.refund_status || o.refund_status === 'none') && o.status !== 'canceled'
}
function goMe() {
  uni.switchTab({ url: '/pages/me/me' })
}

function load() {
  phone.value = getPhone()
  if (!phone.value) { loading.value = false; return }
  loading.value = true
  get('/api/app/orders', { phone: phone.value }, { silent: true })
    .then((d) => { list.value = d.list || [] })
    .catch(() => {})
    .finally(() => { loading.value = false })
}

function openRefund(o) {
  cur.value = o
  reason.value = ''
  showRefund.value = true
}

function submitRefund() {
  const text = String(reason.value || '').trim()
  if (!text) {
    uni.showToast({ title: '请填写退款原因', icon: 'none' })
    return
  }
  if (submitting.value) return
  submitting.value = true
  post('/api/app/refund', {
    phone: phone.value,
    orderNo: cur.value.order_no,
    reason: text
  }, { silent: true })
    .then(() => {
      uni.showToast({ title: '已提交，等待门店处理', icon: 'none' })
      showRefund.value = false
      load()
    })
    .catch((e) => {
      uni.showToast({ title: (e && e.message) || '提交失败', icon: 'none' })
    })
    .finally(() => { submitting.value = false })
}

onShow(load)
</script>

<style scoped>
.login-btn { width: 300rpx; margin: 30rpx auto 0; }

.order { padding: 24rpx; }
.o-head { display: flex; align-items: center; justify-content: space-between; }
.o-name { font-size: 30rpx; font-weight: 600; }
.o-line { display: flex; justify-content: space-between; margin-top: 12rpx; }
.o-no { font-size: 24rpx; color: #999; }
.o-sub { font-size: 23rpx; color: #8a6d3b; margin-top: 8rpx; }
.o-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 16rpx;
}
.o-time { font-size: 22rpx; color: #bbb; }
.refund-btn {
  border: 1rpx solid #c0392b;
  color: #c0392b;
  border-radius: 30rpx;
  padding: 8rpx 24rpx;
  font-size: 24rpx;
}

.mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); z-index: 90; }
.sheet {
  position: fixed; left: 0; right: 0; bottom: -100vh; z-index: 100;
  background: #fff; border-radius: 24rpx 24rpx 0 0;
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
.kv { display: flex; justify-content: space-between; font-size: 26rpx; color: #666; padding: 6rpx 0; }
.kv-v { color: #333; }
.label { display: block; margin: 22rpx 0 12rpx; font-size: 26rpx; color: #333; }
.textarea {
  width: 100%;
  height: 180rpx;
  border: 1rpx solid #e2d8c8;
  border-radius: 12rpx;
  padding: 16rpx;
  font-size: 28rpx;
  margin-bottom: 26rpx;
}
</style>
