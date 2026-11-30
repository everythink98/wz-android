# AGENTS.md

按任务查阅[交接说明中的文档索引](docs/handoff.md#事实源地图)。可运行的项目命令见 `package.json`，构建、覆盖安装和发布步骤见[维护手册](docs/operator-runbook.md)。

## 改动与验收

- 改动产品行为或运行逻辑前，从[产品地图](docs/product-map.md)确定受影响的能力 ID，检查共用实现的其他入口。文档与实测不符时，用匹配版本的代码和运行结果核实现状，再按本次需求决定改代码还是更新文档。
- 修复产品 Bug 时，先在能可靠复现问题的最低测试层确认断言因该缺陷失败，修复后重跑同一测试。只读验收中发现的缺陷、开发中发现的计划外缺陷，先报告实际表现、影响和证据缺口，获准后再修。
- 按改动类型选择[测试标准](docs/testing-standard.md)规定的检查。产品改动按受影响入口报告实测结果和未验证范围。纯测试、文档或治理改动注明实际检查对象。
- 根目录的 `android/` 由 Expo prebuild 生成。持久配置改 `app.json` 或 `plugins/`。Android 平台桥接在 `modules/forum-platform/`，主楼正文连续选择在 `modules/forum-content-selection/`，第三方依赖补丁在 `patches/`。

## Git 与发布

- 修改前查看工作区状态，保留用户已有改动和未跟踪文件。提交、合并、发布和破坏性 Git 操作须有用户明确授权。
- 用户说「代码走发布流程」即授权按版本规则递增 patch 和 Android `versionCode`、提交本次发布范围内的改动，并在干净工作区运行 `npm run release:android`。打 tag、push 和远端上传须有当次明确授权。

## 设备与数据

- 测试、诊断和验收默认只读。向真实站点发帖、点赞、切换原站收藏、上传附件等写操作，各项的对象和动作都须由用户当次明确授权。
- 保留数据的 Android 设备只允许覆盖安装。禁止卸载 App、清除 App 数据、Cookie 或登录态，以及重置模拟器。安装身份、`firstInstallTime` 或登录态异常时，立即停止设备变更，只读取证，禁止自动恢复快照。
- Android WebView 在进程内共享 Cookie、WebStorage 和缓存。只有用户在 Account 中主动发起按站清除时，才允许删除对应站点的数据。功能 WebView 不得清理进程级状态。
- 禁止输出或提交 Cookie、token、密码、keystore 和 `.env.release.local`。数据库、截图、日志、临时 bundle、生成目录和发布产物不得附在回复中或提交到 Git。
- 启动常驻工具前记录相关的本机和设备进程基线。结束时只清理本任务创建且能确认归属的进程和临时文件，保留共享 MCP、模拟器、ADB 和归属不明的进程。
