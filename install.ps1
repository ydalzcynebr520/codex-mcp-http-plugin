#Requires -Version 5.1
<#
.SYNOPSIS
    Codex MCP HTTP 插件 —— 一键安装脚本

.DESCRIPTION
    依次完成：
      1. 准备 Node.js 运行时（优先使用系统安装的 Node.js；没有则复制当前可用的 node.exe 到 runtime\ 目录）
      2. 生成/更新 config.json（端口、随机访问令牌；默认仅监听 127.0.0.1）
         如指定 -EnableLan，则同时生成自签名 HTTPS 证书并启用局域网 HTTPS 监听（默认 8766）
      3. 停止旧的服务实例
      4. 注册到 Codex 配置 ~/.codex/config.toml：
             [mcp_servers.codex_http_tools]
             url = "http://127.0.0.1:8765/mcp"
             http_headers = { "Authorization" = "Bearer <token>" }
         Codex 启动时会自动加载该 HTTP MCP 服务器（修改后需重启 Codex 生效）
      5. 在当前用户的“启动”文件夹写入 CodexMcpPlugin.vbs：
         登录 Windows 时用 wscript 以隐藏窗口方式启动服务（不显示任何界面）
      6. 后台静默启动服务并等待 /health 就绪；仅当指定 -EnableLan 且为管理员时添加
         仅限“专用网络 + 本地子网”的 HTTPS 防火墙入站规则

.PARAMETER ServerName
    Codex config.toml 中的 MCP 服务器名称，默认 codex_http_tools

.PARAMETER Port
    本地回环 HTTP 监听的 TCP 端口；默认沿用 config.json 的值（不存在则 8765）

.PARAMETER EnableLan
    显式启用局域网访问：仅暴露 HTTPS 端口（默认 8766）并生成自签名证书；不开放本地 HTTP 端口到局域网

.PARAMETER LanPort
    局域网 HTTPS 监听端口；默认沿用 config.json 中 lan.port（不存在则 8766）

.PARAMETER NoAutoStart
    不写入登录自启动（启动文件夹 VBS）

.PARAMETER NoCodexConfig
    不修改 ~/.codex/config.toml

.PARAMETER NoStart
    安装后不启动服务

.EXAMPLE
    pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
    pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -EnableLan
#>
[CmdletBinding()]
param(
    [string]$ServerName = 'codex_http_tools',
    [int]$Port = 0,
    [switch]$EnableLan,
    [int]$LanPort = 0,
    [switch]$NoAutoStart,
    [switch]$NoCodexConfig,
    [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
if (-not $Root) { $Root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$ServerJs   = Join-Path $Root 'server.mjs'
$ConfigPath = Join-Path $Root 'config.json'
$RuntimeDir = Join-Path $Root 'runtime'
$DataDir    = Join-Path $Root 'data'
$LogDir     = Join-Path $Root 'logs'
$PidPath    = Join-Path $DataDir 'server.pid'

function Write-Step { param([string]$Message) Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Message) Write-Host "    [OK] $Message" -ForegroundColor Green }
function Write-Tip  { param([string]$Message) Write-Host "    [提示] $Message" -ForegroundColor Yellow }

# ---------------------------------------------------------------------------
# 1. Node.js 运行时
# ---------------------------------------------------------------------------
function Resolve-NodeExe {
    $candidates = @()
    if ($env:CODEX_MCP_NODE) { $candidates += $env:CODEX_MCP_NODE }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { return $c }
    }
    $runtimeNode = Join-Path $RuntimeDir 'node.exe'
    if (Test-Path -LiteralPath $runtimeNode) { return $runtimeNode }
    $cmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cmd) {
        throw '未找到 Node.js (node.exe)。请先安装 Node.js 18 或更高版本，或把环境变量 CODEX_MCP_NODE 设为 node.exe 的完整路径后重试。'
    }
    New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
    Copy-Item -LiteralPath $cmd.Source -Destination $runtimeNode -Force
    return $runtimeNode
}

# ---------------------------------------------------------------------------
# 2. config.json
# ---------------------------------------------------------------------------
function New-RandomHex {
    param([int]$ByteCount = 24)
    $bytes = New-Object byte[] $ByteCount
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
}

