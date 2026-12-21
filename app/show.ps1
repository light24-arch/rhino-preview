
param(
    [Parameter(Mandatory = $true)][string]$ModelPath,
    [string]$Title,
    [ValidateRange(1, 65535)][int]$Port = $(if ($env:RHINO_PREVIEW_PORT) { [int]$env:RHINO_PREVIEW_PORT } else { 2776 }),
    [string]$RhinoSlot,
    [int]$RhinoDocSerial
)

$ErrorActionPreference = 'Stop'
$skillPath = Split-Path $PSScriptRoot -Parent
$agentsDirectory = (Get-Item -LiteralPath $skillPath).Parent.Parent
$projectData = if ($agentsDirectory.Name -eq '.agents') { Join-Path $agentsDirectory.Parent.FullName '.modeling' }
$runtimePath = if ($env:RHINO_PREVIEW_RUNTIME) {
    [IO.Path]::GetFullPath($env:RHINO_PREVIEW_RUNTIME)
} elseif ($projectData -and (Test-Path -LiteralPath $projectData -PathType Container)) {
    Join-Path $projectData 'rhino-preview'
} else {
    Join-Path $skillPath 'runtime'
}
if ($runtimePath -ne [IO.Path]::GetPathRoot($runtimePath)) {
    $runtimePath = $runtimePath.TrimEnd('\', '/')
}
$baseUrl = "http://127.0.0.1:$Port"
$request = @{ Uri = "$baseUrl/api/health"; TimeoutSec = 1; UseBasicParsing = $true }
if ($PSVersionTable.PSVersion.Major -ge 7) { $request.NoProxy = $true }
$nodeLog = Join-Path $runtimePath 'server-error.log'

function Get-PreviewHealth {
    try { return Invoke-RestMethod @request }
    catch { return $null }
}

function Assert-PreviewIdentity($health) {
    if ($health.service -ne 'rhino-preview' -or $health.protocol -ne 10 -or
        $health.skillRoot -ne $skillPath -or $health.runtime -ne $runtimePath) {
        throw "端口 $Port 上的响应来自其他服务或旧版预览。可检查占用进程，或用 -Port 另选端口。"
    }
}

$model = Get-Item -LiteralPath $ModelPath
if ($model.PSIsContainer -or $model.Extension -ine '.3dm') {
    throw '请提供可以读取的 .3dm 文件。'
}
$pythonPath = (Get-Command python -CommandType Application | Select-Object -First 1).Source
$publishArgs = @((Join-Path $PSScriptRoot 'publish.py'), $model.FullName, '--port', [string]$Port)
if ($Title) { $publishArgs += @('--title', $Title) }
if ($RhinoSlot -or $RhinoDocSerial) {
    if (!$RhinoSlot -or $RhinoDocSerial -le 0) { throw '请同时提供 Rhino slot 和文档序列号。' }
    $publishArgs += @('--rhino-slot', $RhinoSlot, '--rhino-doc-serial', [string]$RhinoDocSerial)
}

$mutex = [Threading.Mutex]::new($false, "Local\RhinoPreview-$Port")
$locked = $false
try {
    try { $locked = $mutex.WaitOne([TimeSpan]::FromSeconds(15)) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw "端口 $Port 上有另一个预览服务正在启动，请稍后重试。" }
    $health = Get-PreviewHealth
    if (!$health) {
        New-Item -ItemType Directory -Path $runtimePath -Force | Out-Null
        $nodePath = (Get-Command node -CommandType Application | Select-Object -First 1).Source
        $startArgs = @{
            FilePath = $nodePath
            ArgumentList = @('server.mjs', [string]$Port)
            WorkingDirectory = $PSScriptRoot
            WindowStyle = 'Hidden'
            PassThru = $true
            RedirectStandardOutput = (Join-Path $runtimePath 'server.log')
            RedirectStandardError = $nodeLog
        }
        $previousPython = $env:RHINO_PREVIEW_PYTHON
        try {
            $env:RHINO_PREVIEW_PYTHON = $pythonPath
            $previewProcess = Start-Process @startArgs
        } finally {
            $env:RHINO_PREVIEW_PYTHON = $previousPython
        }
        try {
            $deadline = [DateTime]::UtcNow.AddSeconds(8)
            do {
                $health = Get-PreviewHealth
                if ($health) { break }
                if ($previewProcess.HasExited) {
                    $diagnostic = (Get-Content -LiteralPath $nodeLog -Tail 4) -join ' '
                    throw "预览服务启动失败。$diagnostic 可检查端口 $Port，或用 -Port 另选端口。"
                }
                Start-Sleep -Milliseconds 150
            } until ([DateTime]::UtcNow -ge $deadline)
            if (!$health) { throw "预览服务启动超时。日志 $nodeLog" }
            Assert-PreviewIdentity $health
            $previewProcess.Id | Set-Content -LiteralPath (Join-Path $runtimePath 'server.pid')
        } catch {
            if (!$previewProcess.HasExited) { Stop-Process -Id $previewProcess.Id -ErrorAction SilentlyContinue }
            throw
        }
    } else {
        Assert-PreviewIdentity $health
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

$publicationJson = & $pythonPath @publishArgs
if ($LASTEXITCODE -ne 0) { throw '模型发布失败。' }
$publication = $publicationJson | Out-String | ConvertFrom-Json
$health = Get-PreviewHealth
if (!$health) { throw "发布完成后无法连接预览服务。日志 $nodeLog" }
Assert-PreviewIdentity $health
if ($health.revision -ne $publication.revision) {
    throw "服务当前版本与此次发布不一致，可能已有另一次发布。日志 $nodeLog"
}
$publicationJson
