#Requires -Version 5.1
<#
.SYNOPSIS
    Codex MCP HTTP 插件 —— 服务管理脚本（查看状态 / 启动 / 停止 / 重启）

.DESCRIPTION
    以隐藏窗口方式管理 MCP 服务，不显示任何界面。

.PARAMETER Action
    status（默认）| start | stop | restart

.PARAMETER ServerName
    Codex config.toml 中的 MCP 服务器名称，默认 codex_http_tools

.EXAMPLE
    .\service.ps1 status
    .\service.ps1 start
    .\service.ps1 stop
    .\service.ps1 restart
#>
[CmdletBinding()]
param(
    [ValidateSet('status', 'start', 'stop', 'restart')]
    [string]$Action = 'status',
    [string]$ServerName = 'codex_http_tools'
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
if (-not $Root) { $Root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$ServerJs   = Join-Path $Root 'server.mjs'
$ConfigPath = Join-Path $Root 'config.json'
$RuntimeNode = Join-Path $Root 'runtime\node.exe'
$PidPath    = Join-Path $Root 'data\server.pid'
$StartupVbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'CodexMcpPlugin.vbs'
$CodexHome  = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$CodexToml  = Join-Path $CodexHome 'config.toml'

# ---------------------------------------------------------------------------
# 辅助函数
# ---------------------------------------------------------------------------
function Get-Config {
    $result = [ordered]@{ name = 'codex-http-tools'; host = '127.0.0.1'; port = 8765; path = '/mcp'; requireToken = $true; lan = [ordered]@{ enabled = $false; port = 8766; pfxPath = 'certs/lan-server.pfx'; pfxPassphrase = '' } }
    if (Test-Path -LiteralPath $ConfigPath) {
        try {
            $c = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($p in $c.PSObject.Properties) { $result[$p.Name] = $p.Value }
        } catch {}
    }
    return $result
}

function Resolve-NodeExe {
    if (Test-Path -LiteralPath $RuntimeNode) { return $RuntimeNode }
    $cmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    throw '找不到 node.exe。请重新运行 install.ps1。'
}

function Get-ServerProcessIds {
    $ids = @()
    if (Test-Path -LiteralPath $PidPath) {
        $oldPid = 0
        $rawPid = Get-Content -LiteralPath $PidPath -Raw -ErrorAction SilentlyContinue
        if ($rawPid -and [int]::TryParse($rawPid.Trim(), [ref]$oldPid) -and $oldPid -gt 0) {
            $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
            if ($proc -and $proc.ProcessName -eq 'node') { $ids += $oldPid }
        }
    }
    $needles = @($ServerJs, ($ServerJs -replace '\\', '/'))
    try {
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
            $cl = $_.CommandLine
            if (-not $cl) { return }
            $match = $false
            foreach ($n in $needles) {
                if ($cl.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $match = $true; break }
            }
            if ($match -and ($ids -notcontains $_.ProcessId)) { $ids += $_.ProcessId }
        }
    } catch {}
    return @($ids)
}

function Get-Health {
    param([int]$Port)
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -ErrorAction Stop
        if ($h.status -eq 'ok') { return $h }
    } catch {}
    return $null
}

function Stop-Server {
    $ids = @(Get-ServerProcessIds)
    foreach ($id in $ids) {
        try { Stop-Process -Id $id -Force -ErrorAction Stop } catch {}
    }
    Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
    if ($ids.Count -gt 0) { Start-Sleep -Milliseconds 500 }
    return $ids
}

function Start-Server {
    param($Cfg)
    $port = [int]$Cfg['port']
    $existing = Get-Health -Port $port
    if ($existing) { return $existing }
    $nodeExe = Resolve-NodeExe
    $argLine = '"' + $ServerJs + '"'
    $proc = Start-Process -FilePath $nodeExe -ArgumentList $argLine -WorkingDirectory $Root -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 300
        $h = Get-Health -Port $port
        if ($h) { return $h }
        if ($proc.HasExited) { break }
    }
    return $null
}

