<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/yuetan-night.png">
    <img src="docs/assets/yuetan-day.png" width="100%" alt="阅坛 · 一个首页浏览 NodeSeek、linux.do、V2EX 和妖火。浅色与深色主题下的帖子列表和阅读界面。">
  </picture>
</p>

<p align="center">
  <strong>阅坛</strong> · 本地优先的 Android 论坛客户端<br>
  跨站搜帖，分站提醒，收藏留在本机。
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
  <sub>Android 10+ · arm64-v8a &nbsp;·&nbsp; <a href="#四站对照">四站对照</a> &nbsp;·&nbsp; <a href="docs/privacy.md">隐私说明</a></sub>
</p>

## DoH + ECH 与请求指纹

<picture>
  <source media="(max-width: 560px)" srcset="docs/assets/network-small.png">
  <img src="docs/assets/network.png" width="100%" alt="DoH + ECH 一键优选。用示例数据对照四站当前线路与加密组合的响应时间。">
</picture>

**换了网络，先看看哪条线路更快。** 在「我的 → 网络设置 → DoH + ECH」点「一键优选」，对比四站的响应时间和 HTTP 状态。只有复测时四站都能连通的组合才会入选。当前线路更好时，阅坛会建议保留。点「应用」才会切换。

<details>
<summary><strong>如何选择服务、判断结果和使用代理</strong></summary>

- **域名解析**　DoH 通过 HTTPS 加密查询。网站支持时，阅坛会尝试用 ECH 隐藏握手中的域名。两项可以使用同一家服务，也可以分别选用内置或自定义服务。
- **怎么看结果**　「测试当前网络」可单独检查四站。优选表格显示收到响应头的耗时，下方另列查询成功次数和耗时中位数。401 或 403 也算可达，阅读时可能还要登录或验证。
- **握手结果**　「Cloudflare 已确认 ECH」只代表诊断连接。各站是否用了 ECH，可在「网络日志」查看。
- **VPN 和应用代理**　阅坛默认跟随系统。VPN 接管阅坛时，DoH 默认暂停，断开后恢复。应用代理可保存多套 HTTP 或 SOCKS5 配置，与 DoH 互斥。代理未生效时不会自动直连。VPN 或应用代理生效时不能运行「一键优选」。

</details>

