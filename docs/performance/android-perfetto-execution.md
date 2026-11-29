# Android Perfetto 接入与实测记录

本轮执行日期为 2026-11-15，仅覆盖 Android。接续 [Android 性能计划](android-optimization-plan.md)，保留当前工作树、主模拟器资料和三站登录；不提交、推送或合并。

## 工具与复用方式

已将 [Google 官方 Perfetto skill](https://github.com/google/perfetto/blob/ai-agents/plugins/perfetto/skills/perfetto/SKILL.md) 安装到本机 `C:\Users\ljx\.codex\skills\perfetto`，来源固定为 `google/perfetto` 的 `33f1de9084ba039d52b20b88de8b83654aa3cbb7`。使用其 Python wrapper 首次下载并校验 Windows Trace Processor 59.1，实际运行版本为 `v59.1-1e9c61e98`。设备内置采集器为 46.0，官方 recorder 固定为 59.1。不增加 App SDK 或生产依赖，也不上传 trace。

新的会话可以发现该 skill。本轮显式读取其录制与 SQL 工作流，并已用真实模拟器 trace 验证。可复用配置是 `scripts/performance/android-app.pftxt`，查询是 `scripts/performance/android-app.sql`；前者包含调度、App 固定标签、WebView、FrameTimeline 与进程统计，后者先查采集健康，再按进程和线程汇总。

具体命令见[维护手册](../operator-runbook.md#android-perfetto-分析)。原始 trace、SQL 输出、红绿测试、构建和安装回执保存在 ignored `.codex-tmp/android-perf-20261115/`，不能作为待提交文件。

## 实测与候选决策

基线为前轮已绑定源码的普通 Release/Hermes 包，buildId `3c8996c609214c44b56b313b307b71b2`。设备仍为主 API 35 AVD，实际 GLES 为 AMD Radeon RX 7900 XTX。采集、普通计时与构建测试分别进行，不把 profiler 轮次纳入正式启动计时。

| 计划项目 | 这次取得的证据与处置 |
| --- | --- |
| 启动与建连 | 冷启 trace 有约 238 ms 的主线程帧，布局更新约 115 ms；WebView provider 初始化约 49 ms。无法由此证明启动快路径有稳定收益，维持历史撤回结论。连接池和身份门禁保持；此前 DNS/TCP/TLS 与服务端等待仍按独立阶段解释。 |
| 首页与切页 | 内容已在约 2.65 秒出现，15 秒采集中却仍有 784 次 App draw、RenderThread Running 约 10.5 秒。Search 静置 trace 没有 App draw，表明持续绘制集中在 Feed。仅对非当前来源和失焦 Feed 的加载动画做最小候选，保留实际请求与占位布局。 |
| 详情解析 | 对既存妖火 HTML 做同输入、交换顺序的纯计算实验，共享提示检查的 DOM 可减少约 0.12–0.72 ms Host CPU。绝对收益不足以支持扩展 parser 接口，本轮不改；不能把它称为 Android 收益。 |
| 媒体与内存 | 本轮未发现重复 identity 解码或持续保留根的新证据，不改图片预算、画质、Glide、回收池或播放器生命周期。重图与耗电专项不继承通过标签。 |
| 编辑器与存储 | 当前已复用不可变 doc、EditorState 与索引，SQLite 启动不读完整记录 payload，分页与事务边界已存在。没有新热点证据，不加缓存、Worker 或放宽持久化保证。 |
| Native 编译 | 不增加 Baseline Profile 模块；当前证据没有指向 ART 编译为主因。 |

上述是本轮候选处置，不代表所有页面已完成性能验收，也不关闭已有 Search 主慢帧事故。

## 实际改动与断言

`LoadingState` 复用现有 `animating` 属性，默认行为保持；Feed 只允许活动页面的当前来源占位运行动画，失焦后的空态和部分结果 footer 也暂停。没有新增持久状态或请求协调器。UI 断言修前确认非当前来源仍动画，修后覆盖失焦、切源、内容到达与占位保留。

另补齐测量终态：首批 `feed-content` 可以早于完整请求；独立 `feed-terminal` 只在既有完整终态与布局条件满足后记录。Native 固定白名单按进程只记录一次。冷启动 runner 必须等待后者，最多 35 秒，分别汇总首次内容和终态；仅出现帖子但后续没有结算会失败。新 runner 会拒绝没有该标记的旧 APK，不能把旧包缺标记解释为旧包产品失败。

## 对照与验证

当前普通包 buildId `3fe5c190ae2444a78aa727f36176e840`，APK SHA-256 `6a4d04dc64b17ad2bea30d87817a95d2bf909f3e77976097f4b63da68b64bb3c`。构建 4m28s；640 个被构建工具归为生产的路径与 784 个输入冻结，95 个变更运行模块中的 91 个 SourceMap 内容匹配，其余四个为纯类型/仅类型消费路径。Native 新诊断白名单也在实际 DEX 中。保留数据覆盖后 UID 10214、首次安装时间与 Gboard 保持，按维护手册不加载快照冷启同 AVD，实际三站登录仍为 3/3。

收尾对所有原冻结输入再次核对，仅离线分析文件 `scripts/performance/android-app.sql` 变化，增加未闭合调度行的报告与过滤；它不参与 App 构建。原严格 whole-input freeze 因此按预期拒绝，未修改旧构建回执。补充回执确认其余 App、Native、依赖、编辑器生成物、构建工具及 APK 哈希均保持，SQL 已在实际 trace 上重新执行通过，不为离线查询改动重建 App。

普通包首页已完成加载、无交互、同一设备和相同来源，三次各约 5.1 秒的窗口：

| 指标 | 前包 | 当前包 |
| --- | --- | --- |
| `gfxinfo` 新绘制数 | 316 / 310 / 312 | 0 / 0 / 0 |
| 进程 CPU 时间 | 1300 / 1380 / 1810 ms | 170 / 130 / 90 ms |

CPU 中位数约减少 90.6%，是同等静置窗口内进程使用的 CPU 时间，不是加载提速百分比或电量。后包经过 AVD 冷启，与前包长驻系统的环境差异保留；动画门禁的 UI 反例与绘制归零共同支持省工结论，不据此宣称整体页面帧率提高。`REG-FEED-042` 在此范围重新解决。

`STATIC_PASS`：typecheck、完整 verify。`UNIT_PASS`：274 文件、4660 项，seed `1794692576621`；`UI_PASS`：105 suites、3303 项，seed `-1194917547`。既有 act/StrictMode 告警保留。Native 诊断 owner 10 项新鲜 JVM 报告均通过，零失败、错误或跳过。静态与组件测试不代替设备性能测量。

覆盖安装首开和 AVD 重启后首开单独保留。当时完整测试仍在运行，后者 `js-entry` 约 15.58 秒；没有同条件基线或栈，不将它归因到某项补丁，也不删除记录。正式冷启采样等待构建和测试退出，另记终态；此轮不以首开或 profiler 时长计算加载收益。

普通冷启为三批、每批七次，共 21 次，均保留数据并使用独立进程。整体统计：

| 指标 | 中位数 | p90 | 最慢 |
| --- | --- | --- | --- |
| 正常页面布局 `page-ready` | 544 ms | 609 ms | 637 ms |
| 首批内容 `feed-content` | 2139 ms | 2198 ms | 2507 ms |
| 完整首屏 `feed-terminal` | 3301 ms | 3692 ms | 6498 ms |

三批首内容中位数分别 2149/2144/2136 ms，完整终态分别 3295/3405/3280 ms。21 次均有内容与终态；联合同进程 Gateway 诊断确认 20 次全成功、1 次 partial，后者为 L 站连接阶段 IPv4 `SocketException`，不能称为所有来源成功。没有本轮聚合、准备或 request timeout 记录；也不能将 SocketException 归为已定位的 DNS、证书或服务器故障。另一次成功聚合进程中的 L 站连接失败属于其他 trace，不能重复算入首屏失败率。后续实际切到 L 站已取得已登录内容。保留网络不稳定的证据，不加入未经证明的自动重试、固定 IP 或预连接。

候选普通冷启比上一轮五次样本更快，但样本、网络和 AVD uptime 不同，本轮不再计算内容提速百分比。已确定的收益是消除无交互持续绘制。

新配置实际录制并以项目 SQL 查询通过，健康检查没有 error/data_loss 或未闭合调度行。独立冷启归因窗口中 draw 从 784 次降为 170 次，最后绘制在首个 App slice 后约 4 秒，约 14.4 秒 App 覆盖的后续区段不再绘制；RenderThread Running 约 2.92 秒，前轮为 10.52 秒。两次 profile 只作与普通静置结果相互印证，不用于正式启动比较。实际 process start_ts 仍缺失，因此使用明确的首 App slice 基点，不伪造进程创建时间。固定 SQL 及原始输出能重跑上述归因。

`APK_SANITY` 与有限 `LIVE_PASS`：21 次普通冷启均有真实首批和终态；实际 L 站切换显示登录权限内容、下拉刷新后仍可读，返回全部、Search 最近记录与我的页面正常，三站保持已登录 3/3，最后返回首页全部。未执行论坛写操作或修改账号/资料。完整冷启部分成功如上单列，不冒充四站全成功。

`NOT_VERIFIED`：物理 Android 设备、耗电、覆盖安装首开的长等待根因、自然 CF 与代理/多网络、Search 三批严格帧时门槛、重图 160 次动作矩阵、完整媒体和 IME/上传专项。本轮没有改这些实现，也不继承其旧包通过结论；没有新增 `DEVICE_REPLAY_PASS`。本轮保留动画省工修复和测量终态，其他未命中热点的候选停止，不追加新状态机、缓存或性能 SDK。

收尾文档测试 29 项、引用检查、281 项状态审查及 `git diff --check` 通过。自有构建、测试、采集与命名 Trace Processor 会话均已结束；保留共享 ADB、Codex 子进程及按规程冷启后的主 AVD。HEAD 仍为 `9a92d686017fd7626a3093836aa24ec1846e8dd3`，未提交、推送、合并或发布。

## 2026-11-29 项目 Baseline Profile

`NAV-01`、`FEED-01`、`SEARCH-02`、`LIBRARY-03` 的生成和测量入口已接入 clean Expo prebuild，参见[维护手册](../operator-runbook.md#android-baseline-profile)。在独立 API 35 AVD 导入 24 条合成历史，经界面写入 3 条本机最近搜索。AndroidX 1.5.0 的冷启动和导航采集均通过，生成 34,375 条 Baseline Profile 规则，其中 918 条属于阅坛，也生成了 32,488 条冷启动布局规则。首轮对照只消费 Baseline Profile。

arm64-v8a 的仅依赖组与项目规则组使用同一签名和版本，三个 DEX 与 Hermes 字节码逐项一致。用 Android SDK `profgen` 和各自的 R8 mapping 解码，二进制 Profile 从 8,219 B 增至 25,995 B。候选包内确认 25,974 条来自项目输入且区别于对照包的规则，其中 816 条属于阅坛。

PHK110 真机试跑先验证仅依赖包的 `speed-profile` 冷启动和 `verify` 历史冷首开。历史样本核实 120 Hz 并关联 46 帧，最慢 App 帧 28.14 ms。10 次冷启动试跑在第 4 次停住，前三段轨迹保留为诊断。后续 2 次试跑暴露早先的启动诊断可能被 logcat 覆盖，采集器改在每轮结束时保存当轮诊断。试跑用于验证测量链。

普通 arm64 Release 在未启用测量模块的构建中打包了项目规则，`profileable` 未进入 manifest。PHK110 同签名覆盖安装后状态为 `verify`，正常桌面冷启记录到 `page-ready`，随后仅对阅坛执行包级 `bg-dexopt`，ART 报告 `speed-profile`。这次侧载验证通过普通启动触发 ProfileInstaller，未发送强制安装 Profile 的广播。

每轮保存启动诊断后，取得以下真机短批次。同一候选 APK 比较 `verify` 与 `speed-profile`，另以两份 APK 的 `speed-profile` 样本观察项目规则的增量。

| 配置 | 冷启动 `page-ready` 中位数与样本数 | 历史冷首开，已核实 120 Hz 的单轮最慢 App 帧 |
| --- | --- | --- |
| 仅依赖规则，`speed-profile` | 1003.5 ms 与 978 ms，每批 2 次 | 41.08 ms，2 次中 1 次能关联实际抬手 |
| 加项目规则，`verify` | 920 ms，2 次 | 29.14 / 29.87 ms |
| 加项目规则，`speed-profile` | 877 ms，2 次 | 29.28 / 26.34 ms |

候选的历史滚动样本完成。最终暖切采集保留同一 Reader PID，在 API 35 AVD 通过。PHK110 缩到单次时，仅依赖组一次通过，候选仍超时。候选冷搜索有一批缺失 Macrobenchmark 所需的期望与实际帧切片。候选独立历史录像遇到站点验证浮层，对照包的录屏进程报错，两轮均缺少可用录像。本轮未达到每条件 20 次冷启和历史首开、搜索三批各 10 次的要求。项目规则作为实验输入，待有效样本、搜索非回退和下半屏填充验证齐备后再启用。

PHK110 已恢复测量前的 APK，核对了 APK SHA、UID、`firstInstallTime`、已登录 1/3 和原 USB 常亮设置。测试专用 AVD 已关闭，供下次生成继续使用。37 项定向 Vitest、29 项文档测试和引用检查通过。帧分析测试 14 项通过、1 项跳过，另用本轮 PHK110 轨迹确认了实际抬手和呈现关联。

### PHK110 搜索暖切续测

候选包单次暖切能完成，10 次跑批在第 4 次停止产出轨迹。独立测量 App 的 PID 在界面查询期间被 `OplusHansManager` 冻结，诊断信号解冻后，原查询继续，随后同一 PID 又被冻结。Android 通用电池白名单下复现了相同冻结。PHK110 为 `com.wz.reader.baselineprofile` 单独设为「完全允许后台行为」后，候选包和仅依赖包各完成一次 10 次暖切，这两批均未观察到冻结。后续覆盖安装后复核该设置仍有效，设备的 `StrictMode-3` 仍多次临时冻结测量进程。按真机用途保留该设置。

暖切采集为两个方向分别保存抬手标记和 `gfxinfo`。仅依赖包一次完整往返批的 `frameOverrunMs` P95 为 9.61 ms，20 个方向中 11 个同时核实了 120 Hz 和 App 实际呈现，8 个未匹配 App 帧，1 个刷新率证据不足。保留这些覆盖缺口，不能把完整跑批计作完整帧验收。仅依赖包的一次有效冷启动 `page-ready` 为 1135 ms，`StartupTimingMetric` 首次显示为 1389.57 ms。同包一次 120 Hz 历史冷首开关联了 50 帧，最慢 30.35 ms。独立录屏在画面起滑后约 167 ms 匹配到首条标题、约 234 ms 匹配到下半屏。

用户恢复网络节点后，两份包各录成一次同节点、同 `speed-profile` 的历史冷首开。按页面起滑对齐，首条标题在仅依赖组和候选组分别约 175 ms 和 194 ms 出现，下半屏分别约 366 ms 和 326 ms 填充。录像与普通采样分开，各一次结果用于核对视觉路径和时间。该节点下仅依赖包的 10 次冷启动中，9 次遇到验证浮层。切换到另一节点前结束跑批，前后的样本分别记账。

最后一个节点下，冷启动只计无验证面板且启动标记完整的轮次，历史只计核实了 120 Hz 和实际呈现的轮次。暖切列保留 Macrobenchmark 的 P95 和实际呈现关联数。仅依赖组两次短批的 `page-ready` 中位数相差 77 ms。

| 配置 | 冷启 `page-ready` 中位数 | 120 Hz 历史冷首开有效轮数与最慢帧 | 暖切 `frameOverrunMs` P95 与已关联方向 |
| --- | --- | --- | --- |
| 仅依赖规则，`speed-profile` | 1066 ms，6 次 | 1 次，34.82 ms | 当节点未跑成完整批次 |
| 加项目规则，`verify` | 1000 ms，1 次 | 1 次，27.57 ms | 11.26 ms，11 / 20 |
| 加项目规则，`speed-profile` | 884 ms，3 次 | 3 次，37.28 ms | 11.90 ms，10 / 20 |

项目组 `speed-profile` 的其余两条有效历史首开最慢为 30.56 ms 和 26.10 ms。独立的连续暖切轨迹覆盖 20 次动作，使用 `--full-sort` 后时钟和数据检查通过，其中 19 次的动作窗口仍缺少足够的刷新率证据。剩余冷启动和历史有效样本不足 20 次，暖切未形成三个完整验收批次。验证面板和 ColorOS 临时冻结都造成了无效轮次。项目规则继续作为实验输入。

PHK110 已覆盖恢复测前的 APK。核对 APK SHA、UID、`firstInstallTime`、登录状态、原 USB 常亮设置和原 ART `verify` 状态。独立测量 App 保留 ColorOS 后台权限。

### Startup Profile 布局试验

复查候选历史首开的 37.28 ms 帧。主线程该帧的 Fabric 挂载用时 14.04 ms，其中一批包含 80 次布局更新，随后遍历用时 7.04 ms。上一帧的 Fabric 预挂载用时 6.70 ms。该样本已处于 `speed-profile`，首屏挂载工作量仍需通过历史页的帧和填充指标评估。

启动布局试验的两份包保留同一份项目 Baseline Profile，候选由 R8 额外消费桌面启动生成的 `startup-prof.txt`。测量场景 `startupLayout` 记录 `StartupTimingMetric` 首次显示与 `page-ready`，将 DEX 布局的试验窗口定在首页就绪之前。[Android Startup Profile 概览](https://developer.android.com/topic/performance/startupprofiles/overview)

同签名 arm64 对照包和候选包的 Hermes 字节码及 30 个原生库逐项一致。两个 APK 各有 8091 个匹配到生成规则的启动类，主 DEX 中的数量从 3624 增至 7983。R8 把剩余启动类放在 `classes2.dex`。两包都保留了 816 条可从输入追溯到阅坛自身的项目 ART 规则。

普通 Release 候选解码确认包含 816 条阅坛自身的 ART 规则，启动类布局与基准构建候选一致。合并后的 manifest 没有 `<profileable>`。PHK110 同签名覆盖安装后，ART 初始为 `verify`。由桌面正常启动并等待 ProfileInstaller，随后执行 `bg-dexopt`，ART 切到 `speed-profile`。本次侧载验证未发送安装 Profile 的广播。

PHK110 在同一节点交错完成六个三次尝试的短批，两种布局均确认处于 `speed-profile`。首次显示为 `StartupTimingMetric` 的 `timeToInitialDisplayMs`。

| 布局 | 有效冷启 | `page-ready` 中位数 | 首次显示中位数 |
| --- | --- | --- | --- |
| 仅 Baseline Profile | 3 / 9 | 850 ms | 1123.67 ms |
| Baseline Profile 加 Startup Profile | 2 / 9 | 834 ms | 1101.39 ms |

其余 13 轮均遇到站点验证。有效样本还不足以判断布局收益是否超过自然波动。

修正流程后在同一节点复测。计划 3 次冷启，第 1 次达到 `page-ready`，第 2 次出现站点验证并中止，第 3 次未启动。输出记录 `verification-blocked`，前两轮的 Perfetto 轨迹均保留。一次 UI 预检后立即开测曾遇到 `UiAutomation` 已被占用，退出预检会话后复跑正常。使用阅坛的「检测并继续」完成验证并确认 linux.do 首页恢复读取后，下一批第 1 次有效，第 2 次仍触发验证并停批。

### PHK110 香港节点补测

按用户当次指定切到香港节点，单独记录这组数据。项目 Baseline Profile 候选的首个搜索暖切批次在准备阶段遇到站点验证，留下 1 次 `rejectedPreparations`，没有产生计时样本。通过阅坛的正常验证并确认首页恢复读取后，同包在 `speed-profile` 跑完 10 次往返，`frameOverrunMs` P95 为 11.63 ms。20 个转向中，8 次进搜索与 3 次回首页同时确认了 120 Hz 和实际呈现。其余 7 次回首页的动作窗口没有可关联的 App FrameTimeline，2 次进搜索缺少刷新率证据。历史冷首开跑批在准备阶段再次触发验证并停止。

历史页另录一次独立首开。准备时通过正常验证，在同一冷启进程中首次进入历史，保留 `speed-profile`。以画面开始滑入为起点，首条标题约 183 ms 出现，下半屏约 299 ms 填充。该录像补充视觉核对。上一节点的成对录像仍用于比较仅依赖包和项目候选包。冷启、历史正式帧样本和三批搜索暖切的验收证据尚未补齐，项目规则继续作为实验输入。

复测结束后，PHK110 覆盖恢复测前的 APK，核对了 SHA、UID、`firstInstallTime`、登录态、ART `verify` 和原 USB 常亮设置。代理保持在本次指定的香港节点。

### 聚焦三个卡点的 Baseline Profile

从既有验收选择搜索暖切、非空历史冷首开和重图帖系统返回。搜索三批只通过一批，历史双条批次曾测到 36.74 ms，重图系统返回三批均未同时达到首次呈现与相邻超期门槛。保留既有桌面冷启动规则。[搜索与重图验收](android-fluidity-acceptance.md) · [历史页专项记录](../regression-corpus.md#reg-library-005-非空浏览历史首开的文字图集上传与卡片挂载)

专用 API 35 AVD 完成了四条路径的采集。重图采集沿用现有公开帖深链、固定滑动和系统 Back，核对返回有内容的首页。首次使用启动助手打开深链时增加了清任务栈参数，改用原验收命令后单独补采。其余三份采集对应的 DEX 构建输出未变，由 AndroidX 合并四份规则。得到 35,685 条 Baseline 规则及 33,338 条冷启动规则，后者供独立的 DEX 布局试验使用。

arm64 候选 APK 与仅依赖规则的对照 APK 的 DEX 和 Hermes 内容一致。候选包中有 979 条可追溯到阅坛自身的规则，比上一个项目候选多保留 154 条。与仅依赖规则的对照相比，APK 增加 21,424 字节。

PHK110 在当前节点正常通过站点验证后，两包都以 `speed-profile` 跑完一批 10 次搜索往返。仅依赖组与候选组的 Macrobenchmark `frameOverrunMs` P95 分别为 9.88 ms 和 6.51 ms。20 个转向分别有 10 个、11 个核实了 120 Hz 与实际呈现，已关联 App 帧的 P95 分别为 25.54 ms 和 19.44 ms。两包在单次转向内均无相邻超期对。剩余转向及重复批次仍缺证据。

PHK110 的历史冷首开各取得一条核实了 120 Hz 的有效样本，最慢 App 帧为 26.81 ms 和 20.00 ms。候选完成首轮后，下一次冷启触发站点验证并停批。重图系统返回的两次真机跑批都在准备阶段被验证拦住。其余对照使用专用 API 35 AVD，在固定 60 Hz 下各完成三轮，编译态均为 `speed-profile`。

| 60 Hz AVD 指标 | 仅依赖规则 | 项目候选 |
| --- | ---: | ---: |
| 历史冷首开 `frameOverrunMs` P95 | 20.25 ms | 20.20 ms |
| 历史冷首开各轮最慢 App 帧 | 38.93–41.97 ms | 37.03–39.23 ms |
| 重图 Back 至首个 App 画面实际呈现 P95 | 48.63 ms | 41.20 ms |
| 重图相邻目标周期连续超期 | 0 对 | 0 对 |

重图三轮的 Back 至首个 App 目标帧由 24.08–26.89 ms 缩至 15.11–19.60 ms。App 首帧开始至呈现两组都约 19–21 ms。历史候选的 39.23 ms 帧在模拟器渲染线程约有 30 ms 落在 `eglSwapBuffersWithDamageKHR`，这条模拟器轨迹仍超过 35 ms。两个入口的设备对照强度分别记录，60 Hz 数据不足以通过真机门槛。

新增规则的普通 Release 覆盖安装后，PHK110 由桌面正常启动，等待 ProfileInstaller 后执行 `bg-dexopt`，ART 从 `verify` 进入 `speed-profile`。该包的合并 manifest 无 `<profileable>`。复测后覆盖恢复 PHK110 原 APK，核实安装身份、登录态、原 ART 状态和 USB 常亮设置。专用 AVD 恢复采集 APK 后关闭。项目规则继续用于候选包，常规默认启用沿用完整验收条件。

### PHK110 的 120 Hz 补测

2026-11-30 在 PHK110 临时固定 120 Hz，两包以 `speed-profile` 对照。搜索暖切每次只提交一个 MainActivity 缓冲。将真实抬手、App 帧和 SurfaceFlinger 的实际呈现按帧号关联，再核对呈现前后的 Composer 8.33 ms 硬件脉冲和切换期间的 `VSYNC-app`。新节点上的两包各完成 20 次有效转向。 [Perfetto 帧时间线](https://perfetto.dev/docs/data-sources/frametimeline)

| 新节点首批指标 | 仅依赖规则 | 项目候选 |
| --- | ---: | ---: |
| 搜索暖切 App 帧 P95 / 最慢 | 25.25 / 25.60 ms | 21.82 / 22.81 ms |
| 历史冷首开有效轮数、App 最慢帧 | 2 轮，31.55 ms | 10 轮，30.37 ms |
| 重图 Back 首次实际呈现 P95，各 10 轮 | 43.89 ms | 48.23 ms |
| 重图相邻目标周期连续超期 | 1 对 | 0 对 |

搜索单次转向内相邻超期为零。两组均有 19 对跨转向的相邻采样记录超期，时间间隔超过 5 秒。两种口径各自留证。历史对照有轮次进入站点验证，按实际读通结果恢复，并另外补跑。独立录像以画面开始滑入为起点，核对相同位置的两段下半屏列表文字，仅依赖组约 191 ms，聚焦候选约 209 ms。两组各一段录像。

重图两组最慢轮次的 App 首帧开工到呈现均约 23.4 ms。候选首个 App 目标出现在 Back 后 24.25 ms，对照为 19.88 ms。复测优先检查首个目标是否稳定偏晚。

该批结束后覆盖恢复 PHK110 原 APK，复核 UID、`firstInstallTime`、原 `verify` 状态和登录态，恢复 USB 常亮与刷新率设置。项目规则依旧由实验构建显式注入。

### 首页列表与长图帖滚动

首批 Profile 已覆盖首页首开和重图返回。新增 `feedScroll` 覆盖首页滚动回收，新增 `longTopicScroll` 覆盖固定重图帖的连续下翻、回翻。首页核对首卡移出视口并重新出现，长帖核对两个方向都改变正文视口。按已有的 `FEED-01/02` 列表绘制优化和 `TOPIC-01/03` 长帖媒体回收取证选择路径。 [首页列表规则](../product-map.md#feed首页与发现) · [长帖回翻验收](android-fluidity-acceptance.md#长帖回翻)

专用 API 35 AVD 采得两条新路径，并与此前四条由 AndroidX 合并。共 36,451 条源规则，比上一版新增 766 条。x86_64 候选新增 375 条打包规则，其中 14 条属于阅坛、16 条属于 React Native，上一版规则全部保留。`profgen`、R8 mapping 和 DEX/Hermes 摘要核对通过。两种 ABI 的 APK 都比各自上一版候选增加 152 字节。arm64 扩围包比仅依赖规则包增加 21,576 字节。冷启动规则集合保持一致。

退出采集专用 AVD 后，在有账号资料的主模拟器按 90 Hz 复现。两包均为 `speed-profile`。首页「全部」首卡随站点内容更新，改用 NodeSeek 同来源和同首卡做反向对照。两包各三轮确认首卡滑出并回到视口。该模拟器的 App FrameTimeline 耗时 P95 在上一版三轮为 308.10–320.32 ms，扩围包为 220.91–246.41 ms，两组均有长帧。同次轨迹还有预测误差和缓冲排队，归因要继续核对线程和渲染阶段。

长图帖用同一篇 NodeSeek 帖子，两组都实际完成连续下翻和回翻。扩围包三轮 App 帧耗时 P95 为 24.05–25.33 ms，最慢 42.36 ms。上一版前后三轮的 P95 分别为 24.14–26.86 ms、25.78–46.17 ms，最慢 66.34 ms。模拟器结果用来查长尾和准备真机复测。主模拟器已覆盖恢复原 APK，并核对安装身份与三站账号状态。

专用 API 35 AVD 上，`feedScroll` 与 `longTopicScroll` 各通过一次 `profile:android measure`。扩围包也在 PHK110 各回放一次，确认首页首卡滑出并重新出现，且长帖正文在下翻和回翻后均改变可见范围。

### 登录后按每组约 10 次复测

PHK110 重连后核实安装身份，并用用户重新登录后的账号状态做对照。两包都以 `speed-profile` 测量，历史进程至少间隔 20 秒重新启动。两组各 10 次历史冷首开都核实了 120 Hz，计时中未触发站点验证。仅依赖组的 App 最慢帧为 36.30 ms，1 轮超过 35 ms。扩围包最慢 29.70 ms，10 轮均在 35 ms 内。仅依赖组最慢帧在视图遍历前执行了 14.82 ms 的 Fabric 批量挂载，之前还有 5.90 ms 的预挂载。

搜索暖切两包各完成 10 次往返，40 个转向全部核实 120 Hz 和实际呈现。App 帧 P95 从 20.96 ms 到 23.18 ms，最慢从 25.08 ms 到 24.26 ms。两包均通过 25/35 ms 时长门槛，单次转向内相邻有效帧连续超期为零。两包各有 19 对跨转向的相邻记录同时超期，间隔超过 5 秒，整批口径仍有超期对。

本轮重图回放更新了历史条目排序。两包首开录像的下半屏填充时间分别约 200 和 209 ms，各自是有效的画面观察。比较 Profile 对下半屏的影响须对齐列表内容与顺序。

重图返回中，仅依赖组有 10 次有效样本，首次呈现 P95 为 41.11 ms。扩围包首份轨迹发生丢包，改用输入和 FrameTimeline 的轻量采集补了 8 次，全部核实 120 Hz，P95 为 35.21 ms。两组均低于 50 ms，相邻目标周期连续超期为零。P95 差值按本轮观察记录，样本量和采集配置有差别。

用同一扩围 APK 在 `verify` 编译态补做历史冷首开，4 次中有 3 次核实了 120 Hz。与 `speed-profile` 的 10 次相比，App 最慢帧从 35.35 ms 降到 29.70 ms，帧 P95 从 18.35 ms 降到 15.81 ms。单独录像核对了相同的首条、下半屏文字和位置，转场开始至下半屏填充约为 199 ms 和 209 ms。短编译态对照支持历史帧耗时的改善，下半屏观察保留两段独立录像的时间。

该批结束时，扩围包仍用于实验构建。搜索跨转向结果保留供回归，后续采用决定见下节。

PHK110 已覆盖恢复原 APK，核对安装身份、`verify` 状态和本轮两站登录，恢复临时 USB 常亮和刷新率设置。

## 2026-11-30 常规 Release 启用六条路径

默认读取项目的 `baseline-prof.txt`，共 36,451 条源规则，来自桌面冷启动、首页列表滚动、搜索首开与暖切、非空历史首开与滚动、长图帖下翻与回翻和重图帖系统返回。保留 `Startup Profile` 的独立 DEX 布局实验。搜索暂停进一步优化，既有暖切回归口径保留。 [生成器](../../dev/android-baseline-profile/src/main/java/com/wz/reader/baselineprofile/ReaderProfileGenerator.kt) · [常规侧载规程](../operator-runbook.md#验证常规侧载)

干净 Expo prebuild 后以普通 `:app:assembleRelease` 构建 `1.3.167 (171)`。使用和 PHK110 一致的本地签名，包含 arm64-v8a 和 x86_64，APK SHA-256 为 `dfdf752fac8af7ac9143ff3c4320913032feeeee714453c33c4a051c2d77e937`。未传 Profile 工具参数或输入覆盖。APK manifest 包含 ProfileInstaller 初始化器，未开启 `profileable` 或 `debuggable`。匹配 R8 mapping 解码得到 43,562 条打包规则，与此前 arm64 扩围包解码后的规则集合一致。与项目输入相交 35,327 条，其中 993 条属于阅坛。`baseline.prof` 为 27,252 B，`baseline.profm` 为 3,427 B。先前同 DEX、同 Hermes 的 arm64 候选与仅依赖规则组比较，APK 增加 21,576 B。 [APK 核验方法](../operator-runbook.md#验证常规侧载)

PHK110 同签名覆盖后，主 ABI 为 `verify`。桌面普通启动后等待 10 s，对阅坛执行包级 `bg-dexopt`，主 ABI 进入 `speed-profile`。安装前后的 UID、`firstInstallTime` 和两站登录态一致，设备 APK 哈希匹配常规包。这次覆盖后的首次启动记录到 `page-ready` 1,132 ms、首批可读内容 1,811 ms、请求终态 6,164 ms，作为侧载启动证据单列。 [Android 侧载指南](https://developer.android.com/topic/performance/baselineprofiles/manually-create-measure)

#### 登录状态下的 PHK110 复验

同一常规包保持 `speed-profile` 和两站登录。正式批次确认真实输入、App 帧和 SurfaceFlinger 呈现，刷新周期按轨迹核实。先测历史和独立录像，再进重图帖，避免历史排序被回放改变。

| 路径 | 有效样本 | 结果 |
| --- | --- | --- |
| 从「我的」首次打开非空历史 | 9/10 次。1 次刷新周期证据不足 | App 帧 P95 16.72 ms，最慢 27.22 ms。有效样本均低于 35 ms。 |
| 重图帖系统 Back 返回首页 | 10/10 次 | Back 到首页首次实际呈现 P95 46.46 ms。相邻目标周期连续超期、丢弃帧和未完成帧均为零。 |
| 首页与搜索暖切 | 10 次往返，20/20 个转向 | App 帧 P95 15.75 ms，最慢 16.45 ms，单次转向内连续超期为 0。跨转向仍有 15 对相邻记录超期，间隔约 5.56–5.87 s。 |

历史冷首开之间至少间隔 20 s。常规包的独立录像中，画面开始滑入后约 300 ms 可同时辨认首条和下半屏匹配的标题。该片段确认当前包的填充，比较启用前后的时间仍用相同内容和顺序的成对录像。上一轮匹配配置的仅依赖与扩围包对照，历史最慢 App 帧从 36.30 降到 29.70 ms，各有 10 个 120 Hz 样本。 [编译态和规则增量对照](#登录后按每组约-10-次复测)

三个计时批次均无站点验证阻断。PHK110 保留已验证的常规 APK 和 `speed-profile` 状态。UID、`firstInstallTime` 和两站登录均复核，USB 常亮与最低刷新率已恢复。
