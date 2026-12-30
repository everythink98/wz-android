<div align="center">
  <p>
    <img src="docs/assets/app-icon.png" width="84" alt="阅坛"><br>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-wordmark-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-wordmark-light.svg">
      <img src="docs/assets/hero-wordmark-light.svg" height="38" alt="阅坛">
    </picture>
  </p>
  <p>本地优先的 Android 多论坛客户端，支持 NodeSeek、linux.do、V2EX 与妖火。</p>
  <p>
    <a href="https://github.com/everythink98/wz-android/releases"><img src="https://img.shields.io/github/v/release/everythink98/wz-android?style=flat&logo=github&logoColor=white&label=Release&color=1677FF&labelColor=2D3840" alt="GitHub Release"></a>
    <img src="https://img.shields.io/badge/Android-10%2B-4A6D77?style=flat&logo=android&logoColor=white&labelColor=2D3840" alt="Android 10+">
    <img src="https://img.shields.io/badge/arm64--v8a-43484E?style=flat" alt="arm64-v8a">
  </p>
  <p>
    <a href="https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/cta-download-dark.svg"><source media="(prefers-color-scheme: light)" srcset="docs/assets/cta-download-light.svg"><img src="docs/assets/cta-download-light.svg" width="184" height="40" alt="下载最新 APK"></picture></a>&nbsp;&nbsp;<a href="https://github.com/everythink98/wz-android/releases"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/cta-releases-dark.svg"><source media="(prefers-color-scheme: light)" srcset="docs/assets/cta-releases-light.svg"><img src="docs/assets/cta-releases-light.svg" width="116" height="40" alt="全部版本"></picture></a>
  </p>
  <p>
    <a href="#站点支持">站点支持</a>
    &nbsp;·&nbsp;
    <a href="#核心能力">核心能力</a>
    &nbsp;·&nbsp;
    <a href="#隐私与第三方接收方">隐私说明</a>
    &nbsp;·&nbsp;
    <a href="#本地开发">本地开发</a>
  </p>
</div>

<br>

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg">
    <img src="docs/assets/architecture-light.svg" width="600" alt="阅坛 按站隔离与本地存储架构">
  </picture>
</div>

## 站点支持

| 站点 | 权&#8288;限 | 主要支持 |
| --- | --- | --- |
| **NodeSeek** | 读&#8288;写 | 游客与登录浏览，发帖与编辑回复，签到、私信、星尘收款卡，NodeImage 传图 |
| **linux.do** | 读&#8288;写 | 分类筛选与阅读进度同步，高级搜索，发帖与回复编辑删除，通知与已有私信/聊天回复 |
| **V2EX** | 只&#8288;读 | 公开只读浏览，节点与分类筛选，经第三方 SOV2EX 搜索，无登录与写操作 |
| **妖火** | 读&#8288;写 | 分类浏览与登录后搜索，专用 UBB 发帖与回复删除，投票、收藏与已有消息回复 |

<details>
<summary><strong>展开四站完整能力与边界明细</strong></summary>

**NodeSeek**

- 浏览与搜索：游客与登录态均可浏览，支持分类筛选与 `新帖子`/`新评论` 排序；登录后原站搜索，未登录经受控 Custom Tab 走站点限定 Google 搜索。
- 互动与编辑：发帖（版块、阅读权限、内嵌投票）、编辑本人主帖、回复与编辑回复（不支持删回复）、点赞/鸡腿/反对（原站不支持取消）、原站收藏、投票与锁定投票；离线 Tiptap 富文本与 CodeMirror Markdown 双模式，经 NodeImage API Key 传图。
- 消息与扩展：`@我`、`回复主题`、已有私信查看与回复；每日普通/随机签到、鸡腿与星尘概览、星尘收款卡、应用内 Cloudflare 验证恢复。
- 星尘付款结果不明时，请打开「付款记录」并读到最后一页，确认原付款结果后点「已核对付款记录」。核对不会发起付款。待核对状态仅在本次应用进程内保留，重启后也请先核对原付款。

**linux.do**

