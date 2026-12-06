<p align="center">
  <img src="assets/icon.png" width="108" alt="阅坛 Android 应用图标" />
</p>

<h1 align="center">阅坛 Android</h1>

<p align="center">
  <strong>本地优先的 Android 多论坛客户端，聚合多个中文社区的发现、搜索、阅读与互动。</strong>
</p>

<p align="center">
  NodeSeek&nbsp;&nbsp;·&nbsp;&nbsp;linux.do&nbsp;&nbsp;·&nbsp;&nbsp;V2EX&nbsp;&nbsp;·&nbsp;&nbsp;妖火
</p>

<p align="center">
  <a href="https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk">
    <img alt="下载最新版 APK" src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD_APK-%E6%9C%80%E6%96%B0%E7%89%88-2ea44f?style=for-the-badge&logo=android&logoColor=white" />
  </a>
  <a href="https://github.com/everythink98/wz-android/releases/latest">
    <img alt="最新 Release 版本" src="https://img.shields.io/github/v/release/everythink98/wz-android?label=Release&style=for-the-badge&logo=github&color=1677FF" />
  </a>
</p>

<p align="center">
  <img alt="Android 10+ (API 29)" src="https://img.shields.io/badge/Android-10%2B%20(API%2029)-475569?style=flat-square" />
  <img alt="ABI arm64-v8a" src="https://img.shields.io/badge/ABI-arm64--v8a-475569?style=flat-square" />
  <img alt="本地优先 · 无自建后端" src="https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E4%BC%98%E5%85%88-%E6%97%A0%E8%87%AA%E5%BB%BA%E5%90%8E%E7%AB%AF-4B7481?style=flat-square" />
  <a href="https://github.com/everythink98/wz-android/actions/workflows/ci.yml">
    <img alt="CI 状态" src="https://img.shields.io/github/actions/workflow/status/everythink98/wz-android/ci.yml?branch=main&style=flat-square&label=CI" />
  </a>
</p>

<p align="center">
  <a href="#核心特性">核心特性</a> ·
  <a href="#四站对比">四站对比</a> ·
  <a href="#下载安装">下载安装</a> ·
  <a href="#产品原则与边界">产品原则与边界</a> ·
  <a href="#隐私边界">隐私边界</a> ·
  <a href="#开发构建">开发构建</a> ·
  <a href="#项目文档">项目文档</a>
</p>

---

阅坛 Android 面向同时使用多个中文社区的 Android 用户，在同一个 App 中整合内容发现、搜索、深度阅读、发帖回复、消息私信与账号管理，不依赖阅坛云端账号或自建后端。

> [!NOTE]
> **统一阅读体验，保留社区差异。** NodeSeek、linux.do、V2EX 与妖火共享一致的导航、阅读排版和本机资料库；登录会话、验证恢复、缓存与协议按站隔离，单站异常不会影响其他社区。后续社区可作为独立来源接入。

## 核心特性

