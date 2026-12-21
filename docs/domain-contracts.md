# 领域契约与工程判断边界

仅留静态检查、类型与测试无法覆盖的取舍、多站语义、原站事实及测试/发布判断。代码与门禁以 `src/`、`scripts/`、`tests/` 为准。

## 1. 架构与抽象

- 跨模块重构先从用户操作和正确结果推导谁作决定、谁接收结果、何时结束，再用旧实现、测试和历史故障找反例。用一次具体的需求变化检验职责划分。例如搜索结果改成分组展示时，删帖逻辑应当无需理解新的分组结构。
- 涉及缓存、异步任务或资源复用时，沿创建、持有、使用、失效、释放和再次进入追踪同一对象。核对谁限制持有量、谁在取消或退出后释放资源，以及迟到的结果能否影响下一次操作。
- 按职责/变化原因拆分，不按行数；越界从根因修，不加文件豁免或行数/props 门禁。
- 纯重构保持用户可见行为和对外接口不变，兼容已有数据。跨模块时分阶段迁移调用方，每个阶段都要能独立验证。相关入口通过验证且没有剩余依赖后，再删除旧实现。
- 仅语义、生命周期、权限与错误处理一致时共用实现；单一实现不预造注册表/工厂（第二 Discourse 站接入时再提升）。
- 新原生代码放 `modules/forum-platform/`，不在 Expo plugin 复制 Kotlin 或注入测试源码。

## 2. 产品范围与非目标

- **V2EX 公开只读**：无登录/通知/写操作；搜索经 SOV2EX（须隐私披露）。
- **匿名 L/NS 搜索**：仅站点限定 Google Custom Tab；禁抓 HTML、隐藏 WebView、登录失效隐式降级、第三方域名 App Links/`intent-filter`。
- **未核实写能力省略**：NodeSeek 删回复、妖火编回复、L/妖火新建私信不提供。妖火已有私信支持上传图片并插入 `[img]`，附件类型仅限图片。主帖编辑仅限本人帖。
- **第三方隔离**：SOV2EX、NodeImage、妖火图床（`aapi.helioho.st/upload.php`、`tc.qdqqd.com/uploadmt`）、LDC 等 401/错误不影响论坛登录态；禁自动点 OAuth 授权/条款/支付密码；图床结果未知禁切第二图床重传。
- **LD 士多**的商品、店铺、评价、结算和订单由独立原生路由呈现。入口受 linux.do 来源开关约束，帖子链接仅解析浏览目的地。授权须由本人确认，按当前论坛数字 UID 验证士多身份，收银台另核对 LDC 身份。士多授权失效只断开士多，离开商城或切号即撤销旧页面的请求权限并移除私有查询。
- **士多账号核对**。LDC、红包或士多授权页关闭后，士多等待 Cookie 交接和论坛账号核对结束，再恢复已有连接。阅读验证接管这些页面时，等待范围包括验证页关闭后的交接。交接失败或因停用来源而中断时，隐藏原账号内容、移除士多私有查询并提供账号核对入口。重试期间保持受限，确认仍是原账号后再恢复原页面。
- **士多连接中断**。应用退后台时取消尚未挂载的连接页，保留已挂载的授权页。打开主题等其他页面盖住士多时，取消未完成的连接，已建立的连接继续按原有效期判断。授权在离开期间到期，返回士多时再提示。换号或其他验证页接管导致连接或恢复被取消时，保留原有账号提示，不额外报错或弹出连接面板。用户可手动重连，这次取消不记作主动选择「先逛逛」。
- **士多搜索**。访客从商品搜索发起论坛登录，可将当前目录的搜索词交给首次确认的账号一次。账号重新核对后，只有提交搜索的原账号可以恢复该词。清空、改搜或切换账号后不得再提交旧词。
- **士多交易**以服务端报价和订单回查为准。确认时重新核价，金额或选券变化须再次确认。先按账号记录订单意图与提交标识，再单次发送。回执不明只查原单，明确重试复用原提交标识。用户选择移除待核对记录时，须按原标识再次查无订单才可移除。本机记录损坏或无法读取时暂停新下单，仍可查看和管理服务端已核实归属的订单。
- **订单账本升级与回退**。首次读取时按账号迁移旧版 SecureStore 的加密记录，沿用原提交标识。待核对期间，旧存储项保留新版加密账本的引用，原版 1.3.181 读到引用会暂停该账号下单。旧版偏好读取为空时，只有文件不存在或确认为空表才可新建订单。提交前确认没有待恢复的旧副本并同步所在目录。Android 备份与设备迁移同时排除 SecureStore 和它的恢复副本。
- **保留数据的回退构建**须包含新版账本读取和冲突检查。旧偏好被还原、引用丢失时，账本读取器会重建引用。原版 1.3.181 无法自行读取独立账本。清空待核对记录后移除引用，回退期间新增的旧版记录在下次升级时重新导入。新旧记录冲突时保留两份密文并暂停下单。
- **收银台**仅在原账号、原订单页面仍有效且 WebView 已挂载时跨前后台保留。收银台关闭或回跳后，在前台重新读取原单判断支付结果。交付内容仅保留在活动详情页，用户主动展开或复制。退后台会中止尚未完成的付款准备并收起交付内容。验收见 [LIVE-STORE](../tests/live/agent-live.md)。
- **妖火图片自动选源**：用同源、无文件的 `OPTIONS` 回执确认图床允许上传。主图床的检查未确认上传能力或发出后遇到网络故障时，检查备用图床。认证、限流、安全验证和回执来源异常会终止本次操作。每次自动选源最多发出一次图片上传请求。
- **上传结果核对**：发帖、编帖的待核对记录随 SQLite 草稿保存。主题和私信回复的锁仅存于同账号、同会话的进程内，linux.do 私信两种入口按原站会话 ID 共用该锁。妖火图片可在人工核对后手动改选备用图床。视频仅用于发帖、编帖和主题回复，妖火私信保留原生输入和 2000 字上限。
- **不静默降级**：首页保完整卡片层级；净化后安全正文不因分类丢弃；单账号缺入口或空响应记 `NOT_VERIFIED`。

