# 安全说明（Security Policy）

## 支持的版本

| 版本 | 是否接收安全修复 |
|---|---|
| 1.1.x | ✅ |
| 1.0.x | ✅ |
| < 1.0 | ❌ |

## 安全模型

`codex-mcp-http-plugin` 的定位是**可信局域网内的个人自动化工具**，不是面向公网的多租户服务。

- **认证**：默认启用单因子 Bearer Token（`requireToken: true`）。令牌在首次安装时由 `crypto.randomBytes(24)` 生成，为 48 位十六进制（192 bit 熵），服务端用 `crypto.timingSafeEqual` 恒定时间比较（`server.mjs:887-901`）。
- **授权**：令牌即全部权限。持有令牌即可调用全部 17 个工具，工具以**运行服务的 Windows 用户身份**执行，无额外的工具白名单或路径沙箱。
- **传输**：明文 HTTP，不内置 TLS。跨不可信网段时请在前置反向代理（Caddy / Nginx）上启用 HTTPS，并把上游指向 `http://127.0.0.1:8765`。
- **会话**：无状态模式，不保存会话、不上传数据到第三方；所有工具操作都发生在运行服务的这台 Windows 电脑上。
- **免鉴权端点**：`GET /` 与 `GET /health` 不校验令牌（`server.mjs:1048-1051`），返回 `name`、`version`、`pid`、`uptimeSec`、`endpoint`、`authRequired`、`tools` 数量（`server.mjs:1017-1028`）。这些信息用于自动启动探活和排障，不包含令牌或业务数据。
- **日志**：`logs/server.log` 记录启动信息、`initialize` 客户端信息、`tools/call` 的工具名/耗时/结果状态以及错误文本；**不记录**请求头、令牌与工具参数正文（工具报错文本中可能包含文件路径）。

## 工具风险清单

| 工具 | 风险 | 说明 |
|---|---|---|
| `run_powershell` | **极高** | 可执行任意 PowerShell / pwsh / cmd 命令，等同当前用户权限 |
| `write_file` | **高** | 可覆盖任意可写文件（无自动备份） |
| `read_file` / `list_directory` | **高** | 可读取当前用户可访问的任意文本文件与目录列表 |
| `take_screenshot` | **高** | 截取整个虚拟屏幕（含所有显示器上的窗口内容） |
| `clipboard` | **中** | 可读取/篡改剪贴板文本（可能含密码、验证码） |
| `http_fetch` | **中** | 从本机发起 HTTP(S) 请求，可访问内网服务（类 SSRF 能力）；响应体最多读取 10 MB |
| `open_url` | **中** | 可用默认浏览器打开任意 http/https 网址 |
| `get_system_info` | **低** | 返回主机名、用户名、系统版本、IP、磁盘等环境信息 |
| `codex_run_task` / `codex_start_task` | **极高** | 调用本机 Codex CLI 执行任务，可读写工作目录文件、运行命令；`full_auto: true` 会绕过 Codex 审批与沙箱；后台任务日志与最终回复持久化在 `data/codex-tasks/`（可能含代码与敏感数据） |
| `codex_task_status` / `codex_task_list` / `codex_task_cancel` | **中** | 可读取任务日志与最终回复；`cancel` 可终止对应 Codex 进程树（按 PID，持久化元数据被篡改时存在误杀理论风险，数据目录仅本机用户可写） |
| `codex_session_list` / `codex_session_history` | **高** | 可读取 `~/.codex` 下会话索引、历史消息与工作目录/模型信息 |
| `codex_cli_status` | **低** | 返回 Codex CLI 路径、版本、daemon 状态与脱敏后的模型配置摘要（不含令牌/API Key） |

因此：

- **不要把访问令牌提交到 Git、粘贴到公开渠道、或发给不可信设备**。`config.json` 含明文令牌，已被 `.gitignore` 忽略。
- **不要把 8765 端口映射到公网**，也不要在不可信 Wi-Fi/公共网络上以 `0.0.0.0` 监听。
- 怀疑令牌泄露时，按下方"令牌轮换"立即更换。

## 加固建议

1. **仅本机使用**：把 `config.json` 的 `"host"` 改为 `"127.0.0.1"` 后 `.\service.ps1 restart`（此时 Codex 本机连接不受影响）。
2. **缩小防火墙放行范围**：管理员 PowerShell 执行（按需调整子网）：

   ```powershell
   New-NetFirewallRule -DisplayName "Codex MCP HTTP Plugin (TCP 8765)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Private -RemoteAddress LocalSubnet
   ```

3. **HTTPS 反代**：用 Caddy / Nginx 在 443 终止 TLS，反代到 `http://127.0.0.1:8765`，并在反代层限制来源 IP。
4. **令牌轮换**：

   ```powershell
   # 1) 编辑 config.json，把 token 改成新的 48 位随机十六进制（可用 [guid]::NewGuid() 拼两段或任意密码管理器生成）
   # 2) 重跑安装脚本：保留新 token 并同步写入 ~/.codex/config.toml 的 Authorization 头，然后重启服务
   pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
   # 3) 重启 Codex 使新 header 生效
   ```

5. **令牌传递方式**：优先使用 `Authorization: Bearer <token>` 请求头。`?token=<token>` 查询参数会出现在 URL 中（可能进入浏览器历史、反向代理访问日志），仅在无法设置请求头的临时场景使用。
6. **CORS 说明**：服务端默认返回 `Access-Control-Allow-Origin: *`（`server.mjs:870-875`），以便浏览器类 MCP 客户端使用；跨域请求仍必须携带有效令牌。如果只给 Codex 本机使用，可以在反向代理层移除/收紧 CORS 头。
7. **`requireToken: false`**：关闭鉴权等同于把整台电脑交给局域网内任何人，仅限断开网络的临时调试。
8. **`config.json` 权限**：建议确认文件仅当前用户可读（默认位于用户目录下的插件目录中）。
9. **Codex 任务隔离**：运行 `codex_run_task` / `codex_start_task` 时显式指定 `cwd` 与较保守的 `sandbox`（如 `read-only` / `workspace-write`）；除非明确需要，不要使用 `full_auto: true`。
10. **任务数据清理**：`data/codex-tasks/` 保存后台任务日志与最终回复，分享目录或备份前请清理；不要将 `data/` 提交到公开仓库。

## 已知安全取舍

- `/health` 免鉴权，会暴露 pid/版本信息（见上）。
- `?token=` 查询参数受支持（向后兼容与便捷），文档推荐使用请求头。
- 无速率限制 / 登录失败锁定：依赖 192 bit 随机令牌的不可猜测性。
- 无工具级白名单/路径限制：令牌泄露即全部失守，请按上面的建议保护令牌。

## 报告安全问题

请勿在公开 Issue 中粘贴访问令牌、内网 IP 或利用细节。优先通过 GitHub 仓库的 **Security → Report a vulnerability**（私密漏洞报告）提交；如无法使用该渠道，可开一个不含敏感信息与复现细节的 Issue，说明希望私下联系。