<table>
  <tr>
    <td width="50%" valign="top">
      <p><strong>跨站发现与内容源管理</strong></p>
      <ul>
        <li>底部固定「首页」「搜索」「消息」「我的」四个主入口</li>
        <li>首页「全部」按自定义顺序聚合社区并过滤原站置顶，支持全部 / 未读 / 已读 / 收藏筛选</li>
        <li>切换单站支持原站置顶、版块分类、排序、下拉刷新与连续分页</li>
        <li>在「我的 → 内容源」统一启停站点并拖拽排序（兼容 TalkBack），停用即停止读取与后台通知且保留本机资料</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <p><strong>统一搜索与多维筛选</strong></p>
      <ul>
        <li>支持多站结果预览、单站连续分页与最近搜索历史</li>
        <li>V2EX 搜索由 SOV2EX 提供，支持节点、时间、作者和关键词筛选</li>
        <li>已登录站点支持原站搜索与专属筛选，linux.do 支持登录后 AI 搜索</li>
        <li>未登录 NodeSeek / linux.do 提供受控 Google <code>site:</code> Custom Tab，可从菜单一键回到原生主题页</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p><strong>深度阅读与长图分享</strong></p>
      <ul>
        <li>支持引用展开、已采纳答案、代码块与 ANSI 终端报告、宽表格横滑、图片轮播与缩放保存、原生音视频、SVG、MathJax 本地公式、Callout、投票及星辰收款卡</li>
        <li>支持正倒序双向楼层续读、左下快捷跳楼、评论筛选与查找、linux.do 跨设备阅读进度同步与自动续读</li>
        <li>Android 主楼支持原生跨块连续文字选区，回复支持整条长按复制</li>
        <li>主题菜单支持链接分享及 1440 px 无损 PNG 整帖长图导出与相册保存</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <p><strong>发帖、回复与双模式编辑</strong></p>
      <ul>
        <li>发帖与主帖编辑使用按站点和账号隔离的 SQLite 草稿，并支持防重复提交。楼层回复草稿保留在当前详情页面，离开该详情后不再保存</li>
        <li>NodeSeek / linux.do 共用离线富文本与 Markdown 源码双模式编辑器（支持表格、表情/贴纸、图片上传占位与投票）</li>
        <li>妖火提供独立 UBB / 纯文本编辑器与原站表情，支持多种发帖类型与本地文件帖</li>
        <li>按原站权限提供点赞 / 表情反应、Boost 加电、原站收藏、投票、签到、星辰付款与图片上传</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p><strong>统一消息、账号与本机库</strong></p>
      <ul>
        <li>「消息」聚合 NodeSeek / linux.do / 妖火通知与私信，支持原站分类、未读筛选、气泡会话、历史加载、回复与公告阅读确认</li>
        <li>可选开启不含正文内容的 Android 后台摘要通知</li>
        <li>「我的」内置多站隔离会话、站内登录、Cloudflare 验证恢复、受 Android 用户身份认证保护的凭据自动填入及各站专属服务</li>
        <li>直达本机「收藏」「关注」「历史」（SQLite 事务存储）与 JSON 备份恢复</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <p><strong>外观排版、网络与诊断工具</strong></p>
      <ul>
        <li>浅色 / 深色主题，界面与阅读独立调节字号与字体，支持列表密度、行距、正文宽度与未读圆点开关</li>
        <li>内置思源黑体，支持一键下载思源宋体、霞鹜文楷、IBM Plex Sans SC、Inter 及导入本地 TTF / OTF 字体</li>
        <li>「网络设置」支持跟随系统或应用内 HTTP / SOCKS5 代理（fail-closed）、四站并发连通性测试与脱敏网络日志</li>
        <li>内置跨进程脱敏「问题诊断」导出与「关于阅坛」断点续传、验签更新</li>
      </ul>
    </td>
  </tr>
</table>

## 四站对比

| 能力 | NodeSeek | linux.do | 妖火 | V2EX |
| --- | --- | --- | --- | --- |
| **浏览与排序** | 公开/登录 · 新帖子 / 新评论 | 公开/登录 · 最新 / 热门 / 新·系列 | 登录后浏览 · 版块分类 | 公开浏览 · 全部 / 最新 / 最热 |
| **搜索能力** | 登录后原站搜索<br>匿名 Google 搜索 | 登录后原站搜索 / AI 搜索<br>匿名 Google 搜索 | 登录后原站搜索与版块筛选 | SOV2EX 搜索（节点 / 时间 / 作者） |
| **发帖与主帖编辑** | 分类 / 动态阅读权限 / 私有帖 / 投票 / 星辰卡 | 分类 / 标签 / 模板 / 正文投票 / 问答主题 | 普通 / 悬赏（支持追加）/ 派币 / 投票 / 资源 / 文件帖 | 只读 |
| **回复与编辑删除** | 富文本 / Markdown 回复、楼层回复、编辑 | 富文本 / Markdown 回复、楼层回复、编辑与删除 | UBB / 纯文本回复、楼层回复、删除 | 只读 |
| **站内互动** | 点赞、反对、加鸡腿、原站收藏、投票（含锁票）、星辰付款 | 点赞、表情反应、Boost 加电、原站书签、投票、公告确认 | 原站收藏、投票 | 只读展示 |
| **图片与附件** | NodeImage 上传 | 原站图片与附件上传 | 图片发往 `aapi.helioho.st/upload.php`，在正文中插入 UBB 链接；支持随帖文件 | — |
| **阅读增强** | ANSI 终端报告与魔法页签 | Callout、MathJax 公式、图片轮播、自动续读与进度同步 | UBB 与原站附件兼容 | @ 提及与楼层跳转 |
| **消息与私信** | 通知与私信（支持主页发起） | 通知与私信会话（含公告确认） | 收件箱 / 系统 / 聊天与回复 | — |
| **账号专项服务** | 每日签到、鸡腿 / 星辰流水、NodeImage 授权 | Connect 等级、LINUX DO Credit（LDC）余额与明细 | 妖晶 / 经验 / 会员资料 | 无需登录 |

