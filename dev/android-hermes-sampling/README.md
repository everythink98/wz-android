# Android Release Hermes 返回采样

独立的 Android Instrumentation APK 在阅坛的目标进程中启停 Hermes，打开公开主题，核实正文已加载，滚动回稳后注入系统 Back，等待首页内容恢复。测试包只包含采集器本身，直接使用 Android 的输入和无障碍接口，沿用目标应用里经过 R8 优化的运行库。采样会重启专用设备上的阅坛进程，并影响调度与帧耗时。每轮的调用栈用于定位 JS 工作，普通 Release 的呈现耗时沿用独立的 FrameTimeline 计时。

## 构建和校验

从仓库根目录执行。输出目录应位于本次独立的 `.codex-tmp` 子目录。构建使用项目的 Gradle wrapper、Android SDK 和测试签名配置。

```powershell
$work = (New-Item -ItemType Directory -Path (Join-Path '.codex-tmp' ('hermes-' + [guid]::NewGuid().ToString('N')))).FullName
android/gradlew.bat -p dev/android-hermes-sampling --project-cache-dir "$work/gradle" --offline --no-daemon --max-workers=1 "-PproofBuildDir=$work/build" "-Pandroid.useAndroidX=true" assembleRelease
$runner = "$work/build/outputs/apk/release/ReaderHermesSamplingTest-release.apk"
node scripts/performance/android-hermes-returns.mjs --target $apk --runner $runner --audit $audit --map $map
```

`$apk`、`$audit` 和 `$map` 分别指向冻结的普通 Release APK、该次构建的 APK 审计 JSON 和合成 Hermes source map。宿主预检验证目标 APK、双方签名、source map 哈希，以及三处生产函数的字节码映射。

## 专用设备和采集

采集器只接受已验收的 Android 15 x86_64 专机 `WZ_Performance_Isolated_20261201`。使用维护者登记的实际 AVD home，读取 `WZ_Performance_Isolated_20261201.ini` 的 `path=`，核对数据目录和本次分配的 serial。专机已在运行时同时核对当前启动记录与 `adb -s $serial emu avd name`。使用团队约定的设备窗口，每项性能取样前通过 Android 正常关机并冷启动，复核目标 APK 实物、UID 和首次安装时间。主设备 `WZ_Pixel_API_35` 专用于普通 Release 测量。

默认做 3 次返回，使用既有基线重图帖 NodeSeek 863650「整活帖」。采集器进入首页对应站点的标签，确认有可读的首条主题后打开目标帖。

```powershell
node scripts/performance/android-hermes-returns.mjs --target $apk --runner $runner --audit $audit --map $map --serial $serial --out $work --rounds 3
```

采集器复核两个已安装 APK 的哈希和同签身份，通过 instrumentation 状态回执导出压缩采样。保存目录内的 `instrumentation.txt` 可再次传给 `--transcript` 独立分析。结果包含每个实际采样时间、目标线程、映射后的源码位置和对应的 Back 动作。只在当前设备保留本地原始记录。

在同轮记录系统 Back 分发与 SurfaceFlinger 呈现时，给采集命令加 `--perfetto`。采集会在输出目录生成 return.pftrace 和 report.json。用现有 trace processor 关联两份记录。

需要判断 Back 后 JS 线程是否在 CPU 上运行时，使用 `--perfetto-sched` 采集调度切换、线程唤醒与系统帧。只有确需定位 Skia 或 OpenGL 调用时才加 `--perfetto-gfx`。API 35 模拟器会为大量图形调用写入标记，详细追踪可显著改变帧耗时。记录系统呈现的采集会将实际配置保存为 `perfetto.pbtxt`。比较普通 Release 时使用同一配置，判断日常滚动手感时另做关闭 Perfetto 的同包对照。[Perfetto CPU 调度事件](https://perfetto.dev/docs/data-sources/cpu-scheduling) · [模拟器图形追踪开销](../../docs/performance/android-host-chain.md#重追踪会放大图形提交耗时)

```powershell
python -B scripts/performance/android_hermes_return_windows.py --report "$capture/report.json" --trace "$capture/return.pftrace" --processor $processor --out "$capture/presented.json"
```

## 对齐和判读

Hermes 采样数组 `samples` 中每项的 `ts` 使用单调时钟微秒。系统 Back 的 `KeyEvent` 使用同一时钟的 uptime 毫秒，采集器保留注入前后及首页确认时刻。输出按输入前 100 ms、输入后 0–50、50–120 和 120–300 ms 分段，同时保留每个样本的实际相对时间。相邻的 monotonic 和 boottime 读数提供与同轮 Perfetto 裁切的偏移范围。比较具体显示帧时应使用同一次采集、同一 PID 和 Back 事件，并考虑毫秒事件时间的量化误差。首页可访问性确认是上界。

分析仅接纳目标 PID 的 `mqt_v_js` 或 `mqt_js` 线程及冻结字节码函数范围内的坐标。原始回执还保留原生 HostFunction 和只有 `[root]` 的样本。HostFunction 的最近 JS 调用位置可由同一栈的上层坐标定位。判断只有根帧的时刻是否 CPU 空闲，需要同窗线程调度证据。Hermes 静态接口可能选中另一个运行时，空窗口、线程缺失与无法映射的帧均保留。没有可映射的返回样本时命令退出码为 2。

Instrumentation 会在采集期间重启应用。Perfetto 偶尔把新子进程登记为 `zygote64`。帧查询用操作回执的 PID、此前记录的阅坛 UID 和该进程自己的完整 MainActivity 图层共同确认身份。归因到返回后的首个已呈现应用帧时，还要核对该帧完成的时间。其后采到的 JS 可能与系统呈现重叠。
