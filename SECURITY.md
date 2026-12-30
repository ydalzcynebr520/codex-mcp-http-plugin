# 安全说明（Security Policy）

## 支持的版本

| 版本 | 是否接收安全修复 |
|---|---|
| 1.1.x | ✅ |
| 1.0.x | ✅ |
| < 1.0 | ❌ |

## 安全模型

`codex-mcp-http-plugin` 定位为**可信局域网内的个人自动化工具**，不是面向公网的多租户服务。

- **认证**：默认启用单因子 Bearer Token（`requireToken: true`），48 位十六进制（192 bit 熵），服务端用 `crypto.timingSafeEqual` 恒定时间比较。
- **授权**：令牌即全部权限，可调用全部 17 个工具；工具以运行服务的 Windows 用户身份执行，无工具白名单或路径沙箱。
- **传输**：明文 HTTP，不内置 TLS；跨不可信网段时请在前置反向代理（Caddy / Nginx）启用 HTTPS。
- **日志**：`logs/server.log` 记录启动信息、工具名/耗时/状态与错误文本，不记录请求头、令牌或工具参数正文。
- **任务数据**：`data/codex-tasks/` 保存后台任务元数据、JSONL 日志与最终回复，可能含代码与敏感内容，已被 `.gitignore` 忽略。

## 工具风险清单

| 工具 | 风险 | 说明 |
|---|---|---|
| `run_powershell` | **极高** | 可执行任意 PowerShell / pwsh / cmd 命令 |
| `write_file` | **高** | 可覆盖任意可写文件（无自动备份） |
| `read_file` / `list_directory` | **高** | 可读取当前用户可访问的文本文件与目录列表 |
| `take_screenshot` | **高** | 截取整个虚拟屏幕 |
| `clipboard` | **中** | 读取/篡改剪贴板文本 |
| `http_fetch` | **中** | 从本机发起 HTTP(S) 请求；响应体最多读取 10 MB |
| `open_url` | **中** | 用默认浏览器打开任意 http/https 网址 |
| `get_system_info` | **低** | 返回主机名、用户名、系统版本、IP、磁盘等 |
| `codex_run_task` / `codex_start_task` | **极高** | 调用本机 Codex CLI 执行任务，可读写工作目录文件；`full_auto: true` 绕过审批与沙箱；任务日志与最终回复持久化在 `data/codex-tasks/` |
| `codex_task_status` / `codex_task_list` / `codex_task_cancel` | **中** | 可读取任务日志与回复；`cancel` 按 PID 终止对应进程树 |
| `codex_session_list` / `codex_session_history` | **高** | 可读取 `~/.codex` 下会话索引、历史消息、工作目录与模型信息 |
| `codex_cli_status` | **低** | 返回 CLI 路径、版本、daemon 状态与脱敏配置摘要（不含令牌/API Key） |

- **不要把访问令牌提交到 Git、粘贴到公开渠道或发给不可信设备**；`config.json` 含明文令牌，已被 `.gitignore` 忽略。
- **不要把 8765 端口映射到公网**，也不要在不可信 Wi-Fi 上以 `0.0.0.0` 监听。
- 怀疑令牌泄露时立即轮换：编辑 `config.json` 的 `token`，重跑 `install.ps1` 同步到 Codex 配置，重启服务与 Codex。

## 加固建议

1. 仅本机使用：把 `config.json` 的 `host` 改为 `127.0.0.1` 后执行 `.\service.ps1 restart`。
2. 缩小防火墙范围：管理员 PowerShell 执行 `New-NetFirewallRule -DisplayName "Codex MCP HTTP Plugin (TCP 8765)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Private -RemoteAddress LocalSubnet`。
3. HTTPS 反代：用 Caddy / Nginx 在 443 终止 TLS 并反代到 `http://127.0.0.1:8765`，在反代层限制来源 IP。
4. 优先使用 `Authorization: Bearer <token>` 请求头；`?token=` 会进入 URL/历史/代理日志。
5. 运行 Codex 任务时显式指定 `cwd` 与保守 `sandbox`；除非明确需要，不要使用 `full_auto: true`。
6. 分享目录或备份前清理 `data/codex-tasks/`；不要将 `data/` 提交到公开仓库。
7. `requireToken: false` 等同把整台电脑交给局域网内任何人，仅限断网临时调试。

## 报告安全问题

请勿在公开 Issue 中粘贴访问令牌、内网 IP 或利用细节。优先通过仓库 **Security → Report a vulnerability** 提交。
