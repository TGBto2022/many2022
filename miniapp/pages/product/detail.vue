<template>
  <view class="yyt-page" v-if="p">
    <image v-if="p.image" class="hero" :src="imgUrl(p.image)" mode="aspectFill" />
    <view v-else class="hero ph"><text class="ph-txt">商品图</text></view>

    <view class="card">
      <text class="name">{{ p.name }}</text>
      <view class="price-row">
        <text class="price">¥{{ p.price }}</text>
        <text v-if="p.market_price > p.price" class="was">¥{{ p.market_price }}</text>
        <text class="stock" :class="{ out: out }">{{ out ? '已售罄' : '库存 ' + p.stock }}</text>
      </view>
      <text v-if="p.cat" class="tag">{{ p.cat }}</text>
      <text v-if="p.specs" class="specs">规格：{{ p.specs }}</text>
    </view>

    <!-- 数量 + 优惠券 -->
    <view class="card">
      <view class="row">
        <text class="label">数量</text>
        <view class="stepper">
          <view class="step" @tap="stepQty(-1)">−</view>
          <input class="qty" type="number" v-model="qtyText" @blur="normalizeQty" />
          <view class="step" @tap="stepQty(1)">+</view>
        </view>
      </view>
      <view class="hr"></view>
      <view class="row" @tap="openCoupon">
        <text class="label">优惠券</text>
        <text class="value" :class="{ active: selected }">
          {{ selected ? selected.name + '（-' + selected.deduct.toFixed(2) + '）' : (couponList.length ? '可用 ' + usableCount + ' 张' : '暂无可用') }}
        </text>
        <text class="arrow">›</text>
      </view>
    </view>

    <!-- 结算 -->
    <view class="card sum">
      <view class="sum-row"><text>商品金额</text><text>¥{{ amount.toFixed(2) }}</text></view>
      <view class="sum-row"><text>优惠抵扣</text><text class="deduct">-¥{{ deduct.toFixed(2) }}</text></view>
      <view class="sum-row total"><text>应付</text><text class="price">¥{{ pay.toFixed(2) }}</text></view>
    </view>

    <view class="bottom-bar">
      <view class="btn-primary" :class="{ disabled: out || submitting }" @tap="submit">
        {{ out ? '已售罄' : (submitting ? '提交中…' : '确认购买') }}
      </view>
    </view>

    <!-- 优惠券选择弹层 -->
    <view v-if="showCoupon" class="mask" @tap="showCoupon = false"></view>
    <view class="sheet" :class="{ on: showCoupon }">
      <view class="sheet-head">
        <text>选择优惠券</text>
        <text class="close" @tap="showCoupon = false">关闭</text>
      </view>
      <scroll-view scroll-y class="sheet-body">
        <view class="cp-row" @tap="pickCoupon(null)">
          <text class="cp-name">不使用优惠券</text>
          <text class="radio" :class="{ on: !selected }"></text>
        </view>
        <view
          v-for="c in couponList"
          :key="c.id"
          class="cp-row"
          :class="{ disabled: !c.usable }"
          @tap="pickCoupon(c)"
        >
          <view class="cp-left">
            <text class="cp-face">{{ face(c) }}</text>
            <text class="cp-name">{{ c.name }}</text>
            <text class="cp-tip">{{ c.usable ? ('可抵 ¥' + c.deduct.toFixed(2)) : c.reason }}</text>
          </view>
          <text class="radio" :class="{ on: selected && selected.id === c.id }"></text>
        </view>
        <view class="sheet-pad"></view>
      </scroll-view>
    </view>
  </view>

  <view v-else class="empty">加载中…</view>
</template>

<script setup>
import { ref, computed } from 'vue'
import { onLoad } from '@dcloudio/uni-app'
import { get, post } from '../../utils/request'
import { BASE_URL } from '../../utils/config'
import { getPhone, ensureLogin } from '../../utils/auth'

const p = ref(null)
const qty = ref(1)
const qtyText = ref('1')
const showCoupon = ref(false)
const couponList = ref([])
const selected = ref(null)
const submitting = ref(false)

const out = computed(() => !p.value || !(Number(p.value.stock) > 0))
const amount = computed(() => Number(((p.value ? Number(p.value.price) : 0) * qty.value).toFixed(2)))
const usableCount = computed(() => couponList.value.filter((c) => c.usable).length)
const deduct = computed(() => {
  if (!selected.value) return 0
  return Math.min(amount.value, Number(selected.value.deduct) || 0)
})
const pay = computed(() => Number((amount.value - deduct.value).toFixed(2)))

function imgUrl(path) {
  if (!path) return ''
  return /^https?:/.test(path) ? path : BASE_URL + path
}
function face(c) {
  if (c.type === 'discount') return c.amount + '折'
  if (c.type === 'gift') return '赠品'
  return '¥' + c.amount
}

