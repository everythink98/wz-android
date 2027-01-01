#requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Dex,
    [Parameter(Mandatory)][string]$Tools
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$records = & "$Tools/dexdump.exe" -a $Dex
$methods = foreach ($line in $records) {
    if ($line -match "^\s*Class descriptor\s*:\s*'L([^']+);'") { $className = $Matches[1].Replace('com/yuetan/net/', '') }
    if ($line -match "^\s*name\s*:\s*'([^']+)'") { $methodName = $Matches[1] }
    if ($line -match "^\s*type\s*:\s*'(\([^']+)'") { "$className.$methodName$($Matches[1])" }
}
$required = @(
    'Transport.localCapabilities([BLjava/lang/String;)I',
    'Transport.createProxyEngine(II[B[B)J',
    'Transport.createEngine()J', 'Transport.closeEngine(J)V', 'Transport.stopCall(JJ)V',
    'Transport.idleSetup(JLjava/lang/String;I[[B[BLjava/lang/String;I)I',
    'Transport.finishAddresses(JJ[[B)V',
    'Transport.runExchange(JJLjava/lang/String;I[[B[BLjava/lang/String;ILjava/lang/String;Ljava/lang/String;[Ljava/lang/String;JIIZZIILcom/yuetan/net/Transport$Call;[J)Ljava/lang/String;',
    'Transport$Call.connected(I[Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Z[B)V',
    'Transport$Call.beginExchange()Z', 'PlatformTrust.verify([[BLjava/lang/String;Ljava/lang/String;[B[B)Z'
)
foreach ($signature in $required) {
    if ($methods -cnotcontains $signature) { throw "R8 did not preserve $signature" }
}
