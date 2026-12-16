# LD 士多原生商城性能复核

2026-12-16 · Android 15 · 主模拟器 WZ_Pixel_API_35 · 1080 × 2400 · 90 Hz

## 测量口径

基于 `4b1683f8` 的本地工作区。基线和交付包的 SHA-256 前缀分别为 `3CE629ADF2AC` 和 `A778C31F6438`，两包 ART 状态均为 `verify`。本次核对商品首屏、列表滑动、打开详情和返回。冷启动主模拟器后，在同一次开机内用相同手势比较两份 x86_64 Release 测试包。两包均为 1.3.179（183）。每次只覆盖安装，核对签名、安装包摘要、UID、首次安装时间和账号状态。保留应用数据和系统缓存。L 站已登录，商品来自士多公开列表。

- **常规滑动**。按[既有性能经验](README.md)关闭录屏和 Perfetto。每轮从「综合」切到「销量」，核对列表开头的商品。连续向下浏览 5 次，再向上回看 4 次。手势横坐标 526，纵坐标在 1960 和 945 之间，单次 425 毫秒，间隔约 0.5 秒。每次手势之后读 Android 已有的 `dumpsys gfxinfo com.wz.reader framestats` 环形缓冲，按 IntendedVsync 去重，只纳入 Flags 为 0 且已完成的新增帧。用项目 [summarize_frames](../../scripts/performance/android_fluidity.py) 计算 FrameCompleted 减 IntendedVsync 的分位数与连续超期。前后用 `dumpsys meminfo --local -s com.wz.reader` 取 PSS，自然驻留受缓存与回收时机影响。
- **轻量交叉核对**。另做同一路径，预热一轮后记录三轮。每段 11.2 秒，16 MiB 环形缓冲，只启用 `android.surfaceflinger.frametimeline` 和 `linux.process_stats`，后者每秒一次。没有开启 `gfx`、`view`、调度栈或录屏。查验进程、UID、MainActivity 图层、帧标识、显示帧匹配及数据丢失。用 trace 结束前 11 秒排除启动追踪时可能带入的历史帧。[FrameTimeline](https://perfetto.dev/docs/data-sources/frametimeline) 的应用帧时长和相邻呈现间隔是两个指标。超期按系统的 App Deadline Missed 标签统计。
- **首屏与转场**。另用 Android 的 `screenrecord --bugreport`，540 × 1200、10 Mbps。按项目 [frame_times_ns](../../scripts/performance/android_return_pixels.py) 读取 Winscope v2 的单帧时间，与发出输入前的设备 uptime 对齐。以连续两帧满足条件的首帧计时。商城首屏要求分类和综合选中、首行两列都有价格。详情要求底栏主按钮完整可见，返回要求「全部」和「销量」回到原位。每组 3 次，含命令分发、原生动画和录屏开销，输入时间标记精度约 10 毫秒。真站首屏还包含网络和商品变化。

## 结果

### 常规滑动

| 版本 | 有效帧 | P95（毫秒） | P99（毫秒） | 最长帧（毫秒） | 超期帧 | 滑动后 PSS（MiB） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 基线 1 | 762 | 15.00 | 21.69 | 23.35 | 9 | 347.4 |
| 基线 2 | 759 | 14.72 | 21.49 | 22.24 | 8 | 353.0 |
| 基线 3 | 758 | 15.00 | 21.44 | 22.59 | 9 | 358.1 |
| 交付包 1 | 763 | 15.17 | 21.70 | 23.88 | 9 | 347.2 |
| 交付包 2 | 757 | 15.08 | 21.89 | 33.05 | 9 | 357.1 |
| 交付包 3 | 759 | 15.24 | 21.82 | 22.34 | 9 | 336.0 |

两版各 2,279 帧。三轮合并后按最近秩法计算，基线和交付包的 P50 为 13.42 和 13.36 毫秒，P95 为 14.92 和 15.13 毫秒，P99 为 21.53 和 21.82 毫秒。超期分别为 26 和 27 帧，两版均无连续超期、无超过 35 毫秒的帧。交付包尾部略慢，未观察到稳定的滚动提速。

双列列表在本设备上把初始保留行数从 10 调整为 5，输入搜索草稿不再触发商品图片重渲染。评价与商品说明共用一个列表，下拉只取新第一页，成功后替换旧页。参考 [FlatList 配置](https://reactnative.dev/docs/optimizing-flatlist-configuration)与[原生硬件层](https://reactnative.dev/docs/view#rendertohardwaretextureandroid-android)。

试过将双列商品的整个文字区绘制在硬件层上。这个中间版三轮滑动后 PSS 的中位数为 372.3 MiB，合并 P95 为 15.35 毫秒。交付包将硬件层缩小到价格行，并让图片自身处理圆角，省去一层裁剪容器。滑动后 PSS 的中位数为 347.2 MiB，基线为 353.0 MiB。不同轮次的范围有重叠，无法据此确认长期内存下降，也无法分离两项调整的贡献。

### 轻量追踪

| 版本 | 应用帧 | 应用帧 P95（毫秒） | P99（毫秒） | 应用超期 | 丢帧 | 呈现间隔 P95（毫秒） | 较长间隔 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 基线 1 | 789 | 14.44 | 16.22 | 0 | 0 | 12.95 | 2 |
| 基线 2 | 785 | 14.37 | 15.72 | 1 | 0 | 12.94 | 4 |
| 基线 3 | 788 | 14.40 | 15.79 | 0 | 0 | 13.48 | 6 |
| 交付包 1 | 789 | 14.33 | 15.58 | 0 | 0 | 12.95 | 1 |
| 交付包 2 | 790 | 14.61 | 16.47 | 0 | 0 | 13.23 | 4 |
| 交付包 3 | 787 | 14.33 | 16.75 | 0 | 0 | 13.25 | 2 |

每轮只有一个匹配进程和图层。帧标识唯一，显示帧匹配完整，未发现追踪丢失。此处的超期只按 FrameTimeline 的系统标签计数，常规滑动按 FrameCompleted 是否晚于 FrameDeadline 计数，两组各自对照。

### 首屏与详情

| 操作 | 基线三次（毫秒） | 交付包三次（毫秒） |
| --- | --- | --- |
| 选过「先逛逛」后从同一账号重进，直到首行价格出现 | 452、509、453 | 554、458、472 |
| 销量列表点击同一商品，直到详情底栏出现 | 418、414、421 | 408、405、413 |
| 从详情返回，恢复原列表 | 426、414、419 | 406、413、423 |

首行价格出现时间的中位数从基线 453 毫秒变为 472 毫秒。中间版曾让所有入口都等待论坛账号核对，主模拟器上三次测得 774、805、763 毫秒。交付包只在当前论坛会话和账号匹配时沿用用户已选的游客模式。成功连接、换号或重新启动应用后不再沿用这次选择。首次恢复士多身份仍先核对账号，防止混用游客和登录数据。未测量首次授权耗时。

商品详情底栏出现时间中位数从 418 毫秒变为 408 毫秒，返回从 419 毫秒变为 413 毫秒。商品详情已预热。首屏和转场均只有三次观测，不据此判断总体变快或变慢。

## 交互验收和限制

- 在 [Agent Live](../../tests/live/agent-live.md#ld-士多) 的 STORE-01 至 STORE-04 范围内复核了下列只读交互。STORE-05（LDC 收银台与支付核对）未做设备验收，记为 `NOT_VERIFIED`。
- 跨页、筛选和外店取消在调整图片容器前实测，交付包再次验证了价格列表、商品详情、图片、头像与往返。在主模拟器的「我的 → linux.do → LD 士多」入口实测了登录状态保留、连接提示与游客浏览。真实站点共看到 26 件不同商品，跨过每页 20 件的分页边界。核对分类、四种排序与价格双向切换、单双列、筛选放弃及应用、单项移除、下拉刷新、售罄和补货提示。价格排序切回最新后，Android 无障碍节点不再残留降序。
- 实测商品详情、图片预览与关闭、3 条已购评价、商家主页和逐级返回。外部店铺先提示目标域名，取消后仍在应用内。游客搜索、我的订单及兑换入口会提示连接。
- L 站登录和士多授权各自独立。首次验收时士多尚未授权，仅核对了游客路径。站内帖子链接没有合格的现场样本。窄屏和大字号用组件测试覆盖。本轮未执行远端写入、领券、下单或支付。
- 这是同一台模拟器按版本顺序运行的定向检查。真实网络、在售商品、图片缓存、宿主负载及系统回收会影响结果。未做交错发版基准或实体机能耗测量。小幅差异不足以推断其他设备的表现。

## 登录后的样式与交互复核

同一台主模拟器稍后已有士多授权。覆盖安装后核对了 L 站登录与「我的士多」连接状态。以下是登录后的补测，前面的首次测量数据保持不变。

- 在「公益站」搜索真实商品，设置最低价使结果为空，再清除筛选。搜索词、分类和单列结果保留。打开大图、店铺并逐级返回。封面加载失败的另一件商品不再保留空白大图入口，说明和评价可以正常阅读。
- 在确认订单页核对了单件上限和多件兑换。单价 10 LDC 的商品先用加号从 1 件改为 2 件，再手输 3 件，服务端核价依次为 10、20、30 LDC。返回后订单列表未新增记录。
- 确认收藏搜索、券包的三个标签页和系统消息均可读取。当前账号对应列表为空，未取得真实可用券或未读消息样本。使用已有订单核对金额、进度和只读刷新，收货内容保持隐藏。用合成数据验证选券、重新核价、收货面板的返回与复制，以及离开页面和迟到回调的处理。

### 登录后双列列表滑动

在同一次开机内，按前文常规滑动路径从「全部 → 销量」开始，每轮下滑浏览 5 次、回看 4 次，均未录屏或开启 Perfetto。两版均为 x86_64 Release、ART `verify`，安装身份和登录状态保持不变。下表用各轮分位数的中位数比较，最长帧取三轮最大值。

| 样式版本（APK 摘要前缀） | 各轮有效帧 | 各轮 P95（毫秒） | P99 中位数（毫秒） | 最长帧（毫秒） | 各轮超期帧 |
| --- | --- | --- | ---: | ---: | --- |
| 调整前 `A778C31F6438` | 716 / 746 / 748 | 17.31 / 15.11 / 15.12 | 21.68 | 46.29 | 17 / 9 / 8 |
| 调整后 `5D93AF83B2A5` | 745 / 742 / 742 | 17.09 / 15.67 / 15.52 | 21.94 | 23.72 | 8 / 9 / 10 |

调整后 2,229 帧中有 27 帧超期，未见连续超期或超过 35 毫秒的帧。调整前 2,210 帧中有 34 帧超期，2 帧超过 35 毫秒。P95 中位数从 15.12 增至 15.67 毫秒，未观察到稳定提速。首轮图片缓存、应用进程存活时长和双列行高均有差异，本次只用来检查样式调整是否带来明显卡顿。

## 如何复核

三段基线追踪依次命名为 `before1.pftrace` 至 `before3.pftrace`。调整后的三段用 `price1.pftrace` 至 `price3.pftrace`。临时调试包、帧明细、追踪和录屏只用于本轮本机测量，汇总后已删除。重新采样时对每段用 Perfetto Trace Processor 运行以下两条查询。

第一条用应用图层独立核对 PID、UID、进程名和帧数，避免只按进程名匹配时漏掉新进程。

```sql
SELECT p.pid, p.uid, COUNT(*) n, COUNT(DISTINCT a.layer_name) AS layers, MIN(p.name = 'com.wz.reader') AS matched
FROM actual_frame_timeline_slice a JOIN process p USING (upid)
WHERE a.layer_name LIKE '%com.wz.reader/com.wz.reader.MainActivity%' AND ts >= trace_end()-11000000000
GROUP BY p.pid, p.uid;
```

第二条关联应用和显示帧。除超期与丢帧外，另列出大于 16.67 且小于 100 毫秒的呈现间隔数作为诊断参考。在 90 Hz 下前者约为 1.5 个刷新周期。手势起止、惯性结束及静止也会产生间隔，该数值不能当成掉帧数。

```sql
WITH display AS (
  SELECT display_frame_token, COUNT(*) AS matches, MIN(ts + dur) AS shown, MIN(present_type) AS display_type
  FROM actual_frame_timeline_slice JOIN process p USING (upid)
  WHERE p.name IN ('/system/bin/surfaceflinger','surfaceflinger') AND surface_frame_token IS NULL AND dur > 0
  GROUP BY display_frame_token
), app AS (
  SELECT ts, a.dur / 1e6 AS ms, a.jank_type, a.surface_frame_token, d.matches,
         a.present_type LIKE '%Dropped%' OR d.display_type LIKE '%Dropped%' AS dropped,
         (d.shown - LAG(d.shown) OVER (ORDER BY d.shown)) / 1e6 AS gap
  FROM actual_frame_timeline_slice a JOIN process p USING (upid)
  LEFT JOIN display d USING (display_frame_token)
  WHERE p.name = 'com.wz.reader' AND a.layer_name LIKE '%MainActivity%'
    AND ts >= trace_end() - 11000000000
)
SELECT COUNT(*) AS frames, COUNT(DISTINCT surface_frame_token) AS tokens,
       SUM(COALESCE(matches, 0) != 1 OR ms <= 0) AS incomplete,
       ROUND(PERCENTILE(ms, 95), 2) AS p95_ms, ROUND(PERCENTILE(ms, 99), 2) AS p99_ms,
       SUM(jank_type LIKE '%App Deadline Missed%') AS app_late, SUM(dropped) AS dropped,
       ROUND(PERCENTILE(gap, 95), 2) AS gap95_ms,
       SUM(gap > 16.67 AND gap < 100) AS gaps,
       EXISTS(SELECT 1 FROM stats WHERE value > 0 AND (severity = 'data_loss'
              OR (severity = 'error' AND name GLOB '*frame*timeline*'))) AS lost
FROM app;
```
