# HTTP/2 流式上传与连接复用回归

`h2_upload` 用内存中的 nghttp2 服务端接收 [H2 客户端](../../core/h2.cpp) 发出的真实帧。它直接控制 `Exchange::readUpload`，无需网络或 Android 设备。JNI、上传管道和应用入口由集成测试另验。

在 Windows 上准备 Visual Studio 2022 C++ 工具和传输库[构建说明](../../README.md)中锁定的 nghttp2 源码。下列 PowerShell 命令从项目根目录运行，使用传输库的默认源码缓存。若构建时指定过 `-BuildRoot` 或 `-SourceRoot`，将 `$source` 指向同一目录。

```powershell
$repo = (Get-Content -Raw 'modules/forum-platform/android/transport-lock.json' | ConvertFrom-Json).repository
$source = Join-Path (Split-Path (Join-Path $PWD $repo) -Parent) 'yuetan-build' 'sources'
$build = Join-Path $env:LOCALAPPDATA 'yuetan/h2-upload-test'
$bin = Join-Path $env:ANDROID_HOME 'cmake/3.30.5/bin'
& "$bin/cmake.exe" -S modules/forum-platform/transport/tests/h2 -B $build -G 'Visual Studio 17 2022' -A x64 "-DYT_SOURCE_ROOT=$source"
& "$bin/cmake.exe" --build $build --config Release --target h2_upload_test --parallel 4
& "$bin/ctest.exe" --test-dir $build -C Release --output-on-failure --no-tests=error
```

测试要求服务端先收到 100123 字节，生产者才提供含零字节的第二段。两段内容必须按原样送达。未知长度的请求头不含 `Content-Length` 和 `Transfer-Encoding`，源暂缺数据时保持流打开，确认 EOF 后才发送 `END_STREAM`。

同组用例还检查读取失败、取消、提前收到 413 或 200、空流、定长截断和无正文请求，确认失败的上传没有作为正常结束交付，也没有自动重发。

连接复用用例分别模拟超时、调用方取消和上传暂停。未发出请求就取消时仍可复用。请求已完整发出且整条连接在等待期间都没有响应进展时，内核超时会让连接停止接收新请求。其他流仍可完成，迟到的响应不会恢复复用。同样条件下，调用方取消读取只会暂停复用，其他流此后收到响应可以恢复复用。若其他流在等待期间已经收到了响应，单流超时或取消后仍能在同一条连接发出后续请求。
