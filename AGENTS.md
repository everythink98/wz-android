# AGENTS.md

本地优先 Android 多论坛客户端（NodeSeek / linux.do / V2EX / 妖火）。命令见 `package.json`，版本见 `package.json` 与 `app.json`，离线门禁为 `npm run verify`。实现与文档冲突时，以代码和匹配身份的运行结果为当前事实。

## 按需参考

按任务选用文档和 Skill。入口写清适用场景，详细步骤按需查阅。精简或迁移项目规则时，逐项对照原有触发条件，确认仍能找到并执行对应要求。废弃规则时说明依据。

- 产品入口、安装与隐私边界：[README.md](README.md)
- 视觉原则与否决项（改 UI 时）：[DESIGN.md](DESIGN.md)
- [领域契约](docs/domain-contracts.md)、[重构边界](docs/domain-contracts.md#1-架构与抽象)和[评审、测试与发布标准](docs/domain-contracts.md#5-测试真机与发布)
- 性能证伪与采样踩坑（仅性能任务）：[docs/performance/README.md](docs/performance/README.md)
- 已确认未决项与证据缺口：[docs/code-cleanup-map.md](docs/code-cleanup-map.md)
- 真实站点与系统验收场景：[tests/live/agent-live.md](tests/live/agent-live.md)

## 架构与改动硬约束

- **禁止隐藏状态机**：能从已有数据、系统回调或组件状态推导的结果，直接派生。行为依赖事件先后时，由同一个负责模块显式表达阶段、合法转移和结束条件。禁止用散落的布尔值、`ref`、定时器或缓存命中暗中推进同一流程；纯计算缓存应能随时丢弃并重算，业务结果和副作用保持一致。具体表示按复杂度选择；评审关注流程由谁推进、取消后旧回调能否污染新操作；普通组件可以正常使用 `ref` 和派生值，无须一律改成 reducer。
- 改产品行为前，对照 `tests/contracts/capabilities.json` 和 [Agent Live](tests/live/agent-live.md) 确认受影响的能力、共用入口和验收条件。复现或验证受阻时，在授权范围内尝试其他方法，保持原验收条件不变。交付时区分已验证的行为与尚缺的现场证据。
- **默认用可执行契约绑定功能**。新增或修改功能时，沿用对应能力 ID，把用户可观察的行为写进能实际运行的测试。新增独立能力时同步能力清单和类型声明，界面场景通过 `capabilityIds` 关联。路由、导出、依赖边界等结构约束优先用类型、真实导入或 TypeScript AST 检查，参照 `tests/contracts/product-surface-contracts.test.ts` 和 `scripts/check-architecture.mjs`。不要用文档描述、测试名称、源码字符串或正则匹配代替行为或结构验证。变更检查时，用原缺陷或受控反例确认检查能失败，再验证正确实现通过。文档保留必要取舍、真站事实和自动化无法覆盖的验收步骤。
- **从根因修复产品 Bug**：先从实际受影响的入口复现，找到最早出错的环节，在负责该行为的模块修复；能自动复现时先确认用例因该缺陷失败，修后重跑同一用例并复验共用实现的其他入口；现场条件不足时写清证据缺口；禁止用调用方特判或重复状态掩盖已确认的根因。
- 第三方库或平台行为不明确、首个修复假设被证伪或同一问题排查停滞时，**主动查阅官方资料和相关项目的 GitHub Issue、PR 及评审讨论**。先按组件名、实际症状和触发操作检索，避免只搜猜测的根因。对照本项目的版本与触发条件，用本地复现或对比测试验证找到的思路。
- **外部接口核实**。接入或修改站点数据前，对照对应版本上游源码与目标站实际请求和响应，核实方法、路径、参数与编码、鉴权、回执及分页。逐项核实所用字段的名称、层级、类型、可空性和语义，测试数据沿用已核实的契约。禁止猜测字段、别名或回退值，无法核实的分支明确标注。
- **原生生成边界**：`android/` 由 Expo prebuild 生成；持久改动放 `app.json`、`plugins/`、`modules/forum-platform/`、`modules/forum-content-selection/` 或 `patches/`。

## Git 与发布

- 保留已有未提交改动与未跟踪文件；commit、merge、release 及破坏性 Git 操作须用户明确授权。
- 只读验收或开发中发现的计划外缺陷，先报告现象、影响与缺口，获准后再修。
- 「代码走发布流程」是明确授权的一种表达，等义的明确指令也有效；按用户当次授权范围执行（如递增 patch 与 Android `versionCode`、提交本次发布改动并在干净工作区运行 `npm run release:android`），打 tag、push 和远端上传仍须有对应授权。

## 设备与数据安全

- 测试/诊断默认只读；真站写入按当次、逐对象、逐动作授权（不跨任务延续）。
- 保留数据的 Android 设备只允许 `install -r` 覆盖安装；禁止卸载、`pm clear`、清 Cookie/登录、`agent-device reinstall` 或重置/自动恢复快照；安装身份（UID）、`firstInstallTime` 或登录态异常时立即停止设备变更并只读取证。
- 启动或冷重启 Android 模拟器时必须保留可见桌面窗口（禁止 `-no-window` 或隐藏窗口的无头模式），便于用户实时查看并直接人工介入验证或登录。
- Android WebView 共用进程级 Cookie、WebStorage 与缓存，清除站点数据只允许由用户在账号中心主动按站发起，功能 WebView 不得清理进程级状态。
- 真机测试遇 Cloudflare 验证时保留 App 内验证页。网页要求点选时，由测试人员亲自点击；App 确认放行后，仅继续仍有效的原只读请求一次。登录、密码、验证码与支付密码由本人操作；非密码类 OAuth 授权默认由本人操作，仅在用户当次明确授权的调试/验收中可由测试代理点击，写请求不得自动重放。阻塞与失败按 [Agent Live](tests/live/agent-live.md#全局边界与授权门禁) 分开记录。
- 登录与认证页可截图或导出 UI hierarchy，用于本地验收。凭据管理页与代理配置页禁止截图或导出 UI hierarchy。
- 凭据、Cookie、token、密码、keystore、`.env.release.local` 等签名材料，以及 SQLite 数据库、原始日志、截图、临时 bundle、生成目录与发布产物不得输出到回复或提交到 Git。
- 启动常驻工具前记录本机与设备进程基线；结束仅清理本任务创建且可确认归属的进程与临时文件，保留共享 MCP、模拟器、ADB 与归属不明进程。
