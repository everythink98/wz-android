<div align="center">
  <img src="assets/adaptive-icon.png" width="100" alt="阅坛 Android">
  <h1>阅坛 Android</h1>
  <p>本地优先的 Android 多论坛客户端，聚合 NodeSeek、linux.do、V2EX 与妖火，无自建后端或云端账号。</p>
  <p>
    <a href="https://github.com/everythink98/wz-android/releases"><img src="https://img.shields.io/github/v/release/everythink98/wz-android?style=flat-square&label=Release&color=1677FF&labelColor=475569" alt="GitHub Release"></a>
    <img src="https://img.shields.io/badge/Android-10%2B-334155?style=flat-square&labelColor=475569" alt="Android 10+">
    <img src="https://img.shields.io/badge/ABI-arm64--v8a-334155?style=flat-square&labelColor=475569" alt="ABI arm64-v8a">
  </p>
  <p>
    <a href="https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk"><strong>下载最新 APK（arm64-v8a）</strong></a>
    &nbsp;·&nbsp;
    <a href="https://github.com/everythink98/wz-android/releases">全部版本</a>
  </p>
  <p>
    <a href="#站点支持">站点支持</a>
    &nbsp;·&nbsp;
    <a href="#隐私与第三方接收方">隐私说明</a>
    &nbsp;·&nbsp;
    <a href="#本地开发">本地开发</a>
  </p>
</div>

## 下载与安装

