# 阅坛 Android

本地优先的 Android 多论坛客户端（Android 10 / API 29+，`arm64-v8a`），聚合 NodeSeek、linux.do、V2EX 与妖火的浏览、搜索、阅读、互动、消息与账号管理，无自建后端或云端账号。

## 下载安装

- **[直接下载最新版 APK（arm64-v8a）](https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk)**
- **[全部历史版本与更新说明](https://github.com/everythink98/wz-android/releases)**

系统要求 Android 10（API 29）及以上；当前版本号与 Android `versionCode` 以 `package.json` 和 `app.json` 为准。安装后可在「我的 → 关于阅坛」检查并断点续传更新（安装前校验文件 SHA-256、包名、版本与内置签名证书）。

## 原则与边界

- 统一阅读体验与本机 SQLite 资料库（收藏、关注、历史与按站/账号隔离的发帖草稿），登录会话、验证恢复、缓存与协议按站隔离，单站异常不影响其他社区。
- 四站按原站支持与当前账号权限提供互动（V2EX 公开只读，其余三站支持登录后互动与消息），不伪造原站不存在的能力。
- 非目标：不强求四站功能一致、不建云同步或服务端内容镜像、不以未登录页或外部浏览器作登录态依据、不做无行为收益的目录整理重构。

## 隐私与第三方接收方

- **本地存储与脱敏**：无自建后端；NodeSeek / linux.do / 妖火的登录 Cookie 由 WebView 与 Android `CookieManager` 按站持有（App 只在用户从账号中心发起按站清除时主动删除，原站也可使会话过期）；NodeImage API Key、可选保存的账号凭据（支持时受 Android 用户身份认证保护）与代理配置存于 Android SecureStore；本机资料与草稿存于 SQLite。JSON 备份导出与恢复过滤 Cookie、token、password、session、sid、csrf、proxy 等敏感字段；诊断与网络日志采用白名单脱敏；可选 Android 后台摘要通知不含帖子标题、正文或私信内容。
- **第三方数据接收方**（除 NodeSeek、linux.do、V2EX、妖火四个原站外）：
  - **SOV2EX（`www.sov2ex.com`）**：V2EX 搜索会将查询关键词和所选筛选条件发送给 SOV2EX。
  - **妖火第三方图床（`aapi.helioho.st/upload.php`）**：妖火上传的图片发送给该第三方图床（单张上限 20 MiB），并在正文中插入返回的 UBB 链接。
  - **NodeImage（`api.nodeimage.com` / `www.nodeimage.com`）**：NodeSeek 图片上传使用用户授权的 NodeImage API Key 将所选图片发送至 NodeImage。
  - **Google 搜索（`www.google.com/search`）**：未登录 NodeSeek / linux.do 时，用户触发匿名搜索会在受控 Custom Tab 中将站点限定搜索词发送给 Google。
  - **Cloudflare**。NodeSeek、linux.do 或 NodeImage 网页要求验证时，App 内的 WebView 可加载 `challenges.cloudflare.com`。
  - **LINUX DO 生态服务**。linux.do 账号中心可读取等级（`connect.linux.do`）和积分（`credit.linux.do`）。站点验证页可能访问 `cdk.linux.do`，帖内红包页使用 `hb.lafi.sh`。认证材料按对应站点使用。
  - **GitHub**。App 启动后首次前台就绪时会向 `api.github.com` 检查新版本。「关于阅坛」支持手动检查和下载 APK，在「外观」下载可选官方字体会访问 `github.com` 或 `raw.githubusercontent.com`。
  - **用户配置的代理**：仅在用户主动启用应用内 HTTP / SOCKS5 代理时将网络请求经用户指定的代理服务器转发（应用失败 fail-closed，不静默直连）。

## 开发入口

Node 版本以 `package.json` 的 `engines.node` 与 `.nvmrc` 为准（Expo Prebuild / Development Build，不支持 Expo Go）。`npm ci` 会自动应用 `patches/` 补丁并构建离线编辑器资源。

```powershell
npm ci
npm run verify
npm run android
```

## 项目文档

- 协作与安全规则：[AGENTS.md](AGENTS.md)
- 视觉原则与否决项：[DESIGN.md](DESIGN.md)
- 领域契约与测试/发布判断：[docs/domain-contracts.md](docs/domain-contracts.md)
- 性能证伪与采样踩坑：[docs/performance/README.md](docs/performance/README.md)
- 已确认未决项与证据缺口：[docs/code-cleanup-map.md](docs/code-cleanup-map.md)
- 真实站点与系统验收场景：[tests/live/agent-live.md](tests/live/agent-live.md)
