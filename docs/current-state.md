# 阅坛项目现状

接手时先看 `git status --short` 和对应文件的差异。2026-12-20 的重构包含工作区内的新增文件，已安装的同版本 APK 可能来自不同构建。在安装前校验构建用途、入口、源码和依赖指纹，安装后核对 APK 摘要与设备身份。提交、发布、设备操作和真站写入沿用[本项目权限边界](../AGENTS.md)，历史授权不延续。

## 先确定要做的事

- [领域契约](domain-contracts.md)记录当前行为。主题阅读由定位决策、列表确认和媒体生命周期各自负责。恢复读取必须检查原请求是否仍有效，写入结果不明时保留待核对状态。原生持久改动遵守 [AGENTS.md](../AGENTS.md) 的生成边界。
- [未决清单](code-cleanup-map.md)是唯一的结案依据。先看所在分组和关闭条件。已有修复的条目先补证据，原症状重现后再定位。按日期命名的报告只描述当时的样本。
- [千图往返复验](performance/refactoring-followup-2026-12-20.md#千图帖往返)后，用户接受主模拟器表现，允许偶发波动。保留四并发、原图质量和重试规则。首访快滑仍会等图，完整验收仍按 `REG-PERF-025` 判断。持续卡顿复现、资源持续增长、重复完整下载或需求改变时再开调查，先看[已证伪路线](performance/README.md)。
- 触控问题先在含外层手势的真实入口测试。评论视频需要带轻微移动的点击，仅瞬时点击会漏掉拦截。底栏的 48 dp 是最小高度，相邻点击区域还必须连续。

## 图片诊断怎么读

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
| `npm run verify` | 离线门禁。`test:tooling:node` 运行测试工具目录的 Node 测试，`test:scripts` 运行脚本目录的 Node 测试。`test:stress:offline` 单独提供压力采样，与离线门禁有重合。 |
| `npm run test:native:related -- --plan` | 预览工作区的原生单测组。去掉 `--plan` 才执行。`--base <revision>` 仅比较提交到 HEAD，排除工作区。零项不算通过。 |
| `npm run smoke:android` | 安装、启动并回放所选目录。同一批通过后无需单独再跑 `test:device`。游客、视觉比对和[现场验收](../tests/live/agent-live.md)各自独立。 |
| `release:android` | 默认包含 verify、应用模块 Release 原生单测、构建签名和 Smoke。清单中 `verificationScope` 的 `full` 仅指默认发布范围，实际分项看 `verification`。现场 `full` 仍按 Agent Live 执行。 |

### 测试迁移与独立包

精简测试前运行 `npm run test:coverage -- before`，变更后运行 `npm run test:coverage -- after before`。每轮换新名称。命令分别检查 Jest 的 Babel 覆盖和 Vitest 的 V8 覆盖，按源码位置和模块对比语句、行、函数和分支。缺失位置和未观测文件见本机 `coverage/<轮次>/*-comparison.json`。产品源码、采集配置或环境变化后重新建基线。运行中不要改工作区。PR 的 CI 采集单次基线，同源前后对照和故障反例另验。

只在可见的主模拟器 `WZ_Pixel_API_35` 上运行 `com.wz.reader.e2e`。用 `npm run test:offline-device -- build` 构建，记录输出的 APK 和当前设备序列号。先用 `npm run test:plan -- test:offline-device --serial <serial> --apk <apk>` 预览，再依次执行以下命令。

```sh
npm run test:offline-device -- install <apk> --serial <serial>
npm run test:offline-device -- check <apk> --serial <serial>
```

首次安装须单独获准，再给安装命令加 `--first-install`。已有数据时只覆盖安装。安装器核对成品包名、权限、回调入口、构建和安装身份。独立包没有联网权限。预览和执行均可指定 `--scenario` 单独复跑。默认四项按下表依次执行。

| 场景 | 检查的结果 |
| --- | --- |
| `guest` | 每次生成新主题，核对 V2EX 游客从未读进入详情、查看回复并返回已读。 |
| `private` | linux.do 已有私信丢回执，清掉独立包读取缓存后从主题页取消重发，草稿仍在，发送一次。请求仍在途的竞态另跑 [私信交接测试](../tests/ui/notifications/private-reply-handoff.test.tsx)。 |
| `gallery` | 深色、应用内 140% 字号的上传确认框可取消、全屏重新打开。 |
| `upload` | 从正式编辑器打开 API 35 英文系统选图器，只选择临时复制到下载目录的应用图标，核对摘要后清理。跨页取消两次，警告、草稿保留，本机只接收一次图片。 |

额外指定 `--scenario frames` 复验同一独立包内的 14 帧能否稳定重复三轮。该结果不能批准视觉基线。发布清单单列现场、独立包和视觉基线结果。独立包不能替代日常版 Smoke 或真站回执。

## 先核对输入和证据

- `npm run build:android:test` 在已有 Android 工程构建独立的普通开发签名包，默认 x86_64，arm64 设备用 `-- --abi arm64-v8a`。构建完成后显式传入包路径。专项包有独立目录和入口。缺少构建记录时重新构建，不能从同版本号、当前 HEAD 或设备里已装的包反推来源。只有明确传 `--historical` 才允许已登记、相同应用版本的旧包作对照。早期正式包须有原交付清单，包名、版本、文件名和文件摘要均需匹配，缺失的源码与依赖指纹保留为未知。历史结果不能证明当前源码。
- `npm run test:plan -- test:composer:device` 会列出实际场景和压力循环。可用 `--cases` 筛选。`npm run test:plan -- check-feed-gestures` 展开首页连续手势。计划只读本地输入，无法确认设备在线、登录、权限或人工验证。没有历史耗时样本时耗时未知。`BLOCKED_BY_ENV`、`NO_TESTS`、被跳过的检查都不能当成通过。
- 最近一次离线报告保存在忽略目录 `.codex-tmp/verification/offline.json`。计划按本地源码、测试、其他工作区文件、执行环境与检查集合比对上次结果，只作提示。依赖安装状态、设备登录态和外部条件仍须另行确认。回放按所选文件、构建和设备记录，单条成功不代表整批通过。回放和编辑器会区分失败与未执行的场景。普通断言失败后继续独立场景，设备离线或会话冲突时停止依赖该环境的后续场景。
- 视觉能力声明、离线渲染、设备采集、人工批准和正式比对各有独立证据。`npm run test:plan -- test:visual:device` 会校验本机批准记录及每帧摘要，缺失时无法正式比对。加 `--capture-baseline` 只预览三轮采集。默认设备矩阵含 6 个场景、14 帧，采集 42 次且稳定并恢复现场后为 `NEEDS_REVIEW`。须人工审查和明确授权才可批准，只有在匹配环境下与已批准基线比对成功才算正式通过。
- 登录验证后先看 `src/features/account/verificationRecovery.ts`。网站挑战返回原页，退出和账号核对只复核身份。原读取必须仍属于当前页面、账号和来源。NodeSeek 由登录页保留前台读取，linux.do 分别核对原查询和已授权的阅读记录，妖火和 Connect 等原生交接结束。已提交的业务写入不自动重放。
