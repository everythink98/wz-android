# 性能与回归踩坑手册

本手册是项目 Android 性能实验、证伪路线、量化基线与测量方法踩坑的单页参考，整合 2026-10 至 2026-12 的全部有效实验资产，脱离本机临时快照、日志与旧脚本即可查阅。历史专题日记与过程报告已归档删除。

当前产品契约见[产品地图](../product-map.md)，架构边界见[架构说明](../architecture.md)，所有未决性能/回归项与复验条件统一维护在[技术债务与待验收项](../code-cleanup-map.md)，构建、覆盖安装、Perfetto 与 Baseline Profile 操作命令见[维护手册](../operator-runbook.md)。实验通过不等于当前代码包含该方案，也不授权恢复已撤回的改动。

## 实验结论如何使用

| 结论类型 | 能支持什么 | 不能据此做什么 |
| --- | --- | --- |
| 已验证的局部机制 | 同输入修前断言失败，修后重复工作减少，且相关内容与行为保持 | 宣称真机更跟手、FPS 提升或全部卡顿消失 |
| 有限设备观察 | 指定包、设备、路径和窗口内的实际现象 | 合并不同包、内容和工具的结果，充当一次完整验收 |
| 当轮否决或未恢复 | 已知收益不足、代价或证据缺口，足以停止原路线 | 没有新证据时原样重做，也不能解释为永远不可能有用 |
| 未验证 | 尚缺决定性证据，或者原采集不足以回答问题 | 把假设记为根因，把未复现写成已修复 |

## 已证伪与已否决路线总表

重开任何性能方向前，先核对下表；只有在前提改变或出现同条件新归因时才允许重开，避免重复踩坑。

