# 阅坛项目现状

接手时先看 `git status --short` 和对应文件的差异。2026-12-20 的重构包含工作区内的新增文件，已安装的同版本 APK 可能来自不同构建。在安装前校验构建用途、入口、源码和依赖指纹，安装后核对 APK 摘要与设备身份。提交、发布、设备操作和真站写入沿用[本项目权限边界](../AGENTS.md)，历史授权不延续。

## 2027-01-01 本地候选

本轮从本地提交 `da79c7a1` 继续，保留四站入口、SQLite v4、JSON v2 和聊天状态 v4。职责调整与补丁对照见[架构记录](architecture.md#阅读窗口和投递批次)。

linux.do 公开帖在同账号核对后继续尚未完成的手动跳楼。取消跳楼时，若当前排序没有可读窗口，阅读页负责补首批。聚合刷新结果丢失当前锚点时，保留原列表和失败来源的验证或重试入口。个人页的两栏动态按已核实的 UID 取用。

同帖跳楼由当前阅读页处理，已完成的目标不会因账号核对再次执行。倒序不接纳正序预取。切换排序先等对应首窗，再定位。显式跳楼解除阻挡条件。隐式续读尊重当前筛选，目标或替代楼层被过滤时停在现有列表。用户主动跳楼可以唤醒阅读计时，自动续读和布局校正不计交互。搜索、筛选及拖动会结束旧定位，局部回读不会清除另一端的翻页错误。聚合首页在接纳刷新结果前记录可见帖子。等待时，独立查到的已读状态同步更新卡片与筛选。

账号面板按发起时的票据关闭，旧网页卸载后，其探测结果和按钮失效。NodeSeek 邮箱重新提交后，站点仍返回刚放弃的账号且没有目标身份时，仍需本人确认。关窗和重启后不能自动接受待选账号。linux.do 个人页与账号概览共用资料核对。原记录要求 UID 时，补读失败保留恢复入口。编号冲突或必要验证会撤下旧资料和两栏动态。

linux.do 新增的数字取消标记区分用户名和 UID。旧端能保留这些标记，但不会执行。用户名与本人 UID 相同且原资料能证明时，新端保留编号，旧端重导出会丢失这份额外证据。旧版无类型标记若会误删同键存活记录，停止导入并保留原库。已有冲突需先保留备份，核对关注对象和时间，确认可移除后再于标记时间之后重新关注。详见[资料契约](domain-contracts.md#3-核心语义)。

linux.do 表情目录由查询客户端保留首次成功结果，订阅请求的错误不使并发成功失效。标题只在后台尝试一次，详情和私信按前台需求退避重试。停用再启用时可重取。普通通知和聊天各保留 200 个去重标识，旧端已淘汰的标识无法还原。聊天按消息号保存本轮来不及投递的候选，历史窗口移动后仍能核对。妖火前后台按收件箱原始位置取前 200 项，未读角标可继续向后统计。换线会停止核对中的旧请求和后续未发出的操作，保留已发送请求的回执，不自动重放。

有序列表按实际正文列解析续行，嵌套列表、代码和剧透共用块解析。相邻行内代码分别保留链接地址和标题。linux.do 投票派发前复核选择时的投票，原文和模板读取受当前线路约束。NodeSeek 回复编辑只在本次回写中复用投票顺序相同的排版。

复用 Android 工程构建普通或专项包时，`android/gradle.properties` 参与输入指纹。生成插件与本地构建共用[备份规则](../plugins/readerBackupRules.js)，登记和复用时核对清单与两份 XML，不能代替成包和系统迁移验收。播放网络注册由宿主回环测试覆盖。CI 编译视频设备测试包，实际执行仍须在隔离设备逐例核对。

## 2026-12-30 行为调整

聚合搜索限定在用户上次提交后始终启用的站点内。linux.do 普通搜索需要 JSON 请求头，慢请求按原来的 15 秒上限直读。主题、指定楼层和批量回帖的 JSON 请求也按调用方时限直读，经过 8 秒不再触发浏览器接管。站点明确要求验证时仍保留验证交接。妖火主帖的「加载更多」独立于评论翻页，入口与现场对照见 [LIVE-READ-06](../tests/live/agent-live.md#live-read-06-逻辑节点连续性与长图像素稳定)。

合并关注时先匹配备份原有的删除键，再按存活资料归并。重复导入不会根据剩下的同名用户补造删除编号。历史备份已写入的明确删除键无法区分误删和用户主动取消，恢复时不猜测。详见[资料与关注身份](domain-contracts.md#3-核心语义)。

首页恢复由可见入口按站发起。先用已有系统会话试读普通首页，身份通过且请求归属仍匹配才接纳。公开帖子可以先显示。聚合读取按站保留有效首批和在途请求，首次预览保护已出现的帖子，主动刷新从第一屏开始交错。核对顺序、公共分页、同名重新登录、过期回执和切换分栏可从 `feed-controller-session`、`feed-screen`、`readGateway` 和 `unified-login-modal` 的行为用例复验。

手动刷新主题时分别维护眼前的阅读窗口和重进时的首批缓存。跨页时同时核对可见首尾与页边界，慢请求结束后保留已经确认的互动。NodeSeek 签到单独核对本次操作的榜单，取消面板读取不会用历史榜单放行。投票回读按原票和原账号判定，订单与补货提醒按原操作回查。资料库维持 SQLite v4 和 JSON v2。跨版本转移用 JSON，旧端直接打开新版写入的个别 L 站关注记录可能无法分页和导出。产品规则及验收入口见[领域契约](domain-contracts.md)和[现场场景](../tests/live/agent-live.md)。

## 帖子或图片突然变慢时怎么读诊断

首页「重试 NodeSeek」时，如果上次账号尚未确认且公开读取被拒，先看同站的 `account-reconcile`，再看账号确认后的列表读取。核对请求转入 WebView 后，`documentStatus` 来自交回内容的当前文档，`webViewErrorStatus` 来自原生主框架错误回调。页面跳转时二者可能属于不同文档。缺少有效文档状态时沿用原生错误，网站验证页始终按验证处理。不能从页面长度推断放行或登录成功。

用 `requestId` 关联同一次应用请求，用 `callId` 对齐原生调用的各段事件。先确认同一进程、同一时间窗，再比较同站和其他站的请求。一次调用可能经过多次网关交换，按调用计数。缺少字段表示未经过该阶段或没有取到数据，0 毫秒也可能是耗时不足 1 毫秒。

| 观察点 | 可以判断的范围 |
| --- | --- |
| 应用 | `network-ready` 的 `latencyMs` 是等线路放行的时间，`networkType` 来自最近的系统网络观测，`timeoutMs` 是调用方设的时限。对照原生 `call-start`、响应头、正文结束、`call-end`、应用收到结果与解析展示时间，结合前后台事件核对回调是否推迟。网关准入慢看 `gatewayAdmissionMs`。 |
| 选路与连接 | `routeMode` 区分系统、应用代理、本地中继和 DoH。`proxyType` 描述实际代理方式，系统选路也可能走 HTTP 代理。`proxyLoopback` 说明代理候选是否全部在本机。系统解析、`tcpConnectMs`、`proxyHandshakeMs`、`tlsHandshakeMs` 可定位卡住的阶段。代理建立隧道时也可能在等目标站。 |
| 传输 | `gatewayExecuteMs` 包含传输各段，不能和分段相加。`transportQueueMs` 包括等其他请求建立共享连接。`dialRounds` 计建连轮次，重试时各阶段累加。`transportPhase` 记录最后到达的阶段，取消和超时也可查看。无请求体的 `responseWaitMs` 从 TLS 接收完整请求头算到最终响应头或中止。分段发送和 TLS 写入阻塞都计入发送阶段。 |
| 网络与站点 | 同一 `transportConnectionId` 上的请求共享 TCP 统计。`connectionRequestIndex` 从 1 开始，`streamsAtSubmit` 是提交时已有的请求数。比较提交时和结束时的平滑往返时间（`tcpRttStartUs`、`tcpRttEndUs`，微秒）、期间重传增量与结束时未确认的数据段（`tcpRetransmits`、`tcpUnacked`）。多站多连接一起重传支持网络异常的判断。若只有一个站点多条连接等响应头很久，优先核查该站点、CDN 和通往它的线路。经代理时 TCP 只看得到手机到代理这一段，无法据此区分代理出口、远端线路和源站。 |

诊断只观察已有请求，不另外探测站点。历史握手或建连失败仍按 `REG-FEED-041` 和 `REG-NAV-010` 留待取证。

## 先确定要做的事

- [全项目架构清理与验收记录](architecture.md)记录前 14 个阶段、后续 12 项改动及最近六个阶段的决策与验收范围。最近一次选测包含引用加载、导航取消、控件替换、专项隔离和缓存归属。设备、真站和发布证据仍须匹配具体构建。
- [领域契约](domain-contracts.md)记录当前行为。主题阅读由定位决策、列表确认和媒体生命周期各自负责。恢复读取必须检查原请求是否仍有效，写入结果不明时保留待核对状态。原生持久改动遵守 [AGENTS.md](../AGENTS.md) 的生成边界。
- [未决清单](code-cleanup-map.md)是唯一的结案依据。先看所在分组和关闭条件。已有修复的条目先补证据，原症状重现后再定位。按日期命名的报告只描述当时的样本。
- [千图往返复验](performance/refactoring-followup-2026-12-20.md#千图帖往返)后，用户接受主模拟器表现，允许偶发波动。保留四并发、原图质量和重试规则。首访快滑仍会等图，完整验收仍按 `REG-PERF-025` 判断。持续卡顿复现、资源持续增长、重复完整下载或需求改变时再开调查，先看[已证伪路线](performance/README.md)。
- 触控问题先在含外层手势的真实入口测试。评论视频需要带轻微移动的点击，仅瞬时点击会漏掉拦截。底栏的 48 dp 是最小高度，相邻点击区域还必须连续。

## 图片诊断怎么读

主题回复和私信回复单选图片时，Android 16 及以上、Android 14 和 15 且 U 扩展至少为 15 的设备优先在原页面打开[内嵌系统相册](https://developer.android.com/training/data-storage/shared/photo-picker/embedded)。用户在相册确认后才复制图片，选中再取消不会上传。系统不支持、服务启动失败或用户点击「其他选图方式」时，仍可调用外部选择器。多选、视频和普通文件保留原入口。Android 主页面原地处理语言、布局方向、字号和字重变化。专项包沿用正式包的页面属性，单独声明允许的启动入口。

选图后退到桌面时，按进程对齐 `pick-attachment`、`activity-result` 和上传请求。前者记录选择器调用和返回，成功只表示已取得文件。内嵌相册不产生 `activity-result`，这个事件记录外部页面返回成功、取消或其他。核对 `activity-created` 的 `isNoHistory` 启动标志，以及 `background` 和 `activity-destroyed` 的 `isReactActivity`、`isFinishing`、`isChangingConfigurations`，区分切到后台、结束主页面和配置重建。单凭取消上传无法判定进程崩溃。

在主题退出时查看 `topic-body-media` 汇总。`runningHighWater` 统计在途请求，`warmHighWater` 统计获准加载且尚未显示的媒体，`displayCount` 是累计显示次数。三个图片峰值只统计协调器仍持有且已显示的图片，包含贴纸与封面，排除音视频本身。

- `displayedImageHighWater` 统计同时显示的全部图片。
- `offscreenImageHighWater` 统计其中不在可见行的图片。
- `outsideWindowImageHighWater` 统计其中还离开了预取窗口的图片。列表绘制范围可以更大。

各峰值可能出现在不同时刻，不可相减推算当时画面。判断实际释放需查看原生视图与内存，判断重复解码和重复下载需分别核对解码事件及网络传输。仅有缓存命中或显示回调时保留证据缺口。

开发调试器可用 `const watch = globalThis.observeWzImage('media-12')` 观察本进程的一张图片，编号取自当前图片诊断。省略参数会选择接下来第一张图片。验收代码可直接调用 `beginImageObservation`。离窗前启动，往返后用 `watch.stop()` 结束，再用 `await watch.inspect()` 关联原生收包。仅保留最近 256 条，`dropped` 非零或原生事件缺失时保留证据缺口。正文每次注册、预览主图、垫图和加载请求各有独立的 `owner`。`outside` 是离开预取窗口，`released` 只说明对应持有者解除引用。缓存来源取加载回调，传输量只取同一次请求的正文结束事件，不据此推断位图回收或重新解码。

## 选择验证范围

先用 `npm run test:impact -- 评论视频` 按动作找入口，按 `TOPIC-02` 查看整项能力。多项匹配先列编号和标题。`src/` 路径区分负责、直接引用和间接引用，`--json` 展示完整路径。按站点查已核实操作可用 `npm run test:impact -- --site yaohuo 403` 或 `npm run test:impact -- linux.do 阅读统计`。操作入口维护在[站点操作清单](../tests/contracts/site-operations.json)，遇到未登记的行为回到原站事实核实。能力编号、名称和主要入口维护在[能力清单](../tests/contracts/capabilities.json)，类型和运行时编号从清单直接派生，视觉、现场和未决记录从对应声明读取。运行 `npm run test:plan -- release:android verify smoke:android test:device` 查看包含关系。两个命令都只读。结果只在源码、依赖、包、设备状态及验收条件仍匹配的范围内复用。

| 入口 | 能证明的范围 |
| --- | --- |
| `npm run verify` | 离线门禁。核验 Jest 和 Vitest 逐例执行结果，空跑、跳过或报告不完整均失败。`test:scripts` 运行 `scripts/` 与 `tests/tooling/` 的 Node 测试，两个目录均须有用例。`test:stress:offline` 另做压力采样。 |
| `npm run test:native:related -- --plan` | 预览工作区的原生单测组。加 `--all` 选择全部任务，无需 Git。去掉 `--plan` 才执行。`--base <revision>` 仅比较提交到 HEAD，排除工作区，不能和 `--all` 混用。零项不算通过。 |
| `npm run smoke:android` | 安装、启动并回放所选目录。同一批通过后无需单独再跑 `test:device`。游客、视觉比对和[现场验收](../tests/live/agent-live.md)各自独立。 |
| `release:android` | 默认包含 verify、应用模块 Release 原生单测、构建签名和 Smoke。清单中 `verificationScope` 的 `full` 仅指默认发布范围，实际分项看 `verification`。现场 `full` 仍按 Agent Live 执行。 |

### 日常开发提速

- 小范围修改可直接执行 `npm run check:fast -- src/features/more/components/DohServiceSheet.tsx`，在路径前加 `--plan` 预览。源文件和界面测试夹具按实际导入关系选测，包含经过专项入口的引用。原生模块还会按能力清单选择调用它的宿主测试。修改共用测试环境或其依赖时扩大检查范围，直接传测试文件时只跑指定文件。没有可靠映射时扩大到完整离线检查。选测不会写入 `verify` 的通过记录，交付前仍执行完整检查与相关原生测试。原生 JVM 测试使用锁定的传输库 AAR。修改传输库或其锁文件时，选测按影响范围标明 `NOT_VERIFIED`，请按[传输库构建说明](../modules/forum-platform/transport/README.md)另行重建和运行 CTest。
- 工作区已有其他改动时，先运行 `npm run check:fast -- --start`，之后用 `npm run check:fast` 比较本轮起点与当前内容，包括已修改文件的再次编辑和删除。起点保留到重新记录或运行 `npm run check:fast -- --clear`。没有起点时默认比较整个工作区与 HEAD。也可运行 `npm run check:watch`，从启动时开始监听，按 Ctrl+C 停止。
- `npm run test:native:related -- --forks 3` 可手动设置 forum-platform 的并发上限，范围 1 到 6。默认在非 CI、至少 24 个逻辑处理器、30 GiB 总内存且至少 8 GiB 可用时启用 6 个进程，其他情况沿用 Gradle 原上限。每个测试类仍使用独立进程。
- 设备上已有匹配的开发客户端时，改 JS 或界面可用 `npm start`。需要独立运行的预览包时用 `npm run build:android:dev`，默认 x86_64，ARM64 加 `-- --abi arm64-v8a`。按架构复用 `.build-cache/android-dev`，每次使用新的构建标识，校验主入口和 DEX 后更新 `dist/android/dev` 下的预览包。命令不安装应用，也不生成验收记录。需要冒烟验收时使用 `npm run build:android:test`。

### Android Release 的 R8 优化

发布构建启用 R8 优化。早期[撤回打包改动](emulator-baseline.md#2026-09-06-废弃打包优化并修复首页下拉刷新)后长按复制恢复，当时同时撤回了多项改动。用 `81d44546` 的选区行模型、Expo Modules Core 57.0.15 的注解和旧版反射读取方式做最小复现，R8 8.12.14 优化后在读取缓存的 `Field.key` 处抛空指针。关闭优化或精确保留 `Field` 均能读出四个字段，仅保留 `Record` 接口仍失败。

[正文选区](../modules/forum-content-selection/android/src/main/java/expo/modules/forumcontentselection/ForumContentSelectionModule.kt)已直接读取行数组。Expo Modules Core 58.2.1 也已包含[记录转换修复](https://github.com/expo/expo/pull/46852)和[注解保留规则](https://github.com/expo/expo/pull/51206)。升级时用优化包长按正文、跨行扩选，再将复制结果粘贴到本地查找框核对。后台任务另由系统按清单类名加载，保留 `RNHeadlessAppLoader` 及无参构造。核对反射构造只能证明入口可用，完整冷启动还需在隔离设备上验证系统调度和任务回执。

### 测试迁移与独立包

大批迁移测试时，可在变更前后分别运行 `npm run test:coverage -- before` 和 `npm run test:coverage -- after before` 辅助排查遗漏。每轮换新名称，采集时保持工作区不变。产品源码、生成物、采集配置和环境须匹配，报告须完整。Jest 的 Babel 与 Vitest 的 V8 插桩不同，分别在 `coverage/<轮次>/*-comparison.json` 列出新增、减少的命中和未观测文件。命中减少会提示 `REVIEW`，按受影响的行为和故障反例核实，允许在测试层之间迁移。日常与 PR 运行 `verify`。

只在可见的主模拟器 `WZ_Pixel_API_35` 上运行 `com.wz.reader.e2e`。用 `npm run test:offline-device -- build` 构建，记录输出的 APK 和当前设备序列号。先用 `npm run test:plan -- test:offline-device --serial <serial> --apk <apk>` 预览，再依次执行以下命令。

```sh
npm run test:offline-device -- install <apk> --serial <serial>
npm run test:offline-device -- check <apk> --serial <serial>
```

首次安装须单独获准，再给安装命令加 `--first-install`。已有数据时只覆盖安装。安装器核对成品包名、权限、回调入口、构建和安装身份。独立包没有联网权限。预览和执行均可指定 `--scenario` 单独复跑。额外场景 `--scenario new-topics` 会切到模拟器桌面再返回，使用本地消息检查后台收到的 31 个新帖和补查结果合计显示 55 个，点击一次插入最新的 30 个，清除整批提示。`--scenario ns-floors` 从只含前 10 楼的 NodeSeek 主题首页打开楼层菜单，直达第四页的第 32 楼。`--scenario download` 用模拟下载检查暂停、继续、未知大小和校验时的按钮位置，并切换到深色大字模拟失败，不会真正下载安装。默认四项按下表依次执行。

| 场景 | 检查的结果 |
| --- | --- |
| `guest` | 每次生成新主题，核对 V2EX 游客从未读进入详情、查看回复并返回已读。 |
| `private` | linux.do 已有私信丢回执，清掉独立包读取缓存后从主题页取消重发，草稿仍在，发送一次。请求仍在途的竞态另跑 [私信交接测试](../tests/ui/notifications/private-reply-handoff.test.tsx)。 |
| `gallery` | 深色、应用内 140% 字号的上传确认框可取消、全屏重新打开。 |
| `upload` | 从正式编辑器打开 API 35 英文系统选图器，只选择临时复制到下载目录的应用图标，核对摘要后清理。跨页取消两次，警告、草稿保留，本机只接收一次图片。 |

单独运行 `--scenario edit-upload`，用本机图片模拟延迟回填。富文本和源码各跑两次。未改动的选区应被图片替换，已修改的文字应保留在图片前，撤销插图后都能恢复回填前的正文。

单独运行 `--scenario image-preview`，用四张本地图片检验三个槽位的复用。连续滑至第 4 张，退回第 3 张后下拉关闭。逐页核对页码和屏幕中心颜色，关闭后核对实际显示回调的顺序为 1 → 2 → 3 → 4 → 3。随后在同一个原生图片视图上依次加载两张图，核对应用收到的请求标识为 1 → 2，覆盖 Fabric 的属性下发和事件返回。

`--scenario notification-open` 用 Expo 的 JS 监听器接收两次模拟点击。第一次由主题回复框拦截，重开应保留草稿。收起后再次点击，消息页应选中 linux.do 并显示列表，合计一次拦截、一次抵达。系统通知栏需另验。

在独立包首页打开「音轨切换」，用两段本机静音文件依次播放 A、B、A，再暂停。检查总时长分别为 30、45 秒、同一时刻只有一轨计时、切回 A 能续播，暂停后两轨计时都停止。

额外指定 `--scenario frames` 复验同一独立包内的 14 帧能否稳定重复三轮。`REPEATABLE_ONLY` 只说明画面稳定，不能用于批准基线。正式视觉验收复用同一采集流程，另行核对环境、安装身份、截图摘要与人工批准记录。发布清单单列现场、独立包和视觉基线结果。独立包不能替代日常版 Smoke 或真站回执。

### 专项构建的安装身份

日常包继续用 `com.wz.reader`。[专项构建脚本](../scripts/device-proof-build.mjs)默认使用 `com.wz.reader.probe` 作为联网专项的包名，启动组件为 `com.wz.reader.probe/com.wz.reader.MainActivity`。原生测试宿主与测试包分别用 `com.wz.reader.probe.host` 和 `com.wz.reader.probe.host.test`。离线独立包仍用 `com.wz.reader.e2e`。包名决定数据和权限归属，启动类保留原命名空间。专项结束后无需重装日常包。

[证书验证](../dev/certificate-trust-proof/README.md)使用 `com.wz.reader.trustprobe`，检查真实 WebView 和 Android Keystore 在进程重启及不同安装下的身份。[网页网关验证](../dev/webview-gateway-proof/README.md#复验与回退)使用 `com.wz.reader.gatewayprobe.dual`，由受控服务端核对请求内容和收件次数。跨应用验收前，两台设备都要安装本轮 `--route-d` 受控包。`--sites` 和 `--resolvers` 与受控包同名，仅在需要联网对照时单独构建和启动。

先核对各脚本允许的模拟器和安装身份。仅在指定隔离模拟器上首次安装存储专项且已获准时，才可用以下命令准备普通样本。存储、评审与后台通知共用同一专项包和设备锁。评审自行准备阅读样本，评审和通知结束后恢复原有数据库。检查点尚未恢复时，先用评审脚本的 `--resume-restore` 恢复，禁止重新播种覆盖现场。日常包中的旧样本不能作为新检查点。视觉采集走离线独立包，无需准备存储样本。

```sh
node scripts/run-reader-storage-device-proof.mjs --serial <serial> --output .codex-tmp/<new>.json --build --first-install --seed-only ordinary
```

已有专项包时省略 `--first-install`，只允许覆盖安装。安装前后核对 UID、首次安装时间和构建摘要。身份异常即停止设备变更。命令会写入专项样本，单纯检查构建无需安装或写样本。

## 先核对输入和证据

- `npm run build:android:test` 在已有 Android 工程构建独立的普通开发签名包，默认 x86_64，arm64 设备用 `-- --abi arm64-v8a`。构建完成后显式传入包路径。专项包有独立目录和入口。缺少构建记录时重新构建，不能从同版本号、当前 HEAD 或设备里已装的包反推来源。只有明确传 `--historical` 才允许已登记、相同应用版本的旧包作对照。早期正式包须有原交付清单，包名、版本、文件名和文件摘要均需匹配，缺失的源码与依赖指纹保留为未知。历史结果不能证明当前源码。
- `npm run test:plan -- test:composer:device` 会列出实际场景和压力循环。可用 `--cases` 筛选。`npm run test:plan -- check-feed-gestures` 展开首页连续手势。计划只读本地输入，无法确认设备在线、登录、权限或人工验证。没有历史耗时样本时耗时未知。`BLOCKED_BY_ENV`、`NO_TESTS`、被跳过的检查都不能当成通过。
- 最近一次离线报告保存在忽略目录 `.codex-tmp/verification/offline.json`。计划按本地源码、测试、其他工作区文件、执行环境与检查集合比对上次结果，只作提示。依赖安装状态、设备登录态和外部条件仍须另行确认。回放按所选文件、构建和设备记录，单条成功不代表整批通过。回放和编辑器会区分失败与未执行的场景。普通断言失败后继续独立场景，设备离线或会话冲突时停止依赖该环境的后续场景。
- `npm run test:plan -- test:visual:device` 只读校验本机批准记录及每帧摘要。加 `--capture-baseline` 预览三轮采集。正式比对用 `npm run test:visual:device -- --serial <serial> --apk <apk>`，指定主模拟器与离线包。首次安装须走已获授权的独立包安装流程。旧专项入口的基线不能沿用。采集候选时加 `--capture-baseline`，6 个场景共 14 帧，三轮 42 次截图稳定后才进入 `NEEDS_REVIEW`。人工审查并获明确授权后才能用 `--approve-baseline <候选目录>` 批准。匹配环境下通过已批准基线比对才算正式通过。
- 登录验证后先看 `src/features/account/verificationRecovery.ts`。网站挑战返回原页，退出和账号核对只复核身份。原读取必须仍属于当前页面、账号和来源。NodeSeek 由登录页保留前台读取，linux.do 分别核对原查询和已授权的阅读记录，妖火和 Connect 等原生交接结束。已提交的业务写入不自动重放。