## 3. 核心语义

- **页面与会话交接**。离开页面或登录会话变化后，旧的发帖、回复和消息写入确认失效。签到只使用点击时的账号和登录会话。已发出的请求仍按原账号、会话和目标核对回执，旧回调不能改动新草稿。回到同一账号、同一会话的页面后，仍可从原列表或快捷入口查看帖子、用户主页和积分。

- **清空历史记录**。确认时核对当前页面、筛选条件和历史记录的条目集合。条目增加、减少或替换后需要重新确认。只更新同一批条目的展示信息不影响确认。

- **视频加载与全屏交接**。当前播放器绑定的原生显示区域有了有效宽高，才加载视频。列表行完成布局可能早于这个时点。尺寸变化和全屏往返不重复加载同一来源。进入全屏时先保留可见画面，再发出全屏事件。只有同一播放器的同一视频能沿用这幅画面。全屏期间回收列表行不会中断播放，退出后若原行已回收就释放播放器。播放出错、切换视频或目标视图移除时，立即撤下交接画面。

- **播放缓存**。音频和视频都保留来源声明的 HLS 类型。论坛播放器按 Media3 的请求用途分流。HLS 主清单、子清单、密钥请求以及 DASH 清单请求绕过媒体磁盘缓存，即使同一地址已作为普通文件或分片缓存。Media3 可以复用内存中的密钥。普通文件和分片遵守响应缓存策略，HTTP 200 的 HTML 页面不写入播放缓存。升级播放器时用实际 HLS 和动态 DASH 播放源复验。

- **Android 上传**。带 `withUploadTransport` 标记的请求由 XHR 发送。实际发送后交给上传停滞和等待响应计时器。原生层消费并移除内部的 `X-WZ-Upload-Single-Shot` 标记，`OneShotRequestBody` 和 `SingleShotUploadNetworkGuard` 共同限制请求只发送一次。跳转本身不能确认附件或帖子已创建。

