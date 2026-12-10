<script>
import { autoLogin } from './utils/auth'

export default {
  onLaunch() {
    // 启动时静默恢复会员登录态（等价 H5 的 autoLogin）
    autoLogin()
  },
  onShow() {},
  onHide() {}
}
</script>

<style>
/* ===== 全局基础样式（对应 H5 的主题色） ===== */
page {
  background: #f7f4ef;
  color: #2b2b2b;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

view, text, image, scroll-view { box-sizing: border-box; }

.yyt-page { min-height: 100vh; padding-bottom: 20rpx; }

/* 通用卡片 */
.card {
  background: #fff;
  border-radius: 16rpx;
  margin: 0 24rpx 20rpx;
  padding: 24rpx;
}

/* 主色按钮 */
.btn-primary {
  background: #8a6d3b;
  color: #fff;
  border-radius: 44rpx;
  font-size: 30rpx;
  height: 84rpx;
  line-height: 84rpx;
  text-align: center;
}
.btn-primary.disabled { background: #cfc8bd; }

/* 价格 */
.price { color: #c0392b; font-weight: 700; }
.was { color: #bbb; text-decoration: line-through; font-size: 22rpx; margin-left: 8rpx; }

/* 空态 */
.empty {
  padding: 80rpx 0;
  text-align: center;
  color: #999;
  font-size: 26rpx;
}

/* 标签 */
.tag {
  display: inline-block;
  padding: 2rpx 12rpx;
  border-radius: 8rpx;
  font-size: 20rpx;
  background: #f3ece0;
  color: #8a6d3b;
}
.tag.red { background: #fdeceb; color: #c0392b; }
.tag.gray { background: #f2f2f2; color: #888; }
.tag.ok { background: #e8f6ec; color: #1e8e4e; }

/* 分割线 */
.hr { height: 1rpx; background: #f0f0f0; margin: 20rpx 0; }
</style>
