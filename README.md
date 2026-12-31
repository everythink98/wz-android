<p align="center">
  <a href="docs/assets/yuetan.mp4?raw=true">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/yuetan-night.png">
      <img src="docs/assets/yuetan-day.png" alt="阅坛 · 四个论坛，一个首页。打开 60 秒功能演示，查看 DoH + ECH 一键优选、请求指纹适配、跨站搜索和富文本发帖。">
    </picture>
  </a>
</p>

<p align="center">
  <strong>阅坛</strong> · 本地优先的 Android 论坛客户端<br>
  NodeSeek &nbsp;·&nbsp; linux.do &nbsp;·&nbsp; V2EX &nbsp;·&nbsp; 妖火
</p>

<p align="center">
  <a href="https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cta-download-dark.svg">
    <img src="docs/assets/cta-download-light.svg" width="158" alt="下载最新版 APK">
  </picture></a>&nbsp;&nbsp;<a href="https://github.com/everythink98/wz-android/releases"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cta-releases-dark.svg">
    <img src="docs/assets/cta-releases-light.svg" width="108" alt="全部版本">
  </picture></a>
  <br>
  <sub>Android 10 及以上　·　arm64-v8a　·　<a href="docs/assets/yuetan.mp4?raw=true">60 秒功能演示</a></sub>
</p>

<p align="center">
  <a href="#doh--ech-一键优选">DoH + ECH</a>　·　<a href="#请求指纹适配">请求指纹</a>　·　<a href="#消息提醒">消息提醒</a><br>
  <a href="#搜索与阅读">搜索与阅读</a>　·　<a href="#发帖与回复">发帖回复</a>　·　<a href="#站点支持">四站对照</a>
</p>

## DoH + ECH 一键优选

**换条线路，打开帖子会更快吗？** 在「我的 → 网络设置」点「测试当前网络」，查看四个论坛各自的响应时间。打开「DoH + ECH」，点「一键优选」，对比当前线路和候选服务。

![四站响应时间对比示意。灰蓝色是当前线路，橙色是加密组合。图中数字为示例，实际结果取决于当前网络。](docs/assets/network.png)

1. **分开选服务**　DoH 用 HTTPS 加密域名查询。网站支持时，阅坛会尝试用 ECH 隐藏握手中的域名。域名解析和 ECH 配置可以用同一家服务，也可以分别选用内置或自定义服务。
2. **逐站看结果**　优选会把加密组合和当前线路放在同一轮测试里，逐站列出 HTTP 状态和收到响应头的耗时。只有复测时四站都可达的组合才会入选。
3. **自己决定是否切换**　当前线路表现更好时，阅坛会建议保留。选好新组合，点「应用」才切换。从 Wi-Fi 换到移动网络后，可以重新测一次。

<details>
<summary><strong>测速读数、VPN 和应用代理</strong></summary>

- **读数**　表格里的毫秒数是各站响应时间。下方另列地址查询和 ECH 查询的成功次数与耗时中位数。收到 401 或 403 也算可达，阅读时可能还要登录或验证。
- **验证**　「Cloudflare 已确认 ECH」只代表诊断连接。要看某个站点实际用了什么握手方式，打开「网络日志」。
- **VPN**　阅坛默认跟随系统。启用 DoH 后，VPN 接管阅坛时 DoH 默认暂停，断开后恢复。VPN 或应用代理生效时不能运行「一键优选」。
- **应用代理**　可保存多套 HTTP 或 SOCKS5 配置。应用代理与 DoH 只能启用一项。代理设置未能生效时，阅坛不会自动改为直连。

</details>