- **回复重发确认**。主题回复和私信发送后若回执不明，进程内按站点、账号、登录会话、目标和发送内容的摘要保留记录。退出再进入仍需核对，linux.do 同一私信的主题页和消息页共用记录。收到成功回执后清除记录。
- **通知已读**。同一账号、登录会话和阅读目标共用回执。已发出但未确认的请求在退出重入后仍需手动重试。会话内新到的消息按消息标识单独判断，私信的可见楼层和阅读时长只由当前页面采集。
- **星尘付款**。同一付款账号、收款人和 `refId` 在进程内共用待核对记录和一次性付款回执，回收卡片后仍然有效。按全部记录判断收款是否关闭，单独核对本人是否付款。即使收款项允许多次付款，回执未知后也须重新读取全部付款记录并由用户确认已核对。核对动作只解除本次限制，不代表确认到账，也不发起新付款。
- **论坛搜索**。停用已提交查询所选的单站来源时，保留输入文字并撤销该次提交。向其他来源搜索需要用户重新提交。重试 SOV2EX 的同一超时页时，按相同查询、筛选、排序和页面保留已有命中并去重，单站与聚合预览分别处理。保留新响应的字段和相对顺序。仅在旧结果出现的帖子按创建时间并入，按相关性排序时追加到新结果之后。重新提交后，尚未完成的后续页只在再次读到相同页面时合并。

- **未知 != 0 / 1 楼 / 现在**：缺失时间/计数/楼层/状态保未知，保留显式 `0`。
- **登录与挑战**：`logged-in` 须来自权威当前用户接口（禁凭 Cookie/缓存 userId/公开页推断）；NodeSeek 无 `/api/account/getInfo?readme=1`；LDC 用数字 UID 匹配；NodeSeek `verified` 为游客 CF 通行证（`isLoggedIn=false`）；`unknown` 禁清 Cookie 或覆写已确认身份。CF 挑战凭协议头/挑战 DOM（`cf-mitigated: challenge`），普通 `403`/`429`/`404` 非挑战。
- **存储分离**：Android `CookieManager` 为唯一托管 Cookie 源（JS 不维白名单/不拼 Cookie 头/不持久化明文）；Cookie 与 SecureStore 凭据独立清理。
- **写操作 fail-closed**：缺权限即拒；发出后结果未知（`mayHaveSent`/断网/空回执）保稿、锁重并要求回读对账，禁自动重试；仅明确拒绝可重试，仅明确确认才清稿/落盘。
- **代理与恢复保护**：代理加载/应用失败须 fail-closed（禁静默直连）；本地 WebView 中继仅为本地加固非跨 App UID 认证。`ReaderData` 处 `recovery` 时禁回退默认源作授权或覆盖用户数据。
- **本地库与兼容**：本地收藏/关注/历史与原站分离，停用源仅隐藏不删；Cookie/token/密码/代理/私信正文禁入 `reader-data.db`、备份、AsyncStorage、诊断与摘要通知；改备份 v2、SecureStore key、签名或更新清单可信字段须带迁移与回退方案。
- **进程退出归因**。Android 11 及以上核对应用 UID、进程名、PID 和进程会话标识。只有升级前尚未登记会话标识的旧版，才允许用进程时间窗内唯一匹配的退出记录。系统未提供可核对的记录时记为 `unavailable`，无法据此区分用户强停和低内存终止。Android 10 及以下记为 `unsupported`。

## 4. 原站实测事实

