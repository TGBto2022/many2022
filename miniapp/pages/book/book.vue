<template>
  <view class="yyt-page">
    <!-- 日期条 -->
    <scroll-view scroll-x class="date-bar" :show-scrollbar="false">
      <view
        v-for="d in days"
        :key="d.date"
        class="date-item"
        :class="{ on: curDate === d.date }"
        @tap="curDate = d.date"
      >
        <text class="w">{{ d.week }}</text>
        <text class="d">{{ d.label }}</text>
      </view>
    </scroll-view>

    <!-- 分类 -->
    <scroll-view scroll-x class="cats" :show-scrollbar="false">
      <view
        v-for="c in cats"
        :key="c"
        class="cat"
        :class="{ on: curCat === c }"
        @tap="curCat = c"
      >{{ c }}</view>
    </scroll-view>

    <!-- 列表 -->
    <view v-if="!list.length" class="empty">该分类今日暂无可预约项目</view>
    <view v-for="it in list" :key="it.n" class="card bk">
      <image v-if="it.img" class="bk-img" :src="imgUrl(it.img)" mode="aspectFill" />
      <view class="bk-info">
        <text class="bk-name">{{ it.n }}</text>
        <text class="slots">{{ slotText(it) }}</text>
        <view class="bk-bottom">
          <view>
            <text class="price">¥{{ it.p }}</text>
            <text v-if="it.was" class="was">¥{{ it.was }}</text>
          </view>
          <view class="btn" @tap="openBooking(it)">预约</view>
        </view>
      </view>
    </view>

    <!-- 预约弹层 -->
    <view v-if="showBook" class="mask" @tap="showBook = false"></view>
    <view class="sheet" :class="{ on: showBook }">
      <view class="sheet-head"><text>预约 · {{ cur && cur.n }}</text><text class="close" @tap="showBook = false">关闭</text></view>
      <view class="sheet-body">
        <view class="kv"><text>日期</text><text class="kv-v">{{ bookDate }}</text></view>
        <view class="kv"><text>时间</text><text class="kv-v">{{ bookTime }}</text></view>
        <text class="label">备注（选填）</text>
        <textarea class="textarea" v-model="note" maxlength="120" placeholder="身体状况、特殊要求等" />
        <view class="btn-primary" @tap="submit">{{ submitting ? '提交中…' : '提交预约' }}</view>
      </view>
    </view>
  </view>
</template>

<script setup>
import { ref, computed } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { post } from '../../utils/request'
import { BASE_URL } from '../../utils/config'
import { getPhone, ensureLogin } from '../../utils/auth'
import { BOOK_ITEMS, BOOK_CATS, WEDNESDAY_ITEMS, next7Days } from '../../utils/bookData'

const days = ref(next7Days())
const curDate = ref(days.value[0].date)
const cats = ref(BOOK_CATS)
const curCat = ref('全部')

const showBook = ref(false)
const cur = ref(null)
const bookDate = ref('')
const bookTime = ref('')
const note = ref('')
const submitting = ref(false)

const curWeekday = computed(() => {
  const d = days.value.filter((x) => x.date === curDate.value)[0]
  return d ? d.weekday : 0
})

const list = computed(() => {
  // 周三优先，再按分类过滤（与 H5 顺序一致）
  let base = BOOK_ITEMS
  if (curWeekday.value === 3) base = BOOK_ITEMS.filter((it) => WEDNESDAY_ITEMS.indexOf(it.n) >= 0)
  if (curCat.value !== '全部') base = base.filter((it) => it.cat === curCat.value)
  return base
})

function imgUrl(path) {
  return /^https?:/.test(path) ? path : BASE_URL + path
}
function slotText(it) {
  return it.range ? it.s[0] + '~' + it.s[1] : it.s.join(' / ') + ' 多时段'
}

function openBooking(it) {
  if (!ensureLogin()) return
  cur.value = it
  bookDate.value = curDate.value
  bookTime.value = it.range ? it.s[0] : it.s[0]
  note.value = ''
  showBook.value = true
}

function submit() {
  if (submitting.value) return
  submitting.value = true
  post('/api/app/bookings', {
    phone: getPhone(),
    service: cur.value.n,
    date: bookDate.value,
    time: bookTime.value,
    note: String(note.value || '').trim()
  }, { silent: true })
    .then(() => {
      uni.showToast({ title: '预约已提交，门店会尽快确认', icon: 'none' })
      showBook.value = false
    })
    .catch((e) => {
      uni.showToast({ title: (e && e.message) || '提交失败', icon: 'none' })
    })
    .finally(() => { submitting.value = false })
}

onShow(() => { /* 日期每天变化，进页面时刷新一次 */ days.value = next7Days() })
</script>

<style scoped>
.date-bar { white-space: nowrap; background: #fff; padding: 16rpx 10rpx; }
.date-item {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  width: 96rpx;
  padding: 12rpx 0;
  margin: 0 4rpx;
  border-radius: 12rpx;
}
.date-item.on { background: #8a6d3b; }
.date-item .w { font-size: 22rpx; color: #999; }
.date-item .d { font-size: 24rpx; color: #333; margin-top: 4rpx; }
.date-item.on .w, .date-item.on .d { color: #fff; }

.cats { white-space: nowrap; padding: 16rpx 20rpx; }
.cat {
  display: inline-block;
  padding: 10rpx 26rpx;
  margin-right: 14rpx;
  border-radius: 30rpx;
  background: #f5f1ea;
  color: #7a6a58;
  font-size: 26rpx;
}
.cat.on { background: #8a6d3b; color: #fff; }

.bk { display: flex; padding: 20rpx; }
.bk-img { width: 168rpx; height: 168rpx; border-radius: 12rpx; flex: none; background: #efe7d8; }
.bk-info { flex: 1; min-width: 0; margin-left: 20rpx; display: flex; flex-direction: column; }
.bk-name { font-size: 30rpx; font-weight: 600; }
.slots { font-size: 22rpx; color: #999; margin-top: 8rpx; }
.bk-bottom { margin-top: auto; display: flex; align-items: center; justify-content: space-between; }
.btn { background: #c0392b; color: #fff; border-radius: 30rpx; padding: 10rpx 34rpx; font-size: 26rpx; }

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
  width: 100%; height: 160rpx;
  border: 1rpx solid #e2d8c8; border-radius: 12rpx;
  padding: 16rpx; font-size: 28rpx; margin-bottom: 26rpx;
}
</style>
