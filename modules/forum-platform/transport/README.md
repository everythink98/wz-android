# 阅坛传输库的构建与缓存

应用通过 `modules/forum-platform/android` 消费本地 Maven 仓库中的 AAR。[transport-lock.json](../android/transport-lock.json) 统一指定坐标、仓库相对路径和 AAR、POM 两个 SHA-256。下面的命令从仓库根目录运行，使用 PowerShell 7.3 或更高版本。先准备依赖，再执行应用构建。

## 已有可信构建产物

把可信构建生成的同版本 `transport-<版本>.aar` 和 `transport-<版本>.pom` 放在同一个目录，用 `-From` 指定该目录。离线导入和日常校验在 Windows、Linux 上都只用 PowerShell。新检出没有预置二进制，只有锁文件时无法离线生成缺失的包。

```powershell
$prepare = './modules/forum-platform/transport/prepare.ps1'
& $prepare -From ./incoming
& $prepare
```

无参数时只读校验。两种调用都向成功输出流返回校验后的 Maven 版本目录。导入会复核输入和暂存副本，再一次性放入版本目录。旁边的 `.sha256` 文件只供消费工具使用，校验依据始终取自锁文件。既有目录内容不符时停止，保留现场。确认来源后将有问题的版本目录移出缓存再导入。缓存可丢弃，勿提交 AAR、静态库、共享库或构建目录。

## 从源码重建

Windows x64 构建机需备好以下环境。安装工具和下载依赖都与应用运行分开。

- `ANDROID_HOME` 指向包含 Platform 37.0、Build Tools 37.0.0、NDK 27.1.12297006 和 CMake 3.30.5 的 SDK。使用 SDK 自带的 Ninja。
- `PATH` 提供 `java.exe`、`javac.exe`、`jar.exe`、`tar.exe` 和 `git.exe`。下载缺失源码时还要有 `curl.exe`。本地核验使用 JDK 21.0.10，Java 编译目标为 17。此构建关闭 BoringSSL 测试且未启用 FIPS，无需安装 Go。

[sources.ps1](scripts/sources.ps1) 校验上游 BoringSSL 后，在独立构建副本应用 [ClientHello 补丁](scripts/boringssl-clienthello.patch)，并校验补丁后的源码摘要。两种 ABI 共用该副本。补丁仅提供签名算法 GREASE 开关和初次非 PSK 握手的可选填充回调。只有本机 WebView 至少三次观测都表明签名算法列表不带随机保留值时，传输库才省略这一项。

```powershell
$prepare = './modules/forum-platform/transport/prepare.ps1'
# 只有显式指定 -FetchMissing 时，才从上游获取缺失的第三方源码。
& $prepare -Rebuild -FetchMissing
# 已缓存源码时，校验源码并离线重建。
& $prepare -Rebuild
```

构建目录默认是锁定 Maven 仓库同级的 `yuetan-build`，第三方源码在其 `sources` 下。可分别用 `-BuildRoot` 和 `-SourceRoot` 指定短路径，两个目录应与生产源码分开。已有独立 Boost 头文件目录时可用 `-Boost` 指向包含 `boost/` 和 `LICENSE_1_0.txt` 的目录。更换工具链、源码路径或编译参数时使用新的构建目录，避免沿用 CMake 缓存。用 `-Jobs 2` 可减少并行编译数。

[sources.ps1](scripts/sources.ps1) 固定以下提交或版本，按相对路径的 ordinal 顺序，对每个文件依次写入 UTF-8 路径、零字节和内容的 32 字节 SHA-256，再计算整体 SHA-256。GitHub 输入使用提交对应的 ZIP 导出内容，路径分隔符统一为 `/`。Boost 先校验 tar.bz2 摘要，再核对解出的头文件和许可。已有源码目录不匹配时禁止自动覆盖。