function stepQty(d) {
  const max = Math.max(1, Number(p.value && p.value.stock) || 1)
  const next = Math.min(max, Math.max(1, qty.value + d))
  if (d > 0 && next === max && qty.value === max) {
    uni.showToast({ title: '库存仅剩 ' + max + ' 件', icon: 'none' })
  }
  qty.value = next
  qtyText.value = String(next)
}
function normalizeQty() {
  const max = Math.max(1, Number(p.value && p.value.stock) || 1)
  let v = Math.max(1, Number(qtyText.value) || 1)
  if (v > max) {
    v = max
    uni.showToast({ title: '库存仅剩 ' + max + ' 件', icon: 'none' })
  }
  qty.value = v
  qtyText.value = String(v)
}

function loadCoupons() {
  const phone = getPhone()
  if (!phone) return
  get('/api/app/usable-coupons', { phone, amount: 0 }, { silent: true })
    .then((d) => {
      couponList.value = (d.list || []).map((c) => ({
        ...c,
        deduct: Number(c.deduct) || 0,
        usable: !!c.usable
      }))
      // 金额变化后重新判定可用性
      recalcCoupons()
    })
    .catch(() => {})
}
function recalcCoupons() {
  const amt = amount.value
  couponList.value = couponList.value.map((c) => {
    const reached = Number(c.threshold || 0) <= amt
    const usable = c.status === 'unused' && reached && c.deduct > 0
    let reason = c.reason
    if (c.status === 'used') reason = '已使用'
    else if (c.status === 'expired') reason = '已过期'
    else if (!reached) reason = '满 ' + c.threshold + ' 元可用'
    else if (c.deduct <= 0) reason = '赠品类券不抵金额'
    else reason = ''
    return { ...c, usable, reason }
  })
  // 已选券门槛不再满足时自动取消
  if (selected.value) {
    const hit = couponList.value.filter((c) => c.id === selected.value.id)[0]
    if (!hit || !hit.usable) {
      selected.value = null
      uni.showToast({ title: '金额变化，已取消所选优惠券', icon: 'none' })
    } else {
      selected.value = hit
    }
  }
}
function openCoupon() {
  if (!getPhone()) {
    ensureLogin()
    return
  }
  recalcCoupons()
  showCoupon.value = true
}
function pickCoupon(c) {
  if (c && !c.usable) {
    uni.showToast({ title: c.reason || '该券不可用', icon: 'none' })
    return
  }
  selected.value = c || null
  showCoupon.value = false
}

function submit() {
  if (out.value) return
  if (submitting.value) return
  if (!ensureLogin()) return
  normalizeQty()
  submitting.value = true
  post('/api/pay/unifiedorder', {
    type: 'mall',
    productId: String(p.value.id),
    qty: qty.value,
    phone: getPhone(),
    couponId: selected.value ? selected.value.id : 0,
    // openid 只在真实微信支付时才需要（由 wx.login 换取）；Mock 模式不传
    openid: uni.getStorageSync('yyt_openid') || ''
  }, { silent: true })
    .then((d) => {
      if (d.alreadyPaid) {
        uni.showToast({ title: '该订单已支付', icon: 'none' })
        return goOrders()
      }

      /* ---- Mock 模式：后端模拟支付（等价微信异步回调），再查订单状态 ---- */
      if (d.mock) {
        return post('/api/pay/mock-pay', { orderNo: d.orderNo }, { silent: true })
          .then(() => get('/api/pay/status?orderNo=' + encodeURIComponent(d.orderNo), null, { silent: true }))
          .then((s) => new Promise((resolve) => {
            uni.showModal({
              title: '【Mock】支付成功',
              content: '订单 ' + d.orderNo + '｜¥' + d.amount +
                '\n状态：' + ((s && s.paid) ? '已支付' : ((s && s.status) || '未知')) +
                '\n\n当前未配置微信支付参数（Mock 模式），流程已跑通但未真实扣款。',
              showCancel: false,
              complete: resolve
            })
          }))
          .then(() => goOrders())
      }

      /* ---- 真实模式：微信支付 ---- */
      if (!d.payParams) throw new Error('未取得支付参数')
      return new Promise((resolve, reject) => {
        uni.requestPayment({
          provider: 'wxpay',
          timeStamp: d.payParams.timeStamp,
          nonceStr: d.payParams.nonceStr,
          package: d.payParams.package,
          signType: d.payParams.signType || 'RSA',
          paySign: d.payParams.paySign,
          success: () => resolve(true),
          fail: (err) => reject(new Error((err && (err.errMsg || err.err_msg)) || '支付未完成'))
        })
      }).then(() => {
        uni.showToast({ title: '支付成功', icon: 'success' })
        return goOrders()
      })
    })
    .catch((e) => {
      uni.showToast({ title: (e && e.message) || '下单失败', icon: 'none' })
    })
    .finally(() => { submitting.value = false })
}