function Read-Config {
    $cfg = [ordered]@{}
    if (Test-Path -LiteralPath $ConfigPath) {
        try {
            $existing = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($p in $existing.PSObject.Properties) { $cfg[$p.Name] = $p.Value }
        } catch {
            $broken = $ConfigPath + '.broken-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
            try { Copy-Item -LiteralPath $ConfigPath -Destination $broken -Force } catch { $broken = $null }
            if ($broken) {
                Write-Tip "现有 config.json 无法解析，已备份到 $broken，将重新生成: $($_.Exception.Message)"
            } else {
                Write-Tip "现有 config.json 无法解析，将重新生成: $($_.Exception.Message)"
            }
        }
    }
    if (-not $cfg['name']) { $cfg['name'] = 'codex-http-tools' }
    # 本地 HTTP 始终只监听回环地址；局域网访问只能通过 -EnableLan 启用的 HTTPS 监听
    $cfg['host'] = '127.0.0.1'
    if (-not $cfg['port']) { $cfg['port'] = 8765 }
    if ($Port -gt 0) { $cfg['port'] = $Port }
    if (-not $cfg['path']) { $cfg['path'] = '/mcp' }
    $cfg['path'] = '/' + ([string]$cfg['path']).Trim('/')
    if ($cfg['path'] -eq '/') { $cfg['path'] = '/mcp' }
    if (-not $cfg['token']) { $cfg['token'] = New-RandomHex -ByteCount 24 }
    if ($null -eq $cfg['requireToken']) { $cfg['requireToken'] = $true }
    if (-not $cfg['maxOutputChars']) { $cfg['maxOutputChars'] = 200000 }

    $lan = [ordered]@{ enabled = $false; port = 8766; pfxPath = 'certs/lan-server.pfx'; pfxPassphrase = '' }
    if ($cfg['lan']) {
        try {
            foreach ($p in $cfg['lan'].PSObject.Properties) { $lan[$p.Name] = $p.Value }
        } catch {
            try { foreach ($k in $cfg['lan'].Keys) { $lan[$k] = $cfg['lan'][$k] } } catch {}
        }
    }
    if ($LanPort -gt 0) { $lan['port'] = $LanPort }
    $lanPortNum = 0
    if (-not [int]::TryParse([string]$lan['port'], [ref]$lanPortNum) -or $lanPortNum -lt 1 -or $lanPortNum -gt 65535) {
        $lan['port'] = 8766
    }
    if ([int]$lan['port'] -eq [int]$cfg['port']) {
        $lan['port'] = if ([int]$cfg['port'] -eq 8766) { 8767 } else { 8766 }
    }
    if (-not $lan['pfxPath']) { $lan['pfxPath'] = 'certs/lan-server.pfx' }
    if (-not $lan['pfxPassphrase']) { $lan['pfxPassphrase'] = New-RandomHex -ByteCount 16 }
    $lan['enabled'] = [bool]$EnableLan
    $cfg['lan'] = $lan
    return $cfg
}

function Ensure-LanCertificate {
    param([string]$RootDir, [string]$PfxRelative, [string]$Passphrase)
    if (-not (Get-Command New-SelfSignedCertificate -ErrorAction SilentlyContinue)) {
        throw '未找到 New-SelfSignedCertificate（需要 Windows 10/11 的 PKI 模块）。可自行准备 PFX 证书并配置 config.json 的 lan.pfxPath 与 lan.pfxPassphrase。'
    }
    $pfxPath = if ([IO.Path]::IsPathRooted($PfxRelative)) { $PfxRelative } else { Join-Path $RootDir $PfxRelative }
    $certDir = Split-Path -Parent $pfxPath
    if (-not (Test-Path -LiteralPath $certDir)) { New-Item -ItemType Directory -Force -Path $certDir | Out-Null }
    $pemPath = [IO.Path]::ChangeExtension($pfxPath, '.pem')
    $cerPath = [IO.Path]::ChangeExtension($pfxPath, '.cer')

    $dnsNames = @('localhost')
    if ($env:COMPUTERNAME) { $dnsNames += $env:COMPUTERNAME.ToLowerInvariant() }
    $ipList = @('127.0.0.1') + @(Get-LanIPv4) | Select-Object -Unique
    $sanParts = @()
    foreach ($d in $dnsNames) { $sanParts += "DNS=$d" }
    foreach ($ip in $ipList) { $sanParts += "IPAddress=$ip" }
    $san = $sanParts -join '&'

    $cert = New-SelfSignedCertificate -Type Custom -Subject 'CN=codex-mcp-http-plugin' `
        -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy Exportable `
        -KeyUsage DigitalSignature,KeyEncipherment `
        -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.1', "2.5.29.17={text}$san") `
        -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddYears(1) -ErrorAction Stop
    try {
        $secure = ConvertTo-SecureString -String $Passphrase -AsPlainText -Force
        Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $secure -Force -ErrorAction Stop | Out-Null
        Export-Certificate -Cert $cert -FilePath $cerPath -Type CERT -Force -ErrorAction Stop | Out-Null
        $b64 = [Convert]::ToBase64String($cert.RawData, 'InsertLineBreaks')
        $pem = "-----BEGIN CERTIFICATE-----`r`n$b64`r`n-----END CERTIFICATE-----`r`n"
        [System.IO.File]::WriteAllText($pemPath, $pem, (New-Object System.Text.UTF8Encoding($false)))
    } finally {
        Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert.Thumbprint) -Force -ErrorAction SilentlyContinue
    }
    return [pscustomobject]@{ PfxPath = $pfxPath; PemPath = $pemPath; CerPath = $cerPath; San = $san }
}