优选不携带论坛账号或 Cookie。服务商能看到交给它查询的域名。[测速规则与网页网关](docs/privacy.md#网络设置)

<picture>
  <source media="(max-width: 560px)" srcset="docs/assets/profile-small.png">
  <img src="docs/assets/profile.png" width="100%" alt="请求指纹适配原理。以本机 Android WebView 为参照，沿用网页的 User-Agent，并根据检测结果调整部分 TLS 握手特征。">
</picture>

**请求指纹随本机 WebView 自动适配。** 无论从列表读帖，还是在应用内打开网页，阅坛都会尽量让两边的浏览器标识和握手特征保持一致。

- **User-Agent**　读取 NodeSeek、linux.do 和妖火的帖子时，沿用网页的浏览器标识，或读取本机 WebView 的默认值。
- **TLS 握手**　本机连续三次检测结果一致后，传输库才据此调整部分握手参数。WebView 升级后会重新检测。

检测不访问外部网站，也不读取站点 Cookie。网站仍可能要求登录或验证。[检测与缓存范围](docs/privacy.md#请求指纹适配)

## 搜索、阅读与互动

<picture>
  <source media="(max-width: 560px)" srcset="docs/assets/reading-small.png">
  <img src="docs/assets/reading.png" width="100%" alt="跨站搜索与长帖阅读示意。搜索「壁纸」可按站查看结果，点「只看楼主」找到后续更新。">
</picture>

**只记得帖子里有「壁纸」两个字？** 在「全部」搜一次，各站分别列出结果。点「查看全部」进单站细找，打开长帖后可以直达楼层、正序或倒序翻页。

- **找回读过的解法**　登录 linux.do 后可以筛选「我读过」「我赞过」「已解决」，也能在话题里展开已采纳答案。[高级筛选与 AI 搜索](docs/site-guide.md#找回看过的话题)
- **追更新，找原图**　筛选「只看楼主」「只看带图」，或在已加载的评论中查找。点开配图可全屏浏览。正文支持生成长图、保存和分享。

<details>
<summary><strong>代码与公式、阅读排版、收藏与换机</strong></summary>

- **技术帖**　代码块可横向滚动，一键复制完整代码。支持代码与终端多标签页、ANSI 着色、表格、MathJax 公式和折叠引用。
- **图片**　支持十图轮播。正文加载后，点「分享 → 生成长图」，预览后保存到相册或直接分享。长图可附原帖二维码。私信和悄悄话不支持生成长图。
- **外观**　在「我的 → 外观」切换深浅主题，分别调整界面和阅读字号（85% 至 140%）、行距、正文宽度、列表密度和未读圆点。内置思源黑体，支持下载并校验 4 款官方字体，也可导入本地字体。
- **本机收藏**　点亮右上角的星标，在「我的 → 收藏」跨站回看。本机收藏与原站收藏分开管理。浏览历史默认保留最近 5,000 条。
- **备份**　在「我的 → 备份 / 恢复」导出脱敏的 JSON 文件，换机后可合并恢复收藏、关注和历史。文件上限为 5 MiB。[备份范围与设置覆盖规则](docs/privacy.md#本机资料)

</details>

<picture>
  <source media="(max-width: 560px)" srcset="docs/assets/tools-small.png">
  <img src="docs/assets/tools.png" width="100%" alt="发帖和消息提醒示意。主帖草稿在本机保存，Android 通知显示回复摘要。">
</picture>

**主帖草稿按站点和账号保存在本机。** 回到同一账号就能继续编辑。提交结果不明确时保留草稿，不会自动重发。楼层回复草稿只保留到离开当前主题页。

- **图文编辑**　NodeSeek 和 linux.do 支持富文本与 Markdown 切换、插图、投票和预览。妖火支持 UBB 可视化编辑与源码切换。
- **分站提醒**　在「消息 → 消息通知设置」选择要接收提醒的站点。通知可显示互动者昵称，隐藏帖子标题、正文和私信内容。提醒时间受 Android 后台调度影响。

## 四站对照

在「我的 → 内容源」拖动排序，或停用不常看的站点。停用后仍保留本机资料。

| 论坛 | 浏览、搜索与互动 |
| --- | --- |
| [**NodeSeek**](docs/site-guide.md#nodeseek) | 游客可读，登录后可用站内搜索。支持发帖、编辑、签到、送鸡腿、星尘收款卡和私信回复。 |
| [**linux.do**](docs/site-guide.md#linuxdo) | 游客可读，登录后可用高级搜索。支持阅读进度同步、书签、表情回应、Connect 和 [LD 士多](docs/site-guide.md#ld-士多)。 |
| [**V2EX**](docs/site-guide.md#v2ex) | **公开只读**，支持节点筛选和本机收藏。通过 SOV2EX 搜索时，可限定作者与时间。 |
| [**妖火**](docs/site-guide.md#妖火) | **看帖和搜索需登录**。支持悬赏、派币、投票和图文回复，也能回复已有消息。 |

各站独立登录，互动权限以原站和当前账号为准。未登录 NodeSeek 或 linux.do 时，可以选用 Google 搜索站内内容。[四站使用指南](docs/site-guide.md)

## 安装与隐私

阅坛没有自建后端和云端账号。各站分别管理会话、验证和缓存。浏览、搜索、上传及更新会按功能访问原站或第三方服务。[本机资料](docs/privacy.md#本机资料)　·　[第三方服务与隐私](docs/privacy.md)

<details>
<summary><strong>安装要求与更新校验</strong></summary>

从 [GitHub Releases](https://github.com/everythink98/wz-android/releases) 下载 [最新 APK](https://github.com/everythink98/wz-android/releases/latest/download/app-arm64-v8a-release.apk)。正式版适用于 Android 10（API 29）及以上的 `arm64-v8a` 设备。

在「我的 → 关于阅坛」检查更新，下载支持断点续传。应用内更新会在唤起系统安装前校验文件 SHA-256、包名 `com.wz.reader`、版本和内置签名证书。取消安装后，可离线复用已校验的安装包。

</details>

<details>
<summary><strong>本地开发与项目文档</strong></summary>

Node.js 版本见 [`.nvmrc`](.nvmrc) 和 [`package.json`](package.json) 的 `engines.node`。项目使用 Expo Prebuild 和 Development Build，不支持 Expo Go。`npm ci` 会应用 `patches/` 补丁并构建离线编辑器资源。

```sh
npm ci
npm run verify
```

首次构建 Android 前，按[传输库构建说明](modules/forum-platform/transport/README.md)从源码生成或导入锁定的 AAR 和 POM，再运行 `npm run android`。后续构建复用本机校验通过的版本。版本号见 [`package.json`](package.json) 和 [`app.json`](app.json)，后者还包含 Android 的 `versionCode`。

[项目现状](docs/current-state.md)　·　[协作规则](AGENTS.md)　·　[视觉设计](DESIGN.md)　·　[领域契约](docs/domain-contracts.md)　·　[性能采样](docs/performance/README.md)　·　[未决项](docs/code-cleanup-map.md)　·　[现场验收](tests/live/agent-live.md)

</details>