function goOrders() {
  setTimeout(() => uni.redirectTo({ url: '/pages/me/orders' }), 800)
}

onLoad((opt) => {
  const id = opt && opt.id
  if (!id) return
  get('/api/app/products/' + encodeURIComponent(id), null, { silent: true })
    .then((d) => {
      const x = d.product || {}
      p.value = {
        ...x,
        price: Number(x.price) || 0,
        market_price: Number(x.market_price) || 0,
        stock: Number(x.stock) || 0
      }
      loadCoupons()
    })
    .catch(() => {
      uni.showToast({ title: '商品不存在或已下架', icon: 'none' })
    })
})
</script>

<style scoped>
.hero {
  width: 100%;
  height: 480rpx;
  background: #efe7d8;
}
.hero.ph { display: flex; align-items: center; justify-content: center; }
.ph-txt { color: #b3a794; font-size: 26rpx; }

.name { font-size: 34rpx; font-weight: 700; }
.price-row {
  display: flex;
  align-items: baseline;
  margin: 14rpx 0 10rpx;
}
.price { font-size: 40rpx; }
.stock { margin-left: auto; font-size: 24rpx; color: #8a6d3b; }
.stock.out { color: #c0392b; font-weight: 600; }
.specs { display: block; margin-top: 12rpx; font-size: 24rpx; color: #888; }

.row {
  display: flex;
  align-items: center;
  padding: 6rpx 0;
}
.label { font-size: 28rpx; color: #444; }
.value { margin-left: auto; font-size: 26rpx; color: #999; }
.value.active { color: #c0392b; }
.arrow { margin-left: 8rpx; color: #c9c0b4; font-size: 30rpx; }

.stepper {
  margin-left: auto;
  display: flex;
  align-items: center;
}
.step {
  width: 60rpx;
  height: 60rpx;
  line-height: 56rpx;
  text-align: center;
  border: 1rpx solid #e2d8c8;
  border-radius: 12rpx;
  font-size: 32rpx;
  color: #6b5b45;
}
.qty {
  width: 90rpx;
  height: 60rpx;
  margin: 0 10rpx;
  text-align: center;
  border: 1rpx solid #e2d8c8;
  border-radius: 12rpx;
  font-size: 28rpx;
}

.sum { margin-bottom: 160rpx; }
.sum-row {
  display: flex;
  justify-content: space-between;
  font-size: 26rpx;
  color: #666;
  padding: 8rpx 0;
}
.deduct { color: #c0392b; }
.sum-row.total {
  border-top: 1rpx dashed #eee;
  margin-top: 10rpx;
  padding-top: 16rpx;
  color: #333;
  font-size: 28rpx;
}

.bottom-bar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  padding: 16rpx 24rpx calc(16rpx + env(safe-area-inset-bottom));
  background: #fff;
  border-top: 1rpx solid #f0f0f0;
}

.mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  z-index: 90;
}
.sheet {
  position: fixed;
  left: 0;
  right: 0;
  bottom: -100vh;
  z-index: 100;
  background: #fff;
  border-radius: 24rpx 24rpx 0 0;
  transition: bottom 0.25s;
  max-height: 70vh;
  display: flex;
  flex-direction: column;
}
.sheet.on { bottom: 0; }
.sheet-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 26rpx 28rpx;
  border-bottom: 1rpx solid #f0f0f0;
  font-size: 30rpx;
  font-weight: 600;
}
.close { font-size: 26rpx; color: #999; font-weight: 400; }
.sheet-body { max-height: 60vh; }
.cp-row {
  display: flex;
  align-items: center;
  padding: 22rpx 28rpx;
  border-bottom: 1rpx solid #f7f7f7;
}
.cp-row.disabled { opacity: 0.45; }
.cp-left { flex: 1; min-width: 0; }
.cp-face {
  display: inline-block;
  background: #c0392b;
  color: #fff;
  border-radius: 8rpx;
  padding: 2rpx 12rpx;
  font-size: 22rpx;
  margin-right: 12rpx;
}
.cp-name { font-size: 28rpx; }
.cp-tip { display: block; font-size: 22rpx; color: #999; margin-top: 6rpx; }
.radio {
  width: 34rpx;
  height: 34rpx;
  border-radius: 50%;
  border: 2rpx solid #ddd;
  flex: none;
}
.radio.on { border-color: #c0392b; background: #c0392b; }
.sheet-pad { height: calc(20rpx + env(safe-area-inset-bottom)); }
</style>
