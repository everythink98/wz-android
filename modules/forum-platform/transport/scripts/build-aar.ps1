#requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$SourceRoot,
    [Parameter(Mandatory)][string]$BuildRoot,
    [Parameter(Mandatory)][string]$Dependencies,
    [Parameter(Mandatory)][string]$Boost,
    [ValidateRange(1, 5)][int]$Jobs = 3
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$project = (Resolve-Path -LiteralPath "$PSScriptRoot/..").Path
$SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
$Dependencies = (Resolve-Path -LiteralPath $Dependencies).Path
$Boost = (Resolve-Path -LiteralPath $Boost).Path
$BuildRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildRoot)
$lock = Get-Content -LiteralPath "$project/../android/transport-lock.json" -Raw | ConvertFrom-Json
$Version = $lock.version
$cm = "$env:ANDROID_HOME/cmake/3.30.5/bin"
$ndk = "$env:ANDROID_HOME/ndk/27.1.12297006"
$llvm = "$ndk/toolchains/llvm/prebuilt/windows-x86_64/bin"
$sdk = "$env:ANDROID_HOME/platforms/android-37.0/android.jar"
$tools = "$env:ANDROID_HOME/build-tools/37.0.0"
$abis = 'arm64-v8a', 'x86_64'
$artifact = "$($lock.artifact)-$Version"
$repository = Join-Path $BuildRoot 'candidate'
$prepared = Join-Path $BuildRoot ("prepare-" + [Guid]::NewGuid().ToString('N'))
$classes = "$prepared/classes"
$bundle = "$prepared/bundle"
$output = "$prepared/output"

function Confirm-NativeLibrary([string]$File, [string]$Abi) {
    $expected = if ($Abi -eq 'arm64-v8a') { 'AArch64' } else { 'Advanced Micro Devices X86-64' }
    $header = & "$llvm/llvm-readelf.exe" -h $File
    if (-not ($header -match "Machine:\s+$expected$")) { throw "Wrong architecture for $Abi" }
    $loads = @(& "$llvm/llvm-readelf.exe" -lW $File | Where-Object { $_ -match '^\s*LOAD\s' })
    if (!$loads.Count -or ($loads | Where-Object { [int](($_ -split '\s+')[-1]) -lt 16384 })) {
        throw "ELF segment alignment below 16 KiB for $Abi"
    }
    $needed = & "$llvm/llvm-readelf.exe" -d $File | Where-Object { $_ -match '\(NEEDED\)' }
    if ($needed -notmatch '\[lib(c|m|dl|log|android)\.so\]$') { throw "Unexpected shared dependency for $Abi" }
    $exports = @(& "$llvm/llvm-nm.exe" -D --defined-only --format=just-symbols $File)
    $wanted = 'createEngine', 'createProxyEngine', 'closeEngine', 'stopCall', 'idleSetup', 'finishAddresses', 'runExchange', 'localCapabilities' |
        ForEach-Object { "Java_com_yuetan_net_Transport_$_" }
    if (Compare-Object -ReferenceObject $wanted -DifferenceObject $exports -CaseSensitive) {
        throw "Expected exactly the public Transport JNI methods for $Abi"
    }
}

function Build-ProductionLibrary([string]$Abi) {
    Write-Host "$Abi building production JNI library"
    $native = "$BuildRoot/production-$Abi"
    [void][IO.Directory]::CreateDirectory($native)
    # Boost and the C++ runtime have visible RTTI even with -fvisibility=hidden.
    [IO.File]::WriteAllText("$native/exports.map", '{ global: Java_com_yuetan_net_Transport_*; local: *; };')
    $options = @(
        '-G', 'Ninja', "-DCMAKE_MAKE_PROGRAM=$cm/ninja.exe",
        "-DCMAKE_TOOLCHAIN_FILE=$ndk/build/cmake/android.toolchain.cmake", "-DANDROID_ABI=$Abi",
        '-DANDROID_PLATFORM=android-29', '-DANDROID_STL=c++_static',
        '-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON', '-DCMAKE_BUILD_TYPE=Release',
        '-DCMAKE_SHARED_LINKER_FLAGS=-Wl,--version-script=exports.map', '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
        "-DYT_SOURCE_ROOT=$SourceRoot", "-DYT_DEPS=$Dependencies", "-DYT_BOOST=$Boost"
    )
    & "$cm/cmake.exe" -S $project -B $native @options *> "$native/compile.log"
    $sources = Get-Content -LiteralPath "$native/compile_commands.json" -Raw | ConvertFrom-Json
    foreach ($unit in $sources) {
        if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($unit.file)) -ne (Join-Path $project 'core') -or
            $unit.command -match '-DYT_LOCAL_LAB\b') { throw "Unexpected production compiler input for $Abi" }
    }
    & "$cm/cmake.exe" --build $native --parallel $Jobs --target yuetan *>> "$native/compile.log"
    Confirm-NativeLibrary "$native/libyuetan.so" $Abi
    [void][IO.Directory]::CreateDirectory("$bundle/jni/$Abi")
    Copy-Item -LiteralPath "$native/libyuetan.so" -Destination "$bundle/jni/$Abi/libyuetan.so"
    Write-Host "$Abi production JNI library checked"
}

function New-JavaArchive([string]$Directory, [string]$File) {
    & jar.exe -J-XX:-UsePerfData "-J-Djava.io.tmpdir=$prepared" --create --file $File --no-manifest --date=2000-01-01T00:00:00Z -C $Directory .
}

