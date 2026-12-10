<template>
  <view class="yyt-page">
    <!-- 分类 -->
    <scroll-view scroll-x class="cats" :show-scrollbar="false">
      <view
        v-for="c in cats"
        :key="c"
        :class="['cat', curCat === c ? 'on' : '']"
        @tap="pickCat(c)"
      >{{ c }}</view>
    </scroll-view>

    <view v-if="loading" class="empty">加载中…</view>

    <template v-else>
      <view v-if="!list.length" class="empty">该分类暂无商品</view>

      <view
        v-for="p in list"
        :key="p.id"
        class="card pd"
        :class="{ 'sold-out': isOut(p) }"
        @tap="goDetail(p)"
      >
        <image v-if="p.image" class="pd-img" :src="imgUrl(p.image)" mode="aspectFill" />
        <view v-else class="pd-img ph"><text class="ph-txt">商品图</text></view>

        <view class="pd-info">
          <text class="pd-name">{{ p.name }}</text>
          <text class="stock" :class="stockClass(p)">{{ stockText(p) }}</text>
          <view class="pd-bottom">
            <view class="price-wrap">
              <text class="price">¥{{ p.price }}</text>
              <text v-if="p.market_price > p.price" class="was">¥{{ p.market_price }}</text>
            </view>
            <view class="buy" :class="{ off: isOut(p) }" @tap.stop="goDetail(p)">
              {{ isOut(p) ? '已售罄' : '购买' }}
            </view>
          </view>
        </view>
      </view>
    </template>
  </view>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { get } from '../../utils/request'
import { BASE_URL } from '../../utils/config'

const all = ref([])
const cats = ref(['全部'])
const curCat = ref('全部')
const loading = ref(true)

const list = computed(() =>
  curCat.value === '全部' ? all.value : all.value.filter((p) => p.cat === curCat.value)
)

function imgUrl(p) {
  if (!p) return ''
  return /^https?:/.test(p) ? p : BASE_URL + p
}
function isOut(p) {
  return !(Number(p.stock) > 0)
}
function stockText(p) {
  if (isOut(p)) return '已售罄'
  const s = Number(p.stock)
  return s <= 5 ? '仅剩 ' + s + ' 件' : '库存 ' + s
}
function stockClass(p) {
  return { out: isOut(p), low: !isOut(p) && Number(p.stock) <= 5 }
}
function pickCat(c) {
  curCat.value = c
}
function goDetail(p) {
  if (isOut(p)) {
    uni.showToast({ title: '该商品已售罄，门店补货后即可购买', icon: 'none' })
    return
  }
  uni.navigateTo({ url: '/pages/product/detail?id=' + p.id })
}

function load() {
  loading.value = true
  get('/api/app/products?limit=500')
    .then((d) => {
      const rows = d.list || []
      all.value = rows.map((x) => ({
        ...x,
        price: Number(x.price) || 0,
        market_price: Number(x.market_price) || 0,
        stock: Number(x.stock) || 0
      }))
      const set = []
      all.value.forEach((p) => { if (p.cat && set.indexOf(p.cat) < 0) set.push(p.cat) })
      cats.value = ['全部'].concat(set)
    })
    .catch(() => {})
    .finally(() => { loading.value = false })
}

onMounted(load)
</script>

<style scoped>
.cats {
  white-space: nowrap;
  background: #fff;
  padding: 16rpx 20rpx;
  margin-bottom: 20rpx;
}
.cat {
  display: inline-block;
  padding: 10rpx 26rpx;
  margin-right: 14rpx;
  border-radius: 30rpx;
  background: #f5f1ea;
  color: #7a6a58;
  font-size: 26rpx;
}
.cat.on {
  background: #8a6d3b;
  color: #fff;
}

.pd {
  display: flex;
  padding: 22rpx;
}
.pd.sold-out { opacity: 0.62; }
.pd-img {
  width: 168rpx;
  height: 168rpx;
  border-radius: 12rpx;
  flex: none;
  background: #efe7d8;
}
.pd-img.ph {
  display: flex;
  align-items: center;
  justify-content: center;
}
.ph-txt { font-size: 22rpx; color: #b3a794; }
.pd-info {
  flex: 1;
  min-width: 0;
  margin-left: 20rpx;
  display: flex;
  flex-direction: column;
}
.pd-name {
  font-size: 30rpx;
  font-weight: 600;
  line-height: 1.4;
}
.stock {
  font-size: 22rpx;
  color: #8a6d3b;
  margin-top: 8rpx;
}
.stock.out { color: #c0392b; font-weight: 600; }
.stock.low { color: #b26a00; font-weight: 600; }
.pd-bottom {
  margin-top: auto;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
}
.price { font-size: 34rpx; }
.buy {
  background: #c0392b;
  color: #fff;
  font-size: 26rpx;
  padding: 10rpx 30rpx;
  border-radius: 30rpx;
}
.buy.off { background: #cfc8bd; }
</style>
