# 领域契约与工程判断边界

仅留静态检查、类型与测试无法覆盖的取舍、多站语义、原站事实及测试/发布判断。代码与门禁以 `src/`、`scripts/`、`tests/` 为准。

## 1. 架构与抽象

- 按职责/变化原因拆分，不按行数；越界从根因修，不加文件豁免或行数/props 门禁。
- 仅语义、生命周期、权限与错误处理一致时共用实现；单一实现不预造注册表/工厂（第二 Discourse 站接入时再提升）。
- 新原生代码放 `modules/forum-platform/`，不在 Expo plugin 复制 Kotlin 或注入测试源码。

## 2. 产品范围与非目标

- **V2EX 公开只读**：无登录/通知/写操作；搜索经 SOV2EX（须隐私披露）。
- **匿名 L/NS 搜索**：仅站点限定 Google Custom Tab；禁抓 HTML、隐藏 WebView、登录失效隐式降级、第三方域名 App Links/`intent-filter`。
- **未核实写能力省略**：NodeSeek 删回复、妖火编回复、L/妖火新建私信不提供（妖火私信支持经 `aapi.helioho.st/upload.php` 传图插入 `[img]`，不含其他私信附件）；主帖编辑仅限本人帖。
- **第三方隔离**：SOV2EX、NodeImage、妖火图床（`aapi.helioho.st/upload.php`）、LDC 等 401/错误不影响论坛登录态；禁自动点 OAuth 授权/条款/支付密码；图床结果未知禁切第二图床重传。
- **不静默降级**：首页保完整卡片层级；净化后安全正文不因分类丢弃；单账号缺入口或空响应记 `NOT_VERIFIED`。

## 3. 核心语义

- **未知 != 0 / 1 楼 / 现在**：缺失时间/计数/楼层/状态保未知，保留显式 `0`。
- **登录与挑战**：`logged-in` 须来自权威当前用户接口（禁凭 Cookie/缓存 userId/公开页推断）；NodeSeek 无 `/api/account/getInfo?readme=1`；LDC 用数字 UID 匹配；NodeSeek `verified` 为游客 CF 通行证（`isLoggedIn=false`）；`unknown` 禁清 Cookie 或覆写已确认身份。CF 挑战凭协议头/挑战 DOM（`cf-mitigated: challenge`），普通 `403`/`429`/`404` 非挑战。
- **存储分离**：Android `CookieManager` 为唯一托管 Cookie 源（JS 不维白名单/不拼 Cookie 头/不持久化明文）；Cookie 与 SecureStore 凭据独立清理。
- **写操作 fail-closed**：缺权限即拒；发出后结果未知（`mayHaveSent`/断网/空回执）保稿、锁重并要求回读对账，禁自动重试；仅明确拒绝可重试，仅明确确认才清稿/落盘。
- **代理与恢复保护**：代理加载/应用失败须 fail-closed（禁静默直连）；本地 WebView 中继仅为本地加固非跨 App UID 认证。`ReaderData` 处 `recovery` 时禁回退默认源作授权或覆盖用户数据。
- **本地库与兼容**：本地收藏/关注/历史与原站分离，停用源仅隐藏不删；Cookie/token/密码/代理/私信正文禁入 `reader-data.db`、备份、AsyncStorage、诊断与摘要通知；改备份 v2、SecureStore key、签名或更新清单可信字段须带迁移与回退方案。

## 4. 原站实测事实

- **NodeSeek**：列表忽略 `pageSize`/`limit`/`page=2`，仅 `/page-N` 分页（~95–99 条/页），单页本地切片；通知为完整快照；投票 `x-dynamic-sign` 为 40 个 `'a'`，将来 403 先立新 bug，不猜签名/不引加密/不走隐藏 WebView。
- **linux.do（Discourse）**：已有帖 `POST /posts` 拒 `archetype=private_message`（私信转公开存双请求竞态）；私信已读用 `POST /topics/timings`（按 `post_number`）非 `track_visit`；公告确认独立于通知已读；`post_types` `4`=whisper（不计公开进度/分享）；`can_create_tag` 在 `/site.json` 顶层；摘要 `post_count` 不含主楼；`UsersController.summary` 缓存 ~1h，勿破缓存。
- **妖火**：浏览（`/bbs/`）与发帖分类不同，写操作禁回退 `classid=177`。
- **V2EX / SOV2EX**：用户页 `#replyN` 为总回复数非楼层（回复 ID 为 `#r_<id>`）；SOV2EX 深度上限 1,000（≤50/次），`timed_out: true` 保留命中并供同页重试。

## 5. 测试、真机与发布

- 最低可靠层保唯一 canonical owner，单层通过不代未测层；删并高风险测试前做负控；随机序失败按 seed 根治，禁用固定序/涨超时掩盖；改 `patches/*.patch` 验干净区前向应用；直接跑 Gradle 前先 `npm run build:composer`；Windows 编 Hermes 需 VS x64 Native Tools。
- 登出用独立 AVD（禁 App 内伪造/滤 Cookie）；`--approve-baseline` 须人工审；用户给主题链接用 `exp+wz-android://open-topic?url=<encoded>` 直达；Live 永排编删他人/既有帖、NodeSeek 反对、备份上云、发真图草稿、清登录与未批更新；可逆写操作须复原，结果分 `LIVE_PASS`/`NOT_VERIFIED`/`BLOCKED_BY_ENV`/失败报告。
- 更新公告仅含「更新内容」「问题修复」（空节省），禁含测试/验证/内部实现/SHA/哈希。