# ---------------------------------------------------------------------------
# 3. 停止旧实例
# ---------------------------------------------------------------------------
function Stop-OldServer {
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
    if ($stopped.Count -gt 0) { Start-Sleep -Milliseconds 500 }
    return $stopped
}

# ---------------------------------------------------------------------------
# 4. Codex config.toml
# ---------------------------------------------------------------------------
function Set-TomlSection {
    param(
        [string]$Text,
        [string]$SectionName,
        [string]$Block
    )
    $header = '[' + $SectionName + ']'
    $pattern = '(?ms)^' + [regex]::Escape($header) + '[ \t]*\r?\n.*?(?=^\[|\z)'
    if ([regex]::IsMatch($Text, $pattern)) {
        $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
            param($m)
            return ($Block.TrimEnd() + "`n`n")
        }
        $newText = [regex]::Replace($Text, $pattern, $evaluator)
    } else {
        $trimmed = $Text.TrimEnd()
        if ($trimmed.Length -gt 0) { $newText = $trimmed + "`n`n" + $Block + "`n" }
        else { $newText = $Block + "`n" }
    }
    $newText = $newText -replace '(\r?\n){3,}', "`n`n"
    return $newText
}

function Update-CodexConfig {
    param([string]$Name, [int]$Port, [string]$Token, [string]$EndpointPath = '/mcp')
    $codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
    if (-not (Test-Path -LiteralPath $codexHome)) { New-Item -ItemType Directory -Force -Path $codexHome | Out-Null }
    $tomlPath = Join-Path $codexHome 'config.toml'
    $text = ''
    $backupPath = $null
    if (Test-Path -LiteralPath $tomlPath) {
        $text = [System.IO.File]::ReadAllText($tomlPath)
        $backupPath = $tomlPath + '.bak-codex-mcp-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
        Copy-Item -LiteralPath $tomlPath -Destination $backupPath -Force
    }
    $block = @(
        "[mcp_servers.$Name]"
        "url = `"http://127.0.0.1:$Port$EndpointPath`""
        "http_headers = { `"Authorization`" = `"Bearer $Token`" }"
        'startup_timeout_sec = 20'
        'tool_timeout_sec = 300'
    ) -join "`n"
    $newText = Set-TomlSection -Text $text -SectionName "mcp_servers.$Name" -Block $block
    [System.IO.File]::WriteAllText($tomlPath, $newText, (New-Object System.Text.UTF8Encoding($false)))
    return [pscustomobject]@{ Path = $tomlPath; Backup = $backupPath }
}

# ---------------------------------------------------------------------------
# 5. 自启动（登录时静默运行，无窗口）
# ---------------------------------------------------------------------------
function Install-AutoStart {
    param([string]$NodeExe, [string]$Js)
    $startupDir = [Environment]::GetFolderPath('Startup')
    if (-not (Test-Path -LiteralPath $startupDir)) { New-Item -ItemType Directory -Force -Path $startupDir | Out-Null }
    $vbsPath = Join-Path $startupDir 'CodexMcpPlugin.vbs'
    $nodePart = $NodeExe.Replace('"', '')
    $jsPart = $Js.Replace('"', '')
    $lines = @(
        "' Codex MCP HTTP Plugin - silent logon autostart (generated by install.ps1)"
        'Option Explicit'
        'Dim sh'
        'Set sh = CreateObject("WScript.Shell")'
        ('sh.Run Chr(34) & "' + $nodePart + '" & Chr(34) & " " & Chr(34) & "' + $jsPart + '" & Chr(34), 0, False')
    )
    $text = ($lines -join "`r`n") + "`r`n"
    # 使用带 BOM 的 UTF-16 LE，wscript 可正确识别（支持中文路径）
    $enc = New-Object System.Text.UnicodeEncoding($false, $true)
    [System.IO.File]::WriteAllText($vbsPath, $text, $enc)
    return $vbsPath
}