| 领域 | 已试方案 | 量化事实与否决原因 | 现行处置 |
| --- | --- | --- | --- |
| 启动与编译 | Metro `inlineRequires`（保留 4 个 bootstrap 顺序） | 5,241 源逐字节一致，通知任务顶层依赖槽由 12→3、调用点由 12→4，但 HBC v98 反增 0.74%（27,193,290 → 27,395,426 B）；离线交错 A/B 普通首 App buffer 两侧均约 0.85–0.92 s，历史数秒等待未复现，每侧 3 样本不足以证收益。另注：Expo 57 `export:embed --config` 曾未进入实际 loader，必须核实 bundle SHA 确已变化。 | 默认保持 `inlineRequires=false`，仅在 `tests/tooling/startup-inline-requires.test.ts` 保留生产默认四步顺序与后台惰性测试。 |
| 启动与编译 | `UIManager` 惰性 ViewManager 提前求值回补（`REG-NAV-014`） | 虽将按名 ViewManager constants 提前读取从 48 次降至 0 次，但 v5 交错对照首 App buffer 中位数未改善（5,051 → 5,384 ms），1.85 s 原生长帧仍存。 | 2026-10-13 撤回，是否在当前 RN 0.88.1 重评见[技术债务与待验收项](../code-cleanup-map.md)。 |
| 启动与编译 | 代理直连跳过 WebView 快速路径 | 本地 4 组配对差为 −1,833 / −680 / +822 / −223 ms，无法证明无尾部回退。 | 撤回快速路径；改为共享 Native `Confirmed(profile)` 幂等防止重复取消前台请求。 |
| 启动与编译 | `Startup Profile` DEX 布局默认启用 | 主 DEX 启动类由 3,624 增至 7,983，但 PHK110 仅得 3/9 与 2/9 有效冷启（其余遇站点验证），收益未超波动。 | 仅保留按需实验入口，常规 Release 仅默认启用 6 路径 Baseline Profile。 |
| 网络与协议 | 应用内 DoH / ECH 与独立 GeckoView 验证内核 | 系统 WebView 138 无 ECH 传入接口；引入 GeckoView 使 ARM64 包从 58.1 MiB 暴涨至 146.2 MiB（移除后 55.7 MiB），且会话与系统 WebView 隔离、首载曾出现零尺寸/`about:blank` 空白页。 | 否决；保留系统网络、HTTP/SOCKS5 应用代理与系统 WebView。 |
| 网络与协议 | 切 Cronet、猜加 `Accept-Language`、跨请求复用令牌、固定 IP 或抢跑 HEAD 预热 | NodeSeek 403 对照中 OkHttp 与 Cronet 均为 h2/403，不严格等值 Header 对照不构成根因；同进程 OkHttp 连接池暖复用仅 2–7 ms，延长 keep-alive 无法跨进程保活 socket；尚无多地址回退或线上 RTT 证据支持换库或放宽超时。 | 保持现有 OkHttp 连接池与单次请求校验，不做推测性网络修复。 |
| 导航与切页 | 隐藏主 Tab 改 `opacity: 0/1` 替代 `display:none` | 单轮返回 Feed draw 从 ~20–21 ms 降至 1.35–1.97 ms，但 6 有效帧仍全部 miss；破坏隐藏输入/焦点与中文 composition 等价性；隔离对照同时证伪“仅 opacity 导致隐藏 GIF 后台播放”（原实现同样推进）。 | 未采用。 |
| 导航与切页 | 仅改可见性保尺寸、`zIndex=0`、`TabBarIcon` `collapsable=false`、隐藏页关滚动条 | 诊断显示通知 100% 落在 `visibility` 子调用（`measure/position` 为 0）；`zIndex`/图标固定虽使特定 6 帧拆装指令归 0，但 9 有效帧仍 6 帧 miss；隐藏页关滚动条后淡出窗口仍有纵向 2 / 横向 1 次 draw，零绘制假设失败。 | 回退后均未恢复；不永久删除当前页滚动条。 |
| 导航与切页 | 导航候选 E（复用保留首页原生动画事件映射） | 宿主每次返回省 4 次解绑与 4 次注册，但普通 Release 对照首次呈现中位数反由 46.40 升至 49.39 ms，相邻应用超期对从 0 暴增至 17，并新增 2 丢弃/2 未完成帧。 | 否决，保留原导航实现。 |
| 搜索与列表 | Search 冷开图标/边框/模糊/按需筛选多项候选 | VectorDrawable（55–92 ms）、RN Image PNG（61–69 ms，12 帧簇）、合并 Lucide Path、双圆角边框（alpha 差 64/116）、同色 quad UNION（115.9 ms 长尾 + 新 `FillRectOp` 编译）、放大镜静态位图、关底栏模糊采样、复用 `BlurView` `RenderEffect`/列表、每行独立背景视图、按需创建筛选编辑器（2026-11-20 A/B/A 落在波动内），均未稳定提速或像素不等价。 | 全部否决；仅保留系统 ImageView 静态缓存位图、透明 TextInput 去原生底图与首尾行专用圆角边框。搜索暂停进一步优化。 |
| 搜索与列表 | 首页 `scrollEventThrottle` 改为 `16 ms`、卡片关硬件层（`PERF-07`）、历史单条分批与延迟头像 | `scrollEventThrottle` 64 vs 16 ms 交错对照无稳定呈现改善；关卡片硬件层省 8.49 MiB HWUI 但快甩呈现间隔 P95 由 14.18/14.06 升至 16.03 ms；历史单条分批虽降最慢帧（36.74 → 27.79 ms）却让下半屏晚约 218 ms（233 → 451 ms）；延迟头像至转场后仍有 39.23 ms 长帧。 | 保留首页 `64 ms`、卡片硬件层、历史双条分批与随卡加载头像。 |
| 正文与解析 | NodeSeek 大正文或整页迁入独立 Hermes Worker | 181 KB 主楼把 RN timer 最大间隔由 ~339 降至 ~35 ms，但首份往返总耗时反增 323 → 442 ms（暖样本 308 → 417 ms），巨型整页 536 → 559–561 ms；且引入取消后共享 slot 占位回退同步重算、计算超时误触发网络恢复重放等复杂边界。 | 2026-10-19 撤回，不默认恢复；重开须先证明纯解析仍是主瓶颈并建透明 SDK settlement 观测。 |
| 正文与解析 | 行内图片直接建 `TextNode`、复用引用文本索引、跨阶段共享 URL | 合成 1,413 行内图与长链接文有效，但真实公开千图 DOM 由 `<br>` 分隔全部走 standalone 路径且无链接，现场未命中；URL 在清洗与媒体两阶段分别承担安全与展示职责，共享可变对象会引入失效与安全风险。 | 均未采用或未恢复。 |
| 媒体与内存 | 重图帖扩大图片内存缓存（`memory-disk`）与 `Bitmap.asShared()` | `memory-disk` 在 160 次滚动中 `≥50 ms` 帧数不变（均 2 帧）却使退帖 60 s PSS 多增约 43–49 MiB；`asShared()` 虽使真机 `mallopt` CPU 采样从 66 降至 0，但复制最长 17.22 ms 且 AVD `≥50 ms` 应用帧反从 45 增至 104。 | 两者均撤回；不降画质、不加 `largeHeap`。 |
| 媒体与内存 | 跨图片复用可点击外框、独立触摸覆盖层、透明加载蒙层 | 复用外框在回收换行松手时误打开图 B；独立触摸层破坏无障碍层级且 Yoga 节点布局反增 7,552 → 7,884；透明蒙层几乎不减矩形绘制（40.7 → 40.3 次/帧）并改变加载底色。 | 全部否决。 |
| 媒体与内存 | Glide 淘汰位图转后台释放、每帧合并 `topProgress`、Worklets RAF 提前 `reset` Native peer | 9 次同步 `Bitmap.recycle()` 合计 11.77 ms 分布 6 帧，扣完仍不跨任何门槛反多持待释位图；合并 `topProgress`（43,240 → 5,487 次）会在临近 30 s 无进展超时窗口把正常下载误判超时；Worklets 0.10.4 每帧续约依赖共享值与 Reanimated finalizer，并发裸指针 `reset` 风险高且不消下帧分配。 | 均否决；仅保留取消/清理后过滤迟到图片进度事件与上游 fbjni 生命周期。 |
| 媒体与内存 | `BlurView` 降采样/裁剪 PR（#274/#275）与 FlashList 预测窗口归因（#2510） | BlurView 裁剪在轮间波动内、降采样有小半径色差；FlashList #2510 仅影响 `drawDistance=0`，而本项目详情页为 720/432（`src/ui/list/performance.ts`）。 | 不盲目移植。 |
| 编辑器与图形 | WebView `software` 层、`androidLayerType="none"`、父面板 hardware cache、CSS `fixed+translateZ` 工具栏 | `software` 层把文字高度从 36 压扁到 26 px；`none` 未稳定消除回升遮挡；父面板 cache 仍跳 744–745 px；CSS 固定与 software 全屏工具栏仍与 footer 分离 118–217 ms。 | 全部否决，保持硬件层与原生 `ComposerToolbar`。 |
| 编辑器与图形 | 按 `revision`/长度缓存 Markdown，或缓存整个 snapshot/发送许可 | 程序替换可保持相同 revision 却换掉文档；账号权限、投票 sidecar 与上传占位必须按当次状态重算，不得被旧缓存遮盖。 | 只按不可变 `editor.state.doc` 缓存 Markdown、按 `EditorState` 复用双工具栏派生。 |

