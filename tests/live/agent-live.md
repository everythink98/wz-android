# Agent Live 验收

## 定位与执行顺序

Agent Live 在保留真实登录态的 Android App 上验证动态来源、系统能力与当次明确获准的写操作，不替代确定性单测、UI 测试、Device Replay 或安装启动检查。规则与安全边界见 [AGENTS.md](../../AGENTS.md) 与[领域契约](../../docs/domain-contracts.md)，能力清单见 `tests/contracts/capabilities.json`。

冷启动对照同一帖子或楼层时，运行 `node scripts/open-live-topic.mjs --cold --view native '<帖子链接>'`。脚本先正常启动 App 到首页。切换为 `--view original` 后，电脑上的脚本会通过现有网页登录窗口打开原网页。核对标题、楼层与账号可见操作。NodeSeek 列表可直接传原站首页或分区分页链接。[原站冷启动对照](../../docs/forum-dom-plan.md#冷启动对照)

按以下顺序执行：

1. 按 `tests/contracts/capabilities.json` 与改动影响选定能力 ID 与 Profile（`targeted` 仅跑直接受影响能力与共享边界；`full` 跑本文全部适用场景，先运行 `npm run verify`）。
2. 执行覆盖安装启动检查（`npm run smoke:android` / `scripts/smoke-android.mjs`）与相关自动化回放（`npm run test:device` / `scripts/run-device-replay.mjs` 经 `scripts/sensitive-replay.mjs` 跑 `tests/device/*.ad`；未登录用独立 AVD 跑 `npm run test:device:logged-out` / `scripts/run-logged-out-device-replay.mjs` 对应 `tests/device-logged-out/logged-out-readonly.ad`）。
3. 执行本文不涉及远端写入的适用场景并汇报结果。
4. 列出拟执行的远端写操作（站点、具体对象、是否可逆及恢复方式），**仅执行用户当次明确同意的写入场景**。

启动时记录 Profile、Git 修订号、App 版本、APK SHA-256、设备与能力 ID；凭据、Cookie、密码、token 与代理地址不得写入报告。

## 全局边界与授权门禁

- **设备与根状态**：每个场景从可确认根状态开始；仅冷启动/重启本身是 oracle 时才 relaunch。严禁卸载、清 App 数据/Cookie/登录态、退出账号或重置模拟器；保留数据设备仅允许覆盖安装并核对 `firstInstallTime` 不变。启动或冷重启模拟器时须保持可见 GUI 窗口（禁止 `-no-window` 或隐藏窗口），便于测试人员查看与介入。
- **语义定位**：优先用可见文案、accessibility role/label 与稳定 `testID`；仅明确要求物理触控几何的场景（如 `LIVE-NAV-01`、`LIVE-READ-06` 慢横拖）允许从当前匹配设备 hierarchy 推导坐标并在结束恢复根状态，坐标步骤不得录成 tracked `.ad`。
- 原站验证按下文「CF 验证与无人值守」结算。当前来源受阻时继续其他独立场景。
- **目标与取证**：用户提供主题 URL 时，以 `exp+wz-android://open-topic?url=<encoded>` 直达 App 详情。找不到合格目标时记 `NOT_VERIFIED`，不得用搜索或相似帖子替代。截图和界面层级导出按 [AGENTS.md](../../AGENTS.md#设备与数据安全) 执行。运行产物若意外暴露敏感值，立即停止取证并删除相关产物。
- **永久排除**：编辑或删除已有历史内容/他人内容/无法清理的临时内容；NodeSeek「反对」；备份上云；真实发送含图草稿；清除登录、卸载、清数据或重置设备；未经当次授权的正式更新确认安装（只读/取消与受控验证见 `LOCAL-UPDATE-01`）。
- **逐次授权门禁**：先完成并汇报全部非远端写入场景，再逐项请求本次授权。`LIVE-ACCOUNT-03`、`LIVE-WRITE-01` 至 `LIVE-WRITE-03` 与 `LIVE-WRITE-05`（含三站图片上传草稿，即使不发送亦按远端写入处理）仅对当次同意的对象与动作有效，不跨任务延续；未回复/拒绝/未列入项记 `NOT_VERIFIED`。可逆写操作须记录初态、恢复并刷新核对；不可逆操作只提交一次，结果不明确时不得重试。NodeSeek 获准发帖/回复/编删优先在 App 内原站确认并使用「沙盒」测试分区（不硬编码 category ID），使用唯一中文标识并在结束清理确认；本机收藏/关注、图片保存、备份导入导出、代理和外观变更不属于远端写入，有初态者须恢复。
- **LD 士多**的收藏、补货提醒、领券、标记已读与订单操作涉及远端状态，按下文 `LIVE-STORE-03` 至 `LIVE-STORE-05` 区分只读和逐项授权。士多收藏与阅坛本机收藏分开验收。

### CF 验证与无人值守

1. 原站验证页打开后，如果网页仍在自动检查，最多等 30 秒确认是否放行。明确要求人工点框、登录、输入密码/支付密码或验证码时，交由在场测试人员操作；非密码类 OAuth 授权默认由测试人员点击，仅在用户当次明确授权的调试/验收中可由测试代理点击。无人接手就立即结算当前场景。
2. 人工完成验证或网页自行放行后，由 App 确认访问已恢复。需要手动检测时，MCP 可以操作 App 的「检测并继续」等检测按钮。核对仍有效的原只读请求只继续一次，并等待该请求自己的结果。已取消的操作不得收到旧结果，写请求不得自动重放。
3. 需要人工操作但无人接手，或自动检查超时且原站仍在拦截时，只将受阻场景的外部数据轴记为 `BLOCKED_BY_ENV`。记录来源、场景和脱敏原因，通过 App 的关闭或返回退出验证页。回到可确认的界面后，跳过依赖同一受阻会话的用例，继续其他来源和本地用例。如果无法安全返回，记录设备端阻塞，继续可独立执行的离线检查。整轮结束后汇报待复验项，会话恢复后只补跑这些场景。
4. App 没有打开应有的验证面板、面板意外关闭，或确认放行后原只读请求仍未恢复，均按 App 流程失败记录。

## 结算三轴与唯一 Probe Owner

动态读取按三轴独立结算，避免来源波动掩盖应用错误或错误 UI 掩盖读取缺陷：

| 证据轴 | 通过或受阻 | 明确失败 |
| --- | --- | --- |
| App 流程 | 请求进入正确终态（成功/空态/错误分支与恢复入口一致），记 `LIVE_PASS` | 永久 Loading、旧请求冒充当前结果、错误不可见、无恢复入口或来源串扰 |
| 外部数据 | 真实数据出现记 `LIVE_PASS`；有诊断证据的限流/CF/外部故障记 `BLOCKED_BY_ENV`；证据不足记 `NOT_VERIFIED` | 诊断指向 App 请求构造、鉴权、凭据路由或解析契约 |
| 基础设施 | revision、version/versionCode、APK SHA、设备与采集身份完整 | 身份或证据不完整记 `BLOCKED_BY_ENV`，不得借用旧基线 |

同一次真实请求已提供可用证据时后续场景直接复用，唯一 probe owner 如下：四站 Feed/Feed→Topic (`LIVE-READ-01`)；四站 Search/Search→Topic (`LIVE-READ-02`)；V2EX Topic 筛选/Topic→User→Topic (`LIVE-READ-03`)；NodeSeek 用户名→User→Topic (`LIVE-READ-04`)；四站回复顺序 (`LIVE-READ-05`)；四站复杂排版/长图/轮播 (`LIVE-READ-06`)；NodeSeek 千图预览延迟 (`LIVE-READ-08`)；linux.do 阅读统计与续读 (`LIVE-READ-09`)；三站账号状态 (`LIVE-ACCOUNT-01`)；linux.do 等级与活跃 (`LIVE-ACCOUNT-04`)。

## 本机导航

### LIVE-NAV-01 底部导航整格点击

- **能力与前置**：`NAV-01`（保持 `NOTIFY-03` 未读与更新提示分离及无障碍文案）。匹配 APK、竖屏主 AVD、无弹层首页；只读记录 `firstInstallTime`，读取 `main-tab-feed/search/notifications/more` 实际 bounds 并保存首页底栏截图。
- **步骤与 oracle**：四按钮在保留外层 padding 的内容区内首尾相接、互不重叠、高 `48dp`。从另一 tab 出发，分别在每格上下左右边缘内侧 2 px 及相邻边界两侧各点一次（坐标每次由当前 hierarchy 推导，不录成 `.ad`），均只选中坐标所属 tab 并显示对应页面。视觉保持原规格：第三格「消息」为 `Bell`、第四格「我的」为 `UserRound`；未读只点亮消息，更新只点亮我的。
- **恢复与边界**：恢复首页，确认 `firstInstallTime` 未变且无 crash/ANR/RedBox/意外重启；全程零搜索、零动态打开、零写入。

### LIVE-NAV-02 四站内部楼层 deep link

- **能力与前置**：`NAV-02/03`（共享 `TOPIC-03`）。选用四站现存且无需写入的真实楼层 URL（另加普通无楼层 Topic URL 作负向控制）。
- **步骤与 oracle**：每站先在 warm App 发送 `exp+wz-android://open-topic?url=<encoded>`，再 `force-stop`（不清数据、不改登录态）后从 process-cold 发送同一链接。两种启动态均只 push 一层 Topic、进入正确来源/主题并定位目标楼层；Android Back 一次返回原页或 Launcher。分别报告 NodeSeek hash、linux.do path、V2EX `#r_回复ID`、妖火 `tofloor`（V2EX `?p=` 仅页码提示，`#replyN` 只进普通主题不造伪目标）；无楼层负向控制不得产生伪目标高亮。目标被删/无权/不可达时仅该站记 `NOT_VERIFIED`/`BLOCKED_BY_ENV`。全程只读。

## 动态读取与返回

### LIVE-READ-01 四站 Feed 与 Topic

- **能力与自动化基线**：`FEED-01/02`、`TOPIC-01`、`NAV-02/03`（NodeSeek security 恢复另覆盖 `TOPIC-01/02`、共享 `ACCOUNT-01/02`）。静态控件与终态由 `tests/device/feed-source-controls.ad` 覆盖，本场景负责真实四站数据与正文。
- **步骤与 oracle**：逐站切换 V2EX、linux.do、NodeSeek、妖火等待明确 outcome，有数据时各打开一帖验证来源/标题/作者/正文或明确错误态，返回保持原来源与列表态；数据轴逐站报告。NodeSeek security 恢复另用匹配普通 APK 直达 `https://www.nodeseek.com/post-832584-1` 与 `https://www.nodeseek.com/post-863650-1`，核对真实标题/正文/结算与返回（千图帖正文可读后不等全部图片）；自然出现 `NodeSeek | security check` 时按「CF 验证与无人值守」验收。以原请求读到目标正文为通过，打开 WebView 或收到 HTTP 200 均不足以通过。分别记录超时、403 和用户取消。未自然触发时只将该分支记为 `NOT_VERIFIED`，保留缓存与登录态。

### LIVE-FEED-01 来源导航连续反馈

- **linux.do 新帖横幅**。分别在已登录和独立游客设备进入「最新」，记下置顶帖和第一条普通帖。等待自然新帖，确认横幅出现前后列表顺序不变，回复不增加数量。点击后置顶保留，新帖按创建时间倒序插入，旧帖顺序不变，仍可继续翻页。一次只插入原站返回的一页，加载期间新增的提示留到下次。切换到「热门」或其他来源后不显示该横幅。没有自然新帖时记录证据缺口，不为验收发帖。
- **刷新与验证**。若离开期间积累超过一页新帖，返回后刷新第一页，确认第二页旧帖不会被提示为新帖。若点击横幅后连续遇到站点验证，按全局门禁由本人完成，确认「继续验证」仍可打开原验证页，放行后仅恢复原批次。

- **能力与自动化脚本**：`FEED-01/02/03/04`（共享 `MORE-05`），`targeted` 执行。可自动化验证的手势与刷新矩阵直接运行对应脚本：
  - 基础手势优先：`tests/device/feed-gesture-priority.ad`（`npm run test:device`）
  - 横滑 CANCEL/UP：`scripts/check-feed-pager-cancel.mjs`
  - 72 组连续触摸与短快滑/斜滑/惯性轻点：`scripts/check-feed-gestures.mjs`（依赖 `tests/device/TouchTrace.java`）
  - 独立惯性：`scripts/check-feed-fling.mjs`
  - 下拉刷新及刷新中切站/底栏中断：`scripts/check-feed-refresh.mjs`（含 `interruptions` 模式）
  - 首尾边界、顶部/尾部（「全部 → 已读」有限列表确认「已经到底了」）斜滑与四站分类栏横滑：`scripts/check-feed-boundaries.mjs`（含 `interactions`、`rail` 模式）
  - 共享通知下拉取消：`scripts/check-notification-refresh-cancel.mjs`（不点未读/不标已读）
  - 读屏/外观与分类栏滚动边界：`scripts/check-reader-scroll-boundaries.mjs`
  - 来源双向重排：`tests/live/feed-source-reorder.ad`（先确认 V2EX、linux.do 启用且占前两位；不入默认只读 Replay；成功自恢复，中断按初始偏好恢复；Native Pager ComposeView 须有独立 ID 防恢复旧页码）
- **真机/录屏补充 oracle**：先记录来源顺序、启停与字号。录屏核对慢拖/快甩/回拖取消/跨页点选时蓝标位置宽度与文字色连续跟随、二级栏随 scene 横移、结束无二次跳换；点选立即切换无多余动画、取消保原态、切换只请求最终来源一次。核对预铺来源激活后二级按钮 `enabled=true`、菜单打开滑动即关、切回保留该站排序、单站/全站停用后回「全部」、大字号无裁切重影。结束后恢复原偏好。

### LIVE-INLINE-01 行内附件像素边界

- **能力与自动化脚本**：`TOPIC-01/02/03`（共享 `NAV-02/03`）。先运行 Native 尺寸单测（`TextLayoutManagerInlineViewSizeTest`、`CustomLineHeightSpanTest`）与独立 Fabric 布局入口 `dev/inline-layout-proof/index.tsx`（在 `1264×2780 / 560dpi`、`1265×2780 / 560dpi` 及原设备参数下覆盖 `font_scale=0.9/1.0`，五项全 PASS）。
- **官方 App Live 步骤与 oracle**：用匹配 APK 直达 V2EX `https://www.v2ex.com/t/1229472`，在 `1264×2780 / 560dpi / font_scale=0.9、1.0` 下等待主楼两图自然加载，核对文字→图→后文顺序、比例及行首偏移/右侧越界均 `<=1px`；打开预览返回与下滚回收再回主楼后重测不回退。共享入口另核对真实回复/展开引用及小图/Emoji/GIF（妖火用 `https://www.yaohuo.me/bbs-1577052.html`），小图跟字且不受小字体错缩放。结束恢复 `wm size`/`wm density`/`font_scale`。

### LIVE-READ-02 搜索、筛选与投票目标

- **能力与自动化基线**：`SEARCH-01/02/03/04`、`TOPIC-01`。静态多源与 V2EX 节点/时间/作者面板开合由 `tests/device/search-multi-source.ad` 覆盖。
- **Live 步骤与 oracle**：受影响来源每「来源 × Search」仅发一次 probe；无给定 URL 而需投票目标时搜准确词「投票」并打开实际含选项与提交控件的 Topic（仅见结果页不算）。验证提交后暴露当前终态、来源/筛选隔离、打开帖子返回保关键词与筛选；通过 `search-filter-node` / `search-filter-node-query` / `search-filter-input-v2ex-author`（真实系统输入法收键盘后保位与草稿）及登录源分类/标签/发帖人/范围子页，核对单面板、返回保草稿、关闭不应用及长列表底部操作可用。

### LIVE-READ-03 Topic、User 与状态恢复

- **能力与目标查找**：`TOPIC-03`、`USER-01/02`、`NAV-03`。从 V2EX 当前 Feed 前 5 帖自上而下选首帖同时含楼主/他人回复、带图回复及长度 ≥3 的部分命中 ASCII 查找词（每候选只读一次，5 帖均不满足记 `NOT_VERIFIED`）；另独立从前 5 帖选首个作者 User 页含可开主题的帖子执行 Topic→作者→User→首帖→逐层返回。
- **步骤与 oracle**：依次验全部/只看楼主/只看带图/ASCII 查找，核对可见列表与数量；切倒序确认筛选查找仍可用且不本地反转片段；复原全部与正序。验证 `https://www.v2ex.com/t/945124` 中 `@Pipecraft #6`（点用户名进 User，返回点 `#6` 定位；文案改变记 `NOT_VERIFIED`）及真实 `#r_回复ID` 中间窗口正/倒序上下续读（前插、提示消失与晚图高变不顶走当前楼，失败保位可原方向重试）。从筛选目标进「阅读设置」返回仍保持同帖、同筛选与位置。

### LIVE-READ-04 NodeSeek 用户名内导航与 UID 归一

- **能力与前置**：`TOPIC-02/03`、`USER-01`、`NAV-02`（共享 `USER-02`、`LIBRARY-02`、`NAV-03`）。须身份匹配、NodeSeek 已确认登录且目标链接存在有效 href，否则记 `BLOCKED_BY_ENV`/`NOT_VERIFIED`。
- **步骤与 oracle**：直达 `https://www.nodeseek.com/post-832584-1`，依次点正文 `@lcy0828`、正文 `@xy`、回复 `@Tokin` 及 `/space/1414` 的 `@男朋友`（每 username 至多一次 resolver，`/space/1414` 零 resolver，禁连点预取）。每次均保持 `com.wz.reader` 前台进入 `user-screen-loaded`（不拉起外部浏览器）；`@xy` 归一到 exact canonical UID `8052`，Profile/分页/关注目标只用数字 UID；解析中不显关注，无匹配/网络/429 留 App 显可刷新错误与显式「原站」（零自动重试/外开）。每次 Android Back 回原帖原位。全程只读；遇 Cloudflare 或交互式挑战按「CF 验证与无人值守」结算。确认放行后，仍有效的原 User Query 只恢复一次。

### LIVE-READ-05 四站真实回复顺序

- **能力与前置**：`TOPIC-01/03/04`（共享 `NAV-02/03`、`NOTIFY-02`、`WRITE-01`）。保留登录态；优先用户 URL，否则复用 `LIVE-READ-01` 或每站至多查前 5 帖找明确多页帖（V2EX 优先 >100 回复带 `p=N`），无合格目标单站记 `NOT_VERIFIED`，禁发回复制造尾页。
- **步骤与 oracle**：确认左侧三筛选、右侧排序单选；记正序头窗首条楼层，切倒序时部分集合须先显「正在读取最新回复」（不瞬间倒排旧头窗），结算后首条与 App 内原站最新一致；下滚仅追加相邻更早窗，末窗显「已到最早回复」且触底无新请求；切回正序复原头窗与筛选/查找（尾端显「已到最新回复」），离返保序。按站点核对：NodeSeek 5 页诊断首次 resolved page 5→4（不读 2/3）；linux.do 按真实 stream 连续；妖火凭 `reply`/`tofloor` 最大真实楼层定最新 page 1→2、正序凭 `tofloor=1` 递减页（不把「更多回帖(N)」当总数）；V2EX 首屏静置最高 `#100` 且零 Reply transport，下滚显式 `p=2` 追加，异常时保有效行与回复级重试。全程只读，四站分别结算三轴。

### LIVE-READ-06 逻辑节点连续性与长图像素稳定

- **能力与自动化脚本**：`TOPIC-01/02/03`、`MORE-03`（共享 `NAV-02/03`），按 `targeted` 受影响专项选择执行，所有帖子用 `exp+wz-android://open-topic?url=<encoded>` 直达。隔离 fixture 由以下脚本覆盖：`npm run test:native:forum-selection`、`npm run test:instrumented:forum-selection`、`dev/forum-selection-proof/index.tsx`、`scripts/check-topic-table-gestures.mjs`（加 `--code` 测代码块）、`scripts/check-topic-scroll-boundaries.mjs`、`scripts/run-topic-image-cache-proof.mjs`。
- **官方 App Live 目标与 oracle**（动态内容变化记目标不匹配与 `NOT_VERIFIED`，不换相似帖）：
  1. **linux.do 十图轮播与外层链接多指**：`https://linux.do/t/topic/2745312/1` 核对十图自然显示/比例、左右慢拖/快划/反向/首尾循环与页码一致、纵拖只滚正文、横滑取消选区、点击预览 Back 保页码与位置、轮播前后加第二指（含起终点都在图内）不误触预览且后续单指点击正常；再直达 `https://linux.do/t/topic/2556285/1` 核对带链接长图多指抬手不误开预览、单指可用及无障碍激活。
  2. **NodeSeek / V2EX 表格**：`https://www.nodeseek.com/post-652056-1` 两小表铺满且间距 `12dp`、换行/纵滚正常；`https://www.v2ex.com/t/1233470`「时间/发生的事」两列表头一次、18 行有序、单 typed table row 滚动稳定，改字号/主题/重进不变（`t/1233404` 属 `LIVE-READ-05`）。
  3. **linux.do 长代码与长图稳定**：`https://linux.do/t/topic/2556285` App 内「更多」对照原站第 9 层，52 行连续代码框慢/快/反向横拖与纵拖分离、静止长按可选；停在「对比一下5.5」与各长图边界无触摸 60 s 可见性翻转 0，滚过长图无「显→白→显」或请求波，预览/离返及 `adb shell am force-stop com.wz.reader` 冷启重进后复核一致。
  4. **linux.do 删帖占位与公式**：`https://linux.do/t/topic/2835903` 与 `/2` 首条回复显「帖子已被作者删除」且首屏/目标窗/单条楼序一致（空作者删除与真 `deleted_at` 不伪造）；`https://linux.do/t/topic/2833212/4` 两公式排版为 SVG 无溢出、基线随正文、失败保原 TeX 且零网络/WebView 重试、普通 `$...$` 不转换。
  5. **NodeSeek 终端四 Tab 与代码慢横拖**：`https://www.nodeseek.com/post-812712-1` 切换「💻基本信息 / 🎬IP质量 / 🌐网络质量 / 📍回程路由」核对首末行/全文/ANSI 与评论 Markdown 一致（复制提示不代剪贴板全文对照），长图↔code Tab 两轮切换不滞留 `topic-image-idle`；在 `post-812712-1` 与 `https://www.nodeseek.com/post-899272-1` 代码区录屏执行 `240px / 5s` 慢横拖及快/反/斜/纵拖/途中加指，代码横移且无放大镜、选择手柄、ActionMode 或 `LONG_PRESS` 触感，静止长按可选且拖动合法手柄无放大镜，选区首次 Back 只取消选区、干净横拖后首次 Back 正常返回；查找隐藏恢复与子页 Back 保 active tab，换帖回首 Tab。
  6. **NodeSeek 千图有界挂载**：`https://www.nodeseek.com/post-863650-1` 每 row `<=4` 有界挂载，自动原图随 viewport/prefetch 挂载，离窗保 base/比例/行高、回窗 150 ms 恢复、不旋转已成功 lease；同 PID 两轮同滚动后 `warm <=8`、`running <=4`、`original <=1`，mounted media 与 PSS 不持续增长，无 ANR/OOM/Fatal/PID 重启。
  7. **冷折叠引用与跨站 prose**：`https://www.nodeseek.com/post-889473-1` 第 12 楼「哼」冷折叠展开一次图片自行显示、块图间距未放大；`https://www.nodeseek.com/post-890382-1`、`https://linux.do/t/topic/2556285`、`https://www.v2ex.com/t/1233470`、`https://www.yaohuo.me/bbs-1570569.html` 核对同 prose theme、无重复 hairline、额外 16 dp 内缩或空带，NodeSeek 样本核对浅/深色、紧凑/标准/宽松行距与 `130%` 字号后恢复初设。
  8. **inline permit、妖火 GIF 与旧式 `<font>`**：linux.do `t/topic/342888` inline 媒体普通 permit wave 不退白；`https://www.yaohuo.me/bbs-1577052.html` 第 2 楼 `/face/狂踩.gif`（最长边 `<=100`）与第 2 页 13 楼外链 GIF（紧跟句尾 30×30 不换行）在 `font_scale=0.9/1.0` 下文字 `#3249`/`#3247` 完整无遮挡并与原站核对；`https://www.yaohuo.me/bbs-5248.html` 先从 App 内登录态原站 WebView 只读对照，再 deep link 核对「前言」「将严格控制灌水！」「论坛总规则」及三章与末句完整、`size=5/6` 层级、三色语义、行距/`130%` 字号不裁字、静止长按可复制，结束恢复设置。
- **边界**：全程只读，不回复、不互动、不保存图片。

### LIVE-READ-08 千图预览 ready catalog 与点击延迟

- **能力与前置**：`TOPIC-02`（共享 `TOPIC-01/03`、`NAV-02/03`）。身份匹配主 AVD，直达 `https://www.nodeseek.com/post-863650-1`。
- **步骤与 oracle**：首图可点后记录 PID 与起始 PSS，点击首图要求首次页码即为完整 `1/1381`（无临时 `1/1`）；press 到 chrome/页码 `<=500ms`、disk-cached displayed `<=800ms`。Back 关闭再重开三次（同首图、同 PID，不滚不翻不存）。四次无两秒空档、ANR/OOM/Fatal、ResponseBody leak 或 PID 变化，关后回原位；动态图数变时记目标不匹配。本场景仅验 catalog readiness 与首帧，不代表完整 PSS/Native Heap `LIVE_PASS`。

### LIVE-READ-09 linux.do 阅读统计与自动续读

- 遇网站验证时保留原阅读页与阅读位置。切换帖子、账号或来源后，旧验证不得恢复请求。取消后不自动提交阅读登记。另在妖火的 Feed、Topic、Search、User 遇到访问验证时，确认打开独立网站验证页，原账号保持，点「验证后继续读取」只重试原页面一次。真实登录失效才进入登录流程。

- **能力与授权边界**：`TOPIC-01/03`、`NAV-02/03`、`FEED-03`（共享 Search/Library/User/通知与 `ACCOUNT-04`）。保留数据登录模拟器，含原站阅读登记，按当次获准阅读范围执行；不清历史、不切号、不点未读私信。
- **步骤与 oracle**：
  1. 先经「我的 → linux.do 等级」记录官方 Connect 阅读前周期值（时间、标签、当前/要求值，不用本机估算替代）。仅在 App 阅读选定普通帖（不同时网页看帖、不手调 timings）。返回普通列表后标题即已读、位置不变且脱敏诊断无新增列表/详情/阅读态 GET；重进仅一次访问登记。
  2. 分轮验证续读：读高层后上滑回看并停留，重进须复原低层；App 内原网页读更远后新进 App 首次决策窗口采用新进度；通知/明确楼层优先于续读，「回到主楼」复用原页。分别从 Search、Library 收藏/历史、User 进返核对投影与位置（聚合「未读」点开退出且不补页；通知返回刷新属既有链路不判超预算）。
  3. 核对真实可见楼层、图片预览、编辑遮挡与退后台暂停采集边界，按 `requestId` 对齐 timings 表单、逐楼毫秒、HTTP 状态与消费后空体/字节数；缺阅读字段的列表每批最多 50 个 ID，显式传 `per_page`。核对返回 ID，缺项保留未知。区分部署不支持、限流和验证失败，不逐帖补查或在返回时重试。
  4. 尾批结算后刷新 Connect「等级要求」核对周期值；用户累计 summary 按 [UsersController](https://github.com/discourse/discourse/blob/c89b1a0506a3ec0a249b7f23ac86763b358dc177/app/controllers/users_controller.rb) 与 [UserStat](https://github.com/discourse/discourse/blob/c89b1a0506a3ec0a249b7f23ac86763b358dc177/app/models/user_stat.rb) 服务端缓存 1 小时，短窗不变记该轴 `NOT_VERIFIED`（不以重复刷新破缓存），优先核逐楼 `read` 与 `last_read_post_number`。结束恢复首页与原筛选（阅读事实不回滚），分轴报告。

## 账号、验证与签到

### LIVE-ACCOUNT-01 三站账号状态

- 检查三站「核对账号」的忙碌态与本地读取失败后的单站重试。网站验证期间确认站点、账号、原操作均未改变。关闭、返回、切换网络均不得重复发送登录、退出或授权兑换。用户在提交前遇验证时，只有尚未使用且仍有效的验证码可由用户确认后继续。已提交的请求只能核对结果。退出回执仅在获准的独立测试账号上验收。linux.do 验证后返回主站遇 429 时保留手动检测入口，初始化未完成时不得确认其他账号。

- **能力与自动化基线**：`ACCOUNT-01/02/04`、`SEARCH-04`、`NOTIFY-01`。未登录态基线由独立 AVD 运行 `npm run test:device:logged-out`（`tests/device-logged-out/logged-out-readonly.ad`）覆盖；Native 交接与 hidden 排队由 `tests/ui/account/session-controller-browser-flow.test.tsx` 覆盖；未决边界见 [docs/code-cleanup-map.md](../../docs/code-cleanup-map.md)。
- **Live 步骤与 oracle**：在底栏「我的」的账号中心刷新三站状态（登录/验证页只能从 App 内打开）。真实登录、密码、验证码及交互式挑战交由用户完成，非密码类 OAuth 授权默认由用户点击（仅在用户当次明确授权的调试/验收中可由 Agent 点击），Agent 不读/输/截图凭据；回 App 与重启后核对身份保持，取消/拒绝/过期状态明确且不混淆，返回后账号中心仍可操作。若同轮自然触发 linux.do Cloudflare，验证面板须保持到 WebView 挂载，后台 More 重渲染时也保持打开。按「CF 验证与无人值守」处理，确认放行后仅恢复原 Query 一次。未自然触发该分支记 `NOT_VERIFIED`。配合 `LIVE-READ-01` 核对 NodeSeek security 恢复前后身份一致（正文可读不改匿名态，临时失败不覆盖 confirmed 身份）。在身份已确认设备上展开 NodeSeek 概要等待主题/回复/鸡腿/星辰分别结算并核对收起重开无回退，再只读刷新 NodeSeek 消息未读总数（不点未读/不标已读/不发送）。

### LIVE-ACCOUNT-02 凭据与用户身份认证

- **能力与边界**：`ACCOUNT-03`、`ACCOUNT-05`。仅验证可信登录 URL 上的填入入口、系统认证取消与降级提示；不读取、不截图、不报告密码，不自动提交登录表单。
- **oracle**：取消认证不损坏已保存凭据；设备不支持认证时显示明确降级确认。

### LIVE-ACCOUNT-03 NodeSeek 签到与站点服务（需逐次授权）

- **能力与授权**：`ACCOUNT-04`。执行签到前须满足逐次授权门禁。
- **步骤与 oracle**：记录签到前状态后仅点击一次，立即捕获「签到成功」或「今天已签到」提示，关闭并重进 NodeSeek 服务区核对稳定已签到态（瞬时提示与稳定态至少一证据；结果不明确禁二次点击）。linux.do 等级与 NodeImage 只读核对当前 App 登录态可见数据与入口。

### LIVE-ACCOUNT-04 linux.do 等级动态读取

- 当 Connect 单独要求验证时，确认独立验证页只访问 Connect，主站身份不变，已取得的活跃数据保留。验证期间不并发启动 LDC 授权。取消后不重试，点「验证后重试等级」须等页面卸载、Cookie 交接完成后再读取一次。仍需验证或读取失败时显示提示，未实际触发的分支记为 `NOT_VERIFIED`。

- **能力与前置**：`ACCOUNT-04`。账号中心已确认 linux.do 登录。
- **步骤与 oracle**：从「我的」展开「linux.do 等级」，核对折叠行与展开标题一致（LV2 升 3 级 / LV3 保持 3 级 / LV4 人工授予），切换「等级要求」「活跃数据」并点「刷新等级」。LV2/LV3 核对 Connect 当前会话条件数、名称、当前值、门槛与通过状态（普通/风险上限/零容忍；仅显昵称时核对来源标签「Connect 当前账号」，绑定关系记 `NOT_VERIFIED`）。两轴判定：应用流程须显原生数据或明确错误+「重试等级」且无请求突发、不阻断其他入口；明确限流时流程可 `LIVE_PASS`、数据记 `BLOCKED_BY_ENV`，仅错误明确给出冷却时长/截止时刻时等待窗口结束 +2 s 单次复试（禁固定 sleep 或连点），仍限流保 `BLOCKED_BY_ENV` 不再重试。

## LD 士多

按现有身份分别验收游客和已连接路径。缺少某种身份时记录该分支 `NOT_VERIFIED`，不得通过退出登录、断开已有授权或清除数据制造前置条件。复用同一批商品、账号与订单的读取结果。报告中只记脱敏的界面状态，不记录授权回调、领券链接、收银台地址、订单编号、消息正文或收货内容。

### LIVE-STORE-01 入口、游客浏览与商品详情

- **入口与返回**（`STORE-01`，共享 `MORE-05`、`NAV-02`、`TOPIC-03`）。从「我的 → linux.do → LD 士多」进入，首次提示时选择「先逛逛」。另从 L 站帖子中现有的士多商品、分类、商家或优惠券链接进入相应页面，Android 返回应回到原帖原位置。链接本身不得触发领券、下单或支付。停用 linux.do 时，已存在的入口应停在来源停用提示。
- **浏览**。核对首页分类、综合、最新、销量与价格升降序。设置有货和价格条件，分别关闭不应用、应用、移除单项。核对结果与筛选一致，翻页、下拉刷新不混入旧条件的商品。打开商品查看标价、库存、说明、评论与商家店铺，返回保持原列表位置和选择。外部店铺须明确标识，核对跳转提示中的目标域名后取消。正常宽度下可切换单双列，窄屏和大字号使用单列。无适用商品、评论、分页或指定链接时分别记录证据缺口。
- **游客边界**。搜索、打开「我的订单」或个人数据入口时提示连接。取消后仍可浏览公开商品。遇到维护或访问受限时核对可用操作与服务状态一致。

### LIVE-STORE-02 连接与身份隔离

- **连接**（`STORE-02`，共享 `ACCOUNT-01/02`）。从「我的士多」或搜索提示打开连接页。未确认 L 站身份时先走对应账号核对流程。已确认时核对页面账号和服务条款，取消授权不显示已连接。登录、验证与 OAuth 确认按全局门禁执行。完成授权后核对「我的士多」账号与当前 L 站一致，重进仍可使用。由搜索发起连接时，核对原关键词和结果，搜索默认单列。取消登录并清空搜索后，再登录时不应恢复旧词。
- **主题链接**。在士多连接准备期间或 Connect 授权页已打开时，通过站内主题链接打开主题，确认授权页不遮挡主题。返回士多后不自动重开授权页，可手动连接。若已连接的士多在阅读主题期间到期，确认过期提示只在返回士多后出现。
- **授权交接**。已有士多连接时，若遇到 LDC 静默授权或红包页刚关闭，从相应入口进入士多。等待核对期间不应误弹连接提示，核对成功后自动恢复。连接页准备中退后台应取消本次打开，已挂载的授权页短暂切出后仍可继续。关窗后如遇核对失败，确认可在士多内重试账号核对，原授权请求不得自动重放。
- **验证页接管**。若阅读验证打断士多连接，确认验证页上方没有新的士多连接面板，也没有重连报错。验证页关闭后，在交接期间重新进入士多应等待核对。交接失败或中途停用再启用来源后，确认可通过「核对 L 站账号」恢复。若在授权或恢复时换号，确认换号提示未被重连报错覆盖。
- **隔离**。遇到自然过期、身份不一致或授权中断时，旧账号的收藏、订单、券和收货信息不得继续出现，迟到回调不得恢复旧身份或重放写入。无现场条件时用离线测试核对异常分支，单列真站证据缺口。

### LIVE-STORE-03 我的士多与商品互动

- **只读**（`STORE-03`）。查看「我的收藏」并在收藏内搜索，分类查看未使用、已使用、已失效的优惠券。查看系统消息，核对详情跳转目标和未读状态。仅打开页面不得改变收藏、订阅、领券或已读状态。
- **逐项授权**。分别确认目标商品、券或消息后，才可执行收藏、取消收藏、订阅补货提醒、领券或标记已读。获准恢复的收藏要恢复初态并刷新核对。对无法撤回的操作先说明影响，只执行一次。结果不明时只刷新相应列表查看回执。

### LIVE-STORE-04 核价、兑换与买家订单

- **只读**（`STORE-04`）。打开「我的订单」与当前账号的订单详情，核对商品、数量、金额、进度和可用操作。收货内容默认隐藏，验收时不展开或复制。选可兑换商品进入确认页，调整数量与优惠券，核对限购、优惠明细和应付 LDC。核价期间或核价失败时不可提交。返回后不产生新订单。
- **逐项授权**。确认具体商品、数量、用券和金额后，才可点「确认兑换」，零金额订单同样适用。临提交时商品或金额变化须重新确认。结果不明时优先从「我的订单」核对原单，禁止自动重提。仅在明确查无原单且重新取得授权后才可「重试原订单」。取消订单另行授权，先验证「保留订单」无影响，获准后只确认一次并重读订单。异常分支用离线测试覆盖，不在真站制造故障。

### LIVE-STORE-05 LDC 收银台与支付核对

- **逐项授权**（`STORE-05`，共享 `STORE-02/04`）。下单授权不包含支付。对指定待支付订单单独确认「继续支付」的验收范围。LDC 身份与士多不一致时不得继续。核对收银台收款方与金额，支付确认及密码由本人操作。不得记录或转发支付页面内容。
- **前后台切换**。在已授权的收银台页面打开后，短暂切到其他应用再返回，确认仍停留在原收银台，不重复发起支付。若在后台发生回跳，回前台后核对原订单。记录是否通过，不截取支付内容。
- **账号核对失败**。关窗或回跳后若遇网络异常导致论坛账号核对失败，确认原订单内容已隐藏。恢复网络后点「核对 L 站账号」，核对期间仍不能访问原订单。确认同一账号后应回到原订单，只查单一次，不重新打开收银台。未遇到异常时以离线回归覆盖，禁止为复现而干扰真实支付。
- **返回与核对**。分别记录收银台关闭、「返回查单」或自然回跳后原订单的状态。以重新读取的买家订单为准，关闭页面和跳转成功均不能推定已支付。「刷新订单」只读，「核对支付状态」可能改变远端状态，后者须另获授权。结果未明时不重复付款。缺少适用订单时不得为验证支付自行下单。

## 本机与系统能力

### LIVE-LOCAL-01 收藏、关注与历史

- **能力与自动化基线**：`FEED-03`、`USER-02`、`LIBRARY-01/02/03`、`DATA-01`。只读返回由 `tests/device/library-return.ad` 覆盖。
- **Live 步骤与 oracle**：选可复寻对象记录初始收藏/关注态，切换一次并在 Library/User 核对，随后恢复初态并重进确认；历史仅验读取与返回，不执行删除或清空。

### LIVE-LOCAL-02 图片保存与备份

- **能力与步骤**：`TOPIC-02`、`DATA-03`、`MORE-02`。保存一张可识别图片并确认系统媒体库结果；备份执行本地导出、取消系统分享、经系统文件选择器导入受控备份并核对结果。
- **oracle**：失败有明确提示；取消不改变本机数据；Cookie、密码、token 与代理不出现在备份中；备份绝不上云。

### LIVE-LOCAL-03 代理与外观

- **能力与自动化基线**：`MORE-01`、`MORE-03`。只读入口由 `tests/device/more-readonly.ad` 覆盖。
- **Live 步骤与 oracle**：记录代理开关与全部外观初值；仅用已有代理配置做延迟/读取验证（失败禁静默直连），逐项变更外观检查 Feed/Topic 后全部恢复并重进确认；报告不得含代理地址或凭据。

### LIVE-LOCAL-04 内容源管理往返

- **能力与自动化基线**：`MORE-05`（共享 `FEED-01/02/04`、`SEARCH-01..04`、`LIBRARY-01..03`、`ACCOUNT-01/02`、`NOTIFY-01..03`、`NAV-01/02`、`DATA-01..03`）。相邻重排基本流由 `tests/live/feed-source-reorder.ad` 覆盖。
- **Live 步骤与 oracle**：
  1. 只读记录 `firstInstallTime`、四站顺序/开关及五入口投影。从非「全部」Feed 切入 More，语义长按手柄拖动相邻站（覆盖慢跟、快跨槽、首尾与取消，普通滚/开关不触发排序），raw 录屏核对抬手无回弹/重叠/闪白/重影；回 Feed 须从「全部」按新序结算不卡 Loading，核对五入口相对序后反向拖回。
  2. 独立验证 AVD（不改主 AVD 无障碍设置）开启 TalkBack，验证读屏焦点遍历与视觉顺序一致及手柄上/下移焦点连续且单次持久化，关闭 TalkBack 重启后再验视觉拖排并复原。
  3. 记录妖火初态（若初停则先启并结算），停用一次并做重启与前后台往返：五入口隐藏妖火，旧 Topic/User/Notification 入口 fail-closed 到明确状态（仅捕获到 host 级请求证据时判妖火零请求，否则网络轴记 `NOT_VERIFIED`）。
  4. 恢复妖火初态与四站原序，重启逐项复读且 `firstInstallTime` 不变；任一恢复失败立即停止后续变更并报告残留。

## 站点互动与上传（均须逐次授权）

以下场景仅在用户完成前序只读验收汇报并明确逐项同意后执行：

### LIVE-WRITE-01 NodeSeek 互动

- **能力与授权**：`WRITE-03`。「反对」永久排除。
- **步骤与 oracle**：权限明确 Topic 上验点赞、鸡腿、原站收藏或投票。可逆互动记录初态并恢复。已投投票仅只读核对所选项、动态计数、禁用态、原位卡片（底部无重复）与原标记消失，禁重投。未投投票先记初态，点提交须现「提交后不可修改」确认（非写入仅取消并保选）；获准真提交按对象与选项仅提交一次，刷新/重进及 App 内原站核对，提示「提交成功但结果刷新失败」记 `partial` 停止禁重投。

### LIVE-WRITE-02 linux.do 互动与投票

- **能力与步骤**：`WRITE-03`。点赞/书签按初态恢复。投票按「投票」搜索规则定位（或用户 URL），记录参与人数、各选项票数与所选项后仅提交一次。
- **oracle**：刷新/重进仍显已投及所选项，参与人数与选项票数变化与原站一致；参与人数未随首投更新记失败，不重投。

### LIVE-WRITE-03 妖火收藏与投票

- **能力与步骤**：`WRITE-03`。入口/登录态/目标明确时执行（收藏不得每次重读 WebView Cookie），记录初态、每步只点一次并最终恢复。已收藏取消后按钮回未选中、重进未收藏且 App 内原站「我的收藏」消失，再收藏恢复黄色「取消收藏」且重进与原站一致（未收藏反向验证）。
- **oracle**：在收藏按钮、正文图与回复同屏位以 30 fps 录制点击前静置至确认后 ≥1 s，逐帧核对无跳楼、图片未退灰占位、无大面积明暗跳变（单张前后截图不可替代）；客户端提示不代三方一致。被验证阻断或状态不明记 `BLOCKED_BY_ENV`/失败/`NOT_VERIFIED`，不重提。

### LIVE-WRITE-05 三站图片上传草稿

- **编辑器只读检查**。在 360 dp 窄屏和放大字号下打开妖火发帖、编帖及回复编辑器，核对工具栏可横向到达、表情与提及面板可操作、点回正文可继续输入。在空草稿打开系统选择器并取消，确认没有发送文件。妖火私信使用原生输入框，物理设备语音输入见 `REG-WRITE-095`。
- **取消后的核对**。在当次获准的上传对象上，分别检查发送前和发送后取消。发送前取消应能返回草稿。已经发出且缺少回执时，应保留待核对提示，连续点击不得重复发出请求。linux.do 同一私信会话在消息详情和主题页应看到同一提示。编帖仅保存标题后重开，待核对附件应仍在。

- **能力与步骤**：`WRITE-01`、`WRITE-04`。使用本次新建的空草稿，NodeSeek、linux.do、妖火各上传一张测试图，验证 Markdown/UBB 插入与预览/提示，**绝不发送**。若入口已有用户草稿，换用获准的空草稿目标。
- **妖火私信入口**（共享 `NOTIFY-02`）。从「消息 → 妖火」打开当次获准的已读会话，使用空白回复草稿。输入接近 2,000 字的正文，使加入图片标记后超限，上传一张测试图。确认界面保留待插入图片并提示超长。在同一会话收起并重新打开回复框，精简正文后点「插入已上传图片」。确认正文插入 `[img]` 标记并提示「图片已插入草稿」，全程只上传一次。没有当次上传授权时，只检查图片入口与回复框收起、重开，实际上传记 `NOT_VERIFIED`。
- **富文本与恢复 oracle**：NodeSeek/linux.do 另核对多张长图（图前/图间/图后普通输入，晚图撑高光标保持末图紧邻下方，手动滚/移选区不被晚图拉回，源码往返/撤销/全屏不吞图不积空段；取消重进与离返重编保正文与图序；慢图占位、单图重试保源码原地址且不产生可撤销正文改动，干预在结束移除不清全局缓存）。最后仅清理本次测试草稿并关闭编辑器。若远端产生无法清理的孤立文件，记录残留与来源，不再上传。

## 报告与门禁

报告按能力 ID 与来源列出 Profile、场景、App flow / external data / 基础设施三轴状态、用户可见 oracle、证据位置、恢复结果与残留。确认功能失败，以及受影响能力的 `BLOCKED_BY_ENV` 或 `NOT_VERIFIED`，均阻断相应验收结论。其余独立场景照常执行，未受影响能力的环境阻塞仅在报告中列为风险。仅当场景不再依赖动态目标、模型判断或人工动作且能可靠恢复时，才迁入 `tests/device/`。

## `LOCAL-UPDATE-01` 更新包复用与断点续传

- **能力与自动化/受控组件**：`MORE-04`。Native 响应单测见 `patches/expo-file-system+58.0.16.patch`（`DownloadResponseTest`），UI 交互契约见 `tests/ui/more/app-update-runtime.test.tsx`，独立本机受控服务与开发入口见 `scripts/app-update-proof-server.mjs`（仅监听本机，提供 `/manifest`、`/stats`、`/apk`、`/200`、`/416`、`/wrong-range`、`/disconnect`）与 `dev/app-update-proof/index.tsx`（只写 `document/wz-update-proof`，不修改生产下载地址或内置 signer）。
- **前置**：记录 revision、APK SHA、设备、包名/版本/signer/`firstInstallTime`；独立未登录 AVD 仅覆盖安装开发包，不改生产 manifest/signer。
- **受控下载与续传步骤**：经 `scripts/app-update-proof-server.mjs` 验证 206 仅传剩余字节（`bodyBytes == fixture.size - diskOffset`）、200 覆盖、错误区间写入前拒绝、416 与断流保文件；暂停后复量文件长度不变；结束进程重开后 Range 起点等于实际文件长度，完整文件 SHA 与 fixture 一致（仅记字节数/Range/hash，不输出代理/凭据）。
- **生产面板与系统安装步骤**：下载部分 → 离返 More 仍在下 → 暂停 → 断网/代理未就绪继续失败且保断点 → 恢复网络继续 → 杀进程重开手动续传 → 校验完成。核对前台完成仅唤起安装确认、后台完成不自动弹起回前台手动安装；恢复/检查说明等待原因，暂停未结算禁用继续，总大小未知仅显已下字节，校验/安装确认不残留「正在下载」，TalkBack 可读进度与禁用态，错误保操作入口，不同新版并发展示与「下载新版」语义一致。
- **核心验收判据**：**取消系统安装后断网重试，复用已校验 APK，新增下载为零**（系统安装确认分别按返回与取消后阻断网络再点安装，`/stats` 服务端 APK 新增传输为 `0` 字节；安装权限不足跳转授权后重试同样复用原包）。未获准执行实际更新时不点最终安装确认；系统取消或失败不得显「安装成功」；检查失败或发现另一新版时本地安装按钮仍留存，仅显式点「下载新版」才替换目标。
- **边界与收尾**：受控入口仅证明真实 Expo/文件/原生校验/系统确认边界，不替代生产 More runtime 设备 wiring；缺少签名与版本合格的新正式 APK 时，生产入口设备链路单列 `NOT_VERIFIED`（禁降级或改 signer 造成功）。结束仅清理本任务测试文件、reverse 映射与服务并恢复临时设置，设备仅覆盖安装且 `firstInstallTime` 不变；分开报告 native/JVM、UI、APK_SANITY、设备测试入口与生产 More 证据。