# ---------------------------------------------------------------------------
# 6. 启动服务（隐藏窗口）
# ---------------------------------------------------------------------------
function Start-Server {
    param([string]$NodeExe, [string]$Js, [string]$WorkDir, [int]$HealthPort)
    $argLine = '"' + $Js + '"'
    $proc = Start-Process -FilePath $NodeExe -ArgumentList $argLine -WorkingDirectory $WorkDir -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 300
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$HealthPort/health" -TimeoutSec 2 -ErrorAction Stop
            if ($health.status -eq 'ok') { return $health }
        } catch {}
        if ($proc.HasExited) { break }
    }
    return $null
}

# ---------------------------------------------------------------------------
# 7. 防火墙入站规则（仅 -EnableLan 且管理员时添加，限制专用网络 + 本地子网）
# ---------------------------------------------------------------------------
function Remove-PluginFirewallRules {
    try {
        $rules = @(Get-NetFirewallRule -DisplayName 'Codex MCP HTTP Plugin*' -ErrorAction SilentlyContinue)
        if ($rules.Count -gt 0) {
            $rules | Remove-NetFirewallRule -ErrorAction SilentlyContinue
            return $rules.Count
        }
        return 0
    } catch {
        return -1
    }
}

function Add-LanFirewallRule {
    param([int]$HttpsPort)
    $ruleName = "Codex MCP HTTP Plugin HTTPS (TCP $HttpsPort)"
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        if (-not $isAdmin) { return 'no-admin' }
        Remove-PluginFirewallRules | Out-Null
        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $HttpsPort -Profile Private -RemoteAddress LocalSubnet | Out-Null
        return 'ok'
    } catch {
        return 'failed'
    }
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

# ===========================================================================
# 主流程
# ===========================================================================
Write-Host ''
Write-Host '===============================================' -ForegroundColor DarkGray
Write-Host '   Codex MCP HTTP 插件 —— 安装' -ForegroundColor White
Write-Host '===============================================' -ForegroundColor DarkGray

Write-Step '1/6 检查 Node.js 运行时'
$nodeExe = Resolve-NodeExe
$nodeVersionText = (& $nodeExe --version 2>&1 | Out-String).Trim()
if ($nodeVersionText -notmatch '^v(\d+)\.') { throw "无法运行 Node.js: $nodeExe ($nodeVersionText)" }
if ([int]$Matches[1] -lt 18) { throw "Node.js 版本过低: $nodeVersionText（需要 18 及以上）" }
Write-Ok "Node.js: $nodeExe ($nodeVersionText)"

Write-Step '2/6 生成/更新 config.json'
$cfg = Read-Config
$Port = [int]$cfg['port']
$LanPort = [int]$cfg['lan']['port']
$lanCert = $null
if ($EnableLan) {
    Write-Host '    正在生成局域网 HTTPS 自签名证书（当前用户证书存储，无需管理员）...'
    $lanCert = Ensure-LanCertificate -RootDir $Root -PfxRelative ([string]$cfg['lan']['pfxPath']) -Passphrase ([string]$cfg['lan']['pfxPassphrase'])
    Write-Ok "HTTPS 证书: $($lanCert.PfxPath)"
}
$cfgJson = ($cfg | ConvertTo-Json -Depth 8) + "`n"
[System.IO.File]::WriteAllText($ConfigPath, $cfgJson, (New-Object System.Text.UTF8Encoding($false)))
Write-Ok "配置: $ConfigPath （HTTP 端口 $Port，监听 $($cfg['host'])，路径 $($cfg['path'])，局域网 HTTPS: $(if ($EnableLan) { '端口 ' + $LanPort } else { '未启用' })）"

Write-Step '3/6 停止旧的服务实例'
$stopped = @(Stop-OldServer)
if ($stopped.Count -gt 0) { Write-Ok "已停止旧实例 (PID: $($stopped -join ', '))" } else { Write-Ok '没有正在运行的旧实例' }

