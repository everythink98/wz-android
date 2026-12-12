# 性能排查参考（仅性能任务）

重开前先核对已证伪路线，仅前提变化或取得同条件新归因时重开。

## 已证伪路线

- **启动/打包**：`inlineRequires` 增 HBC 0.74% 且冷启无稳赢；`UIManager` 惰性常量回补未降首 buffer；代理直连快路径尾部回退；`Startup Profile` 主 DEX 翻倍且不稳（仅保留 6 路径 Baseline Profile，仅改引导链时重算）。
- **网络/内核**：GeckoView 包 58→146 MiB 且会话隔离；NodeSeek 403 下 OkHttp 与 Cronet 同 403，勿盲切库/猜 Header。
- **导航/列表**：隐藏 Tab 改 `opacity:0/1` 破中文 IME 且帧仍 miss；复用首页动画映射令相邻超期 0→17；首页保 `scrollEventThrottle=64` 与硬件层；Search 冷开 VectorDrawable/RN PNG/quad UNION/关模糊/按需筛选均未稳赢（仅留原生位图缓存与首尾行边框）。
- **解析/媒体/编辑器**：正文迁 Hermes Worker 往返 323→442 ms；`memory-disk` 增 43–49 MiB PSS、`Bitmap.asShared()` 慢帧 45→104，禁降画质与 `largeHeap`；Glide 后台回收、合并 `topProgress`、BlurView 降采样否决；WebView `software` 压扁文字、CSS `fixed` 滞后 118–217 ms（保硬件层与原生 `ComposerToolbar`）；Markdown 仅按不可变 `editor.state.doc` 缓存。

## 测量与模拟器踩坑

1. **绑定身份**：Git 回退不还原 ignored 产物或 `node_modules` 补丁；比较前核对补丁、ABI、签名、UID、ART 与 `firstInstallTime`。
   模拟器性能测试先冷启动同一台 AVD，确认登录态与安装身份，等系统稳定后再采样。
   生成六条路径的 Baseline Profile 前，在隔离 AVD 上导入 `profile:android` 的 `fixture` 生成的浏览历史，再在 App 内执行一次搜索。确认历史列表有多屏内容、搜索页能看到刚才的最近记录，然后运行 `generate`。
2. **禁重追踪计时**：含 `gfx` Perfetto 因 `read_hpet` 将帧时放大 3×；正式计时用轻量配置或关 Perfetto，详细栈/录屏单采。
3. **网络/图形伪影**：Emulator 36.5+ Netsim Wi-Fi 增 ~500 ms 等待（`-feature -WiFiPacketStream` 对照），`network delay` 对其常失效；TUN/fake-IP 下 CF 循环用 `/cdn-cgi/trace` 核对双端出口；`scripts/configure-emulator-webview.mjs` native EGL 仅本机校准。
4. **冷启与后台**：优雅关机（`cmd package wait-for-handler` → `sync` → `svc power shutdown`）后 `-no-snapshot-load -no-snapshot-save` 冷启验新 `boot_id`；`TaskBroadcastReceiver` 预起进程不入冷启；Android 15 `dumpsys jobscheduler` 触发 `TimeController` 重估，自然后台用 `am kill` 非 `force-stop`。
5. **内存与输入**：`dumpsys meminfo` 触发 `Runtime.gc()`，自然驻留用 `--local -s`；API 35 `adb input text` 512 字批会丢字须拆批；`agent-device open --no-test-ime` 保 Gboard，跑 instrumentation 前关 `agent-device` UiAutomation。
6. **全屏视频**。在隔离 AVD 上用 `dev/media-pressure-proof` 的合成视频压测。给 `scripts/run-media-pressure-device-proof.mjs` 加 `--rounds 25 --every-round --ffmpeg <可执行文件路径>`，每轮执行全屏往返和前后台切换，录下每次进入全屏前后约两秒的画面，逐帧检查中央视频区域。未传 `--ffmpeg` 时只看采样截图，可能漏掉两张图之间的黑帧。转场时的画面变化容易掩盖随后停住的交接图。脚本还要求录像后半段至少有两次明显变化，排除压缩噪声和局部控件变化。此判据只适用于持续有彩色图案的 `testsrc2` 片源。

   [Media3 视图切换](https://github.com/androidx/media/issues/1994)和 [Expo 暂停与播完](https://github.com/expo/expo/issues/34296)案例可帮助定位转场时丢失旧画面的情况。如果播放中反复闪黑，先检查点击全屏之前的内嵌视频。把首次带片源的 `prepare` 与原生显示区域就绪的时间对齐，再按解码时间戳核对 `TextureView` 和窗口。播放器回报首帧成功，不能证明后续每一帧都正常。

   API 35 隔离模拟器上，列表行布局完成时，播放器可能还没有显示区域。25 轮对照中，提前 17–39 ms 加载的 6 轮在内嵌阶段就出现了周期性黑帧，进入全屏后仍会出现。其余 19 轮先拿到显示区域，均未复现。改用 `onVideoSurfaceReady` 后，同一组合的 25 轮内嵌与全屏纹理采样和 1,853 帧录像均未检出黑帧。

   去掉诊断探针后，每轮全屏的 25 轮和按原频率全屏的 32 轮共录下 33 次转场，2,503 帧中未检出黑帧，每段至少匹配到 41 个不同的原片画面。两次会话分别释放了 100/100 和 104/104 个播放器。以上数据仅适用于该模拟器和合成片源。