- **[直接下载最新版 APK（arm64-v8a）](https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk)**
- **[全部历史版本与更新说明](https://github.com/everythink98/wz-android/releases)**

系统要求 Android 10（API 29）及以上，正式安装包为 `arm64-v8a` 架构。当前版本号与 Android `versionCode` 以 `package.json` 和 `app.json` 为准。

> [!NOTE]
> 安装后可在「我的 → 关于阅坛」检查 GitHub Releases 更新并断点续传下载。唤起系统安装前会校验文件 SHA-256、包名 `com.wz.reader`、版本与内置签名证书；取消安装后可离线复用已校验的安装包。

## 站点支持

| 站点 | 账号模式 | 能力概况 |
| --- | --- | --- |
| **NodeSeek** | 登录与游客 | 读写、签到、私信 |
| **linux.do** | 支持登录 | 读写、进度同步、消息 |
| **V2EX** | **公开只读** | 浏览与 SOV2EX 搜索 |
| **妖火** | 支持登录 | 读写、UBB、消息 |

<details>
<summary><strong>展开四站具体能力与限制</strong></summary>

**NodeSeek**

- 浏览与搜索：分类筛选与 `新帖子`/`新评论` 排序；登录后原站搜索，未登录经受控 Custom Tab 走 Google 站内搜索。
- 互动与编辑：发帖、编辑本人主帖、回复与编辑回复（不支持删回复）、点赞/鸡腿/反对、原站收藏、投票与锁定投票；离线 Tiptap 富文本与 CodeMirror Markdown，经 NodeImage API Key 传图。
- 消息与扩展：`@我`、`回复主题`、已有私信查看与回复；每日签到、鸡腿/星尘概览、星尘收款卡、应用内 Cloudflare 验证恢复。

**linux.do**

- 浏览与搜索：分类筛选、`最新`/`热门`/`新·所有`/`新·话题`/`新·回复` 排序与原站阅读进度同步；登录后原站高级搜索，未登录经受控 Custom Tab 走 Google 站内搜索。
- 互动与编辑：发帖、编辑本人主帖、回复/编辑/删回复、点赞/表情回应/Boost、原站书签、投票；离线 Tiptap 富文本与 CodeMirror Markdown，站内传图与附件上传。
- 消息与扩展：通知、回复、赞与已有私信/聊天回复（不支持新建私信）；Connect 等级、积分、帖内红包页、应用内 Cloudflare 验证恢复。

**V2EX**

- 浏览与搜索：公开只读（无登录与写操作）；支持节点/分类筛选与 `全部`/`最新`/`最热` 排序，经第三方 SOV2EX 搜索（深度上限 1,000）。

**妖火**

- 浏览与搜索：分类浏览，登录后支持原站分类搜索。
- 互动与编辑：普通/悬赏/派币/投票等发帖、编辑本人主帖、回复与删回复（不支持编辑回复）、原站收藏、投票；专用 UBB 与表情编辑器，经第三方图床传图插入 UBB。
- 消息与扩展：收件箱、系统、聊天（查看与回复已有消息，不支持新建私信与私信附件）。

</details>

- **按站隔离**：登录会话、验证恢复、缓存与协议解析按站独立运行，单站异常不影响其他社区。
- **贴合原站能力**：四站按原站接口与当前账号权限提供互动，不伪造原站不存在的能力。
- **明确非目标**：不强求四站功能一致，不建云同步或服务端内容镜像，不以未登录页或外部浏览器作登录态依据，不做无行为收益的目录整理重构。

## 主要功能

- **统一阅读工具**：四站正文统一排版，支持楼层筛选（全部、只看楼主、只看带图）、帖内查找、正倒序真实分页与楼层直达。
- **多格式正文渲染**：按站兼容表格、代码与终端多 Tab、ANSI 着色、MathJax SVG 公式、折叠引用、十图轮播与有界大图预览。
- **外观与字体**：浅深主题，界面与阅读字号独立调节（85% 至 140%），可调行距、宽度、密度与未读红点；内置思源黑体，支持校验下载 4 款可选官方字体或导入本地字体。
- **本机 SQLite 资料库**：本地收藏、关注用户与浏览历史（上限 5,000 条）存于本机 SQLite，与原站解耦；支持启用、停用与拖拽排序内容源，停用仅隐藏不删本地资料。
- **草稿隔离与写保护**：发帖草稿按站点与账号隔离保存；写操作结果不明确时按 fail-closed 原则保留草稿，不盲目重试。
- **应用内代理与本地备份**：支持多套 HTTP / SOCKS5 代理配置，应用失败 fail-closed 不静默直连；支持不超过 5 MiB 的脱敏 JSON 导出与合并恢复。

## 隐私与第三方接收方

### 本地存储与脱敏

- **无自建后端**：无自建后端或云端账号，不提供云同步或服务端内容镜像。
- **登录 Cookie 按站持有**：NodeSeek、linux.do、妖火的登录 Cookie 由 WebView 与 Android `CookieManager` 按站持有；App 只在用户从账号中心主动发起按站清除时删除，原站亦可使会话过期。
- **敏感配置存于 SecureStore**：NodeImage API Key、可选保存的账号凭据（支持时受 Android 用户身份认证保护）与代理配置存于 Android SecureStore。
- **本机资料存于 SQLite**：本地收藏、关注、浏览历史与发帖草稿存于 SQLite。
- **备份自动脱敏**：JSON 备份导出与恢复过滤 `Cookie`、`token`、`password`、`session`、`sid`、`csrf`、`proxy` 等敏感字段及私信记录。
- **日志白名单脱敏**：诊断日志与网络日志采用白名单脱敏。
- **后台摘要通知不含正文**：可选的 Android 后台摘要通知不包含帖子标题、正文或私信内容。

### 第三方数据接收方

除 NodeSeek、linux.do、V2EX、妖火四个原站外，以下第三方服务会在对应功能触发时接收数据：

- **SOV2EX**（`www.sov2ex.com`）：V2EX 搜索将查询关键词和所选筛选条件发送给 SOV2EX。
- **妖火第三方图床**（`aapi.helioho.st/upload.php`）：妖火上传的图片发送给该第三方图床（单张上限 20 MiB），并在正文中插入返回的 UBB 链接。
- **NodeImage**（`api.nodeimage.com`、`www.nodeimage.com`）：NodeSeek 图片上传使用用户授权的 NodeImage API Key 将所选图片发送至 NodeImage。
- **Google 搜索**（`www.google.com/search`）：未登录 NodeSeek / linux.do 时，用户触发匿名搜索会在受控 Custom Tab 中将站点限定搜索词发送给 Google。
- **Cloudflare**（`challenges.cloudflare.com`）：NodeSeek、linux.do 或 NodeImage 网页要求验证时，App 内 WebView 可加载 `challenges.cloudflare.com`。
- **LINUX DO 生态服务**：linux.do 账号中心可读取等级（`connect.linux.do`）和积分（`credit.linux.do`）；站点验证页可能访问 `cdk.linux.do`，帖内红包页使用 `hb.lafi.sh`；认证材料按对应站点使用。
- **GitHub**（`api.github.com`、`github.com`、`raw.githubusercontent.com`）：App 启动后首次前台就绪时向 `api.github.com` 检查新版本；「关于阅坛」手动检查和下载 APK，或在「外观」下载可选官方字体时访问 `github.com` 或 `raw.githubusercontent.com`。
- **用户配置的代理**：仅在用户主动启用应用内 HTTP / SOCKS5 代理时将网络请求经用户指定的代理服务器转发；应用失败 fail-closed，不静默直连。

## 本地开发

Node 版本以 `package.json` 的 `engines.node` 与 `.nvmrc` 为准。项目采用 Expo Prebuild / Development Build，不支持 Expo Go；`npm ci` 会自动应用 `patches/` 补丁并构建离线编辑器资源。

```bash
npm ci
npm run verify
npm run android
```

## 项目文档

| 文档 | 说明 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 协作与安全规则 |
| [DESIGN.md](DESIGN.md) | 视觉原则与否决项 |
| [domain-contracts.md](docs/domain-contracts.md) | 领域契约与测试/发布判断 |
| [performance/README.md](docs/performance/README.md) | 性能证伪与采样踩坑 |
| [code-cleanup-map.md](docs/code-cleanup-map.md) | 已确认未决项与证据缺口 |
| [agent-live.md](tests/live/agent-live.md) | 真实站点与系统验收场景 |
