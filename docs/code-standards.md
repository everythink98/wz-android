# 代码与项目结构规范

## 适用范围

本文规定仓库内的代码组织、模块导入、测试归属和质量门禁，是这些规则的唯一权威文档。产品范围见 `docs/product-map.md`，运行架构见 `docs/architecture.md`，验收证据见 `docs/testing-standard.md`。其他文档只链接本文，不复制规则。

本文使用 owner 表示负责某项状态、行为或生命周期的模块，ownership 表示职责归属。涉及测试时，owner 指承担该行为验证的测试；判定规则见[测试标准](testing-standard.md#一canonical-owner-模型)。代码中的模块名、接口名和目录名保持原样。

结构设计可参考 Obytes 的[功能职责划分](https://github.com/obytes/react-native-template-obytes/blob/master/docs/src/content/docs/getting-started/project-structure.mdx)、Bluesky 的[源码布局](https://github.com/bluesky-social/social-app/tree/main/src)，以及 Expo 官方的 [TypeScript 路径别名](https://docs.expo.dev/guides/typescript/)与 [ESLint/Prettier](https://docs.expo.dev/guides/using-eslint/)。这些资料用于比较方案，不是可直接套用的模板；仓库当前代码和本规范始终优先。

## Ownership 目录

`src/` 根目录不得放源码文件，也不得新增下列六类以外的一级目录：

| 路径 | 唯一职责 |
| --- | --- |
| `src/app/` | Expo bootstrap 之后的声明式组合链、导航命令和无条件挂载的 App 级 runtime 投影；全局 host 仍放在真实 feature owner |
| `src/domain/` | 无 React、无 I/O 的 Forum、ReaderData、Session canonical model 与确定性规则 |
| `src/features/` | `feed`、`search`、`topic`、`user`、`library`、`account`、`more`、`notifications` 用户旅程的 controller、screen、局部组件和样式 |
| `src/sources/` | 统一读取 gateway、聚合读取、共享协议与各站独立 parser/reader/account/action adapter |
| `src/platform/` | Query、网络、存储、诊断、媒体、更新和 Android bridge |
| `src/ui/` | 跨旅程复用的 UI primitive、TopicCard、Avatar、导航控件和主题 token |

仓库根 `App.tsx` 是 Expo 入口，在唯一的 `QueryClientProvider` 中直接挂载 `AppComposition`。

## Import 与依赖方向

- 跨模块 import 使用 `@/* -> src/*`；同一 feature、provider 或基础模块内部使用相对路径。
- 允许方向如下；未列出的方向全部禁止：

| 调用方 | 可依赖 |
| --- | --- |
| `domain` | `domain` |
| `platform` | `domain`、`platform` |
| `sources` | `domain`、`platform`、`sources` |
| `ui` | `domain`、`platform`、`ui` |
| `features/<name>` | `domain`、`platform`、`sources`、`ui`、同一个 `features/<name>` |
| `app` | 六类模块 |

- feature 不得反向依赖 app，也不得跨 feature 直接调用；共享语义下沉到 domain/platform/ui，共享来源能力留在 sources。
- source 不得依赖 UI 或 feature。具体 provider 不得横向依赖另一个 provider；`src/sources/feedRead.ts`、`src/sources/searchRead.ts`、`src/sources/sourceRead.ts`、`src/sources/accountRead.ts`、`src/sources/readGateway.ts`、`src/sources/discourseNotifications.ts`、`src/sources/notificationAdapter.ts`、`src/sources/notificationAdapters.ts`、`src/sources/notificationForegroundAccess.ts`、`src/sources/notificationBackgroundAccess.ts` 与 `src/sources/notificationGateway.ts` 是允许承担来源组合的根模块。
- `src/sources/readGateway.ts` 是论坛读取统一入口，`src/sources/notificationGateway.ts` 是消息读取与已读协议的独立统一入口。写操作继续复用现有 action client；不为目录整洁另造 service、factory 或 provider registry。
- 禁止新增 barrel `index.ts`、旧内部路径 re-export 和纯转发 facade。移动内部模块时一次性更新调用方、测试与文档。
- App 组合链固定为 `App.tsx → AppComposition → AppRoutes → AppNavigator`。`App.tsx` 的仓库内依赖仅限 `AppComposition` 和 Query 客户端。`useAppRuntime` 只组合深 runtime、用 `useMemo` 投影 route capability，不得持有 `useState/useRef/useEffect/useCallback` 或导入 Screen/component。`AppComposition` 只依赖深 runtime、全局 provider 与 `AppRoutes`。`AppRoutes` 只映射八个 feature route entry。`AppNavigator` 不得依赖 feature。
- Feed、Search、Notifications、More 四个 tab 长期挂载，以 `active` 控制 Query 和副作用。Library 是栈内页面。Topic/User 的 controller、list ref、草稿、筛选和滚动状态归各自 native route。禁止恢复 Topic presentation cache、route snapshot、手工 back stack、全局 openTopic/openUser ref 或 deferred navigation registry。

## 模块与文件拆分

- 按职责归属和独立变化原因拆分，不按行数拆分。复杂 hook 若仍独自负责完整生命周期，就保留为一个内聚模块。
- Screen 只拥有渲染与局部交互；远端状态、取消、草稿、返回栈、身份 epoch 等状态继续由现有 controller 或 Query owner 管理。
- Runtime 跨 owner 只暴露按旅程分组的语义能力。Account 的公开接口固定为 `read`、`write`、`center`、`hosts`；`hosts` 只提供 Account 自己生成的 host 节点、surface 状态和语义命令，不得泄漏 raw session、setter、ref、WebView controller 或 registry。Route runtime 不得用 `ComponentProps<typeof Screen>` 反向复制 Screen props。
- Android WebView 共享状态由 Account 单一 owner 管理：功能组件只能显式传入文档级 WebView props，不得用 props spread 暴露原生组件能力；truthy/dynamic `incognito`、`removeAllCookies`、`removeSessionCookies`、`WebStorage.deleteAllData` 与 `clearCache(true)` 在生产 TypeScript、tracked plugin 和 `modules/*/android/src/main` 中一律由 `global-webview-state-owner` 拒绝。显式 `incognito={false}` 与实例级 `clearCache(false)` 允许；`sharedCookiesEnabled={false}` 不承担 Android 隔离语义。
- 只有语义、生命周期、权限和错误处理一致时才复用实现。仅结构相似、行为不同的 provider、feature 和写操作保持独立。
- 样式跟随 owner：feature 样式位于对应 feature，跨旅程 token/primitive 位于 UI；`ReaderStyleContextValue` 只提供 `theme/settings`，控件和 feature 用自己的 style factory 消费，禁止恢复全局 feature-style registry。
- 通用有状态 UI 在自研前依次核对平台控件、现有依赖和成熟受控组件；展示组件可以拥有拖动中的临时预览，但最终值、播放真相、网络身份、错误语义和领域生命周期必须留在现有 owner，禁止为了现成皮肤引入第二套播放内核或网络边界。
- 不增加未要求的扩展点、配置层或只有一个实现的接口。新增抽象必须减少现有重复或消除实际存在的反向依赖。

`modules/forum-platform` 直接拥有网络、诊断、SVG、文件保存、安装器、Custom Tab、通知摘要、安全随机和区域图片源码与测试；plugin 仅修改配置及必要启动注册。新原生能力优先进入已有模块，不恢复 Kotlin 复制、包名替换或测试源码注入。原生具体启动及 source set 边界见 `docs/architecture.md`。

## 测试归属

- 确定性单元测试与实现同目录，使用 Vitest。
- 跨模块安全、数据与行为契约放在 `tests/integration/`。
- 脚本、plugin、release 和构建门禁测试放在 `tests/tooling/`。视觉 catalog 的既有 UI owner 可精确读取 `docs/product-map.md` 的能力元数据并比较实际 catalog；该许可只覆盖这一次文档读取，额外生产源码读取仍由架构门禁拒绝。
- React Native 用户可见行为按能力族放在 `tests/ui/<family>/`；共享 fixture 只保留在 `tests/ui/` 根目录。
- 可重复视觉状态放在 `tests/ui/visual/scenarios/<family>/manifest.tsx`；每个能力族只维护自己的 manifest，`tests/ui/visual/catalog.tsx` 是唯一聚合 owner。场景复用生产组件和领域类型，不建立第二套控件、共享 style registry 或通用场景 DSL。
- `dev/visual-gallery/` 只承载独立开发入口和浏览壳；生产 `App.tsx`、`index.ts` 与 `src/` 不得导入开发入口或视觉场景。
- 通过测试使用当前行为标题，不包含 REG ID；同一行为只保留 `docs/testing-standard.md` 定义的最低可靠 canonical owner。Replay、Agent Live 和证据状态同样遵循该标准。

## 格式与质量门禁

- TypeScript/JavaScript 使用单引号、分号、无尾逗号和 120 列；全部受管文本使用 LF，JSON/YAML 遵循 Prettier 的合法语法。Markdown、`package-lock.json`、生成目录与产物不做批量格式化。
- 具体质量命令和组合只以 `package.json` 为准；验证强度按 `docs/testing-standard.md` 选择，不在本文复制 script 字符串。
- `npm run verify` 是最终随机顺序质量门禁；Vitest/Jest 失败必须保留并重放输出 seed。
- `scripts/check-architecture.mjs` 使用仓库已安装的 TypeScript AST 检查六类根目录、依赖矩阵、跨 feature/provider、domain 网络 I/O 全局、组合链 allowlist、`App.tsx` 和 `useAppRuntime` 的状态 hook、route 的 Screen props 投影、Account raw session/host 能力逃逸、全局 WebView 状态 owner、AppNavigator feature 隔离、行为测试读取生产源码字符串、旧路径、barrel 和依赖环。它还递归检查 tracked plugin 的进程级 WebView 清理调用。合法/非法 fixture 由 `npm run test:architecture` 固定。规则失败应修正 ownership，不得用文件级豁免绕过，也不得新增 LOC、文件数或 props 数量门禁。

## 改动边界

- 结构重构默认保持站点协议、Query key、缓存生命周期、权限、持久化 key、备份 schema、SecureStore/Cookie 边界、原生 plugin 和发布配置不变。
- 为保持行为而抽取职责、消除循环或满足静态门禁可以调整实现；计划外产品缺陷仍按 `AGENTS.md` 先报告、后授权修复。
- 每批提交应能独立验证和回滚，不混入产品功能或无关格式化。
