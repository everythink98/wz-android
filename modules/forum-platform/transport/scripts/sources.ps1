#requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$SourceRoot,
    [string]$BuildRoot,
    [string]$Boost,
    [switch]$FetchMissing
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$dependencies = @(
    @{
        Directory = 'bsrc'
        Repo = 'google/boringssl'
        Commit = 'ea9f3a34c3977144c45d272be81842fd891a0bdb'
        Digest = '89B2409BB0EAE97189CAF793B25BDFB051A5AA52990CE80E476EE9F1A16115F7'
        PatchedDigest = '7B8922EC27CA085DA7F32EB10475DA084E5BD35D0CEBDE043BAE67B08E7BB64E'
    }
    @{
        Directory = 'ngsrc'
        Repo = 'nghttp2/nghttp2'
        Commit = 'f3ba7e87e1c7fa901030199c88bb519ce8f56151'
        Digest = '4F7DA0CBDFBBD31DEB2D172F498685ABF81AFB6C6A49B897305BC431C109A6CB'
    }
    @{
        Directory = 'brsrc'
        Repo = 'google/brotli'
        Commit = 'db24a98aed38a16de78cc05ca15cdd8dc2a0d92d'
        Digest = 'BEEA76327FFCE4D764997F65A54CA5D29BF56B3BDD3A8B7EBCAD6ED84B54DD9E'
    }
    @{
        Directory = 'boost_1_93_0'
        Repo = 'Boost'
        Commit = '1.93.0'
        ArchiveSha256 = 'F398A9271C363C7A6BB51F57734DB9226DD8A89BE2BAD6792BA906C9E5B0FEBB'
        Digest = '27FA1DE5BAA0D29867E1FD0C4329845A137875B9B8EA5C3FD40A3B8BBA203124'
    }
)

# Hash the exported paths and file contents, independent of ZIP timestamps and compression.
function Get-SourceDigest([string]$Directory, [bool]$BoostHeaders) {
    $root = (Resolve-Path -LiteralPath $Directory).Path
    $files = [IO.Directory]::GetFiles($root, '*', [IO.SearchOption]::AllDirectories)
    $paths = [string[]]@($files | ForEach-Object { [IO.Path]::GetRelativePath($root, $_).Replace('\', '/') })
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    $hash = [Security.Cryptography.IncrementalHash]::CreateHash('SHA256')
    try {
        foreach ($path in $paths) {
            # Some old header caches also contain a download stamp. Never trust it as evidence.
            if ($BoostHeaders -and $path -eq '.archive-sha256') { continue }
            $bytes = [IO.File]::ReadAllBytes("$root/$path")
            $hash.AppendData([Text.Encoding]::UTF8.GetBytes("$path`0"))
            $hash.AppendData([Security.Cryptography.SHA256]::HashData($bytes))
        }
        return [Convert]::ToHexString($hash.GetHashAndReset())
    } finally {
        $hash.Dispose()
    }
}

function Confirm-Export([string]$Directory, [hashtable]$Dependency) {
    Write-Host "Checking $($Dependency.Repo) source digest"
    if ((Get-SourceDigest $Directory ($Dependency.Repo -eq 'Boost')) -ne $Dependency.Digest) {
        throw "Unexpected source tree in $Directory for $($Dependency.Repo)@$($Dependency.Commit)."
    }
}

$root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($SourceRoot)
foreach ($dependency in $dependencies) {
    $target = Join-Path $root $dependency.Directory
    if ($dependency.Repo -eq 'Boost') {
        if ($Boost) { $target = (Resolve-Path -LiteralPath $Boost).Path }
        $headers = $target
    }
    if (Test-Path -LiteralPath $target -PathType Container) {
        Confirm-Export $target $dependency
        continue
    }
    if (-not $FetchMissing) {
        throw "Missing $target. Use prepare.ps1 -Rebuild -FetchMissing to acquire the pinned sources."
    }

    $scratch = Join-Path $root ([Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($scratch)
    try {
        if ($dependency.Repo -eq 'Boost') {
            $prefix = $dependency.Directory
            $url = "https://archives.boost.io/release/$($dependency.Commit)/source/$prefix.tar.bz2"
        } else {
            $url = "https://codeload.github.com/$($dependency.Repo)/zip/$($dependency.Commit)"
        }
        Write-Host "Downloading $($dependency.Repo) at $($dependency.Commit)"
        $archive = "$scratch/source"
        & curl.exe --disable --fail --silent --show-error --location --proto '=https' `
            --connect-timeout 30 --max-time 240 --retry 1 --retry-delay 3 --output $archive $url
        Write-Host "Unpacking $($dependency.Repo)"
        if ($dependency.Repo -eq 'Boost') {
            if ((Get-FileHash -LiteralPath $archive).Hash -ne $dependency.ArchiveSha256) {
                throw 'Unexpected Boost archive digest'
            }
            [void][IO.Directory]::CreateDirectory("$scratch/unpacked")
            & tar.exe -xjf $archive -C "$scratch/unpacked" "$prefix/boost" "$prefix/LICENSE_1_0.txt"
        } else {
            [IO.Compression.ZipFile]::ExtractToDirectory($archive, "$scratch/unpacked")
        }
        $tree = Get-ChildItem -LiteralPath "$scratch/unpacked" -Directory -Force
        if (@($tree).Count -ne 1) { throw "Unexpected archive layout for $url." }
        Confirm-Export $tree.FullName $dependency
        [IO.Directory]::Move($tree.FullName, $target)
    } finally {
        if ([IO.Path]::GetDirectoryName($scratch) -eq [IO.Path]::TrimEndingDirectorySeparator($root)) {
            Remove-Item -LiteralPath $scratch -Recurse -Force
        }
    }
}
if ($BuildRoot) {
    # Keep the verified upstream cache immutable. Both ABIs use this same copy.
    Write-Host "Preparing and checking the patched BoringSSL build tree"
    $patch = Join-Path $PSScriptRoot 'boringssl-signature-grease.patch'
    $expected = ($dependencies | Where-Object Directory -eq 'bsrc').PatchedDigest
    $build = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildRoot)
    $patched = Join-Path $build 'bsrc'
    # Keep git apply inside the copy even when the build is below our checkout.
    $previous = $env:GIT_CEILING_DIRECTORIES
    try {
        $env:GIT_CEILING_DIRECTORIES = $build
        if (-not (Test-Path -LiteralPath $patched)) {
            [void][IO.Directory]::CreateDirectory($build)
            Copy-Item -LiteralPath "$root/bsrc" -Destination $patched -Recurse -Force
            & git -C $patched -c core.autocrlf=false apply --whitespace=error-all $patch
        } else {
            & git -C $patched -c core.autocrlf=false apply --reverse --check $patch
        }
    } finally {
        $env:GIT_CEILING_DIRECTORIES = $previous
    }
    if ((Get-SourceDigest $patched $false) -ne $expected) {
        throw 'BoringSSL patch verification failed. Use a fresh build root and check the pinned patch.'
    }
}
Write-Output $headers
