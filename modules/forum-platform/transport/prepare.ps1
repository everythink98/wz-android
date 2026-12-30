#requires -Version 7.3
[CmdletBinding(DefaultParameterSetName = 'Verify')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Import')][string]$From,
    [Parameter(Mandatory, ParameterSetName = 'Build')][switch]$Rebuild,
    [Parameter(ParameterSetName = 'Build')][switch]$FetchMissing,
    [Parameter(ParameterSetName = 'Build')][string]$SourceRoot,
    [Parameter(ParameterSetName = 'Build')][string]$BuildRoot,
    [Parameter(ParameterSetName = 'Build')][string]$Boost,
    [Parameter(ParameterSetName = 'Build')][ValidateRange(1, 5)][int]$Jobs = 3
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$project = (Resolve-Path -LiteralPath "$PSScriptRoot/../../..").Path
$lock = Get-Content -LiteralPath "$PSScriptRoot/../android/transport-lock.json" -Raw | ConvertFrom-Json
if ($lock.group -notmatch '^[a-z0-9]+(\.[a-z0-9]+)*$' -or $lock.artifact -notmatch '^[a-z0-9-]+$' -or
    $lock.version -notmatch '^\d+\.\d+\.\d+(-[a-z0-9.-]+)?$' -or
    !$lock.repository -or [IO.Path]::IsPathRooted($lock.repository) -or $lock.repository -match '(^|[\\/])\.\.([\\/]|$)') {
    throw 'Invalid transport-lock.json coordinates or repository'
}
$repository = [IO.Path]::GetFullPath($lock.repository, $project)
$parent = Join-Path $repository ($lock.group.Replace('.', '/')) $lock.artifact
$destination = Join-Path $parent $lock.version
$name = "$($lock.artifact)-$($lock.version)"
$extensions = 'aar', 'pom'

function Confirm-TransportFiles([string]$Directory) {
    foreach ($ext in $extensions) {
        $file = Join-Path $Directory "$name.$ext"
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) {
            throw "Missing $file. Run prepare.ps1 -From <version-directory> or prepare.ps1 -Rebuild."
        }
        $expected = $lock.sha256.$ext
        if ($expected -notmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
            throw "SHA-256 mismatch for $file against transport-lock.json"
        }
    }
}

if ($Rebuild) {
    if (!$IsWindows) { throw 'Source builds require Windows. Use -From for an offline import on this host.' }
    if (!$BuildRoot) { $BuildRoot = Join-Path (Split-Path $repository -Parent) 'yuetan-build' }
    if (!$SourceRoot) { $SourceRoot = Join-Path $BuildRoot 'sources' }
    $scripts = Join-Path $PSScriptRoot 'scripts'
    $deps = Join-Path $BuildRoot 'static'
    $headers = & "$scripts/sources.ps1" -SourceRoot $SourceRoot -BuildRoot $deps -Boost $Boost -FetchMissing:$FetchMissing
    & "$scripts/build-android.ps1" -SourceRoot $SourceRoot -BuildRoot $deps -Jobs $Jobs
    $aar = & "$scripts/build-aar.ps1" -SourceRoot $SourceRoot -BuildRoot $BuildRoot -Jobs $Jobs -Dependencies $deps -Boost $headers
    $From = Split-Path -LiteralPath $aar
}

if ($From) {
    $source = (Resolve-Path -LiteralPath $From).Path
    Confirm-TransportFiles $source
    if (!(Test-Path -LiteralPath $destination)) {
        [void][IO.Directory]::CreateDirectory($parent)
        $stage = Join-Path $parent ([Guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($stage)
        try {
            foreach ($ext in $extensions) {
                Copy-Item -LiteralPath "$source/$name.$ext" -Destination $stage
                [IO.File]::WriteAllText("$stage/$name.$ext.sha256", $lock.sha256.$ext.ToLowerInvariant())
            }
            # Publish both files together, after verifying the copies, never replacing an existing version.
            Confirm-TransportFiles $stage
            [IO.Directory]::Move($stage, $destination)
        } finally {
            if ((Test-Path -LiteralPath $stage) -and [IO.Path]::GetDirectoryName($stage) -eq $parent) {
                Remove-Item -LiteralPath $stage -Recurse -Force
            }
        }
    }
}
Confirm-TransportFiles $destination
Write-Host "Verified $name.aar and $name.pom (SHA-256)"
Write-Output $destination