- 浏览与搜索：分类筛选、`最新`/`热门`/`新·所有`/`新·话题`/`新·回复` 排序与原站阅读进度自动同步；登录后原站高级搜索，未登录经受控 Custom Tab 走站点限定 Google 搜索。
- 「最新」按发帖时间倒序排列。游客和登录用户都能看到当前分类的新帖提示。横幅累计去重后的新帖发布消息，不计回复。回到前台时会合并后台收到和补查到的消息。点击一次只取最新一页，最多插入 30 篇，同时清除这一批提示。原站在首页隐藏的主题可能计入提示，不会插入列表。登录后，「全部」会过滤静音分类，直接查看该分类仍可收到提示。
- 互动与编辑：发帖（版块模板、标签、投票）、编辑本人主帖、回复/编辑/删除回复、点赞、表情回应、Boost、原站书签、投票；离线 Tiptap 富文本与 CodeMirror Markdown 双模式，站内图片与附件上传。
- 消息与扩展：通知、回复、赞与已有私信/聊天回复（不支持新建私信）；Connect 等级、积分、帖内红包页、应用内 Cloudflare 验证恢复。
- 从「我的 → linux.do → LD 士多」或 L 站帖子里的商品链接进入商城。游客可浏览分类、筛选商品、查看店铺与评价。连接后可搜索、收藏、领券、订阅卡密补货提醒、兑换和管理订单。付款在 LDC 收银台完成，退款与售后前往士多原站。补货通知在「我的士多 → 系统消息」中查看。

**V2EX**

- 浏览与搜索：公开只读（无登录、无通知、无写操作）；支持节点与分类筛选及 `全部`/`最新`/`最热` 排序，经第三方 SOV2EX 搜索（支持排序、时间范围、节点、作者与 AND/OR 关键词，深度上限 1,000）。

**妖火**

- 浏览与搜索：分类浏览（浏览与发帖分类独立映射），登录后支持原站分类搜索。
- 互动与编辑：普通、悬赏、派币、投票、本地文件与外部资源等发帖，编辑本人主帖（含按权限追加悬赏），回复与删回复（不支持编辑回复），原站收藏与投票。发帖、编帖与主题回复支持 UBB 可视化和源码切换、表情、图片与视频。普通回复和楼层回复可独立选择经典表情、提及用户和通知楼主。普通回复可选附件，在发送回复时上传，原站文件回复没有楼主通知选项。
- 消息与扩展：收件箱、系统、聊天（支持查看与回复已有消息及经第三方图床传图，不支持新建私信）。

</details>

- **按站隔离**：登录会话、验证恢复、缓存与协议解析按站独立运行，单站异常不影响其他社区。
- **贴合原站能力**：四站按原站接口与当前账号权限提供互动，不伪造原站不存在的能力。
- **明确非目标**：不强求四站功能一致，不建云同步或服务端内容镜像，不以未登录页或外部浏览器作登录态依据，不做无行为收益的目录整理重构。

## 核心能力

| 模&#8288;块 | 说明 |
| --- | --- |
| **阅读工具** | 四站正文统一排版，支持楼层筛选（全部、只看楼主、只看带图）、帖内查找、正倒序真实分页与楼层直达。 |
| **正文渲染** | 按站兼容表格、代码与终端多 Tab、ANSI 着色、MathJax SVG 公式、折叠引用、十图轮播与有界大图预览。 |
| **外观字体** | 浅深主题，界面与阅读字号独立调节（85% 至 140%），可调行距、宽度、密度与未读红点；内置思源黑体，支持校验下载 4 款官方字体或导入本地字体。 |
| **本地资料** | 本地收藏、关注用户与浏览历史（上限 5,000 条）存于本机 SQLite；支持启停与拖拽排序内容源，停用仅隐藏不删本地资料。 |
| **草稿保护** | 发帖与编辑主帖草稿按站点与账号隔离存于本机 SQLite；楼层回复草稿仅保留在当前主题页内，离开后不持久化；写操作结果不明确时按 fail-closed 原则保留草稿，不盲目重试。 |
| **代理备份** | 支持多套 HTTP / SOCKS5 代理配置，应用失败 fail-closed 不静默直连；支持不超过 5 MiB 的脱敏 JSON 导出与合并恢复。 |

## 安装与更新