function Get-LanIPv4 {
    $ips = @()
    try {
        $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'Loopback' } |
            Select-Object -ExpandProperty IPAddress -Unique)
    } catch {
        try {
            $ips = @([System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
                Where-Object { $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback' } |
                ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
                Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' } |
                ForEach-Object { $_.Address.IPAddressToString } | Select-Object -Unique)
        } catch {}
    }
    return @($ips | Where-Object { $_ -and $_ -notlike '127.*' -and $_ -notlike '169.254.*' })
}

# ---------------------------------------------------------------------------
# 动作
# ---------------------------------------------------------------------------
$Cfg = Get-Config
$Port = [int]$Cfg['port']
$EndpointPath = if ($Cfg['path']) { $Cfg['path'] } else { '/mcp' }
$LanEnabled = $false
$LanPort = 8766
if ($Cfg['lan']) {
    $LanEnabled = ($Cfg['lan'].enabled -eq $true)
    if ($Cfg['lan'].port) { $LanPort = [int]$Cfg['lan'].port }
}

switch ($Action) {
    'status' {
        $ids = @(Get-ServerProcessIds)
        $health = Get-Health -Port $Port

        Write-Host ''
        Write-Host 'Codex MCP HTTP 插件 —— 状态' -ForegroundColor Cyan
        Write-Host '-----------------------------------------------'
        Write-Host "插件目录:   $Root"
        Write-Host "配置文件:   $ConfigPath"
        Write-Host "本地监听:   $($Cfg['host']):$Port$EndpointPath（仅回环）"
        if ($LanEnabled) {
            Write-Host "局域网监听: HTTPS 0.0.0.0:$LanPort$EndpointPath（显式启用）"
        } else {
            Write-Host '局域网监听: 未启用'
        }
        if ($ids.Count -gt 0) {
            Write-Host "进程状态:   运行中 (PID: $($ids -join ', '))"
        } else {
            Write-Host '进程状态:   未运行'
        }
        if ($health) {
            Write-Host "健康检查:   OK  name=$($health.name) version=$($health.version) uptime=$($health.uptimeSec)s tools=$($health.tools)"
        } else {
            Write-Host '健康检查:   失败（http://127.0.0.1:' + $Port + '/health 无响应）'
        }
        Write-Host ''
        Write-Host "本地端点:   http://127.0.0.1:$Port$EndpointPath"
        if ($LanEnabled) {
            foreach ($ip in @(Get-LanIPv4)) {
                Write-Host "局域网端点: https://${ip}:${LanPort}$EndpointPath"
            }
        }
        if ($Cfg['requireToken']) {
            if ($Cfg['token']) { Write-Host "访问令牌:   $($Cfg['token'])" } else { Write-Host '访问令牌:   (未设置)' }
            Write-Host '认证方式:   Authorization: Bearer <令牌>（仅支持请求头，不接受 URL 查询参数）'
        } else {
            Write-Host '认证方式:   未启用令牌校验（config.json 中 requireToken=false）'
        }
        Write-Host ''
        if (Test-Path -LiteralPath $StartupVbs) {
            Write-Host "自启动脚本: 已安装 -> $StartupVbs"
        } else {
            Write-Host '自启动脚本: 未安装'
        }
        $hasCodex = $false
        if (Test-Path -LiteralPath $CodexToml) {
            $toml = [System.IO.File]::ReadAllText($CodexToml)
            $hasCodex = $toml -match ('(?m)^\[' + [regex]::Escape("mcp_servers.$ServerName") + '\]')
        }
        if ($hasCodex) {
            Write-Host "Codex 配置: 已注册 [mcp_servers.$ServerName] -> $CodexToml"
        } else {
            Write-Host "Codex 配置: 未找到 [mcp_servers.$ServerName]（$CodexToml）"
        }
        Write-Host ''
    }
    'start' {
        $health = Start-Server -Cfg $Cfg
        if ($health) {
            Write-Host "[OK] 服务已启动 (pid $($health.pid)): http://127.0.0.1:$Port$EndpointPath" -ForegroundColor Green
        } else {
            Write-Host "[失败] 服务启动失败，请查看日志: $(Join-Path $Root 'logs\server.log')" -ForegroundColor Red
            exit 1
        }
    }
    'stop' {
        $stopped = @(Stop-Server)
        if ($stopped.Count -gt 0) {
            Write-Host "[OK] 已停止服务进程 (PID: $($stopped -join ', '))" -ForegroundColor Green
        } else {
            Write-Host '[OK] 没有正在运行的服务进程' -ForegroundColor Green
        }
    }
    'restart' {
        $stopped = @(Stop-Server)
        Write-Host "已停止旧进程: $($stopped -join ', ')"
        $health = Start-Server -Cfg $Cfg
        if ($health) {
            Write-Host "[OK] 服务已重启 (pid $($health.pid)): http://127.0.0.1:$Port$EndpointPath" -ForegroundColor Green
        } else {
            Write-Host "[失败] 服务重启失败，请查看日志: $(Join-Path $Root 'logs\server.log')" -ForegroundColor Red
            exit 1
        }
    }
}