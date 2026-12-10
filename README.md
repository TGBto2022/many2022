# 盈熠堂 · 微信云托管部署说明

> 目标：小程序端直接调用后端，不再依赖"备案域名 + 自己运维服务器"。
> 现有业务代码**不改**，只做容器化。

## 为什么选「微信云托管」而不是「微信云开发」

| 方案 | 要改什么 | 工作量 | 结论 |
|---|---|---|---|
| **微信云托管**（推荐） | 只加 Dockerfile，代码原样跑 | 半天 | ✅ 库存/订单/退款/批次这些复杂逻辑全部保留 |
| 微信云开发（数据库+云函数） | 所有接口重写成云函数，SQLite 改文档数据库，后台管理端也要改 | 数周，且要重测全部业务 | ❌ 风险高 |
| WorkBuddy 云服务 | 同上，业务数据模型要重建 | 数周 | ❌ 本系统已有后端，不需要 |

云托管还能白拿两样东西：
1. **默认 HTTPS 域名**（`xxx.ap-shanghai.app.tcloudbase.com`），不用等备案
2. **微信身份透传**：小程序用 `wx.cloud.callContainer` 调用时，网关会带上 `X-WX-OPENID`，登录更简单

## 一、准备

| 项 | 说明 |
|---|---|
| 小程序已认证 | 云托管要求小程序主体已微信认证 |
| 云托管环境 | 微信开发者工具 → 云托管 → 开通（按量计费，测试期费用很低） |
| 存储卷（CFS） | **必须**。SQLite 数据库放容器里重启即丢，要挂到 `/app/data` |

## 二、部署步骤

1. 把整个项目目录（含 `server/`、`admin.html`、`index.html`、`img/`、`upload/`）推到一个 Git 仓库
2. 复制本目录的 `Dockerfile`、`.dockerignore` 到**仓库根目录**
3. 云托管控制台 → 新建服务 → 选择「Git 仓库」或「本地代码上传」
   - 端口：`80`
   - Dockerfile 路径：`/Dockerfile`
4. 环境变量（控制台 → 服务设置 → 环境变量）：

```
PORT=80
HOST=0.0.0.0
WX_APPID=你的小程序AppID
WX_APPSECRET=你的小程序AppSecret
ADMIN_DEFAULT_PASSWORD=改成强密码
```

5. 存储卷挂载（控制台 → 服务设置 → 存储卷）：
   - `/app/data` → 数据库（必挂）
   - `/app/upload` → 处方照片、商品图（必挂，否则重启发图就丢）
6. 首次部署后，把现网数据库传上去：

```bash
# 本地执行（把老库灌到云托管存储卷，二选一：用控制台的"文件上传"或临时开个接口）
scp root@39.105.228.98:/opt/yingyitang/data/yyt.db ./yyt.db
# 然后在云托管控制台的文件管理里上传到 /app/data/yyt.db
```

7. 拿到云托管给的默认域名，写进小程序：

```js
// yyt/mp/app.js
baseUrl: 'https://xxxx-yyyy.ap-shanghai.app.tcloudbase.com'
```

8. 小程序后台 → 开发管理 → 服务器域名 → request 合法域名，加上这个域名
   （云托管默认域名是腾讯云自己的，**不需要备案**）

## 三、小程序改用云托管调用（可选，但推荐）

```js
// utils/api.js 里把 wx.request 换成 callContainer
wx.cloud.callContainer({
  config: { env: '你的云托管环境ID' },
  path: path,
  method: method || 'GET',
  data: data || {},
  header: { 'X-WX-SERVICE': 'yingyitang', 'Content-Type': 'application/json' },
  success(r) { /* 同现在 */ }
})
```

好处：
- 不受合法域名限制（走微信内网）
- 网关自动带 `X-WX-OPENID`，后端可直接拿到 openid，**连 code2session 都不用了**
- 少一次公网往返

后端要配合：`/api/wx/login` 增加一个分支——如果请求头里有 `X-WX-OPENID`，直接用它（不再调微信接口）。

## 四、验证清单（部署完逐条走）

- [ ] 打开 `https://云托管域名/api/app/config` 返回 `ok:true`
- [ ] 后台 `https://云托管域名/admin.html` 能登录
- [ ] 小程序首页服务列表有数据（说明 `service_flag` 生效）
- [ ] 提交一条预约 → 后台「预约」能看到
- [ ] 下单扣库存 → 库存查询数量变了
- [ ] 重启服务后数据还在（验证存储卷挂对了）

## 五、回滚

云托管控制台 → 版本管理 → 回滚到上一个版本。数据在存储卷里不受影响。