> 各项互动受原站支持与当前账号逐对象权限约束；完整入口、权限和回归范围以[产品地图](docs/product-map.md)为准。

## 下载安装

- **[直接下载最新版 APK（arm64-v8a）](https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk)**
- **[查看全部历史版本与更新说明](https://github.com/everythink98/wz-android/releases)**

| 项目 | 说明 |
| --- | --- |
| **系统要求** | Android 10（API 29）及以上 |
| **安装包架构** | Android `arm64-v8a` Release APK |
| **版本信息** | 当前版本号与 Android `versionCode` 以 `package.json` 和 `app.json` 为准 |
| **首次安装** | 安装第三方 APK 时，Android 可能会提示允许「安装未知应用」 |

> [!TIP]
> 安装后可在 **「我的 → 关于阅坛」** 直接检查并下载更新，支持断点续传；唤起系统安装器前会自动校验文件 SHA-256、包名、版本及内置签名证书。

## 产品原则与边界

阅坛 Android 围绕四条核心旅程组织功能：① 聚合或单站浏览首页并往返原列表状态；② 全站或单站搜索并保留关键词与筛选上下文；③ 通过本机收藏、历史和关注续读，不依赖云端账号体系；④ 按需登录来源，在原站明确权限下互动，失败保稿并回滚乐观状态。

- **保持已有能力**：[产品地图](docs/product-map.md)中的现有可用能力是回归契约；修复、重构和回退不得静默降低功能，确需移除或改变时先取得用户同意。
- **优先使用本机数据**：Cookie、NodeImage API Key、代理和阅读资料留在设备；备份继续排除敏感字段。
- **统一阅读、按站提供互动**：四站共享发现、搜索、详情与续读流程；登录、回复、投票、编辑、删除和上传仅在原站支持、当前账号有权限且可安全验证时提供，不伪造原站不存在的能力。
- **以原站数据为依据、隔离各来源**：登录态、权限、字段和写操作目标来自 App 内原站数据，不靠作者名或猜测补齐；单站失败不影响其他来源，请求、缓存、错误和写操作不串站。
- **保持操作状态、采用最小完整改动**：详情、用户页、搜索与列表往返保留筛选、草稿、分页与滚动状态；改动服务于真实用户流程并配对匹配风险的验证，不为假想扩展堆砌抽象或依赖。
- **非目标**：不要求四站功能/权限完全一致，不替代原站全部管理与账号设置，不建云端同步或服务端内容镜像，不以未登录页/桌面浏览器/第三方客户端充当登录态依据，不为目录整齐做无行为收益的大规模重构。
- **发布节奏**：常规版本合并若干小功能或缺陷修复后发布，阻断性崩溃、隐私或核心来源故障可单独发紧急修复；每个发布候选须通过自动检查、正式构建检查与保留数据的只读设备冒烟测试。

## 隐私边界

- **无自建后端**：Cookie、账号会话、草稿和本机资料均保存在设备本地，不上传到阅坛自有服务；认证材料仅用于对应原站、NodeImage、LINUX DO Credit 或用户配置的代理请求。
- **会话按站隔离**：NodeSeek、linux.do 和妖火的登录 Cookie 由网站 WebView 与 Android `CookieManager` 持有，不复制到 SecureStore、ReaderData 或备份；仅当用户在账号中心主动执行按站清除时才定向删除对应站点数据。
- **凭据加密存储**：NodeImage API Key、可选保存的账号密码（支持时受 Android 用户身份认证保护）与 HTTP / SOCKS5 代理配置保存在 Android SecureStore 中。
- **本机资料与备份**。收藏、关注、历史、发帖和主帖编辑草稿使用 SQLite。旧 AsyncStorage 资料在首次加载时迁移。JSON 备份恢复会合并资料及删除标记，并应用备份中明确保存的设置。备份导出和恢复会过滤 Cookie、token、password、session、sid、csrf、proxy 等敏感字段，账号凭据留在设备上。
- **搜索与图片接收方**。V2EX 搜索会把查询关键词和所选筛选条件发给 SOV2EX。妖火图片上传将所选图片发送至 `aapi.helioho.st/upload.php`，上限为 20 MiB。
- **脱敏诊断与摘要通知**：问题诊断与网络日志采用白名单脱敏，不记录正文、凭据、Cookie 或原始 URL；可选 Android 摘要通知不包含帖子标题、正文或私信内容。

## 开发构建

- **技术栈**：Expo（Development Build / Prebuild，不能使用 Expo Go）· React Native · TypeScript · TanStack Query · FlashList · Expo SQLite · Tiptap + CodeMirror · MathJax 4
- **仓库结构**：`src/` 按 `app`、`domain`、`features`、`sources`、`platform`、`ui` 六层划分职责；根目录 `android/` 由 Expo prebuild 生成，持久配置在 `app.json` 与 `plugins/`，本地 Android 原生模块位于 `modules/forum-platform/` 与 `modules/forum-content-selection/`，第三方依赖补丁位于 `patches/`（详见[架构说明](docs/architecture.md)）。
- **环境要求**：推荐 Node.js 24 LTS 最新补丁（最低 24.15.0，`.nvmrc` 跟随 24 系列），兼容 Node.js 22.22.2 及以上的 22 系列和 Node.js 26；具体范围以 `package.json` 的 `engines.node` 为准，CI 严格检查依赖的 Node 版本要求（`.nvmrc` 不会自动切换当前终端，执行命令前需确认 `node -v`）。另需 Android SDK、Java 构建环境，以及模拟器或已开启 USB 调试的 Android 手机；保留数据的设备必须先按[覆盖安装流程](docs/operator-runbook.md#覆盖安装)核对安装身份。

```powershell
npm ci
npm run verify
npm run android
```

`npm ci` 通过 `postinstall` 自动应用源码补丁并构建离线编辑器资源；`npm run verify` 执行 lint、格式、架构、单元、UI、文档与版本门禁；`npm run android` 编译并安装 Expo 开发构建。日常命令、原生验证、Replay、Smoke 和发布操作见[维护手册](docs/operator-runbook.md)。

## 项目文档

首次接手请先阅读 [AGENTS.md](AGENTS.md) 与本文件。同一事实的完整说明只保留在对应权威文档中。

<details>
<summary><strong>展开全部项目文档索引（8 篇）</strong></summary>

| 文档 | 用途 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 协作硬约束、设备与数据安全边界、权威文档索引 |
| [设计指南](DESIGN.md) | 已确认的视觉取舍、组件复用、配色、毛玻璃与页面规范 |
| [产品地图](docs/product-map.md) | 当前产品行为、入口、共享实现边界与能力 ID |
| [架构说明](docs/architecture.md) | 模块职责、代码组织、接口、数据与原生配置边界 |
| [维护手册](docs/operator-runbook.md) | 构建、验证与测试规则、覆盖安装、Replay、Smoke、性能与发布步骤 |
| [性能与回归踩坑手册](docs/performance/README.md) | 已做实验、验证结论、失败原因、否决方案与继续入口；不依赖本机快照 |
| [技术债务与待验收项](docs/code-cleanup-map.md) | 待解决问题、历史未决项与证据缺口 |
| [Agent Live 验收](tests/live/agent-live.md) | App 内真实来源和系统能力的验收场景 |

</details>

> [!IMPORTANT]
> 产品行为或运行时改动须先在[产品地图](docs/product-map.md)中选择受影响的能力 ID，再沿入口、共享实现边界、自动测试和模拟器路径展开回归。请勿提交 keystore、`.env.release.local` 或任何明文凭据。