Write-Step '4/6 注册到 Codex (~/.codex/config.toml)'
if ($NoCodexConfig) {
    Write-Tip '已跳过（-NoCodexConfig）'
} else {
    $r = Update-CodexConfig -Name $ServerName -Port $Port -Token $cfg['token'] -EndpointPath $cfg['path']
    Write-Ok "已写入 [mcp_servers.$ServerName] -> $($r.Path)"
    if ($r.Backup) { Write-Ok "原配置已备份: $($r.Backup)" }
}

Write-Step '5/6 设置登录后静默自启动'
$vbsPath = $null
if ($NoAutoStart) {
    Write-Tip '已跳过（-NoAutoStart）'
} else {
    $vbsPath = Install-AutoStart -NodeExe $nodeExe -Js $ServerJs
    Write-Ok "启动脚本: $vbsPath"
}

Write-Step '6/6 启动服务并做健康检查'
$health = $null
if ($NoStart) {
    Write-Tip '已跳过启动（-NoStart）'
} else {
    $health = Start-Server -NodeExe $nodeExe -Js $ServerJs -WorkDir $Root -HealthPort $Port
    if (-not $health) { throw "服务启动失败，请查看日志: $(Join-Path $LogDir 'server.log')" }
    Write-Ok "服务运行中 (pid $($health.pid)): http://127.0.0.1:$Port$($cfg['path'])"
}

$lanIps = @(Get-LanIPv4)
if ($EnableLan) {
    $fw = Add-LanFirewallRule -HttpsPort $LanPort
} else {
    $removedFw = Remove-PluginFirewallRules
    $fw = 'disabled'
}

Write-Host ''
Write-Host '================ 安装完成 ================' -ForegroundColor Green
Write-Host "插件目录:   $Root"
Write-Host "本地端点:   http://127.0.0.1:$Port$($cfg['path'])"
if ($EnableLan) {
    foreach ($ip in $lanIps) {
        Write-Host "局域网端点: https://${ip}:${LanPort}$($cfg['path'])"
    }
    if ($lanCert) {
        Write-Host "HTTPS 证书: $($lanCert.PemPath)（自签名，其他设备需信任该证书）"
    }
    Write-Host "健康检查:   http://127.0.0.1:$Port/health"
} else {
    Write-Host '局域网访问: 未启用（仅回环监听；需要时运行 .\install.ps1 -EnableLan）'
    Write-Host "健康检查:   http://127.0.0.1:$Port/health"
    if ($removedFw -gt 0) { Write-Host "防火墙:     已移除旧的插件入站规则 $removedFw 条" }
}
Write-Host "访问令牌:   $($cfg['token'])"
Write-Host '认证方式:   Authorization: Bearer <令牌>（仅支持请求头，不接受 URL 查询参数）'
if (-not $NoCodexConfig) { Write-Host "Codex 配置: [mcp_servers.$ServerName]（重启 Codex 后自动加载）" }
if ($vbsPath) { Write-Host "自启动:     $vbsPath" }
if ($health) { Write-Host "服务状态:   运行中 (pid $($health.pid))" } else { Write-Host '服务状态:   未启动' }
switch ($fw) {
    'ok'       { Write-Host "防火墙:     已放行 HTTPS 入站 TCP $LanPort（仅专用网络 + 本地子网）" }
    'no-admin' {
        Write-Host '防火墙:     未放行 HTTPS 入站（当前非管理员）'
        Write-Host "            如需局域网其他设备访问，请用管理员 PowerShell 执行:"
        Write-Host "            New-NetFirewallRule -DisplayName `"Codex MCP HTTP Plugin HTTPS (TCP $LanPort)`" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $LanPort -Profile Private -RemoteAddress LocalSubnet"
    }
    'failed'   {
        Write-Host '防火墙:     添加 HTTPS 入站规则失败'
        Write-Host "            请用管理员 PowerShell 执行:"
        Write-Host "            New-NetFirewallRule -DisplayName `"Codex MCP HTTP Plugin HTTPS (TCP $LanPort)`" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $LanPort -Profile Private -RemoteAddress LocalSubnet"
    }
}
Write-Host ''
Write-Host '下一步: 重启 Codex（桌面版或 CLI）使新的 MCP 服务器生效。' -ForegroundColor Cyan
Write-Host '        可运行  node test-client.mjs  验证服务；运行  .\service.ps1 status  查看状态。' -ForegroundColor Cyan