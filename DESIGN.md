# 阅坛设计指南

面向 Android（无 iOS 目标）。色板、圆角与控件以 `src/ui/theme/tokens.ts`、`src/ui/controls/` 与 `src/ui/navigation/` 为准。

## 样式放在哪里

- 原生视图的固定样式放在模块内的样式文件中，例如 `src/features/topic/styles.ts` 和 `src/features/account/loginStyles.ts`。组件负责选择状态样式，传入测量值、动画值等运行时数据。
- 主题色、圆角和排版从 `src/ui/theme/tokens.ts` 取值。通用布局和分隔线复用 `src/ui/theme/layout.ts`，底部弹层复用 `src/ui/sheets/styles.ts`。正文和界面各自按用户设置缩放。
- 编辑器 CSS 写在 `src/ui/composer/editorRuntime.less`，其他 WebView 的 CSS 写在 `src/platform/web/`。用 `_` 开头的 Less 文件存放共享规则，页面按需导入。修改后运行 `npm run build:composer` 生成编辑器文档和网页样式，原生 SVG 预览还需重新构建 Android 应用。

## 核心原则

- 内容优先：保主题蓝与 Radix 中性色阶，正文/列表用连续实底；禁营销渐变、装饰玻璃卡与多余标语（层级不清改布局而非补文案）。
- 浅色连续白底，普通工具不堆灰黑底块；稀疏页不靠大头像/装饰卡填屏。
- 复用项目共用控件、React Native 基础组件、Lucide、Reanimated、Gesture Handler，不引并行 UI/动画库。
- 闪现修挂载/状态根因，禁淡入遮盖；尊重减少动态效果，滚动/模糊无逐帧 JS 布局；未确认恢复不显成功。
- 新建或替换的通用控件以至少 48 dp 触控区为目标，已有顶栏至少保留 44 dp。普通文字在浅深主题下的对比度至少为 4.5:1。大字号和窄屏下关键操作仍可见可点，读屏能识别动作、选中和禁用状态。

## 已否决方向（禁恢复）

1. 黑底/黑色替主题蓝选中态，或给普通工具/下拉堆灰黑底块。
2. 全站胶囊化或一律直角（按 `readerRadii` 与例外）。
3. 首页/搜索/消息筛选 Tab 加毛玻璃（筛选实底、底栏玻璃）。
4. 四个主 Tab 底栏材质不一致。
5. 顶栏返回/关闭/收藏/更多加圆形或成组玻璃外框。
6. 「我的」主账号折叠、下方受资料窄列牵连，或设置项逐条包胶囊卡。
7. 站点设置拉小面板，或次数选项铺一排数字按钮。
8. 主题 Tag 全部同色（按名稳定配色，状态功能色独立）。