| 项&#8288;目 | 说明 |
| --- | --- |
| **系统要求** | Android 10（API 29）及以上，正式安装包为 `arm64-v8a` 架构。 |
| **版本来源** | 以 `package.json` 与 `app.json`（含 Android `versionCode`）为准。 |
| **应用更新** | 在「我的 → 关于阅坛」检查 GitHub Releases 并断点续传下载；取消安装后可离线复用已校验安装包。 |
| **历史版本** | 全部安装包与更新说明见 [GitHub Releases](https://github.com/everythink98/wz-android/releases)。 |

> [!NOTE]
> 应用内更新唤起系统安装前会校验文件 SHA-256、包名 `com.wz.reader`、版本与内置签名证书。

## 隐私与第三方接收方

| 项&#8288;目 | 策略 |
| --- | --- |
| **本地优先** | 无自建后端或云端账号，不提供云同步或服务端内容镜像。 |
| **登录会话** | NodeSeek、linux.do、妖火的登录 Cookie 由 WebView 与 Android `CookieManager` 按站持有；App 仅在用户从账号中心主动按站清除时删除，原站亦可使会话过期。 |
| **敏感配置** | NodeImage API Key、可选保存的账号凭据（支持时受 Android 用户身份认证保护）与代理配置存于 Android SecureStore。 |
| **士多授权与订单** | 按 linux.do 数字 UID 隔离。士多授权保存在 Android SecureStore，可在「我的士多」断开。待核对的订单请求使用 Android Keystore 管理的密钥加密，保存在应用私有目录。两者均不进入阅坛备份。原订单结果不明时保留记录，士多再次确认查无原单后可移除。 |
| **本机资料** | 本地收藏、关注、浏览历史以及发帖/编辑主帖草稿存于本机 SQLite；楼层回复草稿仅保留在当前主题页内，离开主题后不持久化。 |
| **备份脱敏** | JSON 备份导出与恢复过滤 `Cookie`、`token`、`password`、`session`、`sid`、`csrf`、`proxy` 等敏感字段及私信记录。 |
| **日志脱敏** | 诊断日志与网络日志采用白名单脱敏。 |
| **后台通知** | 可选的 Android 后台摘要通知不包含帖子标题、正文或私信内容。 |

<details>
<summary><strong>展开第三方数据接收方明细</strong></summary>

除 NodeSeek、linux.do、V2EX、妖火四个原站外，以下第三方服务会在对应功能触发时接收数据：

| 接收方 | 触发场景与发送数据 |
| --- | --- |
| **SOV2EX** | 访问 `www.sov2ex.com`。V2EX 搜索将查询关键词和所选筛选条件发送给 SOV2EX。停用当前单站搜索来源时保留输入文字，重新提交后才向其他来源搜索。 |
| **妖火图床** | 图片单张上限 20 MiB。上传前优先检查 `aapi.helioho.st/upload.php` 的上传能力，检查发现该源不可用时自动检查备用图床 `tc.qdqqd.com/uploadmt`，确认可用后才发送图片。上传结果待核对时，用户确认后可手动选择备用图床发起新上传。发帖、编帖和主题回复的视频发送到 `tc.qdqqd.com/uploadmt`，单个上限 50 MiB。图片和视频均以 UBB 链接插入正文。 |
| **NodeImage** | 访问 `api.nodeimage.com`、`www.nodeimage.com`。NodeSeek 图片上传使用用户授权的 NodeImage API Key 将所选图片发送至 NodeImage。 |
| **Google 搜索** | 访问 `www.google.com/search`。未登录 NodeSeek / linux.do 时，用户触发匿名搜索会在受控 Custom Tab 中将站点限定搜索词发送给 Google。 |
| **Bilibili** | 访问 `player.bilibili.com`、`www.bilibili.com/blackboard/webplayer/mbplayer.html`。帖子正文包含受允许的 Bilibili 嵌入视频时，应用内 WebView 会加载播放器页面（禁用第三方 Cookie）。 |
| **Cloudflare** | NodeSeek 或妖火的登录表单可从 `challenges.cloudflare.com` 加载 Turnstile。NodeSeek、linux.do 或 NodeImage 网页要求访问验证时，WebView 也可能访问该域名。 |
| **hCaptcha** | linux.do 账号密码登录触发人机验证时，WebView 从 `hcaptcha.com` 及其子域名加载验证组件，并与验证服务交互。 |
| **EngageLab** | 在妖火登录中选择 EngageLab 验证时，WebView 访问 `*.engagelab.com` 加载验证组件，并与验证服务交互。 |
| **阿里云验证码** | 在妖火登录中选择阿里云验证时，WebView 访问 `*.alicdn.com`、`*.aliyuncs.com` 和 `*.aliyun.com` 加载验证组件，并与验证服务交互。 |
| **LINUX DO 生态** | linux.do 账号中心可读取等级（`connect.linux.do`）和积分（`credit.linux.do`）；站点验证页可能访问 `cdk.linux.do`，帖内红包页使用 `hb.lafi.sh`；认证材料按对应站点使用。 |
| **linux.do 新帖提示** | 浏览「最新」时，App 向 `ping.ldstatic.com` 发送订阅频道和消息进度，长轮询获取新帖。切到后台后最多继续监听 5 分钟，系统可能提前暂停。回到原列表时会补查新帖。点击提示后，App 将最新的最多 60 个候选帖子编号提交给 linux.do，读取当前分类和账号可见的一页帖子。游客匿名订阅，登录后通过 `X-Shared-Session-Key` 请求头发送 linux.do 提供的共享会话密钥。订阅请求不携带论坛 Cookie。 |
| **LD 士多** | 打开商城后向 `api2.ldcstore.com` 请求商品等数据，图片由商家指定的图床提供。`i.imgur.com` 的公开商品封面加载失败时，阅坛会把原图地址发给第三方 `img.noobzone.ru` 代取一次，不携带账号凭据。商家头像、带参数的地址和其他图床不走该服务。连接时通过 `api1.ldcstore.com`、`connect.linux.do` 和 `ldcstore.com` 完成授权，兼容士多原有的 `*.ldspro.qzz.io` 授权回调。连接后士多会收到账号对应的查询、收藏、领券和订单等请求。支付页面由 `credit.linux.do` 提供。 |
| **GitHub** | App 启动后首次前台就绪时向 `api.github.com` 检查新版本。「关于阅坛」手动检查和下载 APK，或在「外观」下载可选官方字体时，App 会访问 `github.com` 或 `raw.githubusercontent.com`。选择 linux.do 的应用内 GitHub 登录时，OAuth 授权页由 `github.com` 提供。 |
| **加密 DNS** | 默认跟随系统。在「我的 → 网络设置 → DoH + ECH」选择服务，或在「域名解析」「ECH 配置」任一页点「添加自定义服务」填写 HTTPS 地址，点「应用」后生效。点面板左下角的信息图标可查看服务详情。地址解析和 ECH 配置默认使用同一服务，也可分别选择。在「管理服务」中可编辑、删除自定义服务或设置已选内置服务的引导 IP。每项服务都能看到它查询的域名。可填写最多 8 个公网引导 IP，留空由系统解析服务地址。[Edge Smart DoH](https://github.com/1molchuan/edge-smart-doh) 会调整部分站点的解析结果。[Yormb](https://cf-doh.yormb.cn/) 的两项共用入口，分别向 Cloudflare 和 Google 转发 DNS 查询。VPN 接管阅坛时，应用会暂停 DoH 并跟随系统分流。断开 VPN 后自动恢复所选服务。需要同时使用时，在服务面板开启「强制使用 DoH」并点「应用」。应用不会因解析失败自动换服务，DoH 和应用代理互斥。优先使用 ECH。兼容回退仍使用所选解析服务和 HTTPS，具体条件见下行。 |
| **一键优选** | 在 DoH 面板点「一键优选」才开始。阅坛向可测预设和自定义服务查询诊断域名，也会向入围服务查询四站域名。全程匿名，不携带论坛账号和 Cookie。地址和 ECH 配置各冷测 3 轮，至少成功 2 轮才参加对应项目。先固定 ECH 服务比较各家地址解析后的四站连通性，再固定表现最好的地址服务逐家比较 ECH。每组都先核实诊断连接的加密回执。最多复测 3 个组合，复测时四站都可达才能获得推荐。界面列出获选组合逐站的 HTTP 状态和收到响应头的耗时。两项推荐独立保存，即使选中同一家，之后更改其中一项也不会带动另一项。401、403 算可达，仍可能需要登录或验证。匿名访问 NodeSeek 返回 403 按正常连接计分。限流、服务器错误和连接失败均不合格。没有合格组合时保留原选择。`crypto.cloudflare.com` 的加密回执只证明诊断连接。「测试当前网络」匿名访问四站首页，可随时取消或重测。同一网络下最近 5 分钟完整测试有至少三站连接失败的组合暂不推荐。点「应用」后才切换线路。VPN 或应用代理生效时不测速。 |
| **应用内网页** | 跟随系统时网页自行握手。DoH 生效时，阅坛在本机解密经网页网关的 HTTPS 流量，独立校验网站证书。普通站点的原生请求和受控网页使用同一套网络库，优先尝试 ECH。无可用配置、单独查询配置重试后仍超时或网站经认证确认停用时，可能使用普通 HTTPS。内容仍加密，网络可能看见网站域名。每次安装使用独立密钥，不向系统安装根证书。阅坛可在内存中接触请求正文和凭据，不将它们写入网络日志。Cloudflare 验证服务及其子域由浏览器直接握手，不能据此确认 ECH。登录、二步验证和退出仍由独立窗口执行，无法安全转交时停止提交。可在「网络日志」核对网页连接和握手结果。关闭 DoH 可停止网页网关。 |
| **用户代理** | 仅在用户主动启用应用内 HTTP / SOCKS5 代理时将网络请求经用户指定的代理服务器转发；应用失败 fail-closed，不静默直连。 |

</details>

## 本地开发

Node 版本以 `package.json` 的 `engines.node` 与 `.nvmrc` 为准。项目采用 Expo Prebuild / Development Build，不支持 Expo Go。`npm ci` 会自动应用 `patches/` 补丁并构建离线编辑器资源。

首次构建 Android 前，按[阅坛传输库构建说明](modules/forum-platform/transport/README.md)从源码生成或导入锁定的 AAR 和 POM。后续构建直接复用本机校验通过的版本。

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
