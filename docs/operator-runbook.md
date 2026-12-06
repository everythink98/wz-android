# 维护手册

本手册说明开发、验证与测试规则、设备验收、性能采样和发布的操作步骤。产品契约、能力 ID 和共享实现边界见[产品地图](product-map.md)，模块与代码规范见[架构说明](architecture.md)，历史性能结论见[性能与回归踩坑手册](performance/README.md)，待处理项与未决缺口见[待处理项](code-cleanup-map.md)。当前版本从 `package.json` 和 `app.json` 读取。

下文的 Replay 指设备脚本重放，Smoke 指冒烟测试，Agent Live 指 App 内真实来源或系统能力验收。专项 runner 指对应的执行脚本；proof APK 指用于专项验证的隔离构建。

## 阅读导航

- 本地开发：[标准命令](#标准命令)、[验证与测试规则](#验证与测试规则)、[依赖补丁](#依赖补丁可安装性)、[可视状态](#可视状态语料库)。
- 设备验证：[覆盖安装](#覆盖安装)、[Replay](#replay)、[首页手势](#首页手势完整回归)、[Release 性能](#release-性能回归)、[Hermes 返回采样](#android-release-hermes-返回采样)、[Baseline Profile](#android-baseline-profile)。
- 真实来源：[Agent Live](#agent-live)、[直达主题](#直接打开主题链接)。
- 发布与清理：[正式发布](#正式发布)、[工具进程](#工具进程收口)。

## 开发与交付

1. 产品行为或运行时改动先在[产品地图](product-map.md)选择直接影响的能力 ID，并检查共用实现的其他入口。纯测试、文档或治理改动记录实际检查对象。
2. 改动涉及已知未决缺口或历史性能路线时，分别查阅[待处理项](code-cleanup-map.md)与[性能与回归踩坑手册](performance/README.md)。
3. 查看当前 Git 修订号与未提交状态，完成最小完整改动。
4. 按[验证与测试规则](#验证与测试规则)执行最低可靠层的验证；涉及设备、真实来源或写操作时，遵守相应授权边界。
5. 交付时按受影响入口报告实测命令/随机 seed、实际结果、恢复状态和未验证范围。

## 标准命令

命令定义以 `package.json` 为准。首次开发按以下顺序准备：

1. 推荐 Node.js 24 LTS 的最新补丁，最低 24.15.0，`.nvmrc` 跟随 24 系列；兼容范围为 `package.json` 的 `engines.node`（22.22.2 及以上的 22 系列、24.15.0 及以上的 24 系列、26 系列）。CI 在 Node `24.15.0` 执行全量 JS/导出/prebuild/原生检查，并在 `22.22.2` 与 `26` 执行严格 engines 安装及工具/架构/文档兼容边界检查。`.nvmrc` 不会自动切换当前终端；使用便携 Node 时须将其目录放到本次命令的 PATH 首位，让 npm 与 Gradle 调用相同版本，并核对 `node -v`。
2. 执行 `npm ci`，安装锁文件中的依赖。postinstall 随后自动应用源码补丁并构建 Composer。
3. 启动 Android 前，准备 SDK 和 Java 环境，并按下文核对安装身份。

本机保留两台模拟器。Android 15 专项共用 `WZ_Performance_Isolated_20261201`（API 35、Google APIs、x86_64），日常登录设备是 `WZ_Pixel_API_35`。两台均通过 Android SDK 的默认 AVD 目录登记。启动专机后用 `adb devices` 和 `adb -s <serial> emu avd name` 确认实际 serial。同一台专机上的覆盖安装、夹具和采样按顺序运行。故障诊断、原生图片和正文选择三项可以通过 `ANDROID_SERIAL` 指定已连接的专机。省略时须恰好有一台符合该项目要求。Android 10、11 的专项仍需要对应系统镜像，可在配有这些设备的工作站执行。

运行 Composer 专项前，选择真实系统 IME，准备匹配签名的现有安装及 Java、Android SDK、Windows C++ 工具链。

执行 `npm run test:composer:device -- --serial <隔离serial> --build --output .codex-tmp/composer-<独立运行名>`。该命令只构建开发签名的 Release Hermes 诊断入口，不执行正式发布。复用构建时把 `--build` 换为 `--apk <composer-proof.apk>`，须同时保留紧邻的 `<APK>.json` 身份文件；`--cases <逗号分隔的场景 ID>` 可定向，例如 `nodeseek-rich-sheet-shown,nodeseek-rich-fullscreen-shown`。输出目录必须全新且位于 `.codex-tmp`，包含环境、每场景 token/receipt、原生节点和截图、结果清单。

发帖专项使用同一台 API 35 专机。先记录进程和设备基线，核对已有安装的签名、`firstInstallTime` 和源码对应的 APK 哈希，再按覆盖安装流程运行。首次安装只适用于经确认完全空白的新隔离环境。

既有 AVD 若存在安装元数据但 `pm path` 为空，或安装身份、签名异常，立即冻结设备并保留现场。启动新隔离环境后，runner 按允许名单精确匹配设备。

专项只接受当前源码与 APK 哈希、buildId 匹配且 `isDev=false/isHermes=true` 的包；先比对已装 APK 签名，再覆盖安装并复核 `firstInstallTime`。完整场景矩阵定义在 `scripts/run-composer-device-proof.mjs`，含两站 16 种编辑模式/面板/键盘组合、各独立写入口、失败保稿/重开、深浅全屏及竞态/选图取消。`stress-ime-fast/slow` 在隔离设备分别使用 0/5 倍 window animation scale，记录并最终恢复原值；这些压力条件不代替原生 IME 帧顺序单测。所有发送使用合成账号与 HTTP/adapter 响应，未匹配请求立即失败；不得将这些结果标为 `LIVE_PASS`。

`--cases topic-edit-nodeseek-newer-draft` 专门重放编辑回执迟到的情形。发送后保存一版新正文，等前一次成功回执返回，再重开相同主题核对 SQLite 草稿内容。

本机 Composer 专机使用 1080×2400 屏幕和系统键盘。已有安装记录却找不到实际 APK 时按设备异常流程取证。

较大挖孔须在同一隔离 AVD 单独切换系统 cutout overlay、记录实际 Insets，并添加 `--require-cutout` 重跑深浅全屏，最后恢复原 overlay；overlay 已启用不等于生效，cutout Insets 仍为 0 时必须失败，工具栏按状态栏与 cutout 的较大值验收。可参考 [Android 官方挖孔测试说明](https://developer.android.com/develop/ui/compose/system/test-cutouts)。真实物理设备没有对应证据时仍为 `NOT_VERIFIED`。结束后，runner 释放自己的 agent-device 会话，并恢复 IME 和动画设置；操作者只关闭本次启动的隔离模拟器。

表情布局专项选择 `composerCases.filter(case => case.stress === 'expressions')` 的场景 ID，覆盖两站富文本/源码、半屏/全屏、私信、发帖、深浅主题和 1.3 倍字号。`expressions-open/close.ad` 走实际工具按钮；DOM 断言检查完整可选行、固定分类遮挡、长窗口的正文预览和未加载图片的可见占位；Native 断言核对选择器位于 IME 与导航区上方。

agent-device 打开入口可能启用无界面的测试输入法；runner 在表情验收前恢复记录的真实系统 IME，搜索聚焦和几何检查不能在测试输入法下执行。模式切换与显式关闭后核对正文和真实 IME；贴纸选择按 `WRITE-05` 的连续点选契约核对，不等待自动关闭。截图另行人工核对。当前 App 锁定竖屏，改变系统旋转设置不能作为横屏证据；短窗口须在独立设备按下文小屏流程记录实际 viewport 并恢复显示设置。隔离 AVD 名单以各 runner 脚本允许列表为准，主登录态设备不运行 proof 构建。

长输入定向使用 `--cases stress-ime-fast,stress-ime-slow --ime-cycles 20 --ime-chars 512 --ime-timeout-minutes 20`。两种动画速度各循环 20 次，每轮交替富文本/源码，输入可区分的确定性 ASCII 块，验证完整 WebView 文档只插入一次、收起重开保稿、全屏几何和最终模拟提交全文；结果逐轮保存。

每轮按最多 64 字符的连续 `adb input text` 批次刷新事件时间戳，避免 Android 把耗时超过 10 秒的同批旧按键丢弃；总字符数不减少，不按失败结果重传。Runner 同时保存输入前 DOM/选区、输入事件聚合及严格全文差异，CDP 只接自有进程并验证实际 Composer base URI 和编辑器结构。

真实系统键盘保持激活，但发送的是键事件，不能据此声称中文组合输入或候选词提交通过。`inputToReceiptMs` 包含输入、bridge 与自动保存，不能作为纯渲染耗时。

发送后新稿与快照超限可定向运行 `--cases settlement-nodeseek-rich-new-draft,settlement-nodeseek-source-new-draft,snapshot-nodeseek-source-over-limit`，沿用上述 `--serial`、`--build` 或 `--apk` 及新输出目录参数。前两项保持合成 POST pending，在实际富文本/源码编辑器输入 ASCII 新稿，待生产 autosnapshot 后才放行旧请求；核对新稿保留、结算后继续输入及手动关闭保稿。它们不覆盖 600 ms 尚未同步的新输入、中文 IME 组合输入或其他站点和入口。

第三项通过标准 CDP `Input.insertText` 向已聚焦的实际源码编辑器输入 524,289 字符，连续两次 REQUEST_SNAPSHOT 均须返回与 documentEpoch/requestId 匹配的 too-long ERROR，且零 POST。该场景只证明超限请求关联与拒绝，不证明纠错后恢复、投票数量边界或真实发送；不得将这三项或其他局部批次通过计为完整 Composer 矩阵或 `LIVE_PASS`。

发帖专项复用同一隔离构建，不另开 Metro：

```powershell
$topicCases = node --input-type=module -e "import {topicCreationCases} from './scripts/run-composer-device-proof.mjs'; process.stdout.write(topicCreationCases.map(x => x.id).join(','))"
npm run test:composer:device -- --serial emulator-5556 --build --output .codex-tmp/topic-proof-<独立运行名> --cases $topicCases
```

`topic-*` 包含三站普通成功/明确拒绝/未知，linux.do 审核与断连、妖火派币/投票/外站资源/本地文件、三站切换与强停重启恢复。主设备不得运行此入口。构建前完成业务与 fixture 修改；source hash 同时包含真实页面和共享测试 transport，构建中变动必须重建。文件场景仅创建合成小文件，所有 POST 在 Mock Fetcher 内终止；未匹配请求、原生标题不符、重复请求、错误清稿或另一站草稿变化均失败。结果保存每场景 token、SQLite 摘要、实际字段名/数量、原生截图与节点，不记录真实草稿或凭证。

重启场景复用同 token 的合成账号读取已有 SQLite，不重新播种丢失稿；发布场景使用新 token。构建通常需数分钟，首次原生依赖未缓存可能更久，以 Gradle 完成和哈希 gate 为准；此命令本身包含覆盖安装与设备操作，只在已授权隔离设备验证时执行。

本人主帖编辑复用同一 runner：`--cases topic-edit-nodeseek-success,topic-edit-linuxdo-success,topic-edit-yaohuo-success,topic-edit-nodeseek-unknown,topic-edit-yaohuo-restart`。原始正文和两个编辑目标、创建草稿均为合成数据；标题用中文输入，实际 IME 检查后再模拟保存或强停重启。三站成功用例必须重新进入同一主题，再修改并保存一次，分别核对两次写请求与原始正文不变。保存只能进入无网络回退的 `topicEditingTransport`，必须保留其他目标稿，未知保持当前编辑页；重启零写请求。

L 站 metadata/body 分步失败及重启恢复另由 source/controller/SQLite owner 验证。真实三站保存不在本命令授权中。

小屏、大字号只在上述隔离 AVD 验证，不能临时改变主登录设备供用户使用的显示设置。先记录 `adb -s <serial> shell wm size`、`wm density` 与 `settings get system font_scale`；可设 900×1600、字号 1.4，再以同源码 APK 重跑 `topic-nodeseek-panel-keyboard,topic-linuxdo-panel-keyboard`。这两项检查真实 IME、面板关闭、底栏几何及正文可编辑高度，需另看截图确认分类/标题没有残留半行裁切，手动复核标题聚焦、正文聚焦与收键盘的字段恢复。结束恢复原显示设置，并按覆盖安装规则恢复普通入口 APK；runner 不自动恢复安装包。

| 任务 | 命令与前置条件 |
| --- | --- |
| 日常开发 | `npm run android` 编译并安装 development build；已安装匹配构建时用 `npm start` 启动 Metro。 |
| 完整自动检查 | `npm run verify`；组合以 `package.json` 为准（含严格版 `typecheck`）。 |
| 定向逻辑 / UI | `npm test`、`npm run test:ui`；按[验证与测试规则](#验证与测试规则)选择文件。 |
| 文档整理 | `npm run test:docs`、`npm run check:docs`、`git diff --check`。 |
| 类型 / 架构 | `npm run typecheck`、`npm run check:architecture`、`npm run test:architecture`。 |
| 可视状态 | `npm run visual:gallery`；见下文开发入口。 |
| 主设备 / 未登录 Replay | `npm run test:device`、`npm run test:device:logged-out`；使用各自匹配设备。 |
| 正文选择 Native | `npm run test:native:forum-selection`；独立 AVD 具备条件后才运行 `npm run test:instrumented:forum-selection`。 |
| 覆盖安装与启动检查 | `npm run smoke:android`；先完成下文安装身份检查。 |
| 正式发布 | 仅在当次明确授权后，按[正式发布](#正式发布)执行。 |

Vitest 与 Jest 的默认随机顺序及 seed 重放规则见[随机顺序与可重放性](#随机顺序与可重放性)。局部开发先运行受影响测试，交付前按改动风险补齐门禁。

## 验证与测试规则

本节合并原测试标准的核心规则，规定测试归属（canonical owner）、高风险删并负向控制、随机顺序与固定 `seed` 重放、授权边界及按改动类型的验证强度。测试应以尽量少且可靠的用例阻止行为回退，不以覆盖率、mutation、LOC、测试数量或文档长度作为门禁。

### Canonical owner 与高风险删并负向控制

- **Canonical owner**：指在最低可靠层负责证明某项行为的主要测试；一个独立行为格由 `capability + 前置状态 + 用户动作 + 可观察结果 + production seam` 定义。同一行为格只保留一个最低可靠层的主要测试；仅当跨层连接可能独立出错时才额外保留连接测试，不因一个 Bug 涉及多个文件就在每层永久复制同一断言。
- **冲突裁决**：同一行为格出现不同预期时，按「用户最新要求 → 当前运行事实 → [产品地图](product-map.md)」裁决，不得让两套相反预期同时通过。
- **高风险测试删并临时负向控制**：删除或合并高风险测试前，先做一次临时负向控制——故意破坏对应的生产实现，确认替代或留存的主要测试失败；若测试仍通过，必须先补强断言，再完成删并。负向控制只用于证明测试能识别缺陷，确认后立即还原生产代码，不进入长期代码。
- **最低可靠证据层**：纯数据和确定性协议优先用 Vitest（默认 Node 环境，仅实际执行编辑器 DOM 或 WebView 注入脚本的文件声明 `@vitest-environment jsdom`）；必须经过 React 状态、布局投影或用户交互才能观察的行为用 Jest/RNTL；真实 Android 生命周期、登录态、WebView、原站动态数据或原生手势使用匹配构建的设备 Replay 或 Agent Live。单层通过不代替其他层，未执行或被环境阻断的分支直接写明未验证范围与原因；源码字符串、App 启动、快照或 mock 调用本身不能替代用户可观察结果。
- **测试设计原则**：
  - 标题描述当前行为，不写修复过程、实现函数名或「should work」。
  - 通过 public interface、可访问文案、role/label、稳定 `testID`、持久化结果或请求契约断言；除非内部 seam 本身是安全、协议或性能合同，不读取私有状态。
  - mock 只放在真实外部边界（网络、时间、随机数、文件系统、平台 API、昂贵第三方组件），不 mock 被测业务函数，也不复制生产算法计算期望值；普通用例数据 identity 默认逐测试唯一，不得为测试向生产代码暴露 reset API。
  - 异步更新须在测试生命周期内等待完成或显式取消；React 更新使用 `act`/`waitFor`，不屏蔽 warning；每例结束后恢复 fake timer、mock、module cache、DOM/React root 与全局变量。
  - 产品 Bug 修复遵循 Red → Green → Refactor：修前先在最低可靠层确认断言因该缺陷失败，再做最小根因修复并在全绿下收口。

### 随机顺序与可重放性

- `npm test` 默认使用 Vitest shuffled sequence，`npm run test:ui` 默认使用 Jest randomize 并输出 seed，`npm run verify` 继承两者。随机顺序是常规隔离门禁。
- **固定 `seed` 重放**：失败时先复制输出 seed 重放同一文件或套件：Vitest 使用 `--sequence.shuffle --sequence.seed=<seed>`，Jest 使用 `--randomize --seed=<seed> --showSeed`。固定 seed 转绿后还必须再运行一次默认随机 seed；只在固定顺序通过不能证明隔离完成。
- 顺序失败优先修复 owner 生命周期（重建/清空共享状态、等待异步结算、回收 root/DOM/timer/mock），禁止用固定排序、全局重试、扩大 timeout、吞 warning 或生产 reset API 隐藏污染。
- Jest 中保留 TanStack Query 默认通知，不给每个 Query 通知再套同步 `act`；用例手动释放网络或存储结果时在该动作的 `act` 中完成交付，结束后先卸载组件再清空共享 Query 缓存。

### 关键专项测试与原生升级边界

- **账号、安全与备份**：账号 fixture 经真实 observation → Account snapshot → view model 投影；发送安全的 Topic 与签到 owner 使用真实 NodeSeek action client 和代理等待链证明身份/epoch/认证 surface 变化后零 POST；恢复模式由真实 ReaderRuntime 与来源消费者组合验证零业务请求。备份 parse/export 归 `src/domain/reader/readerBackup.test.ts`，导入合并、拒绝不变与回滚归 `src/platform/storage/readerDataStore.test.ts`。
- **正文、媒体与主楼选择**：Topic 内容守恒由共享 compiler 的 Vitest 契约拥有，Topic Presentation Contract 的 canonical wiring owner 从 sanitizer → compiler 真实挂载 production renderer；双向续读、前插保留与普通校正的几何 oracle 须使用实际安装的 FlashList recycler controller 与 `RecyclerViewManager` 公开 API。Android 主楼连续选择分三层（compiler UTF-16 logical tape、RNTL visible opening → manifest → row marker 与 `selectable=false`、Native JVM 与独立 API 35 AVD instrumentation 验证 marker-only 身份、同 draw 高亮与 viewport/surface handle wrapper、ActionMode Copy/Select all/Share/`PROCESS_TEXT`/TextClassifier 排序与隐私），三层互不替代。
- **Composer、键盘、选图与诊断**：Composer UI owner 须经生产发送按钮、snapshot、校验、controller/gateway、响应确认与草稿结算，仅在 HTTP/adapter 边界注入结果（不直接调用 `completeSubmission()`）；原生键盘交接、Insets、返回预热与选图 IO 分别由 `tests/native/ComposerKeyboardHostTest.kt`、`tests/native/ComposerKeyboardTest.kt`、`tests/native/ComposerWebViewInsetsTest.kt`、`tests/native/ComposerWebViewPrewarmTest.kt`、`tests/native/DocumentPickerThreadingTest.kt` 承接，实际键盘动画与选图返程须用匹配 APK 录屏核对。诊断 owner 须读取序列化事件验证字段未脱敏错误、关联未丢且无 secret 泄露；`tests/tooling/diagnostic-symbols.test.ts` 与隔离 `scripts/run-diagnostic-device-proof.mjs` 分别覆盖 Retrace fixture 与真实 R8/Hermes 跨进程符号还原。
- **原生测试与补丁可安装性**：`tests/tooling/native-test-plan.test.ts` 与 `tests/tooling/native-unit-cases.test.ts` 验证变更路径到 Gradle 任务映射及新鲜非零 JUnit XML；`tests/tooling/patch-artifacts.test.ts` 对已安装依赖执行 `git apply --reverse --check --unsafe-paths`。
- **隔离设备 proof 与视觉回归**：`tests/tooling/review-proof-checkpoint.test.ts` 拥有十二文件 SQLite/WAL/SHM/AsyncStorage 检查点与还原契约；`tests/tooling/visual-device.test.ts` 与 `npm run test:visual:device` 拥有 14 帧视觉像素回归契约（缺基准、环境漂移、尺寸变化或像素差异均失败，不自动放宽阈值）；`dev/media-pressure-proof` 与 `scripts/run-media-pressure-device-proof.mjs` 验证本地合成音视频回收与全屏交接；`TopicShareCaptureTest`、`TopicShareCaptureInstrumentedTest` 与 `dev/topic-share-capture-proof/index.tsx` 验证 1440 px 长图 PNG 编码与接缝。
- **性能合同**：以语义输入、工作量和提交次数为 oracle，对比性能在同一 runtime、同 workload 预热后取多轮中位数，不设桌面墙钟门槛；纯算法优化须用固定输入对照原输出，随机差分保留 seed。
- **原生依赖升级最低验收**（Expo SDK 58 仅将 `async-storage@3.1.1` 排除在自动对齐之外以防降级至 `2.2.0`）：

| 原生依赖 | 产品 owner | 最低升级证据 |
| --- | --- | --- |
| `@react-native-async-storage/async-storage` | `DATA-01/02`、`ACCOUNT-01`、`NOTIFY-*` | Store 单测；保留数据覆盖安装后冷启，核对 ReaderData、设置、会话和通知水位。 |
| `@react-native-community/datetimepicker` | `SEARCH-03` | V2EX/Discourse 日期筛选 UI；匹配 APK 打开、取消和确认，核对筛选值与键盘/弹层几何。 |
| `@react-native-community/slider` | `MORE-03`、`TOPIC-02` | 字号与音频进度 UI；匹配 APK 连续拖动、无障碍值和返回恢复。 |
| `@shopify/flash-list` | `FEED-*`、`SEARCH-*`、`TOPIC-*`、`USER-*`、`LIBRARY-*`、`NOTIFY-*` | 各列表 canonical UI；匹配 APK 核对多列表回收、分页、滚动/返回和 rich cell 身份。 |
| `react-native-gesture-handler` | `FEED-02`、`NOTIFY-01`、`TOPIC-02`、`MORE-05`、`WRITE-01` | 首页完整手势回归和通知刷新取消；图片缩放/翻页、代码与表格横滑、内容源拖排和 composer 滚动；匹配 APK 核对手势仲裁。 |
| `react-native-pager-view` | `FEED-02` | `feed-navigation-motion` 与 `feed-screen`；匹配 APK 核对慢拖、快甩、回拖、取消、连续反向及跨页点击，取消零读取、最终选择只读取一次。 |
| `react-native-safe-area-context` | `NAV-01`、`TOPIC-02`、`WRITE-01` | 导航、预览、Modal/Sheet UI；匹配 APK 核对状态栏、底部手势区和键盘边界。 |
| `react-native-screens` | `NAV-*`、`TOPIC-03`、`USER-02` | Native stack UI；匹配 APK 核对返回、嵌套路由、freeze 和原 route 状态恢复。 |
| `react-native-svg` | `TOPIC-02`、`USER-01` | SVG fallback、公式与头像 UI；匹配 APK 核对真实 SVG/Math 渲染和返回稳定性。 |
| `react-native-webview` | `ACCOUNT-*`、`WRITE-01`、`TOPIC-02` | Bridge/session/UI 测试；匹配 APK 核对登录页、结构化编辑器和 fallback，IME 无法自动区分时转物理设备。 |
| `react-native-worklets` | `TOPIC-02`、`MORE-05` | 图片/代码/表格与拖排的 worklet→RN 边界测试；匹配 APK 核对快速反向、取消和重挂。 |

### 按改动类型验证与授权边界

- 测试、诊断和验收默认只读；真实发帖、回复、编辑、删除、点赞、投票、收藏切换、上传附件、清 Cookie、清 App 数据、卸载或重置模拟器均须当次逐项授权。
- MCP 与 Replay 不互相替代：MCP 用于探索定位，Replay 只保留经审查的稳定只读入口与断言，不写动态对象、当天首条或固定耗时；敏感页正常与失败路径均不导出页面内容。

| 改动类型 | 最低要求 |
| --- | --- |
| 纯文档/注释 | 内容、引用、一致性检查，`npm run test:docs`、`npm run check:docs`、`git diff --check`；不强制无关 typecheck。 |
| 仅测试/harness | 受影响测试先按复现 seed 再按默认随机 seed；高风险删并执行临时负向控制；涉及类型时运行 `npm run typecheck`。 |
| 确定性 runtime 逻辑 | 最小 Red/Green owner、相关 Vitest、`npm run typecheck`；共享 seam 展开相关 sibling。 |
| React Native 渲染/交互 | 相关 Vitest/RNTL、`npm run typecheck`；用户流程或真实布局风险再做匹配 APK 的只读设备验收。 |
| 首页手势 / Pager / 刷新 / 原生补丁 | 相关单元/UI/Native 测试，加匹配 APK 的[首页手势完整回归](#首页手势完整回归)与 `LIVE-FEED-01`。 |
| Android 主楼正文连续选择 | compiler Vitest、`topic-rich-text-selection` 与 `topic-components` RNTL、`npm run test:native:forum-selection`、API 35 专机 `npm run test:instrumented:forum-selection`，及匹配 APK 的只读 Live 核对。 |
| WebView、登录态、真实来源或原生生命周期 | 静态/单元/UI owner 加 targeted build；按本手册做身份匹配的覆盖安装、Replay 或 Live，未验证/未授权分支明确单列。 |
| 版本、签名或原生配置的普通开发改动 | 相关 tooling test、fresh prebuild/compile 或 targeted build；不运行要求 clean tree 的正式 release。 |
| 用户明确要求正式发布 | 按[正式发布](#正式发布)运行 `npm run release:android`；当次明确授权特殊发布时先完成受影响入口回归再按显式选项发布。 |

Composer 原生键盘、返回预热与系统选图 IO 补丁的定向回归使用实际依赖类与 Robolectric Android 35：`android/gradlew.bat -p android :app:testReleaseUnitTest --tests com.wz.reader.ComposerKeyboardTest --tests com.wz.reader.ComposerWebViewInsetsTest --tests com.wz.reader.ComposerWebViewPrewarmTest --tests com.wz.reader.DocumentPickerThreadingTest -I ../tests/native/composer-keyboard.gradle -PreactNativeArchitectures=x86_64 --no-daemon`。该 init script 仅为测试增加 source set 与 JVM Android 环境，不改变产品 APK；没有安装或清理设备状态。`package.json` 的 `expo.autolinking.android.buildFromSource` 包含 `expo-document-picker`，确保持久化 IO patch 进入源码构建而不被预编译 AAR 绕过；此接线由 `tests/tooling/release-packaging.test.ts` 固定。之后仍须用匹配 APK 验证系统选图器返回和键盘连续开合，并记录 `adb shell dumpsys webviewupdate` 的实际 provider/version。WebView 124 的通过不能代替 139+ 的 IME visual viewport 行为；录屏要分别检查原生标题、HTML 工具栏、正文、底部发送栏。缓存图片的正式 `GET_CONTENT` 入口须分别走 Photos 与 Browse 文件路线，覆盖超过 10 秒的停留后取消/成功返回；比较动画设置时保持停留时长一致，短停留通过不能替代后台绘制资源回收后的验收。返回预热的最终无探针 APK 按 Photos/Browse × 有/无实际停靠键盘 × 取消/成功分别留证，记录去程和返程原帧；visual callback 成功与 2 秒失败释放要区分，临时探针通过不能替代最终构建验收。

预热开关标记编辑器身份，不随工具栏 `visible` 关闭；原生根据 `isShown` 和非空全局可见范围决定何时预热。八路径之外须核对附件面板上方仍露出的编辑正文及私信入口，不能把面板存在当作正文不可见。每条录像记录匹配 source hash、实际选择器路线、选择器停留时长、操作前后键盘状态和取消/成功终态；正式视觉验收期间不并行构建或测试，保留原帧 PTS，区分原生标题与 WebView 正文出现的时点。

直接调用 Gradle 构建开发/测试 APK 前先执行 `npm run build:composer`。生成的 `src/ui/composer/generated/editorDocument.js` 为懒加载 CommonJS 模块，保持在 ignored 生成目录中；其 JS 文件后缀使 Gradle `BundleHermesCTask` 能追踪编辑器载荷变化。修改编辑器后必须核对 APK 内实际载荷，不能把单测通过或 Gradle `UP-TO-DATE` 当成包内代码已更新。

### 依赖补丁可安装性

普通 `npm run verify` 会在已执行 postinstall 的依赖树上，对全部 `patches/*.patch` 做真实 reverse-apply dry check。修改补丁时还要从未打补丁的干净依赖证明 forward apply，再执行真实 postinstall：

```powershell
npm ci --ignore-scripts
Get-ChildItem -LiteralPath patches -Filter '*.patch' | ForEach-Object { git apply --check --unsafe-paths -- $_.FullName }
npm run postinstall
npx vitest run tests/tooling/patch-artifacts.test.ts
```

任一 patch forward/reverse check 或 postinstall 失败都必须停止；不得用 patch 文本搜索、snapshot 或手写 context 代替可安装性证据。

### 可视状态语料库

使用当前 debug/dev-client 构建启动独立视觉入口：

```powershell
npm run visual:gallery -- --port 8081
```

启动后用输出的 Development client URL 打开 Visual Gallery。该命令不安装 APK；需要覆盖安装时先按下文校验包名、签名、版本和 `firstInstallTime`。Gallery 只挂生产组件与确定性 mock，JS 网络默认阻断；它可用于搜索能力、切换场景、浅/深主题、字号和密度，但不授权真实写操作，也不能代替真实来源、系统 UI、原生手势或生命周期的 Replay/Live 证据。

交付前运行 `npm run test:architecture` 和视觉 catalog 测试，确认全部 App capability 已分类、场景可双主题挂载，并且生产入口不含视觉工具。截图和人工走查报告只写入任务专用的 ignored evidence 目录，不提交账号、凭据、日志或真实内容。

加电评论展开使用 `dev/visual-gallery/boost-expansion.ad`，只在隔离 API 35、1080×2400、420 dpi 的匹配 Gallery APK 上运行。以 `agent-device test` 的 `--serial`、实际设备显示名 `--device`、唯一 `--session`、`--retries 0`、`--record-video` 和 ignored `--artifacts-dir` 绑定本次设备与产物；设备显示名中的空格不能替换成下划线。脚本参数 `SCENE=topic.replies.boosts-inline` 配 `LAST=这条加电用来检查评论展开位置10`，`SCENE=topic.replies.boosts-wrap` 配 `LAST=评论加电布局验证10`；`BEFORE`、`AFTER` 为本次证据目录中的绝对 PNG 路径。每例固定 10 条合成加电，使用完整生产详情页、普通评论和 FlashList；先核对实际四排及箭头同排／换行，再逐帧核对展开、下方评论连续位移和终点稳定。两例脚本通过与画面复核共同形成此范围的 `DEVICE_REPLAY_PASS`，不能代替真实来源数据或实机。结束后同签名覆盖恢复隔离设备原 APK，并复核 SHA、uid、firstInstallTime 及原状态；不要在主登录设备安装 Gallery。

详情列表首尾反向拖动在本机 API 35 专机验证。用显式 agent-device session 打开 Gallery，搜索 `topic.replies.populated`，选择字号并进入「全屏预览」，再运行：

```powershell
$env:ANDROID_SERIAL = '<isolated-device-serial>'
$env:ANDROID_HOME = '<Android SDK directory>'
node scripts/check-topic-scroll-boundaries.mjs '<gallery-session>' '<ignored-evidence-directory>'
```

100% 和 140% 字号分别执行。脚本拒绝其他 AVD 和真实帖子；复用 `TouchTrace.java` 注入顶部/底部 × 回复文字/空白 × UP/CANCEL 共 8 组触边反向动作，直接比较生产列表内回复的实际位移。MotionEvent 的 `downTime` 保留计划 DOWN 时间，`eventTime` 保留各点计划采样时间；注入延迟不得改写采样时间。每条记录为 `actualDispatch,action,sampleTime`，分别记录实际注入调用时刻、动作与采样时间，两个时间均相对同一开始时刻；采样时间必须逐项等于计划值，注入调用时刻对计划值的偏差超过 50 ms 则中止，不能把失真的输入算作通过。该检查不衡量 App 消费或画面呈现延迟。结果只保存几何与事件时间，临时设备 jar 在结束时移除；模拟器和 App 保持打开。运行期间独占设备输入，不与其他手势、snapshot 或 instrumentation 并发。该检查只提供原生边界行为的补充证据，不计为 `DEVICE_REPLAY_PASS` 或 `LIVE_PASS`，惯性、横向代码/表格及物理设备手感仍须单独检查。

主 AVD `WZ_Pixel_API_35` 的通用滚动边界从已打开主导航、无遮挡的 App 执行：

```powershell
$env:ANDROID_SERIAL = '<main-device-serial>'
$env:ANDROID_HOME = '<Android SDK directory>'
node scripts/check-reader-scroll-boundaries.mjs '<main-session>' '<ignored-evidence-directory>'
```

脚本临时展开「更多 → 外观」并恢复原展开状态，随后检查真实 V2EX 分类栏。先证明两处内容实际可滚动，再注入向外 151 px、同次触摸反向 81 px，分别以 UP/CANCEL 结束并比较锚点位移；不修改外观值、不点帖子、不执行远端写入。需要分类溢出且无验证页遮挡，否则前置条件失败不计为产品 verdict。证据目录、时序和设备输入隔离沿用上方要求；此检查补充通用原生容器的几何证据，下拉刷新、惯性、首页完整手势矩阵和真实帖子仍分别验收。

## Android 覆盖安装、Replay 与 Smoke

关联 Native 变更可在 fresh prebuild 后运行 `node scripts/run-related-native-tests.mjs`。本地读取相对 HEAD 的修改与未跟踪文件，CI 使用 `--base <revision>`。任务表覆盖 forum-platform、selection、App、ReactAndroid、react-native-screens、Expo FileSystem、Expo Blur 和 Expo Image。App 通过 `tests/native/composer-keyboard.gradle` 加入 Composer 与系统选图 IO 测试。runner 按本次选中的测试方法核对 JUnit XML 并输出各任务耗时。selection 变更须执行相应测试任务，设备 instrumentation 按下文独立 AVD 规则执行。CI 在 Node `24.15.0` 执行全量原生与 JS 检查，在 `22.22.2` 与 `26` 执行兼容边界检查。

用 `python -B scripts/run-python-tests.py tests/tooling` 运行 Python 工具测试。该命令递归查找 `test_*.py`，每个文件至少要运行一个用例。CI 的独立 Python 作业安装 NumPy 和无界面版 OpenCV，包含像素跟踪用例。

主登录态 AVD 保存 App 数据、WebView Cookie、SecureStore 与 Quick Boot 状态。设备安全边界以仓库根目录 `AGENTS.md` 为准；下面只列操作入口。

### Reanimated 原生事件专项

`node dev/reanimated-events-proof/build.mjs` 复用现有 `buildDeviceProof` 构建 Release/Hermes 专用入口，APK 与哈希清单输出到 ignored `.codex-tmp`；不挂业务 runtime、不读写账号资料，也不发网络请求。按本节身份、签名和保留数据规则覆盖安装，先记录原普通入口 APK 以便验收后恢复。

查看 `native-events-receipt`：启动后 `frames=10`；在 `native-scroll-fixture` 内实际上下滑动，`scroll` 必须持续增加。点击 `toggle-global` 注册无 tag SVG 监听，等待新图形挂载，`global` 必须增加；注销后点击 `remount-svg`，计数必须保持，再注册时须恢复增加。正常滚动动画与 RAF 不能被无监听事件过滤影响。保存节点、截图、安装身份和 exact APK SHA；结束后恢复普通入口并复核首次安装时间与资料。此行为专项不替代普通入口的 FrameTimeline/gfxinfo 冷挂载性能取证，也不把私有诊断计数带入正式补丁。

### 诊断导出与崩溃还原

当前关键链路按 operation 判读：`read-user-agent` 只记录实际默认身份读取及耗时，`identity_unavailable` 表示 provider 未能提供身份；缓存与并发复用不重复记录。可见验证面板的排队事件在 `state=queued` 后必须有打开、取消、替换或失效终态。L 站互动通过闭集 `requestType` 区分反应、普通赞、创建加电和删除加电；`state=unconfirmed` 与 `didDispatch=true` 表示请求可能已发送而结果尚未确认，不能据此重发。写后核对的 `interaction-reconcile` 和通知详情的 `notification-detail-retry → notification-detail-resume → notification-detail` 在各自 intent 中使用 `parentTraceId` 接续，后续事件按 `traceId` 归组。`export-cleanup` 单独说明页面就绪后 idle 维护的结果。日志只保留分类、布尔值、计数和匿名引用，不含 UA 原文、反应 ID、加电正文、私信内容或原始对象 ID。

用户设备上的事后排障先使用「更多 → 问题诊断」导出，不靠重现故障或结束进程取代已有证据。新 Android journal 在私有非备份目录保存 JS/Native 各四份 2 MiB、最长七天和独立最多 256 KiB 最近崩溃文件；旧两份 1 MiB cache 仍参与导出。高流量会提前轮转，操作系统强杀前的异步队列可能未写盘，不能承诺七天完整记录。

诊断分享文件在私有 `diagnostic-exports` 至少保留 24 小时。正常前台页面就绪后的 idle callback 只清理本功能过期文件；bootstrap、headless 和启动恢复错误页不自动遍历该目录。创建新导出前仍先清理过期文件并检查 32 份/128 MiB 双限额，满额明确失败；不截断报告、不淘汰未过期文件，分享调用后不得因 chooser 返回或拒绝删除本次文件。

先读导出的 `diagnostic-metadata` 与 `diagnostic-coverage`：核对 buildId、versionCode、事件时间范围、journal/writer 状态和丢弃/损坏/读写失败计数；`sources` 分别声明 JS、Native、crash、两份旧 cache 和旧 Native ring 的状态、事件数、损坏行及首尾时间，没有事件时不凭空补时间。Native 的 JS/Native 分段健康计数跨进程保存，`expiredSegmentCount` 区分保留期淘汰，`crashReadFailureCount` 区分最近崩溃文件读取失败。再按事件自身 buildId/processSessionId 分组；普通请求用 `appSessionId + traceId + requestId` 串联 JS transport、Native DNS/connect/response 和 fallback，恢复事件用 `parentTraceId/requestId` 追溯证据与阈值，不能只看最后一次 `rotate-read-runtime`。`previous-exit` 只说明 Android 为对应前一进程提供的退出原因；无记录不证明没有崩溃，ANR/native-crash 原因不等于已有完整堆栈。

JS 同时只有一个 Native batch 在写，其余事件合并等待，在写与待写合计最多 128 KiB；单次写超时只记录健康错误，底层调用实际结算前不提交下一批，不能用超时释放并发占位。导出等待写队列最多五秒，超时仍尝试收集可用证据。致命异常摘要包含尚未批量落盘的最后 JS 阶段，Native 致命处理还会最多等待 250 ms 刷出已排队事件，然后继续原异常处理；这个有界等待不能覆盖操作系统直接结束进程或磁盘不可写。

异常入口按真实 RN 管线判断，不能只看是否存在 `RN$registerExceptionListener`：当 `RN$useAlwaysAvailableJSErrorHandling` 不为 true 时，已就绪的 JS/renderer 异常仍走 legacy 入口。当前保留 Native listener，同时包装 `ExceptionsManager.handleException`（不可用才用 ErrorUtils），完整委托并去重。系统 `ApplicationExitInfo` 的 EXCESSIVE_RESOURCE_USAGE 记录为 `resource-limit`，保留 `exitReasonCode`；即使同一进程已有 JS 致命异常，也不把该退出原因猜成 crash。

鸿蒙详情触摸专项探针已在真机复测通过后撤除；不再采集逐次触摸、视图路径或每秒心跳。常规脱敏请求、Cookie 存在性、验证恢复与错误日志沿用现有有界 journal。历史专项日志按其原 buildId 使用已归档符号，不用新包覆盖旧符号。

发布脚本把 exact combined source map、R8 mapping 和 APK SHA 归档到 ignored `diagnostic-symbols/<buildId>/`。保留对应目录，不用重建产物覆盖。JS、renderer、Promise 与 Java/Kotlin 未捕获异常统一使用以下脱敏堆栈还原命令：

```powershell
node scripts/symbolicate-diagnostic.mjs --log <导出的日志文件> --symbols diagnostic-symbols/<buildId>
```

工具自动处理 `js-error`、`unhandled-rejection` 与 `native-crash`。混合进程/版本日志无需预先切分，只还原符号目录 buildId 对应的事件，其余（含缺少合法 buildId）跳过，并在 stderr 输出 `symbolicated/skipped/skippedBuilds` JSON 计数；需要其他版本时更换对应符号目录再次执行。JS 校验 source map SHA，按 `stackFormat` 区分 RN 已解析坐标、Hermes bytecode offset 和普通 source column；Native 校验 mapping SHA 后使用 SDK 官方 Retrace 还原类名、源码行和内联帧。Retrace 自动从 `ANDROID_HOME`、`ANDROID_SDK_ROOT` 或 PATH 中的 SDK cmdline-tools 查找，要求 Java 17+；也可显式添加 `--retrace-jar <R8 jar>`。没有匹配符号或 Retrace 不可用时保留原始脱敏坐标并记 `NOT_VERIFIED`，不得把跳过数量当作还原成功。

验证存储/异常链时先运行 `diagnostics`、`diagnosticRuntime`、`diagnosticFileStore` 与 `diagnostic-symbols` 对应单测；fresh prebuild 后编译模块内的 `DiagnosticLogStoreTest` 和 `NetworkProxyRuntimeTest` 使用实际文件/OkHttp 验证存储与出网标记。真实故障 proof 仅在匹配的 API 35 专机执行，前置匹配 fresh prebuild 产物与构建身份文件，且 App 进程已退出：

```powershell
node scripts/run-diagnostic-device-proof.mjs
```

runner 拒绝参数，不接受手工 serial 或其他 AVD。它临时使用开发签名的 Release Hermes entry，保留发布配置的 R8/minify 与 resource shrink；Gradle overlay 为本次 proof 分配独立随机 buildId，与恢复后的正常入口 APK 身份隔离，并按该 ID 归档本次 APK 的实际 combined source map、R8 mapping 和校验值。依次验证 JS/renderer/Promise/Native 故障、重启后的原进程与 build 归属、脱敏、退出原因、JS source map 与 Java SDK Retrace 还原；最后重新构建正常入口并仅覆盖恢复该隔离 AVD。它不创建或重置 AVD，身份异常立即冻结设备变更。stdout 只报告进度与结果路径；`.codex-tmp/diagnostic-device-proof-report-<UUID>.json` 保存 APK/符号校验值、场景、符号化结果和恢复状态，只有四场景及恢复覆盖安装全部完成才为 `PASS`。失败保留已取得的部分证据；未运行不能沿用 tooling 单测或先前未混淆 proof 的通过状态，缺少隔离 AVD 记 `BLOCKED_BY_ENV`。不得在保留登录态设备注入异常，正式签名 APK、真实 ANR/OOM 与系统分享 UI 仍分别验收。

proof 的 JS/renderer 分支要求异常记录、旧进程归属和系统退出记录均存在，但保留任一有效系统退出原因作为实际证据，不要求它一定叫 crash；Java 未捕获异常仍要求 `crash`。普通 Error 的 Hermes Promise tracker 有两秒原生宽限，proof 等待三秒取得 rejection 记录后才主动结束进程，因此该分支要求 `user-stopped`，不能把主动结束当作 Promise 导致崩溃。

四场景还必须核对故障前未 finish 的 startup intent/apply 在重启后仍存在，JS 事件属于原 appSessionId，且同一异常从 JS journal、Native journal 与 crash 合并去重后恰好一份；不能只验证最后的异常行。Java 结果必须由该 proof APK 的真实 mapping 经 SDK Retrace 还原，未混淆 Java 栈加独立 Retrace fixture 不代替这条设备证据。

原生卡顿归因可在 Perfetto 的 `linux.ftrace` 配置中启用 `atrace_apps: "com.wz.reader"`，结合 `sched`、`gfx`、`view`、`input` 与 FrameTimeline 检查固定区段：`WZ.WebView.CookieRead.pageFinished`、`WZ.WebView.CookieFlush.pageFinished`、`WZ.WebView.CookieFlush.destroy`、`WZ.Svg.Poster.Capture`、`WZ.Svg.Poster.Draw`、`WZ.Diagnostics.Install` 和 `WZ.Diagnostics.Fsync`。CookieRead 观察原同步读取，CookieFlush 区分页面完成和销毁时的同步持久化；SVG 区段只包冷海报取帧及其绘制，压缩仍在 worker；诊断安装每进程一次，fsync 的线程以实际 trace 为准。区段以 `try/finally` 配对，只使用固定标签，不记录 Cookie、URL、正文或草稿，也不新增轮询或逐帧文件日志。区段耗时包含调度和等待，不能直接当 CPU 时间；没有捕获到区段不证明该路径耗时为零。追踪轮次单列归因证据，正式流畅度仍按性能章节用普通 Release 独立测量。

### 图片运行时 Native 验证

图片下载用例随 `--platform-exports` 运行。它向生产下载模块提供有效 PNG 和 HTML 错误页，分别使用缺失、通用及 `image/png` 三种 MIME，核对保存内容和失败后的临时目录。

排查图片失败时导出「更多 → 问题诊断」的现有日志。按 `appSessionId + traceId` 关联 JS `image-load` 与 Native request，以 `mediaRef` 找同图的后续重试；多个原生请求再以 `callId` 区分。`imageConsumer=svg-probe` 表示显示失败后的兼容探测，其 200 不能证明 Fresco/Glide 成功。JS `finish/success` 表示显示，`imageFailure` 为闭集错误分类，`unknown` 表示现有原生回调没有足够信息；Native `response-headers`、`response-body-end`、`image-call-failed` 和 `image-lease-released` 分别表示响应头、读取、失败与资源释放。缓存命中可能只有 JS 显示终态，没有网络 Call；不凭缺少 Call 单独断言缓存命中。Native 事件已进入跨进程 journal，512 条 ring 仅为旧桥接兼容窗口；先按上节 coverage 判断可用时间范围。

fresh prebuild 后，用 `android/gradlew.bat -p android :forum-platform:testDebugUnitTest --tests '*NetworkProxyRuntimeTest' --no-daemon` 执行模块内网络 canonical owner；RN 注入 wiring 使用 `:react-native:packages:react-native:ReactAndroid:testDebugUnitTest --tests '*ReactOkHttpNetworkFetcherTest'`。两份 XML 报告都必须包含非零用例。

HTTP/2 故障子集可用 `--tests '*NetworkProxyRuntimeTest.*Http2*'`。共享 `modules/forum-platform/android/src/testShared/java/com/wz/reader/network/Http2ImageFaultFixture.kt` 模块内单测使用通过 OkHttp BOM 对齐的 MockWebServer/TLS、loopback TCP relay 和可关闭的阻塞写 socket；不修改公网、系统网络或用户代理。报告中的 `HTTP2_RECOVERY/RESET/PROGRESS/OFFLINE` 记录实际建连数、请求数、耗时与终态；并发建连可能产生被 OkHttp 丢弃的候选，必须同时断言最终取得的连接身份和旧 runtime 释放。慢响应保留正常 PONG，连续响应体实际传输超过 30 秒。设备 `HTTP2_IMAGES` 必须由已初始化的 Fresco/Glide 实际解码并显示，HTTP 200 不能代替它。原生诊断新增 `request-headers-start/end`、`request-failed`、`connection-write-stalled`，只含脱敏连接标识和阶段。

设备链路先启动本机 API 35 专机，执行 `node scripts/run-network-image-instrumented-tests.mjs`。runner 精确匹配该 AVD，以开发签名 Release 同时运行 `ManagedCookieResponsesInstrumentedTest` 的合成 HTTP 轮换、平台 Cookie 属性/定向过期验证，以及真实 RN/Fresco 初始化验证图片、Glide 两种 model、缓存、回收、取消、连续轮换及 SVG。仅该测试构建允许 `127.0.0.1/localhost` HTTP，其他地址仍禁止明文流量；测试后的 finally 移除临时 manifest/resources 并重新构建默认 Release，测试 APK 不用于保留数据设备验收。runner 不创建、清理或重置 AVD；保留数据设备仍按安装身份核对与只读 Live 流程单独验收。

运行器按本批选择的源码方法核对 AndroidJUnitRunner 的开始和成功状态、总结计数和最终进程结果。默认批先执行普通 Cookie 方法，再在独立进程中按写入与读回阶段运行持久化用例。WebView 的 `complete`、`error` 和 `cancel` 三种情况分别验证进程退出前与重启后的结果。

图片与 SVG proof 使用 `dev/image-runtime-proof/index.tsx`，保留生产 RN/Native 初始化但不启动 Feed 或账号请求；入口通过生产 `applyNetworkProxy(null)` 完成默认网络配置后才显示 ready testID，失败保持未就绪及错误文本。图片 owner 必须先看到该 Native testID，并确认真实 Fresco 已初始化，避免把无关请求持有的共享 generation 当作图片资源泄漏。旧 runtime 的退役时限保持原断言。大图压力 owner 在独立 instrumentation 进程中验证 20 轮、每轮 8 个实际解码目标，避免前序 owner 注册的诊断 decoder 与 Glide LoadPath 缓存相互影响。

`--svg-only` 只运行真实静态海报队列和动态 SVG，不重复 Cookie 重启分段及大图压力 owner；默认命令仍运行全部网络、Cookie、SVG 和大图压力 owner。使用 `--help` 查看互斥选项，帮助命令不连接设备。每次 proof 独立分配 buildId，不能与正常构建共用身份。

`node scripts/run-network-image-instrumented-tests.mjs --hardware-pressure` 在同一隔离 AVD 的独立 instrumentation 进程中验证 JPEG/PNG/WebP：20 轮六个可见目标，另含损坏响应、取消和恢复。该测试请求显式设置 `Downsampler.ALLOW_HARDWARE_CONFIG=true`，逐个断言实际 `Bitmap.Config.HARDWARE`、尺寸、PixelCopy 屏幕象限和 clear 后回收；它不修改产品默认配置，也不能证明默认产品路径或物理设备 codec 已通过。进程 PSS、graphics、native heap 和 FD 为离散观测，没有采到连续峰值时不得声明峰值或无泄漏。

NodeSeek 隐藏脚本另有真实 WebView 专项。先执行 `node scripts/prepare-browser-script-test-assets.mjs --output .codex-tmp/browser-script-<独立运行名>`，求值当前生产 export 及插值，生成专用脚本资产与输入 SHA 清单；输出必须是全新的 ignored 目录，不能复制旧脚本文本。构建测试 APK 时复用 `tests/native/forum-platform.gradle`，以 `-PwzBrowserScriptTestAssets=<本次生成的 assets 绝对路径>` 加入仅 androidTest 的资产，并使用独立 buildId 的 Release instrumentation overlay。非混淆的开发签名专项目标与普通正式包分开绑定，不把专项包当作正式 R8 验收。

本专项只在无真实登录数据的专用隔离 AVD 执行，先按覆盖安装门禁核对目标 APK、签名、UID 和首次安装时间；不得使用主设备。定向运行 `com.wz.reader.NodeSeekBrowserScriptInstrumentedTest#currentScriptKeepsStrongChallengesSeparateFromGuestAndJson`，传入 `nodeSeekBrowserScriptMode=strong-challenge-v1` 和本次 manifest 的 `nodeSeekBrowserScriptSha256`。缺少模式会明确跳过，错误模式或 SHA 必须失败；只有实际 `OK (1 test)` 且 `NODESEEK_BROWSER_SCRIPT` 包含六个结算场景，才记该专项通过。六份页面通过 CSP、禁用网络加载及资源拦截隔离，覆盖三个强挑战反例、合法访客、普通 JSD 标记及 JSON，并重复注入核对单次消息。该结果只证明 Chromium 执行生产脚本到 RNC 原生消息；账号 hook、source parser、完整登录保持和真实 CF/JSD 网络行为分别验收。测试后覆盖恢复本次普通包，核对身份，并在关闭隔离设备前完成包管理器结算、刷盘与稳定等待。

### 备份、诊断分享与图片保存验证

长图分享的原生验证使用 `node scripts/run-network-image-instrumented-tests.mjs --topic-share`，同样只接受所支持的 API 35 专机。四项指定方法必须各自成功结算：以 360/720/1080/1440/1920 px 源宽生成统一 1440 px 宽、约 40,000 px 高的完整 PNG，按区域解码检查首尾、条带接缝和非整数输出高度，并比较实际文字重绘与低分辨率位图放大后的灰色过渡边缘，确认输出保留抗锯齿且减少模糊边缘；实际位图分配不超过 1440×256，原预览尺寸与滚动位置不变；取消、磁盘写入失败和布局变化必须删除本次临时文件。隔离入口 `dev/topic-share-capture-proof/index.tsx` 通过生产 JS helper、Fabric ScrollView 和 ExpoImage 生成 PNG，核对头部、实际图片、尾部像素及 release 后文件删除；另从真实分享页导出，验证 1440 px 原图的条纹细节仍在 PNG 中，打开系统分享后取消，不启动 Feed 或账号请求。JVM 编码与失败清理由 `:forum-platform:testDebugUnitTest --tests '*TopicShareCaptureTest'` 验证。原生像素证据不替代真实帖子、相册及接收 App 的完整流程验收；旧安装包缺少新模块时，长图页提示更新，必须重新编译 APK 后验证。

同一隔离 AVD 上执行 `node scripts/run-network-image-instrumented-tests.mjs --platform-exports`，运行大文件流式下载和系统文件联合 owner；只重放系统保存、延迟接收和相册流程使用 `--platform-export-ui`。系统文件联合 owner 包含主动销毁备份模块，必须在独立 instrumentation 进程运行，避免已销毁的 Expo 模块污染其他 owner；两个选项都由 runner 自动分批并在批次前仅停止隔离 App。runner 恢复本次临时图片权限，owner 只删除本次创建的 provider、相册、诊断和缓存文件。

`node scripts/run-network-image-instrumented-tests.mjs --platform-file-faults` 只运行四项文件故障 owner：备份部分写入后的 EIO/ENOSPC、图片 ENOSPC 与已存在临时文件清理、可靠 descriptor 已报告的关闭错误，以及真实备份桥失败后释放操作锁。runner 必须收到指定四个 class/method 各自的 `INSTRUMENTATION_STATUS_CODE: 0`，并核对四项成功摘要；只启动、跳过、缺项、错误 owner、重复项代替另一项或仅摘要均失败。沿用 API 35 专机身份检查、开发签名 Release proof 入口和安装身份检查；仅允许 `127.0.0.1` 明文，不授予 `READ_MEDIA_IMAGES`。故障 provider 只打包进测试 APK，校验调用方 UID 与签名；这些用例验证受控 provider 的真实 Android errno/错误协议传播，不代表实际 Android 分区耗尽。关闭检查只处理本地关闭前已经到达的远端错误，不等待或证明云端同步完成；失败不删除外部 provider 文档。

使用隔离测试安装验证系统文件和相册操作，不能把 provider 或原生单测当成真实交付证据。备份由系统保存文件对话框选择目标，固定 JSON MIME；逐项验证取消、Unicode/重名、接近 5 MiB 备份及读回重导入。provider 的打开、写入、flush/close 失败必须报失败；Activity 重建和重复发起不能交错两份 JSON，失败不删除外部文档。保存成功仅表示 provider 已接受并关闭。

诊断分享由延迟接收方在 chooser 返回后读取并核对完整字节；分享调用后拒绝仍保留文件。启动与下次导出只清理超过 24 小时的本功能文件，验证 32 份/128 MiB 满额拒绝，以及调用前失败清理。诊断存储的七天轮转和导出副本的 24 小时保留属于不同边界。

图片在受控 HTTP 来源使用 1、25、100 MiB 样本，记录完整 hash、实际字节和 JS/Native 内存曲线；验证同一托管网络的 Cookie/Referrer/代理/重定向、取消、身份变化、截断响应和磁盘失败。目标是消除 JS 全量二进制/Base64 副本，不能以普通 HTTP 成功或小图保存替代大图内存证据。相册写入完成后再核对本次临时文件清理。原生单元 owner 位于 `modules/forum-platform/android/src/test/java/com/wz/reader/storage/BackupExportTest.kt` 和 `modules/forum-platform/android/src/test/java/com/wz/reader/media/ImageDownloadTest.kt`，由 `:forum-platform:testDebugUnitTest` 执行。

### L 站续签与登录态诊断

`cookieResult=login_superseded` 说明请求的登录值已被平台中的当前值替代，该次 `_t` 更新未提交。普通 Cookie 仍按各自的平台结果结算。原站删除当前登录 Cookie 后，按后续账号复核中的 `accountEvidence` 核对用户结果。业务 `401` 和会话接口确认退出分别取证。

沿用上面的隔离 runner；它分两个 instrumentation 进程执行持久型 Cookie 续签并 flush、停止进程、重启后真实 HTTP 认证，断言 PID 改变，并检查原 Native journal 的原因字段仍在且敏感字段已过滤。同一 runner 还分别驱动安装依赖的真实 WebView 正常完成、网络错误和加载提前取消，在独立进程重启后回读平台 Cookie；React 消息传输使用替身，平台 Cookie 与 HTTP 不替换。销毁入口的 flush 由既有 RN WebView patch 提供，不能把该原生探针算作 L 站成功登录或整个 React Host 的端到端验收。会话型 Cookie 只按 Android 实际语义观察，不能把内存接受当作重启持久化证据。多个 Domain/Path 的同名 Cookie、Secure/HttpOnly 与定向删除由同一个平台 owner 验证。

导出先看 `diagnostic-account-summary`：`localSnapshot` 是本地身份，`lastCheckResult/lastCheckAt/checkedInCurrentProcess` 才说明日志中的最近核对。按请求 trace/request/call 与账号隔离 epoch 关联 `cookie-request`（实际发送的登录 Cookie 是否存在）、`cookie-response`（类别、设置/删除/未知、平台逐项接受）、`cookie-persist`（persisted/flush_failed）和 `cookie-barrier`（闭集原因与开启/释放）。`settled/accepted` 不等于已落盘，`flush_failed` 不等于已清除。source_denied、redirect_denied、barrier_blocked、epoch_changed、callback_timeout、pending_write 和平台 rejected 各自处理；旧日志 canceled 表示旧版本丢弃已收到的响应，新版本消费者取消不再丢弃合格 Cookie 更新，旧日志 stale/baseline_changed 只作旧语义读取。`site-config` 单独标识 `/site.json`；`loginCookieCount/storedLoginCookieCount/isLoginCookieCurrent` 仅比较实际发送 Header 与当时准确 URL 的存储，缺字段表示未知；并发写入可能造成比较不一致，不能单凭 false 定性旧凭据。WebView 内部响应不可见；只记录可信页面交接和前后凭据存在、最终协议结果，不推测内部 Set-Cookie。

现场只在按安装身份步骤覆盖安装正常开发包后，用现有登录态进行只读浏览，等至少两次自然登录 Cookie 更新并看到落盘确认，再按保留数据方式结束/重启 App，核对 `/session/current.json` 与账号结果。不得清 Cookie、自动登录或重放写操作来制造条件。无真实登录或观察窗口内没有自然续签记为未验证，缺隔离设备记为环境受阻。若服务端明确删除，继续追溯此前是否有客户端漏续签，待处理状态见[待处理项](code-cleanup-map.md)。

### 网络设置与四站连通性验收

在 Android 10 及以上打开「我的 → 网络设置 → 测试当前网络」。核对 NodeSeek、LINUX DO、V2EX 和妖火各自的结果与耗时。收到验证页时记录 HTTP 状态和「需网站验证」，超时时检查同一时段的网络日志。验证页能否显示、原请求能否恢复和账号是否登录分别核对。

从「打开网站验证页」返回 linux.do 后，核对检测是否等待当前主站网页完成初始化。若主站确认游客，账号中心应同步显示未登录。若核对超时，账号中心应保留已有身份并允许重试。

按现场可用条件验证系统直连、系统 VPN、已生效的 HTTP 和 SOCKS5 代理。VPN 按阅坛的系统路由和分流规则验收。检查代理路径时，以受控代理实际收到的目的站点为据。保留数据的设备使用同签名覆盖安装，记录安装身份和账号状态，测试结束时恢复原网络设置。

原生网络和 Cookie 回写测试见 `NetworkProxyRuntimeTest`、`NetworkProxyProfileTest` 和 `ManagedCookieResponsesTest`。过去未发布的 DoH 实验条件与证伪结论见[性能与回归踩坑手册](performance/README.md#已证伪与已否决路线总表)。

### 下拉刷新 Native 验证

取消、迟到 UP/nested-scroll stop、取消后的再次刷新与进行中刷新保留，使用真实 AndroidX 控件的 JVM 测试，不连接设备。测试同时覆盖控件直接持有触摸，以及内部 ScrollView 持有触摸时的完整 dispatch 路径；推进动画后确认取消不产生迟到刷新回调：

```powershell
cd android
.\gradlew.bat :react-native:packages:react-native:ReactAndroid:testDebugUnitTest --tests com.facebook.react.views.swiperefresh.ReactSwipeRefreshLayoutTest --no-daemon
```

报告位于 `node_modules/react-native/ReactAndroid/build/test-results/testDebugUnitTest/`，必须有非零测试。匹配 APK 另验轻拉松手、长拉到底、回拉后松手、系统 CANCEL 后再次拉动与来源横滑；共享通知列表单独验证取消及下一次正常刷新，不打开未读项或执行已读操作。不得用 JS 装配测试替代 Native 手势证据。

### 行内附件 Native 验证

行内附件的 Android 尺寸换算可独立验证，不连接设备：

```powershell
cd android
.\gradlew.bat :react-native:packages:react-native:ReactAndroid:testDebugUnitTest --tests com.facebook.react.views.text.TextLayoutManagerInlineViewSizeTest --tests com.facebook.react.views.text.internal.span.CustomLineHeightSpanTest --no-daemon
```

真实 Fabric 换行另用独立开发入口 `dev/inline-layout-proof/index.tsx`。在已有 Metro 的端口上，用 development-client URL 打开 `http://127.0.0.1:<port>/dev/inline-layout-proof/index.bundle?platform=android&dev=true&minify=false`。页面直接测量 Text 和嵌入 View；五个结果都必须为 PASS，大图相对行首偏移及右侧越界均不得超过 `1px`，小图继续留在文字后面。它不依赖 HTML、网络图片或生产账号，不以 RNTL mock 代替原生排版。

尺寸矩阵使用同一保留数据 AVD：`1264×2780 / 560dpi`、`1265×2780 / 560dpi` 和设备原参数，并覆盖 `font_scale=0.9/1.0`。修改前读取 `wm size`、`wm density`、`settings get system font_scale`，结束恢复；用户明确要求保留可见验收画面时，保留对应窗口、参数和必要调试服务并在交付中列明。原帖最终验收仍需匹配 APK、自然尺寸加载、滚离回收后返回和预览返回证据。

### 审查修复的隔离设备故障验证

先按 Reader SQLite 设备流程准备已有的 API 35 专机，确认其 fixture ownership marker。使用 `package.json` 支持的 Node 版本（推荐 24 LTS）、当前 lockfile 和已完成 fresh prebuild 的生成目录：

```powershell
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --build --output .codex-tmp/<任务目录>/runtime.json
```

runner 精确拒绝其他 AVD，包括主登录设备；仅覆盖安装开发签名的 Release Hermes proof APK，保留安装身份。临时 Gradle overlay 选择 `dev/review-remediation-proof/index.tsx`，不修改生产入口或持久原生配置。HTTP 使用已有四站样本和明确故障注入；WebView 使用禁远端资源的内联页面，禁止测试入口未经隔离的 fetch。通知测试临时撤销再授予该测试 App 的系统权限，finally 恢复原权限；只清理本轮合成摘要，恢复原通知存储键。

业务回执须匹配本次 token、Release/Hermes、APK hash 和 `REVIEW_CHECK_NAMES` 中的每项检查。覆盖真实 WebView、用户页请求竞态、Feed 原生宿主、账号恢复、发送前校验、通知存储与 Android 投递。来源专项通过离线响应核对已读、搜索、分页、缓冲行和未知时间。账号专项重放旧身份读取超时后的重试，编辑专项核对另一页收到回执后保留的正文及已确认金额。深层正文覆盖 256 层 details/blockquote/list/callout、linux.do 主楼与回复的嵌套代码及媒体，以及 NodeSeek 深层终端转换。

原投票专项为五种容器布局 × 2,048/16,384 层的十个样本，保留文字、投票、代码、媒体及 tag 预算；计时只包两次归一化，不含解析、完整 sanitizer 或原生渲染。正文 metadata 十个样本和 rendered form/空壳十二个样本使用相同深度，按 tag、childNodes、getAttribute 合计执行 `256*elementCount+10000` 预算。metadata 计时含 parse、计数设置与完整 sanitizer；表单从已解析 document 开始，包含公开 parser 和正文准备；空壳只包含公开 root normalizer。

实体边界专项为六种单/重复转义、十进制/十六进制及首尾切界布局 × 两种深度 × index/sanitizer/shell 三入口，共 36 个样本。按 DOM 叶节点解码一次，重复转义与真实标签切开的实体保留为文字。累计 decoder UTF-16 输入执行 `rawTextChars*16+10000` 预算；RegExp.exec 游标消费跨度与 RegExp.test 全输入合计按 `(rawTextChars+elementCount)*256*(1+ceil(log2(rawTextChars+1)))+10000` 验证。test 内部 exec 不重复计数，两种原生方法分别观察，覆盖 Hermes test 不经过 exec 的行为。index 不物化长文字，每节点最多单一区间，抽查首、中、尾输出；公共入口核对文字、代码和未加载投票。index/shell 计时不含 parse；sanitizer 计时含 parse，字符计数从 transformRoot 开始。

新增子树专项为同六种实体布局 × 两种深度 × root-first/leaves-first/moved-known 三种顺序，共 36 个样本，并核对五个具名输出：多新增分支、脱离子树、替换子树、br 手工后代、已返回 tape 不变。先建立索引再插入子树，每个节点执行两轮 hasText/range。首次未知查询登记整棵最高未登记分支；已知祖先和已返回 tape 保留原阶段快照，移入已知节点在新分支登记时更新。累计 TextNode.text 与 HTMLElement.rawText 输入合计执行 `32*inputChars+10000`；parentNode 执行 `8*elementCount+1000`，childNodes 执行 `64*elementCount+10000`，正则跨度沿用对数预算。

重复投票专项为 p 内占位符、嵌套 div、根级宽占位符、宽 anchor、宽文本标记五种布局 × 两种深度，共 10 个样本；真实 tag、childNodes、getAttribute、parentNode 和数组索引/length 读取合计执行 `128*elementCount+10000`。宽文本布局另计转换生成的 depth 个占位符，预算为 `128*(elementCount+depth)+10000`；elementCount 仍记录原树元素数。数组替换后仍继续计数。公开正文准备另核对 1/2/2,048/16,384 个同投票标记始终产生唯一投票行；空壳清理不得吞掉已有投票，仅按加载 ID 去重。批量替换保留深度优先的标记发现次序。

权限提示专项为原九种布局、br 独立分支交错的负例/末尾真权限和实际 script/style 内容排除，共十二种布局 × 两种深度、24 个公开 parser 样本。TextNode.text、HTMLElement.rawText 输入和 String.replace 输入各执行 `32*inputChars+10000`，parentNode 执行 `8*elementCount+1000`，childNodes 执行 `128*elementCount+10000`；正则跨度沿用对数预算。纯文本权限函数保持匹配规则，负区间栈仅剪枝同一 tape 的包含范围；字面标签不作 HTML 净化，独立分支不漏检或反复扫描祖先。该组不代表任意 HTML 全流程线性。

正文与投票全链专项为 39 种布局 × 512/4,096 节点，compiler 两布局改用 2,048/16,384 层，共 78 个样本。覆盖宽兄弟净化、终端、媒体和引用、嵌套普通链接、selection 分析、表单/label/面板、嵌套回复、三站正文转换、深祖先下大量 Callout、妖火宽投票副本/深层不匹配容器及 fresh scoped selector。另核对主楼/回复的八个代码复制输出，包含字面重复转义和跨标签实体。真实原生数组 callback 访问及复制量执行 `512*fixtureNodes+10000`；DOM getter/数组索引读取执行 `1024*fixtureNodes+10000`；解码与 rawText、序列化、String.slice 输出各执行 `64*inputChars+10000`，String.replace 输入执行 `128*inputChars+10000`。只计公开操作，输入构建和输出断言不在计时内；所有 observer 在 finally 还原并保留 DOM 修改后的值。

pending poll 专项使用真实本地 SQLite journal 预置 20 个已知 ID，物化 512 KiB Markdown，创建 callback 必须零次；正文、代码、媒体、逆序 marker 和身份守卫精确核对。原生 String.split 输入与 String.slice 输出合计执行 `6*inputChars+10000`；不发送上游请求。检查点覆盖 reader-data.db、AsyncStorage、composer-journal.db 及各 WAL/SHM，逐文件哈希与独立 SQLite 逻辑快照同时恢复。

所有原型包装仅在同步测量期间生效，finally 精确还原 descriptor 和当前数组。runner 拒绝缺失、重复、无效计数、错误布局/入口、输出错误或超预算回执。耗时包含探针开销，计时范围不同，不使用绝对毫秒门槛；输入字符、读取次数与正则游标跨度不代表引擎指令数或回溯次数。这些检查证明受控来源读取和 content plan，不证明原生正文显示、手势或真实帖子。Account 探针隔离了面板和身份核对边界，不代表 TopicRoute 到原站 Cloudflare 的完整验证；受控 HTTP 不代表真实写操作。失败保留部分结果，不计为全通过。proof APK 不装主设备；普通入口另行构建并做匹配 APK 只读验收，正式发布不用于开发验证。

保持上述 proof APK 安装在同一隔离设备，执行 `node scripts/run-notification-background-device-proof.mjs --serial <隔离serial> --output .codex-tmp/<任务目录>/background.json`。runner 先建立数据库 checkpoint，再在系统 HOME 下通过 JobScheduler 显式触发真实 WorkManager；合成读取验证正常完成和原 50 秒超时。receipt 必须同时证明全程 background、同一 PID、业务终态和原生 headless finish。结束注销自己的 task、恢复通知权限与数据库；不得用该结果声称自然唤醒通过。

自然调度另行观察：记录原 job、最早执行时间、设备时钟、PID 和安装身份后退到 HOME，不强制执行 job、不改时钟、充电状态或调度约束。冷进程分支使用 `am kill` 结束已在后台的进程，不能使用 `force-stop`；确认 PID 消失、包仍 `stopped=false`、原 job 保留。通过需要同一次 JobScheduler 自然 START/STOP、新 PID 的 Expo headless 开始/结束，以及业务诊断终态；单独 `Ready=true` 或 WorkManager 成功不能代替。15 分钟是最小延迟，不是交付截止时间；记录实际观察区间，系统未派发时不归为业务失败，也不计通过。隔离 proof 仍须 checkpoint、恢复权限、注销自己的 task 并清理本轮进程。

Android 15 的文本 `dumpsys jobscheduler` 会在输出 Ready 时重新评估 controller 状态，不是严格无副作用的观察器。自然等待期间只观察 PID、日志和业务 receipt，任务终结后再取调度历史；不要跨最早执行时刻反复查询文本 job 状态。相关时序见 [AOSP TimeController](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-15.0.0_r1/apex/jobscheduler/service/java/com/android/server/job/controllers/TimeController.java)。

冷进程复验必须使用实际启用 R8 的 Release Hermes proof，并归档 APK hash、构建身份和 mapping；普通 Native instrumentation 为方便宿主测试而关闭压缩的包不能替代。复用同一 owner：

```powershell
node scripts/run-notification-background-device-proof.mjs --serial <隔离serial> --cold --output .codex-tmp/<任务目录>/background-cold.json
node scripts/run-notification-background-device-proof.mjs --serial <隔离serial> --cold --natural --output .codex-tmp/<任务目录>/background-cold-natural.json
```

第一条仍显式触发 job，覆盖正常完成和原 50 秒 deadline；可用 `--mode success` 或 `--mode deadline` 定向重放。第二条默认只观察一次自然 success，最长 45 分钟；追加 `--cycles 2 --timeout-minutes 50` 可观察同一次注册的两个自然周期。每轮独立核对递增业务回执、headless 完成、JobScheduler START/STOP 和下一周期，不通过重新注册或重复使用旧回执凑轮数。runner 先在 checkpoint 内注销命名的旧 proof task，再确认新注册的最小延迟尚未到；force-stopped 时没有可见 job 不代表 WorkManager 持久队列为空。无进程阶段之后必须取得不同 PID 和 JS process session。超出观察窗口只说明未取得通过证据，不能修改约束或用强制结果替代。

`--mode deadline` 还会在同一任务中延迟首次来源设置读取。业务回执的 `settingsDeadline` 须显示约 50 秒返回、一次读取、零次 worker 启动和一次实际数据库关闭。

同一 runner 的专项验收可复用上一步 APK，每次输出到新的 ignored 路径。

```powershell
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --apk <proof-apk> --acceptance boundaries --output .codex-tmp/<任务目录>/boundaries.json
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --apk <proof-apk> --acceptance recovery --output .codex-tmp/<任务目录>/recovery.json
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --apk <proof-apk> --acceptance cold-recovery --output .codex-tmp/<任务目录>/cold-recovery.json
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --apk <proof-apk> --acceptance notification --output .codex-tmp/<任务目录>/notification.json
```

`recovery` 和 `cold-recovery` 都先启用一组非默认通知设置，在首次读取失败后和系统文件选择器导入无效备份后分别核对原值。`cold-recovery` 从新进程启动，第一次读取迁移前的 `reader-data` 时注入故障。有效导入前 SQLite 仍无已提交迁移。有效导入后逐条核对 5,002 条历史，并核对同一主题保留较新的 7 次访问记录、新收藏、旧键清理和启用来源。业务回执及数据库检查点还原都须通过。

Android 10 使用 API 29 的专用 `WZ_ReaderRecovery_API29_20261119`，Android 15 使用本机 API 35 专机。API 30 对应 Android 11。需要保留既有 AVD 时，先在设备离线时复制当前磁盘内容，在独立 AVD 目录启动副本；有 QCOW2 差分盘时用 `qemu-img convert` 合并当前数据并用 `qemu-img compare` 核对。仅在副本上执行同签名、无降级的覆盖安装，复核 UID 与首次安装时间。全新空白的专用 AVD 可首次安装 storage proof，运行普通 seed 和迁移以建立带归属标记的基线。验收通过检查点保存并还原十二个数据库及附属文件。

已有归属标记的副本如果最后安装的是普通包，runner 会在创建检查点前收到 `run-as: package not debuggable`。先比对已安装 APK 和验收包的签名与 versionCode，在副本上覆盖安装可调试的 Release 验收包，复核 UID 和 `firstInstallTime` 后运行回放。

`boundaries` 经生产 storage 导入并用独立 Android SQLite 连接核对三类集合 × 999/1000/1001 删除标记 × 三种时间关系的 27 个组合，最后还原原 fixture。`recovery` 挂载完整 App，在读取边界注入一次失败，使用真实系统文件选择器分别导入无效与仅启用 V2EX 的有效备份；核对恢复前业务请求为零、原资料/通知意图不变、恢复后来源准确、收藏可见，结束由 runner 停止 App 后还原 ReaderData、AsyncStorage、Composer journal、主题草稿库及各自的 WAL/SHM，共十二个白名单文件，并独立重读。`notification` 使用真实 NotificationDetailRoute、gateway 和 native stack，隔离 adapter 响应；核对失焦取消、同一实例返回、失败/未确认重试、刷新不循环、防并发和确认后不重复。后两者执行 `dev/review-remediation-proof/recovery.ad`、`dev/review-remediation-proof/notification.ad`，零重试，最终还要核对包含当次 token 和构建身份的设备 receipt；UI 回放退出 0 不替代业务断言。picker 关闭后等待一次平台过渡动画，再操作 App；等待不作为导入成功 oracle。runner 只删除自己以当次 token 命名的 Download 文件。验收不连接原站，不证明真实写入或系统自然故障。

### Forum selection Native 验证

纯 Native JVM 测试不连接设备；生成的 Android project 存在后执行：

```powershell
npm run test:native:forum-selection
```

真实长按、平台手柄几何、端点变化触感事件、自动滚动、回收恢复、剪贴板与 `0px` 布局位移只在支持的 API 35 专机执行：

```powershell
adb devices
npm run test:instrumented:forum-selection
```

runner 从已连接设备中匹配 API 35 专机。可以用 `ANDROID_SERIAL` 指定设备，省略时须恰好匹配一台。首次准备全新空白的 `WZ_ForumSelection_Test_API35` 时，在仓库根目录执行下面的命令安装独立测试包 `expo.modules.forumcontentselection.test`。已有资料的专机如缺少原先的测试包，应停止该机的安装变更。

```powershell
.\android\gradlew.bat -p android :forum-content-selection:assembleDebugAndroidTest -PreactNativeArchitectures=x86_64
adb -s <serial> install -t modules/forum-content-selection/android/build/outputs/apk/androidTest/debug/forum-content-selection-debug-androidTest.apk
```

日常使用上面的 npm 入口。它只将选中的 serial 交给 Gradle，关闭不兼容包自动卸载和执行后的包清理。它在运行前后核对测试包的 UID 和首次安装时间，成功时还核对设备上的 APK 与本次构建的 SHA-256。直接执行默认的 `connectedDebugAndroidTest` 会在结束时卸载测试包。不得改指主登录态、Smoke 或普通 Replay 设备。缺少符合条件的独立 AVD 时记录 `BLOCKED_BY_ENV`。

instrumentation 和 `dumpsys vibrator_manager` 可验证隔离场景与系统触感请求。真实 RNRH/Fabric、FlashList、原站正文与 PSS 仍需下方匹配 APK 的只读 Live。实际触感和系统关闭触感后的静默需要物理 Android 设备，缺少设备时记 `NOT_VERIFIED`。

真实横向事件链使用独立开发入口 `dev/forum-selection-proof/index.tsx`，只覆盖安装到上述独立 AVD；它复用生产 Native surface、Reanimated 横向 owner 和 FlashList。构建可在单独 PowerShell 进程设置 `$env:ENTRY_FILE='dev/forum-selection-proof/index.tsx'` 后执行 `android/gradlew.bat -p android :app:assembleRelease -PreactNativeArchitectures=x86_64 --no-daemon`，不使用正式发布流程。普通入口构建必须不带该环境变量；proof APK 不装到保留登录态设备。instrumentation 与 agent-device 的 UiAutomation 会争用同一设备，必须先结束当前设备自动化会话再运行 instrumentation，不能并发。

入口第一行测试短文，后续两个宽片段共享一张表的位置，第三个独立；Measure 按钮读取实际 Fabric 文字坐标。拖选到右缘并持握后，前两个 x 必须相等且持续减小，第三个不变；松手后再次测量必须稳定，普通横滑必须从新位置接续。下方长文用 FlashList 验证至少三个 viewport、回收与反向拖回；短文微斜、跨行、菜单长时间隐藏及松手恢复同时检查。UI mock 的共享 offset 断言不替代此设备链；同帧像素与物理设备触感仍按原专项独立验收。

同一独立 AVD 上运行 `node scripts/check-topic-table-gestures.mjs --serial <serial>`，可重放主楼和回复里的宽表、窄表手势。脚本从单元格文字起手，记录原生选区启动次数、回复复制回调次数和单元格实际位移。静止长按、小幅手抖用作阳性对照，四向拖动、斜滑、临界移动后停留、滑出再返回、边界拖动、第二指和取消用于检查误触。回复表格还检查内层按钮的点击和长按归属。加 `--code` 可在长行和短行代码块上重放相同轨迹，读取原生滚动位置。可用 `--match <正则>` 筛选轨迹，配合 `--repeat <次数>` 复查偶发现象。

### 音视频 Native 验证

`patches/expo-video+58.0.14.patch` 内的 `ReaderPlaybackInstrumentedTest` 使用独立的 `expo.modules.video.test` 测试 APK；它不覆盖阅坛包，不读取真实账号，临时 WAV/MP4 在设备本地生成，只访问测试进程内的回环 Range 服务。

完成 fresh prebuild 后，先编译测试包与 Release Kotlin，再明确指定 serial 安装测试包：

```powershell
android/gradlew.bat -p android :expo-video:assembleDebugAndroidTest :expo-video:compileReleaseKotlin -PreactNativeArchitectures=x86_64 --no-daemon
adb -s <serial> install -r <node_modules/expo-video/android/build/outputs/apk/androidTest/debug/expo-video-debug-androidTest.apk>
adb -s <serial> shell am instrument -w -r -e class expo.modules.video.ReaderPlaybackInstrumentedTest expo.modules.video.test/androidx.test.runner.AndroidJUnitRunner | node scripts/verify-android-instrumentation.mjs node_modules/expo-video/android/src/androidTest/java expo.modules.video.ReaderPlaybackInstrumentedTest
```

命令按 `ReaderPlaybackInstrumentedTest` 的源码方法逐项核对启动和成功回执，并检查最终执行数量。用例覆盖真实缓存字节、Range 回源、epoch/Referer 隔离、LRU 淘汰、缺失文件回源、音视频真实 seek 与视频目标帧、40/48 dp 图标和 56 dp 点击范围；负向控制保留旧的不缓存路径。测试阶段以 `ReaderPlaybackProof` 输出仅含合成数据的请求计数与 seek 耗时，截图只写测试 APK 的 external files；任务证据复制到 ignored scratch，不进入 Git。完成后只停止本次测试进程，保留阅坛数据与设备状态。生产 App 中四站正文/回复/引用/采纳答案及实际全屏返回仍需匹配 APK 单独验收，这组 instrumentation 不能替代 Live。

### 更新下载证据

`MORE-04` 的原生测试使用真实 OkHttp、本机受控 HTTP 服务与 source patch 中的 `DownloadResponseTest`，不操作设备：

API 以已安装的 `expo-file-system@58.0.16` 为准，升级时对照 [Expo DownloadTask 文档](https://docs.expo.dev/versions/latest/sdk/filesystem/#downloadtask) 与 [上游 NetworkTasks 实现](https://github.com/expo/expo/blob/main/packages/expo-file-system/src/NetworkTasks.ts)，重新验证 Android resumeData、暂停结算和响应写入契约。

```powershell
cd android
.\gradlew.bat :expo-file-system:testDebugUnitTest --tests expo.modules.filesystem.DownloadResponseTest --no-daemon
```

报告位于 `node_modules/expo-file-system/android/build/test-results/testDebugUnitTest/`，必须有非零测试。它覆盖 206/200/416、错误范围写入前拒绝、断流、暂停结算及当前受管 client，仍不替代真实 JS/Android 生命周期。该包必须保留在 `package.json` 的 `expo.autolinking.android.buildFromSource`；补丁升级按上文[依赖补丁可安装性](#依赖补丁可安装性)在独立干净依赖目录执行 forward check → postinstall → reverse check。临时目录若位于现有仓库下，先建立自己的空 Git 仓库，避免 `git apply` 因子目录 prefix 跳过全部 patch。

设备 proof 使用独立未登录 AVD，先按下节核对安装身份，仅覆盖安装匹配本次源码的开发 APK。普通开发构建在 android 目录执行 `gradlew.bat :app:assembleDebug -PreactNativeArchitectures=x86_64 --no-daemon`，不运行正式 release。保留原 APK 以便同签名同版本覆盖恢复。

```powershell
node scripts/app-update-proof-server.mjs <fixture.apk> <Android-SDK/build-tools/36.0.0>
  node --dns-result-order=ipv4first node_modules/expo/bin/cli start --dev-client --localhost --port 39082
adb -s <serial> reverse tcp:39081 tcp:39081
adb -s <serial> reverse tcp:39082 tcp:39082
```

开发客户端打开 `http://127.0.0.1:39082/dev/app-update-proof/index.bundle?platform=android&dev=true&minify=false` 对应的 development-client URL。该入口只写 document/wz-update-proof，读取本机服务的 fixture 元信息，调用真实 Expo DownloadTask 与 production APK 校验/打开安装器函数；不挂生产更新 runtime，不修改 AsyncStorage 更新任务。测试代理只在内存应用，下次正常 App bootstrap 恢复安全存储配置。服务只监听本机，不转发互联网请求；`/apk`、`/200`、`/416`、`/wrong-range`、`/disconnect` 提供可控响应，`/stats` 返回 Range、状态与服务端成功写出的 body 字节。中断时服务端缓冲可能略领先磁盘，只能用恢复请求本身的 `bodyBytes == fixture.size - diskOffset` 证明续传；安装重试前后 `/stats` 不增加 APK 请求才计 0 字节。

按 `tests/live/agent-live.md` 的 `LOCAL-UPDATE-01` 分开验证下载链与生产 More；fixture 的 package/version/signer 只用于 test entry 校验，不代表正式 manifest 合格。权限页、返回/取消、断网、进程重启、代理阻断分别记证据；生产完整链缺少合格新版 APK 时记 `NOT_VERIFIED`。结束仅清理本任务 fixture、reverse 映射和服务，必要时用原 APK 覆盖恢复并复核 firstInstallTime。不得卸载、清 App 数据、重置 AVD，或在保留数据设备上执行 connectedDebugAndroidTest。

L 站阅读同步诊断：按 `appSessionId + batchId` 关联 `reading-timings` 初次发送、补发与 `reading-recovery` 状态，再由每次 `traceId + requestId` 关联 Native 请求。`hasCfClearance` 表示实际请求携带通行 Cookie，`hasStoredCfClearance` 与 `isCfClearanceCurrent` 表示当时共享存储及一致性；字段缺失表示未知，不等于 false。面板交接的 `didCfClearanceChange` 只比较开关面板时的通行 Cookie；`cookieKind=clearance` 与 `bot-management` 分开记录。`userAgentHash` 是 Java String hashCode 对应的八位十六进制比较摘要，WebView、JS、Native 可对照；它不是凭据，也不能单独证明浏览器环境相同。网页消息 `userAgentSource=unknown` 不代表实际请求退回默认 UA。CF 响应记录识别依据、状态、Retry-After 和格式校验后的 Ray ID；服务端具体规则仍未知。检查覆盖时间范围和原生丢弃计数后再下结论，不导出 Cookie、Cookie 哈希、CSRF 或验证正文。

L 站 CSRF 请求经隐藏 WebView 接力失败时，保留原始 CF 响应的状态、Retry-After、Ray ID 与识别依据，阅读恢复继续遵守该等待时间。网络写入的 `request-headers-start/end`、`request-failed` 和 `connection-write-stalled` 同时进入 Native 持久 journal，重启后仍可追溯。写后回读用同一提交 trace 的 `hasTarget`、`isTargetMatched`、`itemCount` 与 `refresh-unconfirmed` 区分定位目标缺失、回读不匹配和请求失败；妖火表单阶段只记录 `hasReplyForm`、`hasCsrfToken`、`isSameOrigin`，不记录表单或 token 值。

### CF 验证循环：先核对实际出口

出现原生请求要求挑战、验证页却不出现挑战或验证后仍失败时，先按以下顺序核对原生与 WebView 的实际公网出口是否一致。这是环境诊断步骤，不授权修改用户网络，也不把普通 403 一律归为 CF。

包含出口诊断的新构建会在 L 站验证文档就绪时自动采样，用户无需另开浏览器：复现后从「更多」导出诊断，查找 `operation=egress-probe`，通过 `parentTraceId` 关联本次验证。`probeNativeResult` 与 `probeWebViewResult` 均为 `success` 时，`isSameEgress=false` 表示该次采样出口不同，`true` 仅排除该次 trace 采样的差异；两端协议和出口地址族分别由 `probeNativeProtocol/probeWebViewProtocol`、`probeNativeAddressFamily/probeWebViewAddressFamily` 记录。任一侧 timeout、canceled、`http-error`、network-error 或 invalid-response 时不输出相等结论，不能当作出口不同或相同。手动检测不等待探测，过早检测可能只有取消记录；CDK 返回后的自动检测等待当前主域探针结算，最多沿用其五秒窗口，失败、超时或出口不同也继续检测。旧构建没有该事件，无法从已有 Cookie、UA 或 socket `addressFamily` 反推公网出口。采样不保存 IP 或正文，不改变代理设置与登录态。

详细证据按以下顺序读取：

- 验证页面事件与检测共用 trace，以 `webViewKey` 关联 WebView 会话；同一 key 可先后加载 CDK 和主域文档，须结合页面分类及加载事件区分，不能作为唯一文档标识。重新验证的 trace 在 `intent.parentTraceId` 接续上一轮检测。`verificationPage` 仅有 `challenge/alternate/alternate-login/forum/login/other`，`verificationAction` 仅有 `challenge-open/auto-check/alternate-auto/alternate-manual/load-start/load-end/http-error/load-error/return-to-forum/message-ignored/renderer-gone/load-timeout`。`challenge-open → return-to-forum → auto-check` 串起直接 CDK 入口、可信返回与自动检测；历史 `alternate-*` 分类保留用于旧日志。仅合格 CDK 文档消息用于返回，其余 CDK 消息每文档至多记录一次 `message-ignored`，不保存原始 URL 或消息内容。
- `http-error` 保留平台 HTTP 错误回调的实际 `status`；`isDocumentUrlMatch` 表示其 URL 是否等于最后一次加载开始的 URL。先记录再按既有 UI 归属条件过滤，因此被 UI 忽略的回调仍保留错误事实；匹配为 false 不等于请求成功，也不能把该状态强归给当前主文档。`load-end` 只记录 `hasLoadError`，false 不能排除被过滤的 HTTP 错误，更不能推断 HTTP 200 或业务通过。
- 在验证 trace 中找 `egressCheckpoint=check`：`egressProbeTraceId` 指向出口采样，`egressProbeState` 区分未开始、进行中与已完成；`egressProbeAgeMs` 是距采样启动的时间。用户长时间停留或中途换网后，旧的出口一致结果不能当作检测当刻的结论。`linuxdo-webview` 的 `parse` 事件记录 `pageStatus`、`hasChallengeMarker` 与 `hasSessionInitialization` 布尔值，`pageObservationAgeMs` 表示距最后一次观察的时间，均仅描述页面结构、不代表 CF 已签发有效凭据。同一 `credential/check` trace 仅在自动检测状态转移、撤销或非平凡跳过时记录闭集 `autoCheckReason`（15 项：`armed`、`continued-after-challenge`、`waiting-probe`、`triggered`、`revoked-navigation`、`revoked-document-change`、`revoked-close`、`revoked-refresh`、`revoked-background`、`revoked-error`、`revoked-manual`、`revoked-scope`、`skipped-unfocused`、`skipped-probe-stopped`、`skipped-stale-callback`），不对常规 `unknown` 页面消息刷屏，也不保存 URL、Cookie 或正文。
- 页面消息已识别、UA 已取得，但检查点一直为 `not-started` 且没有 `egress-probe` 时，先查诊断启动链，不把它归为探测超时或出口不同。Android 现代 WebMessageListener 的 `event.url` 只有 origin，旧桥接才给完整页面 URL；它不能直接用作完整 `documentKey` 的前缀。当前构建会把未通过文档校验的消息记为同一验证 trace 下的 `channel=webview`、`phase=guard`、`reason=invalid_response`；无需导出原始 URL 或文档标识。用匹配构建确认页面就绪后实际出现双通道采样终态，再继续代理归因。
- 两侧 `probeNativeFailure/probeWebViewFailure` 区分 HTTP 拒绝、传输失败、正文读取失败、可观察的重定向、超长/无效 trace、文档不匹配、桥接注入失败与超时；`probeNativeDurationMs/probeWebViewDurationMs` 记录从本轮启动到该侧结果被宿主收到的耗时。浏览器仅抛通用网络异常时保留 `transport`，不猜测具体 TLS/DNS 或重定向原因。取消的 `probeCancelReason` 说明是检测、关闭、导航、刷新、后台、页面错误还是卸载触发。
- 探测已启动但正常停留仍变成 `canceled`，或返回主域后不再自动检测时，核对 `probeCancelReason=navigation` 前是否只有重复的 `load-start`。Android `doUpdateVisitedHistory` 也发送该事件，`loading` 按 `progress != 100` 计算，true 与 false 均不能证明新文档；不应仅凭此布尔值取消。同一 `webViewKey` 上经原生 `https://linux.do` origin 与匹配正值 `performance.timeOrigin` 确认的同文档 Discourse SPA 路由变更（如 `/latest` → `/`）不会触发 `probeCancelReason=navigation` 或中断五秒出口探针（网页侧探针按顶层 `https://linux.do` origin 与 `performance.timeOrigin` 校验，真重载或异域仍报 `document-mismatch`）。仅允许的顶层导航回调 `beginLinuxDoDocumentNavigation(key, nextUrl)` 或真实新文档（`timeOrigin` 变化）才使旧文档证据失效，并按同验证入口 pathname 明确挑战标记续接规则决定是否保留自动检测；已退役或 `timeOrigin` 更早的旧主域文档迟到消息直接丢弃，不得取消新文档探针或撤销自动检测。验收须同时取得双侧有效采样、检测检查点持有该完整样本，以及关联 Cookie 交接和检测终态，并重复打开验证窗口；不能以首轮成功或手动兜底完成替代自动检测通过。导出健康计数是跨进程累计值，应与本轮基线比较新增量，不能把历史非零写失败或丢弃计数说成本轮失败，也不能称累计值全零。
- 检测的 Cookie 交接 `cookie-barrier` 用 `parentTraceId` 关联验证，原生 Cookie 日志沿该 barrier 的 `traceId` 读取。`surfaceGeneration` 仅是已有窗口状态旁证，专用阅读验证可能复用该值，不能作唯一关联键。再按验证中的 `batchId` 对齐同一 App session 的阅读上报和补发，检查原生请求的 Cookie/UA 一致性、CF Ray 与业务终态。诊断请求成功不能代替原业务成功。
- Cookie 对照必须覆盖全部同名 `cf_clearance`：`cfClearanceCount/storedCfClearanceCount` 记录发送与平台按请求 URL 读取的数量，`cfClearanceDistinctCount/storedCfClearanceDistinctCount` 记录不同值数量，`isCfClearanceCurrent` 比较完整有序集合，`didCfClearanceChange` 比较窗口打开与交接时根 URL 的完整集合。缺少这些计数字段的旧构建只比较首枚，不能排除第二枚遗漏或变化。窗口打开/交接时，`cfClearanceInfoResult=success` 才提供 `cfClearancePartitionedCount/cfClearanceUnpartitionedCount`；`unsupported/failed` 表示属性未知，不能当作零枚。属性采样限于 `https://linux.do/` 对应视角，不枚举整个 Cookie 库；同一次交接的 intent/finish/persist 复用该快照，不是独立采样。分区数量不代表 WebView 已通过挑战，也不自动决定哪枚 Cookie 有效；日志不保存 Cookie 值或摘要。
- 出口对照同时核对原请求、原生探针、恢复请求的 Native `connection-acquired`：同一进程下比较 `lane/generation/poolId/connectionId`。实际复用同一连接可排除「探针另建连接、业务滞留旧连接」的解释；跨进程不能按相同对象 ID 字符串认作同一连接。Cookie 集合一致和同出口仍不证明 CF 接受原生请求，不能据此自动清除登录或更换请求通道。

1. 留存原请求的状态与识别依据；`cf-mitigated: challenge` 是明确挑战证据。核对实际发送的 Cookie 是否与当前共享存储一致、UA 是否一致，不能只看存储中存在 Cookie。
2. 在同一时间窗口，分别经真实原生通道与验证 WebView 对同源 `/cdn-cgi/trace` 做不带凭据的只读探测，比较 CF 实际看到的公网 IP、地址族与协议。只保留地址族、协议和本轮出口是否相同的布尔值；若需跨进程比较，使用只驻内存的随机盐，不持久化公网 IP、盐或 Cookie。trace 的 200 只证明出口可观测，不证明业务上报成功。
3. Android 系统代理为空、App 标记 direct、处于同一模拟器、使用同一代理节点，都不证明公网出口相同。宿主 TUN、远端 DNS、双栈选址及 TCP/UDP 转发仍可能造成不同出口。先排除这一层，再试 TLS 指纹、Cookie 格式或替换网络库；H3 成功而 H2 失败时尤其要同时核对出口，不能直接归因为协议。
4. 需要调整网络时，只改变获准的最小范围并记录原配置。目标是验证与业务请求使用同一公网出口，不是全局关闭 IPv6。代理客户端的 IPv6 DNS 开关、连接节点的 `ip-version`，不等于节点访问原站的出口版本。对相关站点限制 QUIC/UDP、统一走 TCP 可作为待验证的客户端兼容办法；必须确认规则实际命中、WebView 实际回落，以及两边出口一致，不能只以配置保存成功结算。
5. 出口对齐后重新完成验证，以原 App 的真实业务请求与批次终态验收。协议/UA/Cookie 变化、trace 成功或验证页关闭都不能替代业务成功。实验上报仅可使用已明确遭 CF 拒绝、未超过 100 秒的真实阅读批次；接受或结果不明后不得换通道重放，更不能制造阅读时长来验证。结束恢复约定的用户配置和本任务资源。

[Cloudflare 官方限制](https://developers.cloudflare.com/cloudflare-challenges/concepts/how-challenges-work/#limitations)说明挑战与解题使用不同 IP 可导致循环；[Mihomo 的 ip-version 说明](https://wiki.metacubex.one/en/config/proxies/#ip-version)区分本地连接代理服务器与目标出口。读 journal 时检查轮转后的新文件，旧文件没有新终态不代表请求仍在阻塞。

Mihomo 客户端可试验以下定向规则，插在已有规则之前并保留其余规则；这是尚未完成 Live 验收的兼容候选，只限制两个主机的 UDP 443，不改变 IPv6 配置：

```yaml
- AND,((NETWORK,UDP),(DST-PORT,443),(DOMAIN,linux.do)),REJECT
- AND,((NETWORK,UDP),(DST-PORT,443),(DOMAIN,challenges.cloudflare.com)),REJECT
```

按[官方规则说明](https://wiki.metacubex.one/config/rules/)从上到下匹配；域名条件依赖 DNS 映射或嗅探提供域名，不能仅凭规则存在判断命中。使用客户端的持久覆写入口，不直接编辑自动生成的配置。验收新连接的规则命中、协议回退、实际出口和业务终态；若效果不符，移除这两条即可，不清登录态。

### L 站 CF 验证与自动检测验收

读取恢复新建的验证网页直接进入 [CDK](https://cdk.linux.do/)，不再先访问主站 `/challenge`。账号页可点击「网站验证」，普通登录或已经复用的登录网页保留原入口。当前文档须精确为 CDK `/login`（不含带 query 或 hash 的变体）、无已知加载错误，且收到既有原生注入探针的合格消息、无挑战标记，才返回主域 `/latest`；无需登录 CDK。CDK 阶段不在 `onLoadEnd` 手动补注入，避免把 Android 网络错误前的普通 finish 当成成功。其他 CDK 最终页保留手动检测；不清 Cookie 或登录态，不修改代理或业务传输。

可信返回后，等待同一主域文档的已知页面状态、无挑战标记，以及既有五秒出口探针结算，再自动执行一次当前检测；探针质量不作为业务准入条件。页面探针脚本同时识别 `window._cf_chl_opt` 与 `#challenge-stage` 托管挑战标记，并覆盖无 DOM 变化的纯 URL SPA 跳转（`history.pushState` / `history.replaceState` 幂等接管 + `popstate` / `hashchange` 监听与 `location.href` 状态对比）；同一 `webViewKey` 上经原生 `https://linux.do` origin 与正值 `performance.timeOrigin` 确认的同文档 SPA 路由变更保留进行中的五秒探针、未消耗自动检测机会以及 `waitForLinuxDoLoginInitialization` 的登录初始化等待（按 `documentInstance ?? documentKey` 校验，真实新 `timeOrigin` 重载仍中止）。已退役或 `timeOrigin` 更早的旧文档迟到页面消息直接丢弃，不得覆写当前文档、取消新文档探针或撤销自动检测。探针异步回调唤醒前校验 `waitToken`、`webViewKey`、`generation`、`scope`、`documentInstance` 与探针归属：过期回调零状态写回；当前轮次已失效时明确结束为 `consumed`；若原恢复与原文档仍有效且仅因切到其他 App 内标签失焦，状态退回 `armed`，回到原页后继续执行一次。主站挑战页重载仅在全部满足「未消耗 `armed`/`waiting`、新导航停留在精确 `https://linux.do` 同验证入口 pathname（缺省 `nextUrl` 保守撤销）、上一主站文档已观察到明确 `hasChallengeMarker === true`，且非关闭/刷新/后台/错误/手动检测/scope 切换触发」时保留自动检测机会；仅收到普通 HTTP `429`/`503` 而无主文档挑战标记时保留错误提示与手动检测入口，其余无挑战证据 `unknown` 重载与普通导航立即撤销，「我的 → 登录」始终保持纯手动。Account 侧关闭抑制按 Query 更新戳 `errorUpdateCount:dataUpdateCount` 记录，使首页「全部」在用户关闭首轮弹窗后的同轮翻页保持关闭，而在主动下拉刷新开启新 `dismissalGroup` 并返回新局部验证错误（`dataUpdateCount` 递增、`errorUpdateCount` 不变）时允许新一轮自动弹出一次（未新拉取的旧缓存仍受抑制）。读取恢复只恢复本轮 exact Query / 阅读 batchId，账号页「网站验证」只走既有账号检测。保留手动「检测并继续」，手动检测会消耗本轮自动机会。重复消息不重复检测；关闭、刷新、普通导航、后台、身份变化或页面错误撤销待执行动作。失败结果留屏，用户点击「重新验证」才再次进入 CDK，不自动循环。

验收确认直接入口、可信返回、新主域 probe、单次自动检测、Cookie barrier 及原请求终态，并核对手动检测仍可用、失败不循环。CDK 消息不作为主域登录、UA 或出口证据；普通 finish 后收到网络错误、旧 key 或旧文档消息均不得误触发返回或自动检测。主站 404、CDK 200、Cookie 更新和同出口不能替代实际 API 成功。阅读恢复仍使用原 batchId 和原始 100 秒期限；过期、取消或结果不明不得重放，主动产生真实阅读上报仍须逐项授权。页面及原生事件顺序由 `tests/ui/account/account-site-panels.test.tsx` 承接，自动检测、撤销及交接由 `src/features/account/useVerificationController.test.ts` 承接，真实 reading 接线由 `tests/ui/account/account-runtime.test.tsx` 承接。待补验分支（新受阻原批次恢复、新 CF 挑战、实体机及小屏原生结果态）见[待处理项](code-cleanup-map.md)。

### L 站访问与等级入账验收

L 站访问活跃诊断：按原有 `traceId + requestId` 对照 JS 修饰后的 transport 事件和 Native `request-headers-end` 的 `hasDiscoursePresent`。true/false 表示该观察点的实际请求头，缺失表示未知；修饰前日志、HTTP 200、空响应及阅读时长增长均不能证明访问或等级已入账。不记录交互时间、账号或正文。

当天访问验收必须保留既有登录态，首次 App 访问之前用不携带 Present 的 XHR 读取最近访问、阅读和官方统计基线，不先开网页、Connect 或 SSO 链路。之后只在 App 阅读未读普通帖，分别记录最近访问时间、新帖子入账及官方等级结果；按服务器日期和统计窗口解释访问天数，旧一天可能同时移出，不能固定要求总数 +1。官方结果只能经 SSO 获取时，应先完成并留存 App 阅读后的访问与入账证据，另标明等级展示链路的影响；无法隔离则此项为 `NOT_VERIFIED`。标记正确且新帖成功上报但等级未更新时继续定位入账与展示差异，不追加猜测请求头、历史补报或请求。

等级的两组数据须分开判断：官方 Connect 要求与用户 summary 活跃数据不是同一响应。上游 [UsersController.summary](https://github.com/discourse/discourse/blob/main/app/controllers/users_controller.rb#L474) 将 JSON 缓存一小时；当前部署期限未知时只作可能原因，不把刷新时间当作统计入账时间，也不为追求立即变化添加绕缓存请求。

### 覆盖安装

LDC 接入验收使用普通开发构建和已有登录设备：先核对「我的」中 linux.do 身份，查看 LDC 余额区；没有 Credit 会话时应先自动尝试共享 Cookie 的后台登录。分别记录已有会话直接读取、非交互验证自行完成、网站直接跳转成功、需要用户确认的回退入口和取消路径，确认失败不会循环重试或使论坛账号失效。需条款或 OAuth 确认时由用户操作。成功后比对官网可用余额、待到账及同一条收入/支出，继续验证加载更多、刷新、返回保留、App 重新打开后的会话复用和取消授权；不执行支付、转移或其他真实写操作。没有可完成授权的 LDC 会话时，将自动登录成功及实际余额与收支标为 `NOT_VERIFIED`，不能以 HTTP 401、页面能打开或模拟数据代替通过。

本机 `WZ_Pixel_API_35` 已于 2026-09-14 经用户授权保留数据扩容到 16 GiB，完成文件系统离线校验和冷启动后 `/data` 约 16G、剩余约 10G，随后开发包覆盖安装及 `APK_SANITY` 通过，首次安装时间和登录态不变。该 AVD 的旧 QCOW2 带历史快照，单改 `disk.dataPartition.size` 不扩大已有磁盘；本次保留完整备份，以 `qemu-img convert/compare` 核对当前内容一致后扩副本，最后扩展 Android 加密映射中的 ext4。在线 resize 的保留块错误不可用反复重试或强制忽略绕过；离线扩容后须通过 e2fsck 并核对原数据。临时只读系统组件内存副本和 root ADB 已随重启退出；原磁盘及完整备份保留在本机，不提交到仓库。

在保留数据的设备上，先核对 Android 用户 0 已安装目标包、可见且未暂停。仓库验收使用 `scripts/device-apk-install.mjs` 检查已装包和候选包的包名、签名与 `versionCode`，拒绝降级。覆盖成功后，UID 与 `firstInstallTime` 均须保持原值，设备上的 APK 哈希须与候选包一致。安装命令报错时重新读取身份和哈希，与安装前的记录核对。 构建前已记录的身份和哈希须在安装前复核。获准新装的隔离设备也须复核目标包仍未安装。

人工核对时，在覆盖前后各读一次设备身份和已装 APK 的 SHA-256。

```powershell
adb devices
$serial = '<serial>'
$pkg = 'com.wz.reader'
adb -s $serial shell dumpsys package $pkg | Select-String '^\s*(appId|userId|firstInstallTime)=|^\s*User 0:'
$apkPaths = @(adb -s $serial shell pm path $pkg)
if ($apkPaths.Count -ne 1 -or $apkPaths[0].Trim() -notmatch '^package:/data/app/\S+/base\.apk$') {
  throw '无法确认唯一的已装 base.apk 路径'
}
$installedApk = $apkPaths[0].Trim().Substring('package:'.Length)
adb -s $serial shell sha256sum $installedApk
```

需要安装并验证启动时，选择相应设备运行仓库 Smoke。手工覆盖可在完成相同预检后执行一次 `adb -s $serial install -r <apk>`。

```powershell
$env:WZ_ANDROID_SMOKE_DEVICE = '<device>'
npm run smoke:android
# 或验证指定 APK
node scripts/smoke-android.mjs <apkPath>
```

禁止在保留数据的设备上执行 `agent-device reinstall`、`agent-device uninstall`、`adb uninstall`、`adb shell pm clear` 或 Gradle `connectedDebugAndroidTest`。已验证的 `agent-device 0.20.6` 中，`reinstall` 会先执行不带 `-k` 的卸载，CLI 的「Replace installed app」文案不代表保留数据。覆盖安装失败就停止；不得自动改走卸载、清数据或重置模拟器。账号、本机数据、UID、`firstInstallTime` 或 APK 哈希异常时立即冻结设备变更，只读取证并报告。

### Replay

需要可信安装的 `agent-device >= 0.19.0`，并显式指定设备与目标 APK：

Windows runner 优先直接执行 PATH 中可信 npm 安装旁的 Node CLI，避免 PowerShell shim 启动停滞，并原样传递设备名和参数；其他安装布局仍沿用原 shim。

```powershell
$env:WZ_ANDROID_TEST_DEVICE = '<device>'
$env:WZ_ANDROID_TEST_APK = '<absolute-apk-path>'
npm run test:device
# 单项隔离重跑（省略 --artifacts-dir 时自动分配独立目录，不覆盖既有产物）
node scripts/run-device-replay.mjs --replay tests/device/<name>.ad
# 或显式指定空产物目录
node scripts/run-device-replay.mjs --replay tests/device/<name>.ad --artifacts-dir <ignored-temp-dir>
```

runner 会校验设备实际 `base.apk` 的版本和 SHA-256，再执行 `tests/device/`；也支持通过 `--replay <path>`（仍兼容位置参数 `[apkPath]` 或 `WZ_ANDROID_TEST_APK`）单独重跑某一条 `.ad`。单项模式省略 `--artifacts-dir` 时会自动在 `tmp/agent-device/single-runs/<name>-<ts>-<id>` 创建独立目录；显式指定 `--artifacts-dir <dir>` 时必须位于被忽略的 `tmp/`、`.codex-tmp/` 或仓库外临时目录。在单项模式或显式 `--artifacts-dir` 下，执行前会通过独占 `.<lowerName>.claim` 文件（`O_CREAT | O_EXCL`）原子预留 `(artifactsDir, <lowerName>)` 输出槽位，并在持锁期间忽略大小写检查既有 `<name>.junit.xml` 与 `<name>/result.json`：并发写同一脚本名或存在既有结果均立即拒绝且不修改原产物（不同脚本名使用独立 `.claim` 文件，可并发共用同一 `--artifacts-dir`），槽位持续持有至结果写完并在 `finally` 中释放。每个 Replay 使用唯一 session、零重试；既有 manifest、对应 `.tmp`、录屏进程或 orphan scratch 会阻断并保留现场。runner 只清理自己 manifest 中同时匹配 session/device 的录屏，不停止 daemon、MCP 或未知进程。全部旅程通过才形成 `DEVICE_REPLAY_PASS`。

按规范化真实路径（Windows 下忽略大小写）归属在 `tests/device/`（6 条 `.ad`）与 `tests/device-logged-out/`（`logged-out-readonly.ad`）下的全部 7 条官方旅程（含大小写变体）都会从「全部」首页启动或访问 linux.do / NodeSeek，均可能触发站点安全验证或认证弹层。依照 [Live 取证边界](../tests/live/agent-live.md#全局边界)，这 7 条官方旅程统一经 `scripts/sensitive-replay.mjs` 使用受限原子 CLI（`--no-record --json --level digest --config atomic-config.json`，并剥离非 daemon 连接的 `AGENT_DEVICE_*` 环境变量）执行：不录像，不调用 `test`、`replay`、`snapshot`、`screenshot`、`record`、`--out` 或 `--record-video`，也不进入 Replay 的失败截图、WebView 无障碍树、screen refs 或 overflow 分支。执行前整份校验闭集语法与总期限（仅放行既有导航与等待、视口整数 `env` 供 `gesture pan` 代入、白名单公开搜索词 `fill` 与 `is` 检查，以及 `back`、`back --system`、`keyboard dismiss`，拒绝未知命令、任意变量或凭据填充）；`is` 断言严格要求 `success === true` 且 `data.pass === true`（缺失或非真一律按 `COMMAND_FAILED` 失败）；失败清理仍由同一 owner 负责。非官方自定义 `.ad` 目录仍保留 `scripts/run-device-replay.mjs` 的普通 `agent-device test` 与完整回放校验分支。该受限路径依赖已核对的 CLI 行为，升级 `agent-device` 后须重新做隔离合成值的正常与失败泄漏检查，不能只删除 `--record-video` 参数就认定敏感信息安全。

受限回放中的验证页探测采用显式三态（`visible`、`none`、`unknown`）并只查询 App 自有内层控件：仅通过 `agent-device is visible` 检查 `id="login-webview-content"`，确认为 `visible` 后再检查 `id="linuxdo-read-recovery-close"` 区分 `linuxdo-read-recovery` 与 `login-webview-modal`（第二次探测为 `unknown` 时整体返回 `unknown`，不猜测）；两次探测共享单条旅程唯一的绝对截止时刻 `deadlineAt`（`started + plan.timeout`），每次调用 CLI 前重新计算剩余预算，预算耗尽（`<= 0 ms`）时不再调用 CLI 并直接返回 `unknown`（`TIMEOUT`）。绝不使用 `snapshot` 或单独探测已挂载但隐藏的外层 `id="linuxdo-read-recovery"`。仅当 `id="login-webview-content"` 明确返回 `data.pass === false`、`ELEMENT_NOT_FOUND` 或闭集 `COMMAND_FAILED`（`details.reason` 为 `selector_not_found` / `predicate_failed`）时才视为 `none`；设备断连、会话失效、超时、非法 JSON 或缺失布尔 `data.pass` 一律视为 `unknown`。

- **无目标触摸前门禁（`gesture` 与 `scroll`）**：每次下发无目标触摸（`gesture` 或 `scroll`）前先探测验证面板——若为 `visible`，立即停止且不下发触摸，归类为 `BLOCKED_BY_ENV`、`panelState` 为 `linuxdo-read-recovery-intercepting` 或 `login-webview-modal-intercepting`；若为 `unknown`，同样不下发触摸，以探测安全错误码停止并记 `panelState` 为 `unknown`；仅确认 `none` 后才下发触摸。
- **已执行步骤失败绝不改写为 `BLOCKED_BY_ENV`**：`open` 之后的任意失败若无前置探测结论（包含 `wait` 耗尽整条旅程预算或剩余时间归零），一律保留原始错误码并按 `deadlineAt` 做失败后探测——仅当错误码为 `TIMEOUT` 或闭集 `details.reason` 属于等待超时原因（`wait_deadline_exceeded`、`wait_target_absent`、`wait_capture_stalled`、`wait_stable_timeout`）且探测为 `visible` 时记 `linuxdo-read-recovery-after-timeout` 或 `login-webview-modal-after-timeout`；其余非超时失败（例如 `is text` 失败、`ELEMENT_NOT_FOUND`、`wait` 的 `INVALID_ARGS` 或不带超时原因的 `COMMAND_FAILED`）在探测为 `visible` 时记 `linuxdo-read-recovery-after-failure` 或 `login-webview-modal-after-failure`；失败后探测为 `unknown`（包括预算仅剩 `0 ms` 时）一律记 `unknown` 而非 `none`。
- **脱敏产物**：JUnit XML、result.json 与抛出异常仅包含步骤编号、命令名、闭集错误码、闭集 `panelState` 与闭集 `verdict`（`passed`、`手势未验完` 或 `步骤未验完`），保持非零退出，不得写入 WebView DOM、无障碍树、原始 `error.message` 或任意 `details`。

普通通知回放 `tests/device/notifications-readonly.ad` 需要可读取通知的 linux.do 会话。先在目标设备进入「消息 → linux.do」，确认「只看未读」开关可见。回放会依次核对全部、只看未读、再切回全部。匿名会话只能验证账号提示，这三项需在已登录设备验收。

未登录旅程使用独立、无论坛登录数据的 AVD：

```powershell
$env:WZ_ANDROID_LOGGED_OUT_DEVICE = '<logged-out-device>'
$env:WZ_ANDROID_TEST_APK = '<absolute-apk-path>'
npm run test:device:logged-out
```

runner 对所有归属在 `tests/device-logged-out/` 下或文件名匹配 `logged-out-readonly.ad`（忽略大小写，即使复制到其他目录或经 `node scripts/run-device-replay.mjs --replay ...` / `scripts/smoke-android.mjs` 传入设备调用）的旅程，均强制通过 `WZ_ANDROID_LOGGED_OUT_DEVICE` 解析独立未登录设备（不因调用方传入 `device` 而跳过校验）：在任何 `adb` 与 APK 校验前即拒绝缺失环境变量、与 `WZ_ANDROID_TEST_DEVICE` / `WZ_ANDROID_SMOKE_DEVICE` 冲突，或与调用方传入设备不一致的情况，绝不回落到主设备，且禁止在同一批回放中混跑主设备与未登录脚本。不要克隆、卸载或清除主 AVD 来制造未登录状态。该旅程同样复用上述 `scripts/sensitive-replay.mjs` 闭集受限原子路径（仅允许该脚本既有的公开搜索词输入、关闭键盘和固定等待，不允许填写凭据；未知动作在任何设备操作前拒绝）。

### 首页手势完整回归

相关改动按[验证与测试规则](#验证与测试规则)执行以下整套流程；各项共用已核对的 APK 和独占设备输入，不能把一项通过当成整套通过。

1. 核对安装身份、版本与 APK SHA-256；覆盖安装后执行 `APK_SANITY` 和 `tests/device/feed-gesture-priority.ad`。
2. 打开首页，顺序执行下方连续手势矩阵、双向 CANCEL/UP、独立惯性、首页刷新和边界交叉脚本。
3. 核对底栏顺序为「首页、搜索、消息、我的」，第三格使用铃铛 `Bell`，第四格使用 `UserRound`。打开「消息」，执行通知刷新取消脚本，然后返回首页。
4. 按 `tests/live/agent-live.md` 的 `LIVE-FEED-01` 补验首尾边界、点选、分类栏、刷新中切来源/底栏和返回。只读手势验收不改变来源启停/顺序或账号状态。
5. 保存每项通过或未验证范围及设备输入方式；实体手机与鼠标手动操作分别记录，不借用自动注入结论。回收本轮会话和专用临时文件。

首页中段横滑取消的 Native oracle 使用已打开首页、已核对版本与 SHA 的候选 APK；显式选择同一设备和当前 agent-device session：

```powershell
$env:ANDROID_SERIAL = '<serial>'
$env:AGENT_DEVICE_SESSION = '<active-session>'
node scripts/check-feed-pager-cancel.mjs
```

脚本只读取 V2EX 并滚动，在两个方向先证明短横拖确实移动页面，再分别注入系统 CANCEL 和正常 UP。CANCEL 必须完整归位且来源不变；正常 UP 可以按原生速度切至邻页，但最终必须显示一个完整页面。它不安装、不重置数据，也不代替快慢斜滑、刷新及共享正文触摸验收。运行期间不得对同一设备并发发送其他输入或 snapshot。

常见连续手势使用同一设备/session、JDK 和 Android SDK（API 35 platform、build-tools 36.0.0）：

```powershell
$env:ANDROID_HOME = '<Android-SDK>'
node scripts/check-feed-gestures.mjs '<ignored-evidence-directory>' yaohuo
```

来源参数默认 `v2ex`，也可选当前已能稳定读取的 `yaohuo`、`nodeseek` 或 `linuxdo`。脚本从真实列表中段执行 72 组手势：原有 8 类 × 3 种速度 × 2 个方向（横滑归位途中接纵滚、完整横滑、纵向斜滑、纵转横、横转纵、惯性中接横滑、同次回拖和系统取消），另加静止/惯性中/横纵交接后 20% 屏宽的短快滑（80/120 ms、双向）、12% 屏宽短慢拖（800 ms、双向）和惯性中轻点，再加横纵交接后的短斜滑（横移 20% 屏宽、纵移 8% 屏宽，80/120 ms、双向）。每项检查完整页面几何，纵向意图/取消保持来源，短慢拖按原生规则自然结算，完整横滑和短快滑必须换来源；归位期间接纵滚还检查卡片实际位移，轻点必须停止惯性且不打开帖子。末尾可加已有动作名（如 `fling-short-horizontal`，多个用逗号分隔）作紧凑诊断，但最终验收仍运行默认全矩阵。每项先切至「全部」再切回目标来源，避免依赖可关闭的回顶按钮或上次滚动位置。`tests/device/TouchTrace.java` 在 adb shell 内按同一时间线注入连续触摸，不安装测试 App；jar 只写任务专用 `/data/local/tmp` 路径，结束移除。MotionEvent 保留计划采样时间，逐条记录 `actualDispatch,action,sampleTime`，采样时间必须逐项等于请求值；实际注入调用时刻单独用于漂移检查，超过 50 ms 时停止并报告输入无效。不能用注入调用时刻重写采样轨迹，也不能把延长后的慢拖当作短快滑；该检查不衡量 App 消费或画面呈现延迟。结果只保存动作、来源、bounds、计划采样时间与实际注入调用时刻，不保存列表正文。来源进入验证页、列表未加载或用户同时触摸设备均不能作为手势 verdict；测试期间独占设备输入。该矩阵仍须配合下面的惯性、刷新 oracle 和 `LIVE-FEED-01` 的首尾边界、点选、刷新交叉与页面返回。

首页惯性另从已打开的首页运行，沿用以上显式设备与 session：

判断慢拖手感时区分实际跟手位移与松手结算：短慢拖可以自然回弹，长慢拖超过原生阈值应换页。尤其检查「先纵滚再横拖」，不能沿用上一段被取消手势的按下位置。需要诊断时在本机记录 MotionEvent、页面进度和归位输入，临时日志不得进入补丁或最终 APK；完整矩阵仍是 canonical owner，自动注入不代表物理触感。

```powershell
node scripts/check-feed-fling.mjs '<ignored-evidence-directory>'
```

脚本重新选择 V2EX 首屏，执行 120 ms 快甩并比较松手后两个时刻的列表内容，独立断言拖动确实发生、松手后仍继续移动。需使用有足够静态条目且无加载遮罩的页面；截图采样排除导航栏、滚动条和悬浮操作，不能用于有大面积动态图片的列表或证明所有速度、设备性能均正常。仅验证「甩动后还能横滑」不能代替该惯性 oracle。

首页刷新在浅色主题、已登录且可读取的妖火列表执行：

```powershell
node scripts/check-feed-refresh.mjs '<ignored-evidence-directory>'
```

检查 50/100 px 短拉、长拉后系统 CANCEL、回拉、下拉中横移及下一次正常刷新。先确认指示器实际出现，再核对收起与完整页面；像素探针适用浅色静态列表，若中央正文有同色内容，需人工核对截图，不能放宽阈值冒充通过。

刷新尚未结算时的切站和底栏返回使用同一脚本的 `interruptions` 模式：

```powershell
node scripts/check-feed-refresh.mjs '<ignored-evidence-directory>' interruptions
```

该模式要求松手 1 秒后仍能确认刷新圆圈，快网络导致前置条件不成立不能计入通过。模拟器可临时使用受控的蜂窝延迟，操作前记录 Wi-Fi、移动数据与 latency，结束在 `finally` 恢复原值；不改账号或服务器代理。[Android Emulator 官方控制台说明](https://developer.android.com/studio/run/emulator-console) 指出 `network delay` 仅作用于 Ethernet/Cellular，36.5 起默认 Wi-Fi 走 netsim，不能只设置该参数就声称已模拟慢 Wi-Fi。

首页边界交叉从已加载的完整列表执行；要求所有一级来源标签可见，「全部 → 已读」中有既有阅读记录：

```powershell
node scripts/check-feed-boundaries.mjs '<ignored-evidence-directory>'
```

按当前来源顺序验证首尾页快慢向外滑；每次碰边界后，反向短滑 20% 屏宽、120 ms 必须切至邻页，再向原方向短滑必须返回边界页。首屏向右、末屏向左本来就没有相邻页，向外不切页不能单独作为拦截 Bug。其余用例覆盖列表顶部和实际尾部双向斜滑、双指后恢复单指、快甩后点远端 Tab、二级栏横滑及切底栏返回。尾部固定选择「全部 → 已读」的有限列表，并确认「已经到底了」；不要在未筛选的来源中追逐自动追加的帖子，也不为准备数据打开未读帖子。已读为空时脚本明确停止，首尾斜滑记为 `NOT_VERIFIED`；末尾添加 `interactions` 可独立运行后四项交互，不代替完整边界验收。末尾添加 `rail` 只诊断四站分类栏：要求四站启用、存在溢出分类，逐站验证双向位移、两端继续拖动不换来源及点击隐藏分类，结束回到「全部」。分类不溢出或来源验证页遮挡时前置条件不成立，不计入通过。连续手势矩阵仍使用长列表验证中段。刷新尚未结算时切来源/底栏仍按 `LIVE-FEED-01` 单独取证，不能用正常切页结果代替。

`rail` 后可再指定 `v2ex`、`linuxdo`、`nodeseek` 或 `yaohuo`，用于独立重放中断来源。反向拖动先验证实际回移，再继续拖至起点检查边界，不假定两次等距输入必然抵消原生惯性。

通知刷新取消另在浅色主题、「消息 → 全部」、列表顶部运行，沿用以上显式设备与 session：

```powershell
node scripts/check-notification-refresh-cancel.mjs '<ignored-evidence-directory>'
```

脚本先等待聚合通知进入 data、empty 或 partial 终态，排除首次加载圆圈，再使用已安装的 `pngjs` 读取原生截图，证明下拉指示器出现，验证 CANCEL 后 1 秒内收起、下一次正常下拉在 60 秒内结算。证据目录必须 ignored；不打开消息、不标已读。当前像素探针适用于已验的 1080×2400 与 1264×2780 浅色 viewport；其他布局需先核对截图与探针范围，不能把「未拉出指示器」算作通过。

`npm run smoke:android` 在覆盖安装后的第一次启动前写入日志 marker，只检查有界启动窗口、前台包名、崩溃、ANR 与 RedBox，形成 `APK_SANITY`；随后 Replay 独立形成 `DEVICE_REPLAY_PASS`。二者都不等于真实来源当天数据或全部功能通过，也不授权任何远端写操作。

### Android Perfetto 分析

Perfetto 用于独立归因；普通 Release 性能计时另跑。本机已安装的官方 skill 位于 `C:\Users\ljx\.codex\skills\perfetto`，使用其中的 `bin/trace_processor`，Windows 通过 Python 调用。其他机器先按 [Google 安装说明](https://github.com/google/perfetto/blob/main/docs/getting-started/using-ai.md) 安装并固定来源版本；不默认该本机路径存在。

本机另按需安装 [Google Android skills](https://github.com/android/skills) 的 `android-profiler`、`anr-audit-and-fix`、`r8-analyzer`，固定来源修订 `5815d27fda564aa9f07ebdcb5e57ed3e8d904e0d`，位于同一用户 skills 目录。原文及资源保持上游字节，附仓库根 LICENSE.txt；没有安装 Compose 迁移等无关技能。新技能可在后续对话自动发现，本轮通过读取安装后的 SKILL.md 使用。

`android-profiler` 用于系统 trace、同窗口线程状态与唤醒链分析，先核对数据完整性、PID/UPID 和平台干扰，并区分 SQL 事实、推断与证据缺口。`anr-audit-and-fix` 仅处理真正的阻塞/ANR 风险，不能把普通慢帧当 ANR。`r8-analyzer` 的配置建议先与当前 Expo/AGP 和既有保留规则核对；本项目当前没有为获取分析分数临时升级 R8 或修改生成的 settings，不构造未实际生成的分数。

Android skill 自带 trace_processor 当前为 v58.3，既有项目入口为 v59.1，二者 RPC API 均为 14。为保持已有查询可比，项目实验继续使用下面的既有入口并记录实际版本；不改第三方 skill 的文件，也不混用两版标准库的列假设。Windows 命名 session 用前台运行方式，结束只关闭自己的 session。官方示例的清数据、卸载或其他与本项目保留状态规则冲突的操作不执行。

从官方仓库固定版本取得 `tools/record_android_trace` 后，使用项目配置录制。下例在工作区执行，`TRACE` 替换成 ignored 目录内的新文件路径，录制开始后执行待测动作；冷启动必须覆盖进程创建之前，普通静置与切页分别采集。配置只有 15 秒，不用于长时间 heap 观察。

默认配置保留 `view`、App atrace、sched 和 FrameTimeline，不启用 `gfx`。本机 API 35 的 guest GL encode marker 会显著增加追踪计时成本；只有确需 GL 命令细节时，在 ignored 配置副本添加 `atrace_categories: "gfx"`，并单列侵入性诊断。去掉 gfx 后仍有 HWUI marker 和 HPET 开销，不能将较轻 trace 的帧时作为 App 提速；具体宿主链路核对见[性能与回归踩坑手册](performance/README.md#测量方法与分析踩坑)。

`Trace started` 只证明录制命令已启动，不能证明 App atrace 已完整覆盖。自动触发时先预留 2 秒，再开始启动或页面动作，并在结果中核对实际覆盖；四页动作各保留 3.3 秒时，将配置复制到 ignored 证据目录并延长至 20 秒，冷启动归因使用 30 秒。若缺少进程创建、首个转场前段或完整帧，只分析已覆盖区段，不将空结果记成零耗时，也不据此直接修改 profileable 或运行配置；历史补录结论见[性能与回归踩坑手册](performance/README.md#测量方法与分析踩坑)。

```powershell
python .codex-tmp/perfetto/record_android_trace.py --serial emulator-5554 -c scripts/performance/android-app.pftxt -o TRACE -n
python C:/Users/ljx/.codex/skills/perfetto/bin/trace_processor --version
python C:/Users/ljx/.codex/skills/perfetto/bin/trace_processor server unix --name wz-android TRACE
```

Windows 的 server 在前台保持运行，在另一个终端查询，完成后关闭自己命名的会话：

```powershell
python C:/Users/ljx/.codex/skills/perfetto/bin/trace_processor query --remote wz-android -f scripts/performance/android-app.sql --format csv
python C:/Users/ljx/.codex/skills/perfetto/bin/trace_processor server kill wz-android
```

先核对 `stats` 中的 error/data_loss、目标 PID、实际 slice 覆盖和 FrameTimeline 行是否存在。空结果不解释为耗时为零；有多个 PID 时分开查询。父子 inclusive slice 不能相加为 CPU，CPU 以调度 Running 区段为准。帧必须按同 token 与同窗口归因，切页保留下面规定的完整晚帧窗口。固定标签见原生诊断章节；默认不采集完整 logcat、响应、Cookie 或草稿，不将 trace 上传外站。

连接等待或 TLS reset 使用 `scripts/performance/android-tls.pftxt`，它是独立的 250 秒归因配置，采 TCP state/reset/retransmit、sched 与固定 WzStartup/WzNetworkProxy 两 tag，不含业务正文。原始 trace 仍可能带内核地址元数据，只保留在 ignored 目录，不上传。API 35 与 trace_processor v59.1 已完成设备 proto smoke、完整录制及 SQL 重放；其他内核先确认 tracepoint 可用，缺事件不能记为零等待。该配置不提供 FrameTimeline，不替代切页配置。

```powershell
python .codex-tmp/perfetto/record_android_trace.py --serial emulator-5554 -c scripts/performance/android-tls.pftxt -o TRACE -n
python C:/Users/ljx/.codex/skills/perfetto/bin/trace_processor server unix --name wz-android-tls TRACE
# 在另一终端执行，结束后只关闭自己的 session。
python C:/Users/ljx/.codex/skills/perfetto/bin/trace_processor query --remote wz-android-tls -f scripts/performance/android-tls.sql --format csv
python C:/Users/ljx/.codex/skills/perfetto/bin/trace_processor server kill wz-android-tls
```

SQL 可重复执行，动态读取 build/processSession、UPID/UTID，并输出健康、连接候选、TLS 线程状态覆盖与 failure/cancel 的安全投影。先核对预期进程和动作首尾、日志 tag、事件可用性、unfinished TLS 与 coverage；没有匹配进程、零候选或多个候选均为证据缺口。SYN_SENT 可能早于 autobind，端口由同 socket 生命周期后续状态解析，遇 CLOSE 或下一次 SYN 后不再复用。成功 h2 调用最终 acquired 的连接也可能不同于新建候选，不能只凭端口不同判错。状态窗不是线上 RTT；线程 sleep 不指定具体等待；TLS 成功后的 send_reset 不证明握手 reset。带 trace 的冷启、journal 读取与人为间隔不混入普通 Release 性能对照；历史 TLS 归因与未复现边界见[性能与回归踩坑手册](performance/README.md)与[待处理项](code-cleanup-map.md)。

本机 Emulator 36.5.11/API 35 的同主 AVD A/B/A 已确认默认 Netsim 存在额外连接等待，见[性能与回归踩坑手册](performance/README.md#测量方法与分析踩坑)。当前仅该主 AVD 保留官方 legacy Wi-Fi 参数。需要复现此启动方式时，先按保留数据规则核对安装身份、正常关闭原 AVD、确认原 QEMU 已退出，再执行以下命令；不并行启动同一 userdata，不修改全局 SDK feature 文件。启动后再次核对 UID、firstInstallTime、APK SHA、IME 和实际登录状态。去掉最后两个参数即可回到默认后端；切换不代表修复了旧 TLS reset。

```powershell
Start-Process -FilePath "$env:LOCALAPPDATA/Android/Sdk/emulator/emulator.exe" -ArgumentList @('-avd', 'WZ_Pixel_API_35', '-no-snapshot-load', '-no-snapshot-save', '-feature', '-WiFiPacketStream') -WindowStyle Hidden
```

### 冷启动对照

启动 runner 分别记录首批可读内容与完整首屏终态，必须等待 `feed-terminal`，最多 35 秒。缺少该标记的旧 APK 不兼容新 runner；不能将仅有 `feed-content` 的部分成功当作完整请求已结束。

AVD 真实重启后也可能由 Expo TaskBroadcastReceiver 先创建后台进程，数十秒后才首次打开 Activity。Native elapsed 是进程年龄，不能把这段尚未发起 Activity 的空闲时间当作界面启动阻塞。此路径单列为后台预起后的首次 Activity，以同次 ActivityManager START/Displayed 与对应 JS 阶段核对；普通进程冷启继续 force-stop 并要求 LaunchState=COLD。非 COLD 样本保留原始 launch 回执后拒绝，不能改名充当冷启，也不为测量禁用 receiver 或清除任务/资料。

本地冷启动性能与外站读取分开评价。优先检查进程→JS、JS→React、本机资料/身份恢复、导航与实际首帧，以及主线程长帧；线上首批帖子耗时只用于读取功能观察，不能据此判断 App 初始化快慢。`page-ready` 是正常导航与当前页面布局共同完成后的逻辑标记，实际首帧须从原生帧呈现证据独立核对。启动恢复错误页布局也会隐藏 Splash，但不记录正常 `page-ready`，不能混入正常冷启动样本。下面的普通入口工具默认会读取已启用的外站，不提供离线开关；本地问题优先复用现有 trace 与受控测试，不反复请求外站作性能对照。需要零外站实验时，只隔离最终传输边界，并核对 Native 图片/WebView 等通道；不得预读或 mock 掉生产本地初始化。

启动结构验收应核对导入阶段零默认 UA Native 读取、保存身份与 ReaderData 并行恢复，以及正常页面就绪后才安排导出清理。默认 UA 首次按需准备与 HTTP 读取分开记时；V2EX 和已有保存 UA 的来源不等待其他站准备，图片出网 UA 由真实 Native owner 核对，音视频需在真实 source/key 创建前准备完成。四站开启时，首页初始「全部」只构建当前与一个相邻来源，共两个完整 scene，远端访问和连续手势仍按既有 Feed owner 独立验收。Account 保存 UA 与 legacy 恢复故障使用受控 fixture 验证旧键保留、可见「重试启动」及恢复后的身份；不得清设备数据或登录态制造故障。对应行为 owner 见 product map，固定结构减少不等于首帧或偶发慢启动已改善。

立即返回网络失败会改变错误页与 WebView 回退时序，不能作为未受干扰的首屏对照。受控传输应等待原请求取消，并记录等待区间；从 trace 核对首个 App buffer 呈现前没有请求结算或回退 WebView 创建，缺少可核对的等待结束记录时标为 `NOT_VERIFIED`。报告保留内核进程起点与 App 标记起点，两者不能混称；覆盖安装首启单列，同包相邻普通样本只重启进程，切包后的首启重新单列。

原生启动图和 React 占位共用 `modules/forum-platform/android/src/main/res/drawable-xxxhdpi/reader_app_icon.webp`。`expo-splash-screen` 配置的 `assets/splashscreen.xml` 引用该资源，React 通过资源名 `reader_app_icon` 加载。首次从旧生成工程迁移时使用干净的 prebuild，防止 App 资源目录中的历史同名副本覆盖库资源。WebP 是 `assets/icon.png` 的无损副本。更新图标时同步转换并核对解码后的 RGBA 像素一致，可用 Pillow 的 `image.save(path, lossless=True, method=6, exact=True)`。启动图在原生 288 dp 画布中居中显示 200 dp 图标，两种入口均需核对显示尺寸。缩包验收比较同签名、同 ABI 的 release APK，确认只保留一份 `reader_app_icon`，并排查重复的 `assets_icon` 或五档 `splashscreen_logo` 位图。

使用相同配置的 Release Hermes 测试包，先按覆盖安装规则确认签名、APK SHA 与 firstInstallTime，再执行：

```powershell
node scripts/check-cold-start.mjs --serial <serial> --apk <匹配的本地APK路径> --output .codex-tmp/<任务目录>/startup-results.json
```

输出父目录须已存在，文件必须是 `.codex-tmp` 内的新路径。默认三批、每批十次；工具不安装或清数据，只 force-stop 指定 App 并通过 launcher 启动。每轮校验 COLD 启动、新进程身份和阶段所属 buildId，以进程启动以来的 Native 单调毫秒记录 `page-ready`、本机恢复及首批 Feed；`TotalTime` 单列为系统显示指标，不与 Native 毫秒相加。Feed 空态、失败和三十五秒内缺少内容阶段不补零，不算帖子成功。各轮等本轮内容终态或采样截止后再间隔五秒，保持请求波顺序执行。工具仅读取当前 PID 的 `WzStartup` 与 `WzStartupSummary`。原生在 `page-ready` 和 `feed-terminal` 均已记录后输出一次进程摘要，采样工具用相同 buildId 和进程身份的摘要补齐丢失的单条阶段记录。

首次覆盖安装、旧版迁移和设备重启后的启动单独观察，不纳入普通冷启动。前后保持来源设置、资料规模、设备、电源状态和构建类型一致；计时期间不运行构建、测试、Hermes sampling 或其他设备操作。报告三批中位数、p90、最慢值，以及首次详情/公式/编辑器和通知/深链接的独立结果；页面就绪信号不能代替实际交互或首批帖子。退出、缺少页面就绪、构建或安装身份变化立即停止并保留结果。原生图标视觉必须使用 Release 包检查，开发客户端不作效果证据。

常规构建使用 Expo 默认 Metro 配置，不全局开启 `inlineRequires`；`index.ts`、`App.tsx`、`src/app/AppComposition.tsx` 保持原有求值顺序，保留启动注册与 Splash 初始化。真实生产 Metro/Hermes 转换后的四步冷启顺序与后台任务依赖延迟由 `tests/tooling/startup-inline-requires.test.ts` 验证；历史 `inlineRequires` 对比实验结论见[性能与回归踩坑手册](performance/README.md#已证伪与已否决路线总表)。

### ReaderData SQLite 升级验收

首次迁移中的旧设置 I/O 拒绝或 3 秒超时须停止迁移、保留旧键并保持 marker 未推进；恢复 I/O 后重试须恢复非默认设置及全部主数据。缺失或约定损坏格式仍按兼容规则验收，不能用它们替代读取失败。对应最低层 owner 为 `src/platform/storage/readerDataStore.test.ts`；以下隔离设备流程另行取得设备证据。

投票 journal 的独立设备验证复用同一隔离 runner：`node scripts/run-reader-storage-device-proof.mjs --serial <serial> --build --journal-only --output .codex-tmp/<新文件>.json`。也可传匹配源码的 `--apk` 替代 `--build`。该模式不 seed 或删除数据库，以唯一 token 隔离投票账号，验证并发/超过 32 条/严格迁移/损坏阻断/ReaderData 导入清空隔离，随后 force-stop 重开并核对已知和未知结果；恢复原 ReaderData 并删除本轮 fixture 后才通过。它仍只接受既有允许的 ReaderStorage 专用 AVD，不能改用于保留真实账号的主设备。

该模式同时经过真实 action/client/request：最终合成 transport 前用第二 SQLite 连接确认 claim，网络请求仍 pending 时 force-stop，重开必须保留未知并拒绝再次发送（transport 次数为 0）。终端不访问原站，不创建真实投票。

`--sidecar-only` 与 `--journal-only` 互斥，使用同一构建和输出参数。分别运行 settings read、cleanup remove、cleanup keys 挂起的 seed→启动→新进程验证，共九阶段；只 gate 对应 AsyncStorage 操作，SQLite 使用真实实现。该模式会写入专属 fixture，已有隔离状态须用 `scripts/review-proof-checkpoint.mjs` 的 `withProofCheckpoint` 包围，完成后核对白名单数据库、各 WAL/SHM 及独立逻辑快照还原。

只使用隔离的 API 30 存储机 `WZ_ReaderStorage_API30_20260910` 和 API 35 专机，分别使用 Google APIs x86_64 的 API 30 / 35 系统镜像。storage runner 读取实际 SDK，核对对应的精确 AVD 名称；名称与镜像版本不匹配时拒绝运行，无需额外 CLI 参数。先完成 fresh prebuild；不在主登录设备运行 fixture，不卸载或清数据。使用同一测试包覆盖安装第二台隔离 AVD：

```powershell
npx expo prebuild --platform android --clean --no-install
node scripts/run-reader-storage-device-proof.mjs --serial <隔离serial> --build --output .codex-tmp/<任务目录>/sqlite-api30.json
node scripts/run-reader-storage-device-proof.mjs --serial <另一隔离serial> --apk <上一步保留的reader-storage-proof.apk> --output .codex-tmp/<任务目录>/sqlite-api35.json
```

Runner 在临时 Gradle overlay 中选择 `dev/reader-storage-proof/index.tsx`，编译 Release Hermes 并仅为隔离取证开启 run-as；生产入口没有故障开关。每轮 force-stop 后以唯一 token 启动。回执必须匹配请求的 mode、profile 和构建身份，启动至回执期间 PID 须稳定。重开后须取得新的 processSessionId。runner 同时核对安装身份，只保留脱敏回执。覆盖普通、6000 条收藏/历史组合、5002 条历史、大行及超 5 MiB 旧数据，逐字段和顺序核对；在提交前后、部分/全部删除旧 key 后暂停，由外部进程终止再恢复；清理失败后写入新设置再重启，验证不回退旧快照。真实 SQL trigger 验证历史/收藏原子回滚，第二连接持锁验证 3 秒等待，EXPLAIN QUERY PLAN 核对时间索引。

`--seed-only supported` 在专属 SQLite 子目录和独立命名的 AsyncStorage 中准备迁移前数据。首次使用新版存储、复核、后台通知或 Gallery 验收时，先在允许的隔离 AVD 上运行新版存储验收，建立并迁移这份私有夹具。重跑会核对夹具数据库的 `application_id`、私有键值存储及运行身份。正式入口读取自己的资料库，不能用这份 seed 测量生产包的冷启动。迁移和清理 trace 的 `elapsedMs` 使用单调时钟。输出须为 ignored `.codex-tmp` 下的新文件。

### Mock 数据与媒体压力测试

使用 `package.json` 支持的 Node 版本，停止本轮构建和其他压力采样后执行：

```powershell
npm run test:performance
```

命令串行执行 `tests/integration/performance/` 的真实生产数据、列表、正文、编辑器和诊断 owner，以及阅读上报 runtime，再运行账号验证、隐藏浏览器队列、搜索候选、重复发送、媒体回收、导航生命周期、来源查询清理、发帖/编辑、附件上传、通知轮询和更新下载的 UI owner。直接扩充既有 canonical 测试文件的部分也包含该 owner 的普通行为回归；总通过数不是新增压力用例数。输入全部为合成数据：数据库使用真实 SQLite 引擎（ReaderData 为临时磁盘库，主题草稿为内存库），图片使用合成 URL/兼容渲染 adapter，写入只到受控 HTTP 边界，不连接原站或读写设备资料。它不启动模拟器、不安装 APK。

规模包括 5000 条历史及对应收藏/关注、5 MiB 拒绝与回滚、50000 条列表、1000 图/5000 段正文、1000 次 SVG 突发、10000 个图片元数据、128 KiB 编辑器全文和 256 个图片引用、连续输入/发送与 8000 多次媒体回收注册。断言内容、顺序、分页、去重、容量、并发上限、迟到回调与资源释放；时间作为观测值输出，不设桌面墙钟门槛。真实 DOM 快照轮次与其他工作负载的预热/采样次数分别见输出；少量样本的 p95 接近最慢值，初始化和冷重开单次观测不作稳定比较。

补充生命周期压力的 owner 与范围如下；虚拟时钟和受控请求用于验证并发、状态与资源上限，不作为真实耗时样本。

| Owner | 负载与断言 |
| --- | --- |
| `tests/ui/account/session-controller-browser-flow.test.tsx` | 两站三轮共 150 个 GET fallback（132 成功、18 排队取消），慢首请求不被抢占，三档优先级各自 FIFO、旧完成回调不生效；排空即时调度后仅增加两个 active deadline，每轮回到初始计时器数量。write 仅为队列优先级，不发送真实写请求。 |
| `src/platform/query/discourseReadingRuntime.test.ts` | 三轮各 8 个 Topic 加一个新账号会话，在慢发送下验证 60 秒批次上限、正常排空、超过 100 秒的积压丢弃、未知结果不重传和换账号取消；最多一个在途，结束零 timer。上报 sender 使用受控 Promise，不连接原站。 |
| `tests/ui/app/app-navigator.test.tsx` | 20 次挂载/卸载、四站 80 次入栈与返回、40 次 tab 切换；真实 Navigator/deep-link hook 的 route 状态与监听清理，旧 initial URL 不影响新实例。Topic 页体复用有状态 fixture，不代表真实正文或 Native 转场。 |
| `tests/ui/app/content-source-query-cleanup.test.tsx` | 单个真实 QueryClient 连续 20 轮，每站 100 个缓存及总计 200 个 pending 读取；重排不取消，停用只清该站与旧聚合，再启用不积累旧缓存，账号事实保留且所有读取最终结算。 |
| `tests/ui/topic-composer/topic-composer-performance-stress.test.tsx` | 三站新建及编辑各 60000 字符正文、100 次标题修改、300 次发布/保存点击，经过真实页面、controller、adapter 与 SQLite；明确失败后保稿重试、重开及旧 Bridge 回调隔离。WebView 与 HTTP 为受控边界，不代表真实上传或写入。 |
| `tests/ui/topic-composer/topic-draft-controller.test.tsx` | 同一 controller 连续 20 轮、800 次选择操作、440 次主动上传重试；100 次模拟 HTTP 覆盖成功、取消迟到及明确拒绝，60 个附件最终成功并移除。核对实际串行上传、未知结果未经确认不重传、SQLite 引用与文件删除记录一致；原生选图、文件和图片预处理使用该 owner 的边界替身。 |
| `tests/ui/notifications/notifications-performance-stress.test.tsx` | 三站累计 739 次 HTTP、149 次真实 worker。NodeSeek 24 次前后台切换、192 次刷新及身份/来源失效；linux.do、妖火各 20 轮和 4 次换身份，分别核对权威未读总数、HTML 两页去重与投递过滤。慢列表合并、迟到结果隔离、卸载后订阅释放走真实调度链。 |
| `tests/ui/more/app-update-runtime.test.tsx` | 50 轮暂停、恢复和重挂载，10000 次有效进度、5000 次暂停后回调及前轮任务迟到回调，每轮 100 次下载/恢复与 100 次暂停；单写入者、按模拟文件偏移恢复、元数据写入有界和最终仅调用一次模拟安装器。 |

真实 1/25/100 MiB 下载及受控 EIO/ENOSPC 使用上文 `--platform-exports` / `--platform-file-faults`，分别记录实际运行结果。合成更新字节计数不等于真实 APK 吞吐，provider 错误注入不等于耗尽设备分区。

失败保留输出 seed，分别重放 Vitest 的 `--sequence.seed=<seed>` 和 Jest 的 `--seed=<seed>`，再执行默认随机轮。结果属于 `UNIT_PASS` / `UI_PASS`，只能证明 JS、React、DOM 和宿主 SQLite；不能当作 Android 帧率、图片下载/解码、GPU、PSS、低端机或后台长时间运行证据。

设备图片沿用上方图片运行时 Native 验证。`NetworkImagePressureInstrumentedTest.largeDecodedImagesRemainCorrectAcrossTwentyRecycledWindows` 在独立 instrumentation 进程使用合成 4096×2048 PNG，在 8 个 ImageView 上连续回收 20 轮，每轮包含一个 2048×1024 预览目标和七个 512×256 正文目标。真实 Expo Source→Glide 软件解码逐轮核对尺寸、像素、显示与 160 次独立请求；只禁用本次请求的缓存，不清全局缓存。输出每轮耗时、bitmap 分配字节与进程 PSS 离散采样；PSS 包含整个进程，不能等同于图片独占内存、连续峰值或泄漏证明，也不覆盖 GPU 和 App 滚动帧率。正式性能对照继续按下节执行。

原生音视频使用 `dev/media-pressure-proof/index.tsx`，仅在支持的 API 35 专机运行。先用已有 FFmpeg 生成本机测试图案和正弦波，再调用现有隔离构建 helper；不要下载媒体或连接论坛：

```powershell
node dev/media-pressure-proof/generate-assets.mjs <ffmpeg可执行文件>
node --input-type=module -e "import {buildDeviceProof} from './scripts/device-proof-build.mjs'; console.log(JSON.stringify(buildDeviceProof(process.cwd(), {name:'media-pressure', entryFile:'dev/media-pressure-proof/index.tsx', scheme:'wzmediapressure'})));"
```

按本节安装身份规则检查签名、安装时间和资料隔离，保存输出 APK、buildId 及本次构建的 R8 mapping/Hermes source map 后覆盖安装。短路径 workspace 必须同时复制 `.codex-tmp/media-pressure-assets`，不能只同步 tracked 文件。随后执行：

```powershell
node scripts/run-media-pressure-device-proof.mjs --serial <隔离serial> --apk <刚构建并已安装的APK> --build-id <buildId> --output .codex-tmp/<全新目录>
```

Runner 不构建或安装；它核对已安装 APK SHA、UID、首次安装时间和 Release Hermes 进程身份，执行至少 20 轮且不少于 180 秒。使用真实生产媒体组件及 Native player，覆盖音频/视频互斥、播放推进、seek/pause、音频行回收保留进度、视频回收重建、原生全屏中回收内联行，以及实际 HOME 后暂停和返回不自动续播。全屏沿生产 gate 继续播放；每次回收后保留至少 600 ms、同一 Native player 位置推进至少 0.3 秒，并保存 hold 前后两张全屏图，须人工核对实际画面变化。网络被隔离，媒体仅从本地 asset 读取。每轮断言 player release 与观察订阅结算，保留 Native 状态、错误和 PSS 离散采样；release 次数不能证明 native heap 无泄漏，播放进度或两张截图不能证明每帧无卡顿或实际出声，实际声音与物理设备表现另报。结束后关闭本次 session，恢复正常入口的同签名 APK 并核对首次安装时间、冷启动和资料保留。

### Release 性能回归

模拟器性能采样前先完整重启同一台 AVD。每个正式候选覆盖安装后，先核对包名、版本、签名、实际 `base.apk` 的 SHA、UID 和 `firstInstallTime`，记录 `/proc/sys/kernel/random/boot_id`。对目标 serial 执行 `adb -s <serial> shell cmd package wait-for-handler --timeout 60000`、`adb -s <serial> shell sync`、`adb -s <serial> shell svc power shutdown`，让 Android 完成关机，再确认原 emulator 和 QEMU 进程退出。使用 `-no-snapshot-load -no-snapshot-save` 启动原 AVD，待 `sys.boot_completed=1`、开机动画结束、系统稳定，确认新的 `boot_id`、原安装身份和实际登录态，再开始测量。若刚安装配套 instrumentation，重启后也要核对它的 APK 实物。每组对照沿用相同的启动与等待条件。

主登录态设备使用 `WZ_Pixel_API_35`，保留原数据和网络启动参数。禁止通过快照恢复、切换 AVD、wipe data、卸载或清除 App 数据来准备样本。安装身份或登录态异常时停止设备变更。模拟器卡死时也沿用该重启流程。

正式门槛使用与当前 revision、APK SHA、PID 和主登录态 AVD 匹配的 Release `FrameTimeline/gfxinfo` 与 `meminfo`。返回呈现的普通批用轻量 Perfetto 同时记录输入与 FrameTimeline。核对每次切页或返回后的首页可读，仍打开的站点验证浮层按验证场景留证。加入调度、视图、渲染或堆采样的详细轨迹、Hermes sampling 以及录屏各自单独运行。每个页面把首次挂载与预热路径分开统计，PSS 以同一 PID 的 Feed 静置基线计算增量。历史基线、诊断对照与验证结论见[性能与回归踩坑手册](performance/README.md#已保留的量化结论与现行取舍)。

比较两份 APK 时，保留各批宿主 CPU 采样、同时运行的构建或其他模拟器、进程起点与实际刷新周期。若早晚结果相差很大，可在相邻的安静时段换回旧包，再测候选包，保持帖子、手势、冷暖访问顺序和取样方式一致。分别报告候选是否达标、两版同条件下的差值。测自然驻留时用系统侧 `dumpsys meminfo --local -s` 连续观察，最后再做会请求 App GC 的常规 `dumpsys meminfo`。两种采样分别注明时点和增量。

重图返回用 `python -B scripts/performance/android_fluidity.py returns <动作.json> --trace <帧轨迹> --processor <trace_processor>`。动作 JSON 记录已核对的 `apkSha256`、实际 `hz` 和每次 Back 的 `records[{commandMarkerNs,pid}]`，时间基准使用设备 BOOTTIME。每十次报告 Back-UP 至首个在 Back 之后开始绘制的 MainActivity 帧实际呈现的 P50/P95、历史实际帧开始间隔估算、目标应用 VSync 相邻的超期对、实际呈现最大间隔、显式 dropped 与未闭合帧。重复挂到同一显示时刻的缓冲区只算一次实际呈现。逐次核对 SurfaceFlinger 和 App 的目标时间间隔、预期预算及 `fixedHzVerifiedRounds`，观测出混合频率或有效间隔不足的批次不能用指定 Hz 判过。核对样本覆盖后，用三批 P95 ≤50 ms 且相邻超期为零验收。单独的可交互试验可在动作记录加入 `searchVisibleAfterTap`，以 Back 后一次点按确实出现 Search 输入框为据，只报告已测试的响应时点。

`missedTargetPairDetails` 列出每对连续超期的目标、开工与实际显示时刻。`signedPresentationDeltaMs` 按目标先后相减，负数表示显示顺序相反，0 表示两个缓冲对应同一显示时刻。只有 `adjacentInPresentationOrder` 为真时，两次显示之间没有其他新画面。丢弃的缓冲区没有可用的显示时刻。

输入法、弹窗等独立窗口使用 `python -B scripts/performance/android_fluidity.py windows <动作.json> --trace <帧轨迹> --processor <trace_processor>`。动作文件沿用 `apkSha256`、`hz` 和 `records`。每条记录提供动作名 `name`、设备 BOOTTIME 纳秒区间 `startNs`、`endNs`，以及同轮轨迹中生成该图层的 `pid` 和完整 `layerName`。一次键盘动作可分别分析输入法、系统动画层和应用窗口。统计只计入区间内已确认的独立呈现时刻，右端点除外。`droppedFrames` 按提交帧的开始时刻归属。`partial` 报告已确认和未能归因的帧数。目标图层缺失、身份有歧义或轨迹丢失时返回 `unknown`。呈现间隔可能包含画面静止时间，判断动画是否停顿还需同轮像素证据。视频 `SurfaceView` 的独立呈现也受 FrameTimeline 的采集能力限制。[Perfetto FrameTimeline](https://perfetto.dev/docs/data-sources/frametimeline)

要区分已提交画面与看得到首页的时刻，在独立试验使用 Android 15 的 `screenrecord`。保留同轮 Back-UP、Topic 与稳定 Feed 两张参考图，在两者明显不同的区域运行 `python -B scripts/performance/android_return_pixels.py --help` 所列命令。录像使用 Winscope v2 的设备时钟对齐，报告第一次可辨识 Feed 的采集帧和上一采集帧。录像和测试点击均与普通性能批次分开。返回统计优先用原生 Topic pop 动画起止，详细轨迹还可标记 RNS 首个进度到完成回调的区间。轻量轨迹缺少这些信号时，只报告真实覆盖和 Back 后固定时间窗。跨边界、后续点击与转场内超期分别计数。[AOSP 录像时钟格式](https://android.googlesource.com/platform/frameworks/av/+/refs/heads/master/cmds/screenrecord/screenrecord.cpp)

对于每次手势有 `IntendedVsync/FrameCompleted/FrameDeadline` 的原始采集，运行 `android_fluidity.py scroll <动作.json>` 可复算上下行 P95/P99、35/50 ms 长帧、目标周期超期与三个 PSS 样本。`cycles` 逐进帖、逐次下上往返输出，可按同一圈次对照约定的动作量，额外往返单列。PSS 必须注明每次退帖前实际动作数。加同轮 `--trace` 和 `--processor` 可用真实 DOWN/UP 和主线程滚动回调区分手指按住、松手后继续滚动、最后一次移动后至少 100 ms 的观察静止区段。缺少事件的动作保留在 unknown。离线统计边界通过 `python -B tests/tooling/test_android_fluidity.py` 验证。

`longAppFrames` 可定位到一次访问中的具体手势。它列出从目标 VSync 到完成耗时 ≥50 ms 的每一帧、该帧的系统预算，以及采集到的 UI、渲染线程、GPU 完成时间段。各段为两个标记之间的墙钟时间，命令提交到 GPU 完成也包含排队。`actionsWithFrameAtLeast50Ms` 对同一手势只计一次。同一目标帧出现在同方向的重叠窗口时只计首次。想判断画面是否一直停在同一位置，使用下文的实际呈现和像素回放。

要量出用户能看到的位置停顿，在独立轮次录制同一帖子、起始位置和手势序列。进入目标帖并定位后，运行 `python -B scripts/performance/capture_android_scroll_pixels.py <清单.json> --serial <序列号> --apk-sha256 <已核对的SHA> --hz <实测Hz>` 执行四次向下、四次向上。每段同时保留带 Winscope v2 的 540×1200 录像、包含应用 input/view 的 Perfetto 和动作清单。清单包含 `apkSha256`、`pid`、`hz`、`clips[{video,trace,actions:[{commandMarkerNs,direction}]}]`，方向取 `up` 或 `down`。安装 NumPy、OpenCV 的分析环境运行 `python -B scripts/performance/android_scroll_pixels.py <清单.json> --processor <trace_processor> --ffmpeg <ffmpeg>`。默认比较中央正文的上下两个纹理区。相同方向移动之间画面位置连续不变至少 50 ms 才记为命中，每个手势最多算一次。表中保留手指按住、惯性或跨越松手的命中阶段。纹理不足、采集帧间隔过长等导致无法确认时列为 unknown，以全部动作数为分母报告每百手势的已确认下限和包含 unknown 的上限。普通帧指标、录屏和额外点击的轮次分别留存。

`displayPacing` 从已匹配的 DOWN 到最后一次原生滚动回调，将 SurfaceFlinger 实际呈现 MainActivity 新画面的时刻排序、去重。两次呈现相隔 ≥50 ms 且期间仍有滚动回调时，记一次显示间隔命中。报告每百手势命中数、实际覆盖数、录屏各段的目标刷新周期，以及间隔两侧确有同向像素运动的手势。判定正文位置停顿还需中间画面一直停在原处的像素证据。

Search 空态固定执行三批，每批 10 次 Feed → Search → Feed。每次转向前重置 `gfxinfo`，同时报告两个方向和整批的 p95、worst、missed deadline。门槛为每批 p95 `<=25ms`、worst `<=35ms`，且连续目标刷新周期（间隔处于目标周期的 `0.5×–1.5×` 区间内）同时超期为 0 对（按同一次转向内的连续刷新周期统计，跨越数秒的两次独立转向不按记录顺序拼成相邻超期；历史暖切记录见[性能与回归踩坑手册](performance/README.md)）。另取原始分辨率截图和 Native tree，确认最近记录保持单张圆角分组面板、hairline 分隔和互不重叠的 `48dp` 点击区，最多 20 条记录按列表项挂载。节点减少但 traversal/draw 仍稳定在 21–26 ms 时，只 profile Header 控件，避免叠加全局 memo、延时或预挂载。

每次测量须等上一转向及原生延迟淡出完全结束后再重置 `gfxinfo`；重置时间不能当作真实点击时间，逐帧判断页面归属须另取实际输入时序。当前 API 35 每次转向完成后至少保留 3 秒完整采样窗口，以覆盖已观察到的晚帧；若独立归因证明仍有更晚帧，应延长窗口并保留全部有效帧，不得裁剪晚帧、关闭滚动条或修改系统动画来满足门槛。

重图 Topic 只使用主登录态 AVD `WZ_Pixel_API_35` 和 NodeSeek `https://www.nodeseek.com/post-863650-1`，不换未登录模拟器，也不再用其他图片帖代替或扩样。基线与新版必须使用相同构建类型、AVD、滚动动作和采样点：每次独立运行先在 Feed 静置并记录 PID/PSS，再以 deep link 打开目标，同一 PID 连续两轮各 40 次向下、40 次向上，返回 Feed 后再记录 0/30/60 秒 PSS；同时报告 FrameTimeline/gfxinfo、warm/running/original、重复 identity、cancel、Fatal、ANR、OOM 和模拟器响应。历史 `+150MB/+80MB/p95 50ms` 仅作为观察值，不再作为中止或撤销正确性修复的固定门槛；以基线三轮中位数及最大自然偏差判断非回退，首次同方向超出后补一轮复测，仍变差才定位并重做对应层。新增崩溃、空白、比例变化、较早卡死或 PID 退出直接记为回退；新旧都触发独立 `system_server` 故障时记为环境受阻。deep link 失败按[直接打开主题链接](#直接打开主题链接)取证，不能将 UI 历史入口改写为 deep-link 成功。

Glide 5.0.5 与详情 FlashList 回收池 40 是当前固定基线，不再循环测试 5.0.9 或 32/24。已确认的 viewport、稳定 lease、尺寸元数据和 Native resize 竞争分别按自己的行为 oracle 修复；整体 PSS 改善不明显但行为正确且性能中性的修复继续保留。只有 Perfetto/heapprofd 证明同一 identity 重复解码、base 回滚解码或正文原图目标尺寸过大时，才分别增加有界 viewport 滞后、正文 base `memory-disk` 或受限 `useImage(maxWidth/maxHeight)` 原型；不提交清全局图片缓存、低色深、`largeHeap`、页面特判或新图片库。

### Android Release Hermes 返回采样

`dev/android-hermes-sampling/` 中的独立 Android Instrumentation APK 在目标进程中启停 Hermes，打开公开主题、核实正文已加载并滚动回稳后注入系统 Back，等待首页恢复。测试包只包含采集器本身，沿用目标应用经过 R8 优化的运行库；采样会重启专用设备上的阅坛进程并影响调度与帧耗时，每轮调用栈仅用于归因 JS 工作，普通 Release 呈现耗时沿用独立 FrameTimeline 计时。

#### 构建与预检

从仓库根目录执行，输出目录位于本次独立的 `.codex-tmp` 子目录：

```powershell
$work = (New-Item -ItemType Directory -Path (Join-Path '.codex-tmp' ('hermes-' + [guid]::NewGuid().ToString('N')))).FullName
android/gradlew.bat -p dev/android-hermes-sampling --project-cache-dir "$work/gradle" --offline --no-daemon --max-workers=1 "-PproofBuildDir=$work/build" "-Pandroid.useAndroidX=true" assembleRelease
$runner = "$work/build/outputs/apk/release/ReaderHermesSamplingTest-release.apk"
node scripts/performance/android-hermes-returns.mjs --target $apk --runner $runner --audit $audit --map $map
```

`$apk`、`$audit` 和 `$map` 分别指向冻结的普通 Release APK、该次构建的 APK 审计 JSON 和合成 Hermes source map。宿主预检验证目标 APK、双方签名、source map 哈希及三处生产函数的字节码映射。

#### 专用设备采集与判读

采集器只接受已验收的 API 35 专机 `WZ_Performance_Isolated_20261201`（主设备 `WZ_Pixel_API_35` 专用于普通 Release 测量）。每项取样前按[Release 性能回归](#release-性能回归)正常关机并冷启动，复核目标 APK 实物、UID 和首次安装时间。默认执行 3 次返回（NodeSeek 863650）：

```powershell
node scripts/performance/android-hermes-returns.mjs --target $apk --runner $runner --audit $audit --map $map --serial $serial --out $work --rounds 3
```

采集器复核两个已安装 APK 的哈希与同签身份并导出压缩采样，输出目录内的 `instrumentation.txt` 可再传给 `--transcript` 独立分析。同轮记录系统 Back 分发与 SurfaceFlinger 呈现时追加 `--perfetto`（生成 return.pftrace 与 report.json），判断 Back 后 JS 线程是否在 CPU 上运行时追加 `--perfetto-sched`；仅确需定位 Skia/OpenGL 调用时才加 `--perfetto-gfx`（API 35 模拟器图形追踪开销见[性能与回归踩坑手册](performance/README.md#测量方法与分析踩坑)）：

```powershell
python -B scripts/performance/android_hermes_return_windows.py --report "$capture/report.json" --trace "$capture/return.pftrace" --processor $processor --out "$capture/presented.json"
```

- Hermes 采样数组 `samples` 中每项的 `ts` 为单调时钟微秒，Back `KeyEvent` 为同源 uptime 毫秒；输出按输入前 100 ms 及输入后 0–50、50–120、120–300 ms 分段。分析仅接纳目标 PID 的 `mqt_v_js`/`mqt_js` 线程及冻结字节码函数范围内坐标，无可用返回样本时退出码为 2。
- Instrumentation 重启应用时，Perfetto 偶尔把新子进程登记为 `zygote64`；帧查询须结合操作回执 PID、阅坛 UID 与该进程自己的完整 `MainActivity` 图层共同确认身份，归因首个已呈现应用帧时核对该帧完成时间。

### Android Baseline Profile

常规 `:app:assembleRelease` 从 [`baseline-prof.txt`](../dev/android-baseline-profile/profile/baseline-prof.txt) 读取已验证路径生成的规则并与依赖规则合并（ProfileInstaller `1.4.1`），日常构建无需额外参数，`profileable` 仅供按需基准构建使用。常规发版与开发不执行双 APK（`--control-apk` / `--startup-profile`）对照重编或 9 场景 × 10 轮跑批仪式；仅在修改 Baseline Profile、React Native/Expo/Kotlin 启动链路或 Android 打包插件时按需重生成并执行单包离线解码校验。

#### 按需生成规则

1. 完成 `npx expo prebuild --platform android --clean --no-install`，在 `android/` 内运行 `java -jar gradle/wrapper/gradle-wrapper.jar :app:assembleNonMinifiedRelease -PwzProfileTools=generate -PreactNativeArchitectures=x86_64`，并按保留身份规程覆盖安装到 API 35 专机。
2. 运行 `npm run profile:android -- fixture --output .codex-tmp/profile-fixture`，在专机导入「reader-profile-fixture.json」并提交公用搜索词准备历史与最近搜索状态。
3. 运行 `npm run profile:android -- generate --serial <专用 AVD serial> --output .codex-tmp/profile-generated`（更换重图帖可附加 `--heavy-topic-url <帖子链接>` 与 `--heavy-topic-title "<标题片段>"`），输出更新后的 `profile/baseline-prof.txt`。 [Google 生成指南](https://developer.android.com/topic/performance/baselineprofiles/create-baselineprofile)

#### 最终单包离线解码校验

改动 Baseline Profile 或 Android 打包链后，对常规 `:app:assembleRelease` 产物及匹配 R8 `mapping.txt` 运行一次离线单包解码（零设备依赖）：

```powershell
python -B scripts/performance/verify_android_baseline_profile.py --apk <Release APK> --mapping <mapping.txt> --project-profile dev/android-baseline-profile/profile/baseline-prof.txt --reader-font modules/forum-platform/android/src/main/res/font/noto_sans_sc.ttf
```

该校验解码最终 APK 内的 `baseline.prof` 与 `baseline.profm`，确认项目 Reader 规则未被 R8 静默洗空，并确认缩名后的内置字体 `.ttf` 仍以 `STORED` 免压缩打包。仅在需要核实设备 ART 启用态时，才在同签名覆盖安装后运行 `adb shell cmd package compile -r bg-dexopt com.wz.reader` 与 `adb shell pm art dump com.wz.reader` 检查 `speed-profile`；仅在明确宣称启动或帧时提速时，才按[Release 性能回归](#release-性能回归)与[性能与回归踩坑手册](performance/README.md#已保留的量化结论与现行取舍)单独做性能对照。 [Android 侧载和二进制校验指南](https://developer.android.com/topic/performance/baselineprofiles/manually-create-measure)

### 本机模拟器日常配置

`WZ_Pixel_API_35` 日常使用 `hw.gpu.mode=auto`，当前宿主冷启动实际选择 AMD Radeon RX 7900 XTX（开启 Vulkan，不传 `-feature -Vulkan`），保留 6 vCPU、8192 MiB RAM、1080×2400、420 dpi、90 Hz、1.0 字号及下节 native EGL 配置。后续性能收据仍记录实际 renderer，不能仅凭 `auto` 判定已使用硬件，也不能把模拟器改善算作 App 修复。

默认使用系统 Gboard，并在输入框获得焦点时显示软键盘：

```powershell
adb -s emulator-5554 shell ime set com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME
adb -s emulator-5554 shell settings put secure show_ime_with_hard_keyboard 1
```

日常 `agent-device open` 使用 `--no-test-ime`，避免切到无界面的测试输入法。专项 runner 如需临时切换 IME，结束后恢复进入前的系统 IME；验收时核对 `keyboard status`、实际输入及关闭后的布局。2026-10-17 已在主 AVD 冷启动后核对 IME 设置保留，并在真实回复框验证自动弹出、点键输入和清除本次测试字符，未发送回复。

### 本机 WebView 图形配置

主 API 35 模拟器的 WebView `156.0.8062.0` 在 ANGLE 与 host GL 交接时，曾每次 drawGl 执行 5602 次状态查询，导致真实回复表情列表停顿。已验证的本机配置改用 native EGL；App 的硬件层、HWUI renderer、provider、APK 和用户数据保持。该环境配置不能算作生产 App 或真机修复（背景见[性能与回归踩坑手册](performance/README.md)）。

先关闭正在编辑的面板，再执行：

```powershell
node scripts/configure-emulator-webview.mjs status --serial emulator-5554
node scripts/configure-emulator-webview.mjs native-egl --serial emulator-5554
```

工具只接受显式 `emulator-*` 串号、精确 `WZ_Pixel_API_35` 名称和 `userdebug/eng` 模拟器，核对 App UID、版本与首次安装时间。它仅创建约定的 `/data/local/tmp/webview-command-line`，实际改变后刷盘并停止阅坛，随后手动重开 App；重复执行不改配置、不停止 App。未知内容、空文件、符号链接与非普通文件一律保留，不显示其内容。

恢复默认使用 `node scripts/configure-emulator-webview.mjs default --serial emulator-5554`，只删除逐字节匹配的本工具文件，再重开 App。配置会保留到后续冷启动，并影响此模拟器上后续启动的 WebView 进程；不改变 Android 全局 GPU 后端、不安装或降级内核，不清登录、Cookie、缓存和草稿。关闭模拟器前仍须执行 `adb -s emulator-5554 shell sync`。

[Chromium 官方说明](https://chromium.googlesource.com/chromium/src/+/main/android_webview/docs/commandline-flags.md)将此文件限定在可调试设备，并不保证任意 flags 下的正确性。标准 Release 性能门禁继续记录实际配置；默认配置的历史失败保留，本机 native EGL 样本单独报告，不能与默认样本混算。升级 WebView 后重新验证真实页面、键盘、图片及登录保持。

## Agent Live

`tests/live/agent-live.md` 是唯一流程。普通改动在 `verify` 与相关 Replay 后执行 `targeted`；集中修复、里程碑或发布前执行 `full`。启动时提供 Agent Profile、Git revision、App version、APK SHA、设备和能力 ID；最终按能力 ID 报告 `LIVE_PASS`、`NOT_VERIFIED`、`BLOCKED_BY_ENV` 或明确失败，以及恢复状态和残留。登录、账号授权、交互式 CAPTCHA 与远端写入仍需用户监督或另行授权。

Android 主楼正文连续选择的 targeted Live 固定展开 `TOPIC-01/02/03` 与 `NAV-02/03`，全程只读：

- 纵滚绘制 owner 的 targeted proof 只复测当前 NodeSeek `https://www.nodeseek.com/post-832584-1`：先长按同页原生标题记录平台 start/end 手柄的方向、hotspot、行底位置和拖动触感，再在正文执行一次静止长按进入自定义选择，禁止用双击代替；正文手柄必须使用同一平台主题形状，主体从行底向下展开且不压住端点文字。把端点放到 wrap-content TextView 底部和相邻 row 边界，确认平台手柄仍完整可见；这条 falsifier 必须由同一 ViewRoot 的列表 viewport/surface overlay handle wrapper 通过，TextView/marked-row overlay、关闭 `clipChildren/clipToPadding`、`PopupWindow` 或独立窗口均不合格。把范围拖过首段、贴纸、标题、链接和多段正文后保持选区不取消，连续三次快速下滚再上滚。录制原始分辨率画面并逐帧独立核对可见高亮、起点手柄和终点手柄；端点可见但手柄缺失直接失败，只有真实 viewport/祖先裁剪或 ActionMode 遮挡可列为 excluded。每个实测样本相对当前文字 Path/caret 的 `L∞` 误差必须 `<=2px`，并报告 eligible、measured、missing、excluded 和最坏帧；尤其核对 pre-draw 后仍发生滚动/translation 的同一 draw，低帧率肉眼观察、滚动结束截图或坐标回调断言不能替代该证据。
- 直达 NodeSeek `https://www.nodeseek.com/post-877083-1`，先记录主楼正文、标题、表格、表后文字、Emoji 与贴纸的 bounds/baseline；在带 opening marker 的主楼正文双击，确认不出现原生局部高亮、手柄或系统 ActionMode，再以静止长按进入自定义选择。跨至少三个 viewport 并触发至少一次 cell recycle；每次滚动后确认高亮和手柄仍贴合当前文字、旧屏幕位置无 overlay 残影，回收/layout commit 中即使某帧暂时没有可绘制映射也不得取消逻辑选区或 ActionMode，稳定帧必须恢复可见 overlay。再拖过「正文 → 标题 → 表格 → 表后文字」后复制，核对段落换行、table tab/newline 和媒体标签的原文顺序。如主楼存在展开引用/details、签名或 terminal Tab，还要确认当前实际显示的分支进入同一 manifest，折叠内容不进入。选择中与取消后重复记录，所有上述位置相对选择前必须为 `0px` 位移。
- 同帖慢横拖 table/code、纵向滚动、普通链接点击、Back 与取消选区保持既有行为；起止手柄都从可见命中区边缘按下并细微拖动，端点不得跳到手指中心，拖动合法选择手柄时始终不得出现放大镜，之后逐字符往返：Android 27+ 只有逻辑端点改变时出现 `TEXT_HANDLE_MOVE`，停在同一端点、自动滚动但端点未变、取消和重绑均无选择触感。活动选区上普通短按正文或空白必须在原点击分发后取消，形成纵向滚动意图的手势必须保留选区且首个 draw frame 就让 overlay 贴住文字。普通链接 tap 必须直接进入既有目标并结束旧选区，不得被 coordinator 延迟或吞掉。横滑接管后不得残留放大镜、手柄或 ActionMode。
- 直达 NodeSeek `https://www.nodeseek.com/post-652056-1`，保持主楼与至少一条回复同时挂载：主楼表格必须仍能静止长按进入连续选择；回复 row 必须零 opening marker、不能进入主楼 manifest 或 Native 映射，长按回复只执行独立的原有整条复制并核对剪贴板，不出现主楼 coordinator 的手柄/ActionMode。对当前实际显示的评论和已采纳答案逐项重复该负向 marker 验收；当前真实对象不具备某一类型时该分支记 `NOT_VERIFIED`，不用普通回复冒充。
- 直达 NodeSeek `https://www.nodeseek.com/post-863650-1`，分别在选择前、选择中和取消后记录父 FlashList row、mounted media、warm/running/original 高水位、PID 与 PSS；选择不得增加 row/media 挂载，继续满足每 row `<=4`、warm `<=8`、running `<=4`、original `<=1`，并以同条件基线的 PSS 曲线与自然偏差作非回退判断，同一 PID 连续两轮相同滚动后 PSS 不得持续增长。

主楼双击出现任何局部选区、静止长按未进入自定义选择、滚动后 overlay 与当前文字错位或留下旧屏残影、可见端点缺少对应手柄、手柄仍由 TextView/marked-row host 承载而在行底或相邻 row 被裁剪、viewport/surface wrapper 使用缓存的 screen 坐标而未在 draw 时重投影、生产 surface 依赖关闭 `clipChildren/clipToPadding`、创建 `PopupWindow`/独立 ViewRoot、手柄形状/方向不匹配同页原生标题、手柄主体压住端点文字、hotspot 误差 `>2px`、按下时端点跳变、端点未变仍请求触感或端点已变却无 `TEXT_HANDLE_MOVE`、瞬态映射缺失取消逻辑选区、回复/评论/采纳答案出现 opening marker 或参与主楼 manifest，以及空白/重复 row 或 marker、无效 tape、revision 复用、稳定帧仍无法映射当前端点等结构性失败，连同整条长按复制退化、主楼复制顺序错误、位置变化、额外挂载、ANR/OOM/Fatal 或 PID 意外重启都记为明确失败。只有端点文字本身未挂载或被真实 viewport/祖先裁剪时，单个瞬态帧才可跳过当帧命中或绘制并等待稳定映射；文字端点已经可见却缺少手柄仍直接失败。外部内容变化或独立 AVD/主 AVD 不可用记为环境受阻；缺少物理 Android 设备时仅实际触感记为未验证，其余分支不能据此跳过，且都不能用局部单测或 App 启动替代。

- ActionMode targeted proof：任一主楼选区执行 Select all 后，浮动菜单必须立即物理移除 Select all，并把可执行 Copy 直接留在一级菜单；端点缩回后 Select all 恢复，整个流程不得依赖系统是否显示浮动菜单返回箭头。记录同页原生标题和主楼在当前设备上的平台动作：标准 Share 必须用 `ACTION_SEND` `text/plain` 进入 Android Sharesheet，不自行枚举分享目标；API 23+ 只显示设备当前可解析且满足 same-package/exported/permission 边界的 `PROCESS_TEXT` 动作，名称、数量和顺序允许随系统/OEM/已安装 App 变化，不要求固定出现「翻译」。classifier 按系统版本验收：API 24–25 无 classifier 动作；API 26–27 至多一个 legacy label/icon/onClick-or-intent 动作；API 28+ 为动态 `RemoteAction` 列表。API 26+ 动作都允许异步出现，但改变/取消选区后旧 snapshot 的晚到动作不得回填或执行。classifier 可能在菜单打开时就把选区纯文本交给系统/OEM 实现，因此该只读展示也只能使用不敏感测试文本；Share、`PROCESS_TEXT` 或 classifier 动作的外部执行则必须逐项取得用户明确授权。点击 Share 后核对 `EXTRA_TEXT` 在 100,000 UTF-16 字符 parcel-safe 上限内严格等于当下 canonical 选区、超限不劈 surrogate；点击 `PROCESS_TEXT` 后核对只读 extra 与未经裁剪的当下 canonical 文本；点击 classifier action 只核对仍匹配 snapshot 的 legacy listener/intent 或 `PendingIntent` 被执行，未授权分支记 `NOT_VERIFIED`。成功启动 Sharesheet 可结束选区；取消目标选择不产生正文写回，Share launch 失败必须保留选区，无 handler、query、分类、Intent 或 `PendingIntent` 失败都不得崩溃、修改正文或损坏 Copy/Select all；不得输出 Intent payload、选区正文或外部 App 数据到日志/交付物。

## 直接打开主题链接

用户给出 NodeSeek、linux.do、V2EX 或妖火主题 URL 时，URL 本身就是目标：

1. 按 `src/domain/forum/links.ts` 的 `parseForumTopicLink` 规则取得来源、主题 ID 与规范化 URL。
2. 确认设备运行当前目标构建，优先用 agent-device `open` 打开 `exp+wz-android://open-topic?url=<encoded canonical URL>`。
3. agent-device 不可用时使用 ADB：

```powershell
$topicUrl = [uri]::EscapeDataString('https://linux.do/t/123456')
adb shell am start -W -a android.intent.action.VIEW -d "exp+wz-android://open-topic?url=$topicUrl" com.wz.reader
```

4. 在 App 内确认来源、标题和正文。直达失败时检查当前 bundle、deep link 与详情请求并报告，不改走搜索。

## 正式发布

只有用户明确要求正式发布时才执行本节；版本、签名或原生配置的普通开发验证使用 targeted tooling test、fresh prebuild/compile 或构建检查。

### 打包基线

当前打包配置由 `app.json`、plugin 和 source patch 维护：保留 RN source build、release minify 与 resource shrink；启用 `useLegacyPackaging=true`，仅对原生库做 APK ZIP 压缩，并显式设置 `enableBundleCompression=false`，保持 Hermes bundle 为 ZIP stored，避免引入 bundle 冷启动解压。原生库由系统在安装时解压，运行时加载解压后的相同库文件；APK 下载更小，但安装时需要解压且安装占用可能增加。AGP 9 使用 `proguard-android-optimize.txt` 模板。项目通过 `extraProguardRules` 显式设置 `-dontoptimize`，并保留后台加载器的构造函数。候选必须与同源码、同签名、同 ABI 的未压缩包分别比较 APK 大小、安装占用和本节的 Release 性能，并核对 ZIP 条目、签名、对齐及正文复制、刷新手势、公式、媒体和编辑器的真实运行。图标使用包根入口导入，`react-native-render-html` 使用锁定原版，不恢复为缩包添加的 Ramda 导入补丁，也不启用实验性全局 tree shaking。版本递增、签名、覆盖安装和验证门禁沿用下述流程。

fresh prebuild 后核对生成的 `android/gradle.properties` 与 `android/app/build.gradle`：`expo.useLegacyPackaging=true`、`android.enableBundleCompression=false`，默认 ProGuard 文件为 `proguard-android-optimize.txt`，同时核对生成的应用规则含 `-dontoptimize` 与 `RNHeadlessAppLoader` 的精确保留规则。未压缩对照构建只用 Gradle 参数 `-Pexpo.useLegacyPackaging=false` 覆盖原生库打包方式；其余源码、配置和签名保持相同。长期配置只从 `app.json`、plugin 和 source patch 生成。`tests/tooling/release-packaging.test.ts` 固定打包配置边界。

涉及 Feed/Pager/RefreshControl 的候选，发布前执行本节前面的下拉刷新 Native 测试，并按 `tests/live/agent-live.md` 的 `LIVE-FEED-01` 验收 Tab 点击、双向滑动、回拖取消与刷新交叉操作。`npm run verify` 的 UI mock 和 app native tests 不代替这项 RN source test 或设备证据。正文长按复制按 `TOPIC-01/02/03` 的现有 owner 验收，不能以包体积下降或 App 启动成功替代。

### 执行发布

新正式版本须高于本地所有分支已有的正式 tag，Android versionCode 须高于所有已发布值且在 1 至 2147483647 之间。已有 tag 可用原提交和原版本信息重建。普通开发检查允许版本号保持不变。

发布前准备 `package.json` 支持的 Node 版本（推荐 24 LTS）、完整 Git history/tags、clean working tree、本机 `agent-device >= 0.19.0`，以及不进入 Git 的 `.env.release.local`。至少配置：

Windows 的 Hermes 宿主构建还需要 Visual C++ 开发环境。先在 Visual Studio 的 x64 Native Tools 环境中确认 `nmake`、`cl` 和 `rc` 可解析，再执行发布；普通终端找不到 `nmake` 时，CMake 配置会在原生测试前失败。仅有 Android SDK/NDK 不足以完成此步骤。

```text
WZ_ANDROID_KEYSTORE_PATH
WZ_ANDROID_KEYSTORE_PASSWORD
WZ_ANDROID_KEY_ALIAS
WZ_ANDROID_KEY_PASSWORD
WZ_ANDROID_SMOKE_DEVICE
WZ_ANDROID_SMOKE_ABI=x86_64
```

执行：

```powershell
npm run release:android
```

脚本会执行 preflight、`npm run verify`、clean Expo prebuild、无签名 Release native 单元测试（`:app:testReleaseUnitTest` 及 XML 回执校验）、正式 arm64 签名构建、签名/版本校验、同代码开发签名 x86_64 Smoke 构建及 manifest 生成。原生测试复用 `scripts/native-test-plan.mjs` 的 App task spec 与 init overlay；签名构建前检查本次生成的 XML，全部指定 class 必须有实际执行的成功结果。缺失、过期、失败或全部跳过报告均阻止打包，Gradle 退出 0 或 `NO-SOURCE` 不能单独放行。签名变量只注入正式 `assembleRelease` 子进程；正式 APK 禁止 debug 签名。

用户当次明确授权特殊发布、并且受影响能力及共享 seam 的定向回归已完成时，可执行 `npm run release:android -- --skip-verify --replay-directory <专项目录>`。`--skip-verify` 跳过脚本内的全量 `npm run verify`，但仍会在 prebuild 前执行 `npm run build:composer` 与补丁反向校验（`tests/tooling/patch-artifacts.test.ts`）；`--replay-directory` 将 Smoke 后的默认设备 Replay 批次替换为指定目录中的 `.ad` 文件，仍先执行覆盖安装、首次安装时间与启动稳定性检查。版本、clean-tree、prebuild、无签名原生单元测试和签名校验仍执行。只要跳过全量 `verify`，或把设备 Replay 换成专项目录，manifest 的 `verificationScope` 就记为 `targeted`。执行全量 `verify` 且使用默认 `tests/device` 目录时才记为 `full`。单独传 `--skip-verify` 仍执行默认 Replay。专项目录只放本次实际需要的回放文件，并遵守各脚本的设备与偏好前置条件；例如 Feed 手势发布可单独选择 `tests/device/feed-gesture-priority.ad`，不能把含其他专项的整个目录当成最小回归。内部交付记录必须列出实际通过的范围与未验证范围，不能沿用历史全量通过结论。GitHub push 仍按现有 CI 独立运行，不因本机特殊发布关闭 CI。

发布脚本会检查 `patches/` 及其子目录中的 `.patch` 文件是否已由 Git 跟踪。传入 `--skip-verify` 时，脚本仍会在 Expo prebuild 前补跑一次 `npm run build:composer`，并对已安装依赖运行严格补丁反向检查。

预期产物：

- `android/app/build/outputs/apk/release/app-arm64-v8a-release.apk`：正式上传包。
- `android/app/build/outputs/apk/release/app-x86_64-smoke-dev.apk`：仅用于本机 Smoke，不上传。
- `release-manifest.json`：与正式 APK 一同上传，供更新检查和 provenance 使用。
- `diagnostic-symbols/<buildId>/`：本机 ignored 符号归档，含 combined source map、R8 mapping、Git SHA 与两个 APK 的 SHA-256；符号缺失或同 buildId 产物冲突使发布失败。该目录保留用于事后还原，不随 APK 上传，不进入 Git。

脚本不执行 Git commit、tag 或 GitHub 上传。Smoke 和 Replay 通过且当次明确获准远端上传后，发布 `app-arm64-v8a-release.apk` 与 `release-manifest.json`。不要提交或输出 keystore、`.env.release.local`、密码或 token。

### 更新公告

对外更新公告只包含「更新内容」和「问题修复」，没有对应条目时省略该部分。按本次版本差异逐项列出用户可见的新增、调整和修复，写清适用站点、使用场景及必要条件，不遗漏实际变化，也不把尚未修复的问题写成已修复。

公告不披露测试项目、验证结果、未验证范围、构建过程、内部实现、提交记录、签名或校验值。验证证据和交付信息保留在内部记录及 release manifest 中，不进入 GitHub Release 正文或 App 更新说明。

## 工具进程收口

- 启动 Metro、watcher、Gradle、agent-device 或录屏前记录 PID 基线；结束时只处理本任务新增且可确认归属的进程。
- Replay 由 runner 清理自己的 session；手工探索只关闭本次 session。共享 MCP、模拟器与 ADB 不关闭，未知 scratch 不删除。
- 本任务启动了 Gradle daemon 且不再构建时，可执行 `android\gradlew.bat --stop`；有意保留服务时报告 PID、端口和原因。
- 无法确认归属的进程或文件不强制清理，交付时列为残留。


### 自动视觉回归与 checkpoint 续接

使用已有的 API 35 专机；不得借用主登录设备或重置 AVD。两个 runner 与 `tests/tooling/review-proof-checkpoint.test.ts` 共享本机 `127.0.0.1:42187` 的 OS 排他租约，必须串行执行；完整 `npm test` 也包含该 tooling owner。进程退出后租约释放，checkpoint 状态继续约束下一次运行。端口被占用时先确认正在运行的 owner，不杀未知进程。

固定条件为 API 35、1080×2400、420 dpi、系统字号 100%、en-US；环境清单另记录镜像 fingerprint、时区、导航模式、系统主题及工具版本。14 帧中的 140% 同时设置应用界面和阅读字号，列表密度保持标准。搜索与用户资料的两个字号档位在每轮的解码像素必须有差异。搜索和用户主题样本使用固定展示日期，不能依赖当天相对时间。Gallery 仅证明这些生产组件的设备视觉结果，不替代业务导航与原站链路。

```powershell
# 首次捕获候选：临时 overlay 构建独立 Release Gallery，14帧各捕获三次。
npm run test:visual:device -- --serial <隔离serial> --build --capture-baseline
# 审阅候选画面及变更后显式批准。不得自动批准。
npm run test:visual:device -- --approve-baseline .codex-tmp/visual-runs/<候选目录>
# 固定回归：指定 Gallery APK；模型无需逐步点击。
npm run test:visual:device -- --serial <隔离serial> --apk <gallery-apk>
# 仅恢复中断的 restoring checkpoint 可续接；不安装 APK。
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --resume-restore --output .codex-tmp/<任务目录>/restore.json
# 故意失败与 App 中断的还原验收：返回非零是预期，另核对 restoration.phase=restored。
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --apk <proof-apk> --acceptance recovery --exercise-failure after-replay --output .codex-tmp/<任务目录>/failure.json
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --apk <proof-apk> --acceptance recovery --exercise-failure app-stop --output .codex-tmp/<任务目录>/interrupted.json
# 取消系统文件选择必须失败，不能冒充格式校验成功；仍须完成数据库还原。
node scripts/run-review-remediation-device-proof.mjs --serial <隔离serial> --apk <proof-apk> --acceptance recovery --exercise-failure cancel-import --output .codex-tmp/<任务目录>/canceled.json
```

基准持久保存在 ignored `.codex-tmp/visual-baselines/<环境目录>/`；每轮画面、差异图、步骤、失败材料及环境清单在 `.codex-tmp/visual-runs/`。不提交截图、APK 或数据库。只有 `DEVICE_REPLAY_PASS` 代表已有批准基准的比较与数据还原共同通过；`NEEDS_REVIEW` 只是三次稳定候选，须逐帧审阅关键操作区、遮挡和长文本再批准。后续更新仍须显式捕获与批准，并审阅相对旧基准的差异，不能在回归中自动修脚本或自动放宽阈值。该入口独立于普通 `verify`。

checkpoint 在 `.codex-tmp/review-remediation-checkpoints/<AVD>/`。runner 在覆盖安装前保存十二个文件的基线并确认测试资料归属，安装后先核对 UID 和首次安装时间，再停止进程。恢复失败保留业务与恢复错误，阻止下一轮。已有 `running` 时应先保留数据并人工检查。`restoring` 续接先核对安装身份及每个文件的哈希与权限配对，发现缺项或后来变化便拒绝。旧版 v2 检查点仅还原当时记录的九个文件。数据库还原、权限和通知业务分别核对。安装身份变化时冻结设备变更。