| 输入目录 | 来源 | 随包许可文件 |
| --- | --- | --- |
| `bsrc` | [BoringSSL ea9f3a34](https://github.com/google/boringssl/tree/ea9f3a34c3977144c45d272be81842fd891a0bdb) | `LICENSE` |
| `ngsrc` | [nghttp2 1.72.0](https://github.com/nghttp2/nghttp2/tree/f3ba7e87e1c7fa901030199c88bb519ce8f56151) | `COPYING` |
| `brsrc` | [Brotli 1.2.1](https://github.com/google/brotli/tree/db24a98aed38a16de78cc05ca15cdd8dc2a0d92d) | `LICENSE` |
| `boost_1_93_0` | [Boost 1.93.0 归档与摘要](https://archives.boost.io/release/1.93.0/source/boost_1_93_0.tar.bz2.json) | `LICENSE_1_0.txt` |
| Android NDK | 本机 SDK 的固定版本 | `NOTICE.toolchain` |

[build-android.ps1](scripts/build-android.ps1) 按 ABI 构建静态依赖。[build-aar.ps1](scripts/build-aar.ps1) 将 `core/` 与这些静态库链接成单个 `libyuetan.so`，检查 arm64-v8a 和 x86_64、16 KB 加载段对齐、外部依赖和 JNI 导出。它只编译 [Transport](android/src/com/yuetan/net/Transport.java) 所在包的 Java 生产类，将五份许可放入 `classes.jar` 的 `META-INF/yuetan/`，用 R8 验证 [consumer rules](android/consumer-rules.pro) 后再打包。源码固定 LF，归档固定时间。构建出的 AAR 和 POM 都必须与锁文件匹配才可进入应用缓存。

## CI 和更新

Windows 任务按系统、架构、CI 配置、锁文件和传输库目录内容缓存上游原始源码及 AAR、POM。命中时重新校验源码和两个成品的摘要。缺项或校验失败时停止，核实后移除损坏的 CI 缓存再重跑。未命中时从源码重建，下载只允许 HTTPS，每次连接最多 30 秒，单次下载最多 240 秒，遇到临时故障重试一次。

两条路径都编译并运行完整 CTest。Windows 任务成功后才保存新缓存，Ubuntu 应用任务只接收 AAR、POM，并通过 `-From` 再次校验和导入。

修改生产源码或依赖时，先在锁文件中选择新版本，用新的构建目录重建。旧摘要会拒绝新包，候选文件保留在 `<BuildRoot>/candidate/<版本>/`。核对代码、依赖、打包内容与验收结果后再更新锁文件中的两个摘要，重新导入并校验。应用不会直接编译此目录中的 Java 或 C++ 文件。

## 连接复用与故障回归

生产 AAR 的 Java 入口是 `Transport`、`ProxyEndpoint`、`WebViewCapabilities` 和 JNI 调用的 `PlatformTrust`。应用使用 Kotlin 侧的线路、解析和生命周期管理。HTTP、SOCKS5 代理在建立传输实例时固定类型、端口和认证信息。每次请求只解析代理地址，目标域名由代理解析。网页仍使用应用的本机中继。

前台通过本机回环观测 WebView 的 ClientHello。签名算法、ECH GREASE、HTTP/2 的 ALPS 扩展和混合密钥交换组分别判断。WebView 没有为 `h2` 声明 ALPS 时保留普通 ALPN 和 HTTP/2 协商。对 X25519MLKEM768 分别检查支持列表和首轮交换列表，只在确认 X25519 基础能力后调整混合组。密钥材料由 BoringSSL 为各连接独立生成。

上游[移除了旧 F5 设备的兼容逻辑](https://boringssl.googlesource.com/boringssl.git/+/eae46df1e6c1df0556ee4106bcab75657eb8181e)。仅当本机实测符合 [RFC 7685 第 4 节](https://www.rfc-editor.org/rfc/rfc7685.html#section-4) 的填充规则时才启用回调。按每次握手实际长度（含握手头，不含记录头）判断，256 至 511 字节补到至少 512 字节，末尾扩展至少保留一个零字节。扩展顺序、GREASE 值和长度仍由库随机生成。保留上游对末尾空扩展的处理，不修改重试握手、PSK 或 ECH 内层消息。

观测使用一次性短回环域名。随机 ECH 可能让握手超过填充区间，这类样本只用于核对其他能力。去掉 ECH 仍超长的握手无需额外采样。三次可判定的结果一致且其他能力始终一致才缓存。每轮最多 32 次，达到上限仍无法判定填充时仅临时使用其余一致的能力，下次进入前台再测。旧缓存未检测填充，升级后重新测量。检测失败或结果冲突时使用库默认参数。能力标记参与连接池匹配，正在使用的连接可以完成已有请求。网络错误不会改变本机能力。实际 ECH 配置仍由所选线路的解析结果决定。

连接复用要求下一跳地址列表一致。握手后按连接实际容量分配请求。HTTP/1.1 和一次性 ECH 连接只接收一个请求。HTTP/2 同时遵守对端并发流上限和本地四流上限，收到 GOAWAY 后停止开新流。只有尚未交给协议层的排队请求可以另选连接，保留原截止时间和取消状态。只有直连请求等待另一族地址时才使用带补充结果的 `newCall`。该请求先独占工作线程，注册后订阅一次结果。首批地址全部失败时，拨号器等待补充结果或原截止时间。有效结果唤醒同一个拨号循环，空结果结束等待。两个批次分别持有地址，已开始的尝试和握手重拨都能安全地引用原地址。补充结果不能改变代理、域名、端口、ECH 配置或已经发出的 HTTP 请求。

请求成功结束时，只有已确认的补充结果才能把该连接交还池中。成功的空数组表示该地址族没有记录，失败或取消传入 `null`。结果仍未到达、显式要求新连接、ECH 回退产生的临时连接都保持隔离。连接池在工作线程锁内发布按 IPv4、IPv6 排序的完整地址列表，保留各族内部顺序。下次复用和断线重拨都使用这份列表，提交时仍逐项匹配完整连接参数。

连接可复用的 20 秒从握手成功或最近一次收到有效响应头或非空正文算起，包含设备休眠。取消请求、释放管道和本地读写都不延长这个期限。查询空闲连接、接收请求和向协议层提交排队请求时都检查期限。即使旧请求仍在等待，过期连接也不接收新请求。已发送的请求沿用各自的时限，有新的响应进展时可恢复复用。对端断开且没有剩余任务时，工作线程退出。

`idleSetupMs` 只报告匹配空闲连接的建连耗时，不预留连接。应用侧仅在直连 DoH 的 POST 上按剩余时间、该次解析的耗时样本和建连成本决定是否短等另一族地址，最多增加 40 毫秒预算。等待发生在取得并发名额和打开上传流之前。GET、HEAD、代理和探测请求不增加等待。

直连首次 TLS 握手停滞时，内核在原截止时间内最多重拨一次。只在这次重拨中，把刚才建立 TCP 的地址放到候选末尾。首次握手和重拨均允许按已认证的 ECH 拒绝处理一次配置更新，共用原截止时间。证书错误立即停止。已经发出的 HTTP 请求不会因为超时自动重发。

工作线程退出时，连接池先在锁内移除线程，再在锁外等待退出。引擎关闭时，所有线程退出后才释放平台验签的 JNI 引用。[会话测试](tests/timeout/timeout_test.cpp)验证此顺序及重拨与 ECH 更新的组合。[代理测试](tests/proxy/proxy_test.cpp)覆盖 HTTP/1.0 与 HTTP/1.1 隧道和 SOCKS5 协商，需提供 Boost。

同一传输实例最多有 8 个请求，每个连接工作线程最多接收 4 个。相同路由的工作线程已满时，连接池可在总额度内分配另一条连接。对端声明的并发上限仍由 HTTP/2 协议层执行。

HTTP/2 请求已发出、等待响应超时且期间整条连接都没有响应进展时，旧连接停止接收新请求，其他流可以继续完成。上传端尚未提供数据或消费端积压不触发这项策略。上层时限也可能先以取消结束请求。无请求体的请求头已完整写给 TLS、还没收到最终响应头、同时其他流也没有响应进展时，调用方取消会暂停复用。其余流收到有效响应头或非空正文后可恢复复用。没有其他流可确认时，连接退出。两种情况都不会重发已提交的请求。

`Call.execute(released)` 在本次调用的 JNI 任务、上传生产者和响应体全部结束后通知一次。提交前拒绝也会通知，调用方应在回调里归还并发名额。请求的 `timeoutMs` 是排队和建连剩余时间，`idleMs` 是独立的传输空闲时限。旧构造参数沿用同一个时长。上传续期依据本流实际写入 TLS 的字节，下载依据最终响应头、收包和向调用方交付正文的进展。

Windows 完整套件包含离线拨号、[HTTP/2](tests/h2/README.md)、代理和[传输超时回归](tests/timeout/timeout_test.cpp)。本机安装 Visual Studio 2022 C++ 工具后，可从仓库根目录运行以下命令。`$source` 指向重建时使用的源码目录。如果 Boost 位于独立目录，配置时追加 `"-DYT_BOOST=$boost"`。缺少 Boost 时完整套件会在配置阶段停止，避免漏跑代理和 HTTP/1.1 测试。

```powershell
$repo = (Get-Content -Raw 'modules/forum-platform/android/transport-lock.json' | ConvertFrom-Json).repository
$source = Join-Path (Split-Path (Join-Path $PWD $repo) -Parent) 'yuetan-build' 'sources'
$build = Join-Path $env:LOCALAPPDATA 'yuetan/transport-tests'
$bin = Join-Path $env:ANDROID_HOME 'cmake/3.30.5/bin'
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
& "$bin/cmake.exe" -S modules/forum-platform/transport/tests -B $build -G 'Visual Studio 17 2022' -A x64 "-DYT_SOURCE_ROOT=$source"
& "$bin/cmake.exe" --build $build --config Release --target transport_tests --parallel 4
& "$bin/ctest.exe" --test-dir $build -C Release --output-on-failure --no-tests=error --timeout 60
```

设备验收还要用同一版 AAR 连接可控的本机 HTTPS 服务，按请求和连接分别记录收件数。先在同一连接上让 4 个请求同时等待响应头，再发第 5 个请求。确认第 5 个请求能在前四个结束前收到响应，原有请求全部完成，每个请求只收到一次。再让单条已建立的连接停止回包，确认下一笔独立请求使用新连接。若慢请求等待期间同连接仍有其他响应进展，确认仍可复用。