- 2026-12-21 在主模拟器只读核对 linux.do 公开主题。楼层的 `can_boost` 为布尔值，`boosts[]` 中的 `can_delete` 可为 `null`。保留加电内容，仅显式 `true` 开放删除。上游[加电控制器](https://github.com/discourse/discourse-boosts/blob/4b93fdb5748db05a633b234bb7ee69fc8a6f32e8/app/controllers/discourse_boosts/boosts_controller.rb#L7-L45)创建成功时直接返回[加电对象](https://github.com/discourse/discourse-boosts/blob/4b93fdb5748db05a633b234bb7ee69fc8a6f32e8/app/serializers/discourse_boosts/boost_serializer.rb)，删除成功时返回 HTTP 204。未在原站执行创建或删除，其他不明确的回执保留待核对状态。

- 2026-12-16 核对 linux.do 的[新话题事件](https://github.com/discourse/discourse/blob/7b9048f755923e11959448617f1071372d444c97/app/models/topic_tracking_state.rb)与[横幅加载逻辑](https://github.com/discourse/discourse/blob/7b9048f755923e11959448617f1071372d444c97/frontend/discourse/app/models/topic-list.ts#L357-L388)。原站一次提交 34 个话题 ID 时只返回 30 条，随即清除该次提示。客户端「最新」保留 `order=created&ascending=false`，只统计 MessageBus 的 `/new` 频道中的 `new_topic`。[分类列表包含子分类](https://github.com/discourse/discourse/blob/7b9048f755923e11959448617f1071372d444c97/lib/topic_query.rb#L852-L867)，新帖提示按相同范围筛选。游客匿名长轮询，登录后只向已核对的 `https://ping.ldstatic.com` 发送站点提供的共享会话头。
- 新帖订阅最多保留 60 个候选。消息只能证明发过帖。回到前台或在前台收到消息后，客户端按当前身份和分类用 `topic_ids` 查询实际可见的帖子，排除已在列表里的帖子。若成功返回不足 30 条且仍缺少 ID，分别等待 600 ms、1,500 ms 后只复查缺少的 ID，最多两次。站点的[网盘资源分类](https://linux.do/t/topic/870439)默认不进入首页信息流，游客也可能收到这类消息，不按分类编号硬编码例外。
- 订阅受阻后，用户完成验证或当前列表成功重新读取首屏可恢复订阅。自动重读与手动刷新按同一规则判断。翻页、本地插入和验证前已经开始的旧请求都不能解除新出现的阻断。
- 横幅只计入已经确认可见、下一次点击能插入的帖子，每批最多 30 条。点数字横幅直接按创建时间把该批并入已加载的各页，不再请求同一批。分页游标和置顶顺序不变。满一页后其他候选留到下一批检查。检查失败显示重试入口，遇到验证由用户点击后打开，不把待验证条数显示为可读条数。预查和已确认的帖子只属于原账号、原分类和原列表。退到后台只续听消息。
- 读者向下浏览时，推迟添加新帖横幅，避免挪动当前内容。滑回顶部时同时采纳滚动、拖动结束和惯性滚动结束的位置。Android 快速滑动可能跳过最后一次普通滚动回调，不能只根据中途的位置断定列表仍未到顶。
- 2026-12-17 核实了 [Discourse 的分类静音设置](https://github.com/discourse/discourse/blob/7b9048f755923e11959448617f1071372d444c97/app/serializers/current_user_serializer.rb#L339-L345)和[指定分类的例外](https://github.com/discourse/discourse/blob/7b9048f755923e11959448617f1071372d444c97/lib/topic_query.rb#L1034-L1076)。同一测试账号能收到静音分类新帖消息，按 ID 查询「全部」返回空列表，指定该分类时能查到。登录订阅从 `/latest` 的 `currentUser` 读取 `muted_category_ids` 和 `indirectly_muted_category_ids`。跳过静音分类消息仍推进频道位置，直接查看该分类时保留提示。
- 从「最新」列表切到后台时，仅给已有订阅最多 5 分钟的续听时间。使用 Android JobScheduler 执行一次限时任务，并让 React Native 在任务期间继续处理网络响应。任务随订阅结束，不启用常驻前台服务。系统可推迟或提前停止任务。回前台时关闭旧请求，使用当前列表最后接收的位置立即补查一次，然后恢复长轮询。切换页面、切换账号或遇到验证时停止旧订阅。订阅初始化需要验证时，即使尚无候选也显示「验证后接收新帖」。在原列表点击并通过验证后重新取得订阅凭据，从保存的频道位置继续监听。
- [MessageBus 5.1.0](https://github.com/discourse/message_bus/blob/v5.1.0/lib/message_bus/client.rb#L169-L202) 的 `-1` 只取频道当前位置。服务端按权限过滤消息，可见编号可能不连续。首次回查时，全站列表以首条普通帖的创建时间为界，分类列表以本次读取开始时间为界。若回查到的有效新帖都晚于该时间，客户端再查一次更早的记录。即使回查没有可见消息，游标也至少推进到握手位置。
- 刷新第一页成功后，旧列表保存的续订游标失效，正常长轮询继续运行。重新连接时收到的积压消息按新列表的时间边界筛选，实时到达的延迟发布帖仍保留。点击验证入口后若再次要求验证，保留原批次，每次用户完成验证后只恢复一次仍有效的只读请求。
- 2026-12-16 核对 [linux.do 表情目录](https://linux.do/emojis.json)，名称中包含 `piñata`、`türkiye` 等带重音字母的词。支持肤色的表情提供 `tonable: true` 和基础图片地址。按 [Discourse 的图片路径规则](https://github.com/discourse/discourse/blob/7b9048f755923e11959448617f1071372d444c97/frontend/discourse/pretty-text/emoji.ts#L257-L266)，`:+1:t3:` 对应的 [`+1/3.png`](https://linux.do/images/emoji/twemoji/+1/3.png?v=16) 已在目标站确认可读。

- 2026-12-18 核对[妖火茶馆普通帖表单](https://www.yaohuo.me/bbs/book_view_add.aspx?classid=177)。原站向 `/bbs/book_view_add.aspx` 提交 URL 编码的 `__CSRFToken`、`action`、`classid`、`siteid`、`book_title`、`book_content` 和 `sendmoney`。未设悬赏时保留空值。[SubmitGuard](https://www.yaohuo.me/NetCSS/JS/Shared/SubmitGuard.js?v=20260405025954) 在浏览器收集字段前禁用提交按钮，表单不含 `g`。当时标题限 5–25 字，正文至少 15 字。一次空表单校验收到 HTTP 200，原站在同版块表单上方的 `.tip` 提示字数不足。同日普通帖发布成功也返回 HTTP 200，结果页没有 `.tip`，有「发表主题成功！」和「进入主题」链接。页面还含草稿保存提示，不能凭「成功」二字判断结果。回执未知时从 App 内「我的帖子」核对，用户确认已发布后只处理对应提交版本。
- 2026-12-18 核对妖火茶馆、悬赏问答本人的主帖修改表单。两者都向 `/bbs/book_view_mod.aspx` 提交 `book_title`、`book_content`、`additionalReward`、`action`、`id`、`classid`、`siteid`、`lpage` 和当次编辑令牌。未追加悬赏时保留空值。茶馆普通帖保存成功页显示「修改帖子成功！」和「返回主题」，链接指向原帖。其他类型的专用设置仍由原站管理。
- 2026-12-18 只读核对妖火本人主帖的 `Book_View_admin.aspx`。楼主操作区的结束、删除链接分别指向 `/bbs/book_view_end.aspx` 和 `/bbs/book_view_del.aspx`，均为 GET，带 `action=go`、`id`、`siteid`、`classid` 和 `lpage`，结束另带 `tops=2`。App 先核对主帖、楼主、版块及操作链接，用户在「更多操作」确认后才访问目标。删除按用户提供的「温馨提示／已删除」完整结果页识别，结束回读原帖核对结束标记。未知结果不重发。
- 2026-12-18 在 Android App 内核对妖火主帖编辑。原站的「请输入密码」表单向同一地址提交 URL 编码的 `needpassword`。验证成功返回 HTTP 302、同目标的 `pwdStatus=success` 跳转和一项带有效期的验证 Cookie。丢弃更新后跟随跳转仍会回到密码页。App 核对当前登录会话及跳转目标，等待 Android CookieManager 接收更新后才读取原站指定的下一页。原生编辑器直接使用经核对的目标表单，已实测载入原帖标题和正文，未保存。禁止拼接或重放验证地址，也不得借此改写登录身份。删除和结束均先在 App 内确认，只在原站返回目标密码表单时要求密码。真站已核对管理页入口和原生确认框，未执行删除或结束，直接完成与密码分支使用隔离回执验证。
- 2026-12-18 核对妖火主题页和楼层回复表单。两处的 [QuickReplyAjax.js](https://www.yaohuo.me/NetCSS/JS/Shared/QuickReplyAjax.js) 都用表单编码 POST 到 `/bbs/book_re.aspx?format=json&siteid=…&classid=…&id=…`，保留当次验证字段和 `g=快速回复`。主题回复用 `view=book_view`，楼层回复用 `view=book_re`，另带 `reply`、`touserid` 和表单选定的 `sendmsg2`。`sendmsg` 单独控制通知楼主。App 真站普通回复一次收到 HTTP 200 和 JSON，`ok=true`、`status=OK`、`message=回复成功`、`displayMode=reply`。[QuickReplyDom.js](https://www.yaohuo.me/NetCSS/JS/Shared/QuickReplyDom.js) 使用的 `reply.id` 和 `reply.floor` 都是数字，`reply.anchorId` 为 `floor-楼层号`。App 用回复 ID 和楼层回读定位，网络日志只记状态和结构，不记录回复正文、HTML 或验证字段。定向回复只核对表单和脚本，等待审核分支只核对脚本，均未实际发送。
- 2026-12-19 真机复现妖火回复 HTTP 403。读取表单时登录仍有效，原站同时下发临时会话。提交时缺少该会话，即使使用刚读取的表单也收到 `CSRFERR`。私信发送遇到相同的拒绝码。模拟器对同一会话连续两轮测试聊天记录翻页，丢弃新会话时返回 403，带上新会话和沿用已有会话时均返回 200，分页结果有效。隔离测试中，私信发送携带表单下发的新会话后返回 `OK`，回读确认成功。打开原站网页会掩盖缺少会话的问题，验收应分别覆盖首次提交和已有会话，失败不自动重发。
- 2026-12-18 只读核对妖火楼层页和 [ReplyDelete.js](https://www.yaohuo.me/NetCSS/JS/BookView/ReplyDelete.js?v=20261107023242)。删除自己的回复时，原站按 `window.replyDeleteConfig` 中的两倍单价提示扣费，表单编码 POST 到 `/bbs/book_re_del.aspx?format=json`，携带 `action=godel`、`__CSRFToken`、`id`、`reid`、`siteid`、`classid`、`lpage`、`page`，省略管理选项 `sub`。App 在确认后读取目标楼层页，核对本人、费用和附件数。原站脚本不提交密码。App 仅发送一次删除 POST，只有 JSON 回执的 `ok` 为布尔值 `true` 才移除回复。遇到跳转或回执不明时保留回复，不访问旧删除链接或重发。真站已查看扣费确认框并取消，未执行删除。
- 2026-12-08 从 App「我的」进入已登录的妖火原站。附件发帖和附件回复表单分别向 `book_view_addfile.aspx` 和 `book_re_addfile.aspx` 提交 multipart POST，文件与说明字段为 `book_file` 和 `book_file_info`。真实发布后的回执及跳转仍待现场确认。
- 同次核对中，妖火五类 `UbbEmoji/cat-*.json` 目录均可不带 Cookie 读取。`/bbs/usersuggest.aspx` 带会话返回用户列表，未带会话返回 HTTP 401 和「请先登录」。原站图片脚本先选 `tc.qdqqd.com`，再选 `aapi.helioho.st`。App 按前述单次上传约定先检查图床能力。
- 同次核对中，linux.do 的 `/latest` 预载 `siteSettings` 返回了图片上限 `max_image_size_kb`（当时为 4096）与 `authorized_extensions`。`/site.json` 未返回该上限。客户端按当前会话读取设置。该站部署版本的 `/uploads.json` 对文件校验失败返回 HTTP 422 和 `errors` 数组，客户端保留其中的原因。单独的状态码无法确认上传结果。[对应版本的上传控制器](https://github.com/discourse/discourse/blob/95c67cb0c644be53a4d78d76deca59f6f3471967/app/controllers/uploads_controller.rb)

- **NodeSeek**：列表忽略 `pageSize`/`limit`/`page=2`，仅 `/page-N` 分页（~95–99 条/页），单页本地切片；通知为完整快照；投票 `x-dynamic-sign` 为 40 个 `'a'`，将来 403 先立新 bug，不猜签名/不引加密/不走隐藏 WebView。
- **linux.do（Discourse）**：已有帖 `POST /posts` 拒 `archetype=private_message`（私信转公开存双请求竞态）；私信已读用 `POST /topics/timings`（按 `post_number`）非 `track_visit`；公告确认独立于通知已读；`post_types` `4`=whisper（不计公开进度/分享）；`can_create_tag` 在 `/site.json` 顶层；摘要 `post_count` 不含主楼；`UsersController.summary` 缓存 ~1h，勿破缓存。
- **妖火**：浏览（`/bbs/`）与发帖分类不同，写操作禁回退 `classid=177`。
- **V2EX / SOV2EX**：用户页 `#replyN` 为总回复数非楼层（回复 ID 为 `#r_<id>`）；SOV2EX 深度上限 1,000（≤50/次），`timed_out: true` 保留命中并供同页重试。

## 5. 测试、真机与发布

- **正式交付**。以 `npm run release:android` 成功输出的本次目录为准。Gradle 在独立目录构建 arm64 APK。冒烟设备使用 x86_64 时，同一次组装额外生成该架构的 APK。脚本按 `versionCode` 和诊断构建标识 `buildId` 在 `dist/android` 下创建目录，通过同一次目录更名交付已验证的 arm64 APK 和 `release-manifest.json`。清单、应用和本机符号归档使用同一 `buildId`。
- **本机冒烟**。开发签名包单独保留在生成目录外，最后更新，更新失败时撤回本次交付和符号归档。`npm run smoke:android` 默认读取 `dist/android/smoke/app-x86_64-smoke-dev.apk`。使用 arm64 冒烟包或普通本地构建时，显式传入 `dist/android/smoke/app-arm64-v8a-smoke-dev.apk` 或 `npm run build:android:test` 生成的包路径。普通、发布与专项包按构建用途、入口、源码、补丁和 APK 摘要区分。历史对照须显式注明，详见[当前验收范围](current-state.md#先核对输入和证据)。
- **构建环境**。设备验证和发布流程共用环境过滤规则，移除继承的入口、Metro 覆盖项和发布签名变量，包括对应的 Gradle 项目属性环境变量。含有这些覆盖项的 JVM 参数变量整项移除，避免启动日志打印敏感值。正式组装时仅注入已核验的签名配置。

- **存储验证隔离**。只有带私有验证标记的构建才能使用验证库。通过 Room 已有连接核对旧版 AsyncStorage 的实际路径，核对失败时停止写入。不要再用 `expo-sqlite` 打开同一个文件。两份 SQLite 无法共享文件锁记录，关闭一方可能删除另一方仍在使用的 WAL 和 SHM 文件。见 [SQLite 的说明](https://www.sqlite.org/howtocorrupt.html#multiple_copies_of_sqlite_linked_into_the_same_application)和 [Expo 在 iOS 上的同类案例](https://github.com/beebeeb-io/mobile/pull/185)。

- 代码评审聚焦用户指定的风险和受影响的调用链，区分已证实的缺陷和待验证的风险。修复已授权的问题后，按原触发条件逐项复查，并检查共用入口是否出现回归。
- 用断言验证正常操作、异常路径和边界条件下用户可观察的正确结果。例如[连续两次跳到同一楼层](../tests/ui/topic/topic-reading-entry.test.tsx)时，第一次的定位反馈迟到，第二次定位仍须等列表确认本次目标可见才完成。同一行为的核心断言集中在能可靠发现回归的最低测试层。上层测试只补充该层才能验证的行为。
- 使用隔离数据且不访问真站的本地测试可直接运行。在约定的验证阶段和执行顺序内，先选能覆盖改动风险的最小测试集，优先跑最可能推翻方案的高风险场景。出现严重异常时先保留现场，必要时用同条件旧版或受控反例区分本次回归、既有缺陷、验收误判和环境阻塞。
- 修复本次改动引入的失败后重跑相关用例。对已通过的检查，只有相关改动、新失败或证据缺口才需要追加复验。单层通过不能替代其他层的验证、完整门禁或设备验收。
- 删除或合并高风险测试前，先确认保留的用例能因原缺陷而失败。随机顺序下的失败用原 `seed` 复现并修复根因，禁止用固定顺序或延长超时掩盖问题。
- 修改 `patches/*.patch` 后，在干净的依赖副本上验证补丁能正向应用。直接运行 Gradle 前先执行 `npm run build:composer`。Windows 编译 Hermes 需 VS x64 Native Tools。
- 登出用独立 AVD（禁 App 内伪造/滤 Cookie）；`--approve-baseline` 须人工审；用户给主题链接用 `exp+wz-android://open-topic?url=<encoded>` 直达；Live 永排编删他人/既有帖、NodeSeek 反对、备份上云、发真图草稿、清登录与未批更新；可逆写操作须复原，结果分 `LIVE_PASS`/`NOT_VERIFIED`/`BLOCKED_BY_ENV`/失败报告。
- 更新公告仅含「更新内容」「问题修复」（空节省），禁含测试/验证/内部实现/SHA/哈希。
