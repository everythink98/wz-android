# 原站冷启动对照与三站网页解析

## 冷启动对照

在已连接 ADB 的模拟器上保留现有安装和登录态。电脑上的验收脚本通过 `agent-device` 操作 App，并通过模拟器的 WebView 调试连接打开原网页。原站对照支持已有网页登录窗口的妖火、NodeSeek 和 linux.do。

```powershell
$post = 'https://www.yaohuo.me/bbs/book_re.aspx?id=1616277&classid=177&tofloor=5'
node scripts/open-live-topic.mjs --cold --view native $post
node scripts/open-live-topic.mjs --cold --view original $post
```

`--cold` 先按 Android 桌面图标的方式启动阅坛，等首页出现后再执行对照。`native` 使用已有的原生帖子深链。`original` 自动打开该站的「原站网页登录」，将可见 WebView 导航到指定网址。保留当前会话，测试工具无需填密码或点登录提交。核对标题、楼层、票数或当前账号的操作按钮。[验收命令](../scripts/open-live-topic.mjs) · [Agent Live](../tests/live/agent-live.md)

在 PowerShell 里直接运行 `node` 可以完整传递楼层链接里的 `&`。NodeSeek 首页、分区和分页的原站对照也支持 `sortBy`，例如 `node scripts/open-live-topic.mjs --cold --view original 'https://www.nodeseek.com/?sortBy=postTime'`。连接多台设备时用 `--serial emulator-5554` 指定目标。已打开同站网页登录窗口时，省略 `--cold` 可直接换到另一条阅读链接。

## 三站分别依赖什么

| 站点与功能 | 可以独立于页面布局的部分 | 当前仍需读网页的部分 |
| --- | --- | --- |
| 妖火评论 | 登录 UID、作者资料链接中的 UID、回复行的 `data-reply-id` 能识别本人回复。楼层只用于展示和定位。 | 回复正文和作者需要在对应回复行取。操作区要与正文、引用分开。旧版页面可保留经过主题和回复 ID 校验的原站操作链接。[回复解析](../src/sources/yaohuo/topicParser.ts) |
| 妖火视频、附件、投票和收藏 | 视频占位元素有媒体类型与地址，投票按钮有选项 ID，收藏成功的 JSON 回执可能有收藏记录 ID。 | 附件入口、投票选项文案及部分票数来自 HTML。收藏回执缺记录 ID 时，现有实现还会核对收藏页。[主题解析](../src/sources/yaohuo/topicParser.ts) · [操作回执](../src/sources/yaohuo/actionClient.ts) |
| 妖火列表、账号、消息和表单 | 列表优先读同站帖子链接，分页优先读页码或下一页链接。新版消息有消息 ID。提及候选与表情目录已有 JSON。 | 列表条目、账号资料、消息正文仍由网页提供。部分历史消息即使外层是 JSON，里面也是 HTML 片段。发帖和回复要读当前表单的提交地址、隐藏字段和限制。[列表](../src/sources/yaohuo/feedParser.ts) · [表单与分页](../src/sources/yaohuo/protocol.ts) · [消息](../src/sources/yaohuo/notifications.ts) |
| NodeSeek 首页、分区、搜索和详情 | 网页中可带 `topicList`、`postData` 等结构化数据。可用同页、同帖的数据补回复 ID、作者 ID、计数和编辑信息。 | 这些入口读取 HTML。渲染出来的当页条目、顺序和正文可能比内嵌数据新。用户空间的发帖和回复列表、通知、私信另有 JSON 接口。[读取入口](../src/sources/nodeseek/reader.ts) · [列表解析](../src/sources/nodeseek/feedParser.ts) · [通知与私信](../src/sources/nodeseek/notifications.ts) |
| L 站论坛与 Connect 等级页 | 论坛列表、帖子、回复和会话主要使用 Discourse JSON。删除权限直接采用 `can_delete`，包括显式的 `false`。部分站点设置随网页预载，也是按字段读取。 | 正文的 `cooked` 字段本身就是 HTML。Connect 页面提供升级进度明细，目前没有核实到统计口径相同的 JSON 来源。继续从卡片读取，字段不全时显示暂不可用。[论坛读取](../src/sources/linuxdo/reader.ts) · [权限映射](../src/sources/discourse/model.ts) · [Connect 解析](../src/sources/linuxdo/connectLevel.ts) |

## 已实现的处理

- 妖火用当前账号和作者 UID 判断现代回复的所有权，按回复 ID 定位删除对象。优先使用站点操作区的链接，旧版回复继续识别已核对的删除链接。已知费用和附件数量时由 App 展示，缺字段时打开对应原站楼层。实际提交使用原站确认页的目标与校验字段，并检查回执。[回复解析](../src/sources/yaohuo/topicParser.ts) · [确认表单](../src/sources/yaohuo/actionClient.ts)
- 妖火主楼和回复的标准视频、HLS 和 FLV 占位使用同一个媒体渲染流程。HLS 按站点标记交给播放器，即使媒体地址没有 `.m3u8` 后缀也能选择流格式。[站点媒体解析](../src/sources/yaohuo/topicParser.ts) · [视频播放器](../src/ui/content/ForumContentVideo.tsx)
- 妖火投票显示原站提供的参与人数。查看结果时可按票数降序排列，再切回原顺序。当前原站结果页只公开票数和是否已投票。App 收到成功回执后按账号、帖子在本机保存选择，只有能唯一对应选项时才标注「已选」。帖底的站点修改记录单独显示作者和时间。[投票展示](../src/features/topic/components/TopicPolls.tsx) · [本机选择](../src/platform/storage/yaohuoPollChoice.ts)
- NodeSeek 首页、分区与搜索按当前结果区域中的帖子链接识别各行，排除轮播和侧栏，保留页面顺序。使用 Set 去重，使用 Map 从同页内嵌数据补充字段。空结果保持为空。[列表解析](../src/sources/nodeseek/feedParser.ts)
