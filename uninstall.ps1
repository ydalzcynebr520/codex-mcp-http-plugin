#Requires -Version 5.1
<#
.SYNOPSIS
    Codex MCP HTTP 插件 —— 卸载脚本

.DESCRIPTION
    依次完成：
      1. 停止正在运行的 MCP 服务
      2. 删除启动文件夹中的 CodexMcpPlugin.vbs（取消登录静默自启动）
      3. 移除 Windows 防火墙入站规则（需要管理员权限）
      4. 从 ~/.codex/config.toml 中移除 [mcp_servers.codex_http_tools] 段（会先备份）
      5. （可选，-RemoveFiles）删除整个插件目录（含日志、截图、config.json）

.PARAMETER ServerName
    Codex config.toml 中的 MCP 服务器名称，默认 codex_http_tools

.PARAMETER KeepCodexConfig
    保留 ~/.codex/config.toml 中的 [mcp_servers.<ServerName>] 配置

.PARAMETER RemoveFiles
    同时删除整个插件目录（谨慎；会删除 config.json、日志、截图、runtime\node.exe）

.EXAMPLE
    pwsh -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

.EXAMPLE
    pwsh -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -KeepCodexConfig -RemoveFiles
#>
[CmdletBinding()]
param(
    [string]$ServerName = 'codex_http_tools',
    [switch]$KeepCodexConfig,
    [switch]$RemoveFiles
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
if (-not $Root) { $Root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$ServerJs   = Join-Path $Root 'server.mjs'
$ConfigPath = Join-Path $Root 'config.json'
$PidPath    = Join-Path $Root 'data\server.pid'
$StartupDir = [Environment]::GetFolderPath('Startup')
$StartupVbs = Join-Path $StartupDir 'CodexMcpPlugin.vbs'
$CodexHome  = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$CodexToml  = Join-Path $CodexHome 'config.toml'

function Write-Step { param([string]$Message) Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Message) Write-Host "    [OK] $Message" -ForegroundColor Green }
function Write-Tip  { param([string]$Message) Write-Host "    [提示] $Message" -ForegroundColor Yellow }

function Get-ConfiguredPort {
    try {
        if (Test-Path -LiteralPath $ConfigPath) {
            $c = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($c.port) { return [int]$c.port }
        }
    } catch {}
    return 8765
}

Write-Host ''
Write-Host '===============================================' -ForegroundColor DarkGray
Write-Host '   Codex MCP HTTP 插件 —— 卸载' -ForegroundColor White
Write-Host '===============================================' -ForegroundColor DarkGray

# ---------------------------------------------------------------------------
# 1. 停止服务
# ---------------------------------------------------------------------------
Write-Step '1/5 停止 MCP 服务'
$stopped = @()
if (Test-Path -LiteralPath $PidPath) {
    $oldPid = 0
    $rawPid = Get-Content -LiteralPath $PidPath -Raw -ErrorAction SilentlyContinue
    if ($rawPid -and [int]::TryParse($rawPid.Trim(), [ref]$oldPid) -and $oldPid -gt 0) {
        $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -eq 'node') {
            try { Stop-Process -Id $oldPid -Force -ErrorAction Stop; $stopped += $oldPid } catch {}
        }
    }
    Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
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
        if ($match -and ($stopped -notcontains $_.ProcessId)) {
            try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; $stopped += $_.ProcessId } catch {}
        }
    }
} catch {}
if ($stopped.Count -gt 0) { Write-Ok "已停止进程 (PID: $($stopped -join ', '))" } else { Write-Ok '没有正在运行的服务实例' }

# ---------------------------------------------------------------------------
# 2. 删除自启动脚本
# ---------------------------------------------------------------------------
Write-Step '2/5 删除登录自启动脚本'
if (Test-Path -LiteralPath $StartupVbs) {
    Remove-Item -LiteralPath $StartupVbs -Force
    Write-Ok "已删除: $StartupVbs"
} else {
    Write-Ok "未找到自启动脚本（已不存在）: $StartupVbs"
}

# ---------------------------------------------------------------------------
# 3. 移除防火墙规则
# ---------------------------------------------------------------------------
Write-Step '3/5 移除 Windows 防火墙规则'
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        Write-Tip '当前非管理员，跳过防火墙规则清理；如曾添加规则，可在管理员 PowerShell 中执行:'
        Write-Tip "Get-NetFirewallRule -DisplayName 'Codex MCP HTTP Plugin*' | Remove-NetFirewallRule"
    } else {
        $rules = @(Get-NetFirewallRule -DisplayName 'Codex MCP HTTP Plugin*' -ErrorAction SilentlyContinue)
        if ($rules.Count -gt 0) {
            $rules | Remove-NetFirewallRule -ErrorAction SilentlyContinue
            Write-Ok "已移除 $($rules.Count) 条防火墙规则"
        } else {
            Write-Ok '没有需要移除的防火墙规则'
        }
    }
} catch {
    Write-Tip "防火墙规则清理失败: $($_.Exception.Message)"
}

# ---------------------------------------------------------------------------
# 4. 移除 Codex 配置
# ---------------------------------------------------------------------------
Write-Step '4/5 移除 Codex 配置段'
if ($KeepCodexConfig) {
    Write-Tip '已跳过（-KeepCodexConfig）'
} elseif (Test-Path -LiteralPath $CodexToml) {
    $text = [System.IO.File]::ReadAllText($CodexToml)
    $pattern = '(?ms)^\[' + [regex]::Escape("mcp_servers.$ServerName") + '\][ \t]*\r?\n.*?(?=^\[|\z)'
    if ([regex]::IsMatch($text, $pattern)) {
        $backup = $CodexToml + '.bak-codex-mcp-uninstall-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
        Copy-Item -LiteralPath $CodexToml -Destination $backup -Force
        $newText = [regex]::Replace($text, $pattern, '')
        $newText = $newText -replace '(\r?\n){3,}', "`n`n"
        $newText = $newText.TrimEnd() + "`n"
        [System.IO.File]::WriteAllText($CodexToml, $newText, (New-Object System.Text.UTF8Encoding($false)))
        Write-Ok "已从 $CodexToml 移除 [mcp_servers.$ServerName]（备份: $backup）"
    } else {
        Write-Ok "配置中没有 [mcp_servers.$ServerName]，无需移除"
    }
} else {
    Write-Ok "未找到 Codex 配置文件: $CodexToml"
}

# ---------------------------------------------------------------------------
# 5. 可选：删除插件文件
# ---------------------------------------------------------------------------
Write-Step '5/5 清理插件文件'
if ($RemoveFiles) {
    Write-Ok "将删除插件目录: $Root"
    Set-Location -LiteralPath $env:TEMP
    Remove-Item -LiteralPath $Root -Recurse -Force
    Write-Host ''
    Write-Host '卸载完成，插件目录已删除。' -ForegroundColor Green
} else {
    Write-Host ''
    Write-Host '卸载完成。插件文件仍保留在:' -ForegroundColor Green
    Write-Host "  $Root"
    Write-Host '如需一并删除插件目录，请重新运行并加上 -RemoveFiles 参数。'
}
Write-Host '提示: 重启 Codex 后，被移除的 MCP 服务器将不再加载。' -ForegroundColor Cyan