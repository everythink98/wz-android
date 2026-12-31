# 验证阅坛安装实例的证书

## 主机检查与构建

在已有 Android 工程的仓库根目录运行。先按[传输库说明](../../modules/forum-platform/transport/README.md)准备本地 AAR 和 POM。以下命令检查验收脚本、校验依赖并构建验证包，不安装应用。

```sh
node --test tests/tooling/certificate-trust-proof.test.mjs
pwsh -File modules/forum-platform/transport/prepare.ps1
node dev/certificate-trust-proof/build.mjs .codex-tmp/certificate-check
```

构建脚本生成 Android 所需资源，复制正式的[签发实现](../../modules/forum-platform/android/src/main/java/com/wz/reader/network/GatewayCertificateIdentity.java)和[信任管理器](../../modules/forum-platform/android/src/main/java/com/wz/reader/network/WebViewCertificateTrust.java)，按 `:forum-platform` 校验的[依赖锁](../../modules/forum-platform/android/transport-lock.json)引入提供 `PlatformTrust` 的传输库。

## 双设备验收

先用 `adb devices` 核对两台设备，再替换设备参数。[验收脚本](check.mjs)在两台设备上用 `install -r` 安装同一个 APK，逐项停止并重启证书验证包 `com.wz.reader.trustprobe`。首次运行会在 Android Keystore 中创建本次安装的签发密钥、服务端密钥和客户端密钥。复验时核对同一安装的签发身份稳定、两台设备的身份不同。验证仅用回环地址，无需测试域名签发端、系统根证书、账号或端口转发。

```sh
node dev/certificate-trust-proof/check.mjs .codex-tmp/certificate-check <设备一> <设备二>
```

要同时验证跨应用身份，先在两台设备上安装同一工作区本轮构建的[受控网页验证包](../webview-gateway-proof/README.md#复验与回退)（`--route-d`），再改用下方命令。每台设备上的两个验证包必须有不同的 UID。`--sites` 和 `--resolvers` 与受控包同名，但不含跨应用验证入口，不能替用。

```sh
node dev/certificate-trust-proof/check.mjs .codex-tmp/certificate-check --foreign <设备一> <设备二>
```

测试服务只交给另一应用回环端口和本次安装的公开签发证书。对端核验服务名和证书，用自己的安装密钥完成客户端证明。验证程序同时核对客户端确实提供了证书、服务端明确拒绝其身份，且没有 HTTP 收件。若系统询问是否由「阅坛证书验证」打开「阅坛网络验证」，只允许本次跳转。系统拦住跳转或等待超时都不能当作证书拒绝。

| 检查 | 预期结果 |
| --- | --- |
| 正常网页和进程重启 | 本机服务器收到经双向 TLS 认证的请求，网页返回指定标题 |
| 浏览器访问的名称与证书不同 | TLS 失败，服务器没有收到 HTTP 请求 |
| 不提供客户端证书 | 浏览器无法使用本机网关，没有 HTTP 收件 |
| 来自另一应用的客户端证书（`--foreign`） | 服务端因客户端密钥不属于本安装而拒绝握手 |
| 线路失效 | 旧连接无法重新完成握手 |
| 普通原生 TLS | 测试端不要求客户端证书，客户端因不信任网页侧签发方而拒绝连接 |

## 接入与限制

[网络运行时](../../modules/forum-platform/android/src/main/java/com/wz/reader/network/NetworkProxyRuntime.kt) 在首个 WebView 创建前注册进程内的默认信任管理器工厂。浏览器使用的带主机名校验入口仅在当前线路有效、证书由该线路签发且完整验证通过时额外接受本机身份。服务端叶证书只含一个 DNS 名称，签发后最多两小时有效。默认套接字、引擎和出站网站保留平台信任校验。应用不向设备安装根证书，APK 不含签发私钥。

[Chromium 的 Android 证书校验实现](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/net/android/java/src/org/chromium/net/X509Util.java)使用默认信任管理器。这属于内核实现细节，换用其他内核或升级后必须复验。若内核不使用该校验入口，连接会失败。不得在服务器证书出错时调用 `SslErrorHandler.proceed()`。应用通过 [ClientCertRequest](https://developer.android.com/reference/android/webkit/WebViewClient#onReceivedClientCertRequest(android.webkit.WebView,%20android.webkit.ClientCertRequest)) 提供客户端身份证明。WebView 会按主机和端口在进程内记住选择，因此每次握手仍由服务器核验客户端密钥和线路状态，不以弹出回调作为每次认证的证据。

Android Keystore 中已有的签发身份损坏或到期时，启用网关失败。不要清数据、清 Cookie 或替换用户的系统信任库。若某个 WebView 版本不能建立受信任连接，停止扩大投放，按[网关验证说明](../webview-gateway-proof/README.md)复验。需要回退时使用上一份已验证的完整版本。