function Build-JavaClasses {
    # The app owns routing and resolution. Include the verifier referenced from JNI.
    $package = "$project/android/src/com/yuetan/net"
    $sources = 'PlatformTrust', 'ProxyEndpoint', 'Transport', 'WebViewCapabilities' |
        ForEach-Object { "$package/$_.java" }
    & javac.exe -J-XX:-UsePerfData "-J-Djava.io.tmpdir=$prepared" -proc:none -encoding UTF-8 --release 17 -classpath $sdk -d $classes @sources
    $licenses = "$classes/META-INF/yuetan"
    [void][IO.Directory]::CreateDirectory($licenses)
    Copy-Item -LiteralPath "$SourceRoot/bsrc/LICENSE" -Destination "$licenses/BoringSSL.txt"
    Copy-Item -LiteralPath "$SourceRoot/brsrc/LICENSE" -Destination "$licenses/Brotli.txt"
    Copy-Item -LiteralPath "$SourceRoot/ngsrc/COPYING" -Destination "$licenses/nghttp2.txt"
    Copy-Item -LiteralPath "$Boost/LICENSE_1_0.txt" -Destination "$licenses/Boost.txt"
    Copy-Item -LiteralPath "$ndk/NOTICE.toolchain" -Destination "$licenses/NDK-toolchain.txt"
    New-JavaArchive $classes "$bundle/classes.jar"
}

function Confirm-ShrinkerRules {
    [void][IO.Directory]::CreateDirectory("$prepared/dex")
    & java.exe -XX:-UsePerfData "-Djava.io.tmpdir=$prepared" -cp "$tools/lib/d8.jar" com.android.tools.r8.R8 @(
        '--release', '--min-api', '29', '--thread-count', '3', '--lib', $sdk,
        '--pg-conf', "$bundle/proguard.txt", '--output', "$prepared/dex", "$bundle/classes.jar"
    ) *> "$BuildRoot/r8.log"
    & "$PSScriptRoot/check-dex.ps1" -Dex "$prepared/dex/classes.dex" -Tools $tools
}

$oldTmp, $oldTemp = $env:TMP, $env:TEMP
try {
    [void][IO.Directory]::CreateDirectory($prepared)
    $env:TMP = $env:TEMP = $prepared
    foreach ($abi in $abis) { Build-ProductionLibrary $abi }
    Write-Host "Compiling Java, checking R8 rules and packaging $artifact"
    [void][IO.Directory]::CreateDirectory($output)
    Build-JavaClasses
    Copy-Item -LiteralPath "$project/android/consumer-rules.pro" -Destination "$bundle/proguard.txt"
    Confirm-ShrinkerRules
    $manifest = @'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.yuetan.net">
    <uses-sdk android:minSdkVersion="29" />
</manifest>
'@
    [IO.File]::WriteAllText("$bundle/AndroidManifest.xml", $manifest.ReplaceLineEndings("`r`n"))
    [IO.File]::WriteAllText("$bundle/R.txt", '')
    New-JavaArchive $bundle "$output/$artifact.aar"
    $pom = @"
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>$($lock.group)</groupId>
    <artifactId>$($lock.artifact)</artifactId>
    <version>$Version</version>
    <packaging>aar</packaging>
</project>
"@
    [IO.File]::WriteAllText("$output/$artifact.pom", $pom.ReplaceLineEndings("`r`n"))
    $archive = [IO.Compression.ZipFile]::OpenRead("$output/$artifact.aar")
    try {
        $entries = @('AndroidManifest.xml', 'R.txt', 'classes.jar', 'proguard.txt') +
            @($abis | ForEach-Object { "jni/$_/libyuetan.so" })
        $files = @($archive.Entries | Where-Object Name | ForEach-Object FullName)
        if (Compare-Object $entries $files -CaseSensitive) { throw 'Unexpected AAR entries' }
        foreach ($name in $entries) {
            $stream = $archive.GetEntry($name).Open()
            try { $hash = (Get-FileHash -InputStream $stream).Hash } finally { $stream.Dispose() }
            if ($hash -ne (Get-FileHash -LiteralPath "$bundle/$name").Hash) { throw "Corrupt AAR entry $name" }
        }
    } finally { $archive.Dispose() }

    foreach ($ext in 'aar', 'pom') {
        $file = "$artifact.$ext"
        $hash = (Get-FileHash -LiteralPath "$output/$file").Hash.ToLowerInvariant()
        [IO.File]::WriteAllText("$output/$file.sha256", $hash)
        if ((Test-Path -LiteralPath "$repository/$Version") -and
            ($hash -ne (Get-FileHash -LiteralPath "$repository/$Version/$file").Hash -or
             $hash -ne [IO.File]::ReadAllText("$repository/$Version/$file.sha256"))) {
            throw "A different $file already exists. Choose a new version or a fresh build root."
        }
    }
    [void][IO.Directory]::CreateDirectory($repository)
    if (-not (Test-Path -LiteralPath "$repository/$Version")) {
        [IO.Directory]::Move($output, "$repository/$Version")
    }
    Write-Output (Resolve-Path -LiteralPath "$repository/$Version/$artifact.aar").Path
} finally {
    $env:TMP, $env:TEMP = $oldTmp, $oldTemp
    if ((Test-Path -LiteralPath $prepared) -and
        [IO.Path]::GetDirectoryName($prepared) -eq [IO.Path]::TrimEndingDirectorySeparator($BuildRoot)) {
        Remove-Item -LiteralPath $prepared -Recurse -Force
    }
}