优选不携带论坛账号或 Cookie。**服务商能看到交给它查询的域名。** 回退到普通 HTTPS 时，网络也可能看到域名。启用前请了解[测速规则、网页网关与 ECH 的适用范围](docs/privacy.md#网络设置)。

## 请求指纹适配

从应用内网页切回原生帖子列表，网站看到的浏览器标识和连接特征可能不同。**阅坛以手机上的 Android WebView 为参照，自动适配请求指纹。** 无需手动配置。

- **浏览器标识**　读取 NodeSeek、linux.do 和妖火的帖子时，阅坛会沿用网页的 User-Agent，或读取本机 WebView 的默认值。
- **TLS 握手**　阅坛在本机检测 WebView 的握手特征。连续三次结果一致后，传输库据此调整部分握手参数。WebView 升级后会重新检测。

检测只在本机进行，不读取论坛 Cookie。站点仍可能要求登录或完成验证。[了解检测与缓存范围](docs/privacy.md#请求指纹适配)

## 搜索与阅读

在「全部」看四站新帖，点站名切换论坛。只记得帖子里有「壁纸」两个字？搜一次就能按站预览结果，点「查看全部」再到单站细找。

![阅坛界面示意。搜索「壁纸」，打开 linux.do 的山水壁纸帖，在深色主题下筛选楼主回复，找到月色版。](docs/assets/reading.png)

- **追楼主更新**　长帖可以直达楼层、正序或倒序翻页，也可以筛选「只看楼主」「只看带图」。「评论内查找」会搜索已加载的回复。
- **找回看过的解法**　登录 linux.do 后，按「我读过」「我赞过」或「已解决」缩小搜索范围。打开话题，展开「已采纳答案」就能预览解法。[查看筛选和 AI 搜索](docs/site-guide.md#找回看过的话题)
- **读代码和公式**　代码块可横向滚动，一键复制完整代码。正文支持代码与终端多标签页、ANSI 着色、表格、MathJax 公式和折叠引用。
- **看大图，分享长图**　点配图全屏查看，支持十图轮播。正文加载后，点「分享 → 生成长图」，预览后保存到相册或直接分享。长图可附原帖二维码。私信和悄悄话不支持生成长图。

在「我的 → 外观」切换深浅主题。界面与阅读字号可分别调到 85% 至 140%，还可以调整行距、正文宽度、列表密度和未读圆点。内置思源黑体，支持下载并校验 4 款官方字体，也可导入本地字体。

## 收藏、发帖与消息

![阅坛界面示意。按站查看本机收藏，编辑带图主帖，按站设置 Android 消息提醒。](docs/assets/tools.png)

### 收藏与换机

点亮帖子右上角的星标，在「我的 → 收藏」跨站回看。本机收藏与原站收藏分开管理。收藏、关注和浏览历史保存在本机，历史默认保留最近 5,000 条。

在「我的 → 备份 / 恢复」导出脱敏的 JSON 文件，在新设备上合并恢复。文件上限为 5 MiB。恢复前请查看[备份范围与设置覆盖规则](docs/privacy.md#本机资料)。

### 发帖与回复

- **NodeSeek 和 linux.do**　可在富文本和 Markdown 之间切换，插入图片、创建投票、预览排版。linux.do 还支持版块模板、标签和站内附件。
- **妖火**　可在 UBB 可视化编辑和源码之间切换，插入表情、图片和视频，也能发布悬赏、派币或投票帖。

**主帖写到一半，下次可以接着写。** 发帖和编辑主帖的草稿按站点和账号保存在本机。提交结果不明确时，阅坛会保留草稿，等你核对，不会自动重发。楼层回复草稿只保留到离开当前主题页。

### 消息提醒

在「消息 → 消息通知设置」打开 Android 消息通知，分别选择是否接收 NodeSeek、linux.do 和妖火的提醒。后台定期检查，提醒时间受系统调度影响。进入消息中心，可查看并回复这些站点的已有私信或聊天。

通知只显示互动摘要，例如「小舟发表了回复，另有 2 条新互动」。可能显示昵称，帖子标题、正文和私信内容不会出现在系统通知里。

## 站点支持

| 站点 | 可以做什么 |
| --- | --- |
| [**NodeSeek**](docs/site-guide.md#nodeseek) | 游客可读。登录后可用原站搜索、编辑主帖和回复、普通或随机签到、送鸡腿、使用星尘收款卡。 |
| [**linux.do**](docs/site-guide.md#linuxdo) | 游客可读。登录后可用高级搜索、同步阅读进度、编辑或删除回复、管理书签、查看 Connect 等级和积分。内置 [LD 士多](docs/site-guide.md#ld-士多)。 |
| [**V2EX**](docs/site-guide.md#v2ex) | **公开只读**。按节点筛选，通过 SOV2EX 限定作者、时间和关键词。不提供登录、站内通知或写操作。 |
| [**妖火**](docs/site-guide.md#妖火) | **看帖和搜索需要登录**。支持 UBB 发帖、追加悬赏、回复与删回复、投票、收藏和回复已有消息。 |

各站独立登录，互动权限以原站和当前账号为准。未登录 NodeSeek 或 linux.do 时，可选择 Google 站内搜索。在「我的 → 内容源」可拖动排序或停用站点，停用后仍保留本机资料。

[四站使用指南](docs/site-guide.md)　·　[安装与更新](#安装与更新)　·　[隐私说明](#隐私与第三方接收方)

## 安装与更新

从 [GitHub Releases](https://github.com/everythink98/wz-android/releases) 下载 [最新 APK](https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk)。正式版适用于 Android 10（API 29）及以上的 `arm64-v8a` 设备。

在「我的 → 关于阅坛」检查更新，下载支持断点续传。应用内更新会在唤起系统安装前校验文件 SHA-256、包名 `com.wz.reader`、版本和内置签名证书。取消安装后，可离线复用已校验的安装包。

## 隐私与第三方接收方

阅坛没有自建后端或云端账号，不提供云同步或服务端内容镜像。各站分别管理会话、验证和缓存。浏览、搜索、上传和更新会按功能访问原站或第三方服务。

[本机存储与备份](docs/privacy.md#本机资料)　·　[搜索与媒体](docs/privacy.md#搜索与媒体)　·　[账号验证](docs/privacy.md#账号验证)　·　[完整隐私说明](docs/privacy.md)

## 本地开发

Node.js 版本见 [`.nvmrc`](.nvmrc) 和 [`package.json`](package.json) 的 `engines.node`。项目使用 Expo Prebuild 和 Development Build，不支持 Expo Go。`npm ci` 会应用 `patches/` 补丁并构建离线编辑器资源。

```sh
npm ci
npm run verify
```

首次构建 Android 前，按[传输库构建说明](modules/forum-platform/transport/README.md)从源码生成或导入锁定的 AAR 和 POM，再运行 `npm run android`。后续构建复用本机校验通过的版本。版本号见 [`package.json`](package.json) 和 [`app.json`](app.json)，后者还包含 Android 的 `versionCode`。

### 项目文档

[项目现状](docs/current-state.md)　·　[协作规则](AGENTS.md)　·　[视觉设计](DESIGN.md)　·　[领域契约](docs/domain-contracts.md)　·　[性能采样](docs/performance/README.md)　·　[未决项](docs/code-cleanup-map.md)　·　[现场验收](tests/live/agent-live.md)
