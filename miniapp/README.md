# 盈熠堂 微信小程序（uni-app Vue3）

由 `index.html`（H5）迁移而来，后台 `admin.html` 仍保留在 Web 端。

## 一、怎么跑起来

1. 用 **HBuilderX** 打开本目录（`miniapp/`），或 `npm i` 后用 CLI 运行。
2. 打开 `manifest.json` → 填 **微信小程序 AppID**（`mp-weixin.appid`）。
3. 运行 → 运行到小程序模拟器 → 微信开发者工具。
4. 开发者工具里勾选「**不校验合法域名**」（本地开发必须，否则 `http://localhost:8788` 会被拦）。

## 二、环境配置（重要）

`utils/config.js`：

```js
const DEV_URL  = 'http://localhost:8788'
const PROD_URL = 'https://39-105-228-98.sslip.io'   // ← 改成你自己的正式域名
```

微信小程序对域名有硬性限制，**现在的线上环境还不满足**：

| 要求 | 当前线上情况 | 需要做什么 |
|---|---|---|
| 必须 HTTPS | ✅ 已有证书 | — |
| **端口必须 443** | ❌ 服务跑在 `:3000` | 把 443 放行并让 nginx 监听 443 |
| 域名需备案（境内主体） | ❌ 用的是 sslip.io 泛解析域名 | 换成自有已备案域名 |
| 后台配置 request / socket 合法域名 | ❌ 未配置 | 小程序后台 → 开发管理 → 服务器域名 |

> 也就是说：**用开发者工具 + 勾「不校验合法域名」可以立刻跑通全部功能**；
> 但要在真机/正式版运行，必须先解决 443 + 备案域名这两件事。

## 三、目录结构

```
miniapp/
├─ pages.json / manifest.json / main.js / App.vue / uni.scss
├─ utils/
│  ├─ config.js      BaseURL、WS 地址、存储键
│  ├─ request.js     uni.request 封装（拦截器、统一报错）
│  ├─ auth.js        会员登录态（uni.getStorageSync）
│  └─ bookData.js    预约项目数据（与 H5 的 bookingFull 一致）
└─ pages/
   ├─ index/index    首页（金刚区、直播入口、热销）
   ├─ mall/mall      养生商城（分类、售罄态）
   ├─ product/detail 商品详情 + 数量 + 选券 + 下单
   ├─ book/book      预约（日期条、分类、周三只两项）
   ├─ live/live      直播列表
   ├─ live/room      直播间（live-player + 商品抽屉 + 弹幕）
   └─ me/            me / orders(退款) / cards / coupons / logistics / balance
```

## 四、浏览器 API 的替换对照

| H5 原写法 | 小程序写法 |
|---|---|
| `fetch(url)` | `utils/request.js` → `uni.request` |
| `localStorage.getItem/​setItem` | `uni.getStorageSync` / `uni.setStorageSync` |
| `document.getElementById().innerHTML` | `ref` + `v-if` / `v-for` |
| `onclick="fn()"` | `@tap="fn"` |
| 自定义 `showToast()` | `uni.showToast({ icon:'none' })` |
| `alert()` / `prompt()` | `uni.showModal()` / 自定义底部弹层 |
| `window.scrollTo(0,0)` | `uni.pageScrollTo({ scrollTop:0 })` |
| `<div>/<span>/<img>` | `<view>/<text>/<image>` |
| `RTCPeerConnection` | `<live-player>` |

## 五、直播为什么必须换播放器

微信小程序**禁止** P2P 直连（`RTCPeerConnection` 不存在），只能用官方 `<live-player>` 播放云端流（FLV / RTMP / HLS）。

后端为此新增：

- `GET /api/app/live/now`、`GET /api/app/live/room/:id`（小程序专用）
- 返回 `playUrl` / `playProtocol` / `mode`：
  - `mode = live-player`：拿到了拉流地址，可以播
  - `mode = web-only`：当前是本机 WebRTC 推流，小程序播不了，请用 H5
  - `mode = unavailable`：既没有云直播也没填地址
- 取地址优先级：**腾讯云 CSS（FLV > RTMP > HLS）→ 直播间手动填的 FLV 地址 → 无**

所以有三条路：

1. **接腾讯云直播 CSS**（推荐）：配好 `live-config.json` 的推流/播放域名与密钥，后端自动生成带防盗链的 FLV 地址。
2. **第三方/自建流媒体**（SRS、nginx-rtmp、阿里云等）：把 FLV 地址填到后台「直播管理 → 编辑直播间 → 小程序拉流地址」，立刻可播。
3. **保持本机 WebRTC**：只能 H5 观看，小程序会明确提示不可播（不造假）。

## 六、已实现 / 未实现

已实现（全部走真实后端接口）：

- 商城列表（分类、库存、售罄不可点）、商品详情、数量上限、**选券抵扣**、真实下单
- 预约（未来 7 天、分类筛选、周三两项、提交到后台「预约情况」）
- 我的：手机号登录/切换、余额积分、卡项、优惠券、物流查询、**我的订单 + 申请退款**
- 直播：列表、`<live-player>` 播放、`statechange`/`error` 处理、商品抽屉、弹幕（`uni.connectSocket`）

未实现（需后续排期）：

- 微信登录（`wx.login` + 后端换 openid）与微信支付（需商户号）
- 分享（`onShareAppMessage`）、订阅消息
- 富文本文章 / 商品详情图文（需接 `mp-html`）
- 直播推流端（`<live-pusher>` 需要云直播推流地址）
