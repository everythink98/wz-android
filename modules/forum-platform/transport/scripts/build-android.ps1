#requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$SourceRoot,
    [Parameter(Mandatory)][string]$BuildRoot,
    [string]$AndroidHome = $env:ANDROID_HOME,
    [ValidateRange(1, 5)][int]$Jobs = 5
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
$BuildRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildRoot)
$bin = (Resolve-Path -LiteralPath "$AndroidHome/cmake/3.30.5/bin").Path
$ndk = (Resolve-Path -LiteralPath "$AndroidHome/ndk/27.1.12297006").Path
# Clang embeds __FILE__ in diagnostics, even in a stripped shared library.
$maps = '"-ffile-prefix-map={0}=deps" "-ffile-prefix-map={1}=build" "-fdebug-prefix-map={2}=ndk"' -f $SourceRoot, $BuildRoot, $ndk
$maps = $maps.Replace('\', '/')
$common = @(
    '-G', 'Ninja', "-DCMAKE_MAKE_PROGRAM=$bin/ninja.exe", "-DCMAKE_TOOLCHAIN_FILE=$ndk/build/cmake/android.toolchain.cmake",
    '-DANDROID_PLATFORM=android-29', '-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON',
    '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_POSITION_INDEPENDENT_CODE=ON', '-DBUILD_SHARED_LIBS=OFF',
    "-DCMAKE_C_FLAGS_RELEASE=$maps"
)
$ssl = @('-DBUILD_TESTING=OFF', "-DCMAKE_CXX_FLAGS_RELEASE=$maps", "-DCMAKE_ASM_FLAGS_RELEASE=$maps")

function Build-StaticLibraries {
    param([string]$Name, [string[]]$Options, [string[]]$Targets)
    $source = if ($Name -eq 'b') { "$BuildRoot/bsrc" } else { "$SourceRoot/${Name}src" }
    $output = "$BuildRoot/$abi/${Name}obj"
    [void][System.IO.Directory]::CreateDirectory($output)
    $log = "$output/build.log"
    Write-Host "$abi configuring $($Targets -join ', ')"
    $temp = $env:TEMP
    $tmp = $env:TMP
    try {
        $env:TEMP = $env:TMP = $output
        & "$bin/cmake.exe" -S $source -B $output @common "-DANDROID_ABI=$abi" @Options *> $log
        Write-Host "$abi building $($Targets -join ', ')"
        & "$bin/ninja.exe" -C $output -j $Jobs @Targets *>> $log
    } catch {
        throw "Build failed for $abi/${Name}obj. See $log. $_"
    } finally {
        $env:TEMP = $temp
        $env:TMP = $tmp
    }
    Write-Host "$abi built $($Targets -join ', ')"
}

foreach ($abi in 'arm64-v8a', 'x86_64') {
    Build-StaticLibraries b $ssl @('libssl.a', 'libcrypto.a')
    Build-StaticLibraries ng @('-DBUILD_STATIC_LIBS=ON', '-DENABLE_LIB_ONLY=ON', '-DBUILD_TESTING=OFF') @('libnghttp2.a')
    Build-StaticLibraries br @('-DBROTLI_BUILD_TOOLS=OFF', '-DBROTLI_DISABLE_TESTS=ON') @('libbrotlidec.a', 'libbrotlicommon.a')
}