## 已保留的量化结论与现行取舍

下表汇总已落地或已核实可沿用的定量基线与工程取舍（旧包数字仅绑定当时条件，不代替当前版本发布验收）：

| 方向 | 已保留改动与关键量化事实 | 保留边界 |
| --- | --- | --- |
| 启动字体与 Baseline Profile | 中文字体按 `ttf` 免压缩后，四档 FontFamily 注册中位数 `60.04 → 1.18 ms`，20 次交错冷启系统首屏中位数 `736.5 → 671 ms`、页面可用 `578.5 → 500 ms`；APK 增约 `6.20 MiB`，`apkanalyzer` 估算下载仅增 `~9.6 KiB`。6 路径常规 Baseline Profile（36,451 条源规则，arm64 APK 增 `21.6 KiB`）已在 PHK110 `speed-profile` 下将历史最慢帧从 `36.30 → 29.70 ms`，重图 Back P95 `46.46 ms`，搜索暖切 P95 `15.75 ms`。 | 1.3.169 AAB 分包参考：`armeabi-v7a` 73.4 MB（估算下载 40.8 MB）、`arm64-v8a` 75.2 MB（42.7 MB）、`x86` 76.2 MB（43.6 MB）、`x86_64` 76.2 MB（43.7 MB）。改动 Profile 或打包链时执行单包离线解码检查，见[维护手册](../operator-runbook.md#android-baseline-profile)。 |
| 启动、代理与无用动画 | 首页先交付先到来源部分结果、共享分类共用 5 s 截止；非活动 Feed 与收起的账号面板停止加载动画（静置绘制 `310+ → 0`、进程 CPU 降约 `90.6%`）；共享 Native 代理 `Confirmed(profile)` 幂等避免后台重复恢复取消前台请求；`ApkInstallerModule` 解析与 SHA-256 迁至 `Dispatchers.IO`。 | 后台仍等终态；不把静置 CPU 降幅写成加载提速或实体机电量改善。 |
| 列表、重图返回与媒体 | 单层普通 Topic 覆盖首页时保留 `MainTabs` Fragment（省去返回重录：真机 `17–35 ms`、AVD `9–16 ms`）；主楼正文容器复用（候选 D，换行挂载 `705 → 3`）与 Android 备用 `ImageView` 按需创建（候选 G，单图视图 `2 → 1`，修复换图 `MissingActivity` 改用首视图 `Context`）；`MVCP` `stop/start` 保留临时 detach 配置、显式关闭才清理；资料页 Android 窗口收窄为 `7/8/8`（实机呈现间隔 P95 `14.82 → 13.17 ms`）；详情页直接接替骨架（受控 250 ms 等待呈现 P95 `554.01 → 424.70 ms`）；播放中退出全屏沿用截图交接（编号帧实证首帧一致）。 | 候选 D/G 减少原生视图分配但未测得整页重图回滚 P95 稳定下降（无 Perfetto 四批 `18.68–21.60 ms`）；最新版 G 系统返回首帧 P95 `44.56/58.92/49.97 ms` 待复验（见[技术债务与待验收项](../code-cleanup-map.md)）。 |
| 解析、存储与编辑器 | 仅读 `rawAttributes` 键（2,826 → 0 属性解码）；NodeSeek 同次 DOM 节点复用与无表单跳过原文切片；Topic 草稿命令组稳定化（`src/features/topic/useTopicSessionController.ts`）；空 Search 表头依赖收窄、私信消息派生复用、代码查找正则外提；5,000 条备份差异写入（WAL `7.8 MiB → 0`、中位 `226.5 → 129.2 ms`）；区域解码器与 MathJax 复用（解码器开闭 `40 → 8`、公式转换 `8 → 4`）；131,072 码元长稿源码切富文本跳过无效列表识别与限前两行表头预判（Android WebView 可编辑焦点 `273.6 → 175.5 ms`，652 CommonMark + GFM 逐例等值）；发布页 worklet 直接订阅 IME 共享值（PHK110 7 个隐藏端点 `0 px` 缝隙）。 | 局部工作量与桌面耗时不直接换算为真机 FPS；完整编辑交互矩阵仍见[技术债务与待验收项](../code-cleanup-map.md)。 |
| 历史消息协议回归防复发 | NodeSeek 消息三组列表为完整快照（不按行数 ≥30 猜下一页）；HTTP 非 2xx 先判状态再 `JSON.parse`；全部已读必须逐组确认业务 `success:true` 并以写后新 GET 对账红点（`src/sources/nodeseek/notifications.ts`、`src/sources/nodeseek/notifications.test.ts`）。 | 真实批量已读与红点消失须按写后新 GET 验证，不得本地强制清零。 |

## 测量方法与分析踩坑

1. **先绑定构建与安装身份，再比较数据。** Git 回退不会还原 ignored 编辑器产物或 `node_modules` 补丁；必须核对入口、source map、依赖补丁、ABI、签名、UID、ART 编译态（`verify` vs `speed-profile`）与 `firstInstallTime`。同版本可能有不同源码或 DEX 布局；Windows 隔离 prebuild 若遇 CMake 260 字符路径限制，可缩短 `buildStagingDirectory` 而不改产品配置。
2. **模拟器详细追踪会严重放大帧耗时（HPET / `gfx` atrace）。** 同一普通包 F 重图回滚：关闭 Perfetto 时 P95 为 `19.17 ms`（`≥50 ms` 帧 0/2,485，入队/交换均值 `0.24 / 1.78 ms`）；开启含 `gfx` 完整追踪后暴涨至 `57.13–73.17 ms`（`gl*` 区段约 193 万条，入队/交换 `10.06 / 12.51 ms`）。重 syscall/gfx 诊断的 90 个 CPU 样本中 85 个落在 `read_hpet` 写 ring buffer。**纪律**：正式帧时用轻量配置（输入 + 进程元数据 + FrameTimeline）或关闭 Perfetto；详细图形、线程栈与录屏单独采集，绝不跨口径比较或硬凑校正系数。
3. **`zygote64` 进程名与 `android-app.sql` 调度健康校验。** Perfetto 采新进程时进程名可能暂记为 `zygote64`，仅按进程名匹配会把有效应用帧漏算成 0；必须联合 PID、UID 与 MainActivity 应用图层匹配（见 `scripts/performance/android_fluidity.py`、`scripts/performance/android_return_frames.sql`、`tests/tooling/test_android_fluidity.py`）。`scripts/performance/android-app.sql` 须过滤并报告未闭合调度行；缺失 `process.start_ts` 时改用明确首个 App slice 基点，不伪造进程创建时间。
4. **区分模拟器环境伪影与 App 根因。**
   - **网络后端**：主 AVD 默认 Netsim 后端在 App 完全停止时仍有 ~500 ms `SYN_SENT→ESTABLISHED` 等待，切官方 `-feature -WiFiPacketStream` 后降至 `0.5–1.7 ms`；此为本机模拟器缓解，不计 App 提速。宿主开启 FlClash TUN / fake-IP（RFC 2544）时，App `direct` 不代表绕过宿主，Wi-Fi 外连经 `netsimd.exe`；且 `emulator console` 限速对 Wi-Fi 路由常不生效，弱网实验须用本地代理/隧道并以校准体下载耗时验证限速已生效。
   - **Fence 与 GL 查询**：Windows OpenGL 主 AVD 宿主 GPU 实际仅 `0.54–1.21 ms`，Goldfish 延后查询 fence 会把 6.7–12.9 ms 间隔计入 `gfxinfo`；需对齐 `gfxinfo`、fence 与 SurfaceFlinger 呈现，并以物理机确认 120 Hz 目标周期。WebView 156 在默认 ANGLE 下每次 `drawGl` 产生 5,602 次状态查询（`~204 ms`），`scripts/configure-emulator-webview.mjs` 的 native EGL 仅作本机环境校准，不可包装成 App 公开 API 修复。
5. **冷启动时点与零外网隔离口径。** 覆盖安装首开、保留数据进程冷启、同 PID 热恢复分开记录；`TaskBroadcastReceiver` 广播预起进程会使进程年龄达 35–83 s（相对 Activity START 仅 0.5–1 s），非 COLD 预起回执须拒绝入冷启统计。`page-ready` 仅是布局回调逻辑时刻，不等于首 buffer 呈现、Splash 消失或首卡可点。做零外网本地启动对照时，禁用仅删 `INTERNET` 权限（DNS `SecurityException`）或立即抛 `IOException`（改变错误与回退时序），须在传输边界等待原业务取消以保留等待形态。
6. **内存采样与 `heapprofd` 避坑。** 常规 `dumpsys meminfo` 会主动触发 `Runtime.gc()` 污染自然回落曲线；自然驻留采样必须用系统侧 `dumpsys meminfo --local -s`，主动 GC 与对象计数仅作末点独立诊断。单次退帖 PSS 正增量（+40～110 MiB）不等于泄漏，须区分 Dalvik、allocator、Hermes Hades 与文件映射；`heapprofd` 必须校验分片目标健康与预算边界（`config_write_into_file_discard=1` 是配置告警不等于实测丢包）。同时警惕主机/设备时钟基点混减与 UTC 本地偏移重复换算。
7. **编辑器输入与帧判读口径。** `adb input text` 单批 512 字符共用时间戳会触发 API 35 stale-event 丢弃伪造“丢字”（须分 `8×64` 刷新时间戳并用可区分字符）；CDP 断连须与真正 DOM timeout 区分；ASCII、真中文组合输入与语音属三种独立证据。`JankStats` 默认 2× 预算与 `frameOverrunMs` 均不等于正文视觉停顿时长；搜索单转向连续超期与跨转向相邻记录超期须分开统计；`React Profiler` 提交数、Fabric 指令数、invalidation 通知数与实际 `draw` 分别计量。
8. **通用迭代纪律（2026-10-19 回退教训）。** 一次只做可独立交付的单一瓶颈，不把多项性能试验与功能修复混成一大包；性能收益与功能正确性分开验收；列表切页必须覆盖滚动后的往返与分页结束；优先保留现场证据（包身份、截图、Native 节点与有界日志），避免反复刷新覆盖现场。

## 重开实验前检查清单

1. 先核对上文[已证伪与已否决路线总表](#已证伪与已否决路线总表)与[技术债务与待验收项](../code-cleanup-map.md)，确认当前问题未被证伪且前提已变化。
2. 检查当前源码与存活测试，确认目标重复工作或热点在现版本仍然存在。
3. 严格按[维护手册](../operator-runbook.md#release-性能回归)冷启动同设备、核对安装身份与登录态，只补能区分剩余假设的最小实验；正式计时与详细追踪/录屏分开采集。
4. 记录日期、输入、构建与环境、动作、观测、原因与限制；用可复用结论更新本手册与待验收项，不把临时目录当作唯一答案。
