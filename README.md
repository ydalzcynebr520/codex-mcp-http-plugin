# codex-mcp-http-plugin

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D6?logo=windows&logoColor=white)](#)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![Version](https://img.shields.io/badge/version-1.1.0-blue)](./CHANGELOG.md)
[![Codex Plugin](https://img.shields.io/badge/Codex%20Plugin-1.1.0-blueviolet)](./.codex-plugin/plugin.json)

> 给 [Codex](https://github.com/openai/codex) 使用的零依赖 MCP HTTP 插件：把运行它的 Windows 电脑变成 Codex 可调用的本机工具集，支持 `http://<IP>:<端口>/mcp` 调用、Codex 任务与会话管理、命令行 CLI，并随 Windows 登录静默自启动（不显示任何界面）。

## 项目介绍

**codex-mcp-http-plugin** 是用 Node.js 内置模块实现的 **MCP Streamable HTTP 服务器**，面向 Windows + Codex：

- **Codex 自动加载**：`install.ps1` 完成配置生成、服务注册（`~/.codex/config.toml`）、静默自启动与健康检查；Codex 启动后自动连接 `http://127.0.0.1:8765/mcp` 并加载 **17 个工具**。
- **操作 Codex 执行任务**：`codex_run_task` / `codex_start_task` 调用本机 Codex CLI 同步或后台执行任务、创建会话任务，可用 `session_id` 续接；`codex_task_status` / `codex_task_list` / `codex_task_cancel` 管理任务，`codex_session_list` / `codex_session_history` 查看历史会话，`codex_cli_status` 检查 CLI 与模型配置摘要。
- **内置 CLI**：`cli.mjs`（零依赖）支持 `health`、`tools`、`call` 以及 `codex run|start|status|tasks|cancel|sessions|history|resume|doctor`。
- **`IP/mcp` 与自定义域名**：监听 `0.0.0.0:8765`，其他局域网设备可访问 `http://<本机IP>:8765/mcp`；服务端不校验 `Host`，支持路由器本地 DNS、hosts 或自有域名 A 记录；HTTPS 可前置 Caddy / Nginx。
- **静默自启动**：登录 Windows 时由启动文件夹 VBS 以隐藏窗口启动 `runtime\node.exe server.mjs`，全程无窗口。
- **零 npm 依赖**，默认 Bearer Token 鉴权（48 位随机令牌，恒定时间比较）。

> ⚠️ 插件能力（执行 PowerShell、读写文件、截图、剪贴板、操作 Codex 执行任务）等同运行服务的 Windows 用户权限。请保管好令牌，不要暴露到公网；详见 [SECURITY.md](./SECURITY.md)。

**适用环境**：Windows 10 / 11；Node.js 18+；支持 Streamable HTTP MCP 的 Codex（如 `codex-cli 0.180+`）；管理脚本兼容 PowerShell 5.1 与 7。

---

## 目录结构

```
codex-mcp-http-plugin/
├─ .codex-plugin/plugin.json  Codex 插件清单
├─ .mcp.json                  插件 MCP 配置（127.0.0.1:8765/mcp，令牌从 CODEX_MCP_TOKEN 读取）
├─ .agents/plugins/marketplace.json  本地插件市场清单
├─ assets/icon.svg            插件图标
├─ skills/codex-mcp-http/SKILL.md    插件技能说明（17 个工具）
├─ server.mjs                 MCP HTTP 服务器（零依赖，17 个工具）
├─ cli.mjs                    命令行客户端（零依赖）
├─ install.ps1 / uninstall.ps1 / service.ps1  安装、卸载与服务管理
├─ test-client.mjs            自检客户端（46 项检查）
├─ query-tools.mjs            其他局域网设备查询/调用工具
├─ config.example.json / package.json / package-lock.json
├─ SECURITY.md / CODE_REVIEW.md / CHANGELOG.md / LICENSE / README.md
```

安装后生成（已忽略，不会提交）：`config.json`（含令牌）、`runtime/node.exe`、`data/server.pid`、`data/codex-tasks/`（后台任务日志与最终回复）、`logs/server.log`、`screenshots/`。

---

## 安装

### 方式 A：作为 Codex 插件安装

```powershell
# 先按方式 B 运行 install.ps1 并保持 MCP 服务运行
codex plugin marketplace add ydalzcynebr520/codex-mcp-http-plugin
codex plugin add codex-mcp-http-plugin@codex-mcp-http-plugin
setx CODEX_MCP_TOKEN "<访问令牌>"   # 令牌可用 .\service.ps1 status 查看
```

插件的 `.mcp.json` 通过环境变量 `CODEX_MCP_TOKEN` 传递令牌；设置后重启 Codex。

### 方式 B：运行安装脚本（服务端 + Codex 配置 + 自启动）

```powershell
git clone https://github.com/ydalzcynebr520/codex-mcp-http-plugin.git
cd codex-mcp-http-plugin
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
# 或：powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会准备 Node 运行时、生成/更新 `config.json`、写入 `~/.codex/config.toml`（自动备份）、创建启动文件夹 `CodexMcpPlugin.vbs`（隐藏窗口自启动）、后台启动服务、管理员下放行防火墙端口。

常用参数：`-Port 9630`、`-ServerName my_tools`、`-NoAutoStart`、`-NoCodexConfig`、`-NoStart`。

---

## 调用方式

### 1）Codex 自动加载

Codex 读取 `~/.codex/config.toml` 中 `[mcp_servers.codex_http_tools]` 的 `url` 自动连接；执行 `codex mcp get codex_http_tools` 应显示 `enabled: true`、`transport: streamable_http`。

### 2）通过 `IP/mcp` 调用（局域网其他设备）

端点 `http://<本机IP>:8765/mcp`，健康检查 `http://<本机IP>:8765/health`。请求头：`Content-Type: application/json`、`Accept: application/json, text/event-stream`、`Authorization: Bearer <访问令牌>`（也支持 `?token=`）。

```bash
curl -s http://<本机IP>:8765/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer <访问令牌>" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

若其他设备连不上，用管理员 PowerShell 添加防火墙入站规则（建议限定 `-RemoteAddress LocalSubnet`）：

```powershell
New-NetFirewallRule -DisplayName "Codex MCP HTTP Plugin (TCP 8765)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Any
```

### 3）自定义域名

服务端不校验 `Host`。把域名解析到本机即可用 `http://<你的域名>:8765/mcp` 调用：

- 路由器本地 DNS：添加 `mcp.lan → <本机IP>`
- 单台设备 hosts：添加 `<本机IP> mcp.lan`
- 自有域名 A 记录指向 `<本机IP>`（不要开 CDN 代理；仅内网有效）

### 4）查询工具清单 / 其他设备自检

```powershell
node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌>
node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌> --call get_system_info
node test-client.mjs --url http://<本机IP>:8765/mcp --token <访问令牌>
```

### 5）命令行 CLI（`cli.mjs`）

```powershell
.\runtime\node.exe .\cli.mjs health
.\runtime\node.exe .\cli.mjs tools
.\runtime\node.exe .\cli.mjs call get_system_info
.\runtime\node.exe .\cli.mjs codex run "检查项目结构并给出优化建议" --cwd D:\project\demo
.\runtime\node.exe .\cli.mjs codex start "后台审查代码" --cwd D:\project\demo
.\runtime\node.exe .\cli.mjs codex start "后台任务" --wait
.\runtime\node.exe .\cli.mjs codex status <task_id> --tail 4000
.\runtime\node.exe .\cli.mjs codex tasks --limit 20
.\runtime\node.exe .\cli.mjs codex cancel <task_id>
.\runtime\node.exe .\cli.mjs codex sessions --limit 10 --query 关键词
.\runtime\node.exe .\cli.mjs codex history <session_id> --limit 20
.\runtime\node.exe .\cli.mjs codex resume <session_id> "继续刚才的任务"
.\runtime\node.exe .\cli.mjs codex doctor
```

所有命令支持 `--json`，远程调用加 `--url http://<本机IP>:8765/mcp --token <访问令牌>`。

---

## 提供的工具（17 个）

| 工具 | 说明 | 主要参数 |
|---|---|---|
| `get_system_info` | 主机名、用户、系统、CPU、内存、磁盘、IPv4、时间 | — |
| `run_powershell` | 执行 PowerShell / pwsh / cmd，返回退出码与输出 | `command`、`cwd`、`timeout_sec`、`shell` |
| `read_file` | 按行读取文本文件 | `path`、`offset`、`limit` |
| `write_file` | 覆盖/追加写入文本文件 | `path`、`content`、`mode` |
| `list_directory` | 列出目录内容 | `path`、`max_entries` |
| `take_screenshot` | 截屏为 PNG 并内联返回图片 | `save_path` |
| `clipboard` | 读取/设置剪贴板文本 | `action`、`text` |
| `http_fetch` | 发起 HTTP(S) 请求，正文最多 10 MB | `url`、`method`、`headers`、`body`、`timeout_sec`、`max_chars` |
| `open_url` | 在默认浏览器打开网址 | `url` |
| `codex_run_task` | 同步执行 `codex exec --json`，可带 `session_id` 续接 | `prompt`、`cwd`、`model`、`sandbox`、`effort`、`timeout_sec`(默认180，最大600)、`session_id`、`skip_git_repo_check`、`full_auto` |
| `codex_start_task` | 创建后台 Codex 会话任务，持久化元数据与 JSONL 日志 | 同上；`timeout_sec` 默认1800，最大86400 |
| `codex_task_status` | 查询后台任务状态、session_id、最终消息、日志尾部 | `task_id`、`tail_chars` |
| `codex_task_list` | 列出后台任务与状态统计 | `limit`、`status` |
| `codex_task_cancel` | 终止后台任务进程树并标记 cancelled | `task_id` |
| `codex_session_list` | 列出本机 Codex 会话 | `limit`、`query`、`cwd` |
| `codex_session_history` | 读取会话近期消息（UUID 或会话名） | `session_id`、`limit` |
| `codex_cli_status` | 检测 Codex CLI、版本、daemon、脱敏配置摘要与任务统计 | — |

**Codex 任务说明**：任务通过本机 Codex CLI 执行并生成标准 Codex 会话，可用 `session_id` 续接；可执行文件查找顺序为 `CODEX_EXE` / `CODEX_CLI_PATH` → `config.json` 的 `codexExe` → `PATH` → WindowsApps `OpenAI.Codex` → 常见安装路径。后台任务日志位于 `data/codex-tasks/`；Windows `.exe` 场景使用 detached 进程，可跨服务重启存活。`full_auto: true` 会映射为 `--dangerously-bypass-approvals-and-sandbox`，请谨慎使用；`exec resume` 不支持 `sandbox` 参数，续接时沿用原会话设置。

---

## 自启动、配置与安全

- 自启动脚本：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\CodexMcpPlugin.vbs`，以窗口样式 0 隐藏启动 `runtime\node.exe server.mjs`，无窗口、日志写入 `logs\server.log`。
- 服务管理：`.\service.ps1 status|start|stop|restart`。

`config.json` 字段：`name`（默认 `codex-http-tools`）、`host`（`0.0.0.0`）、`port`（`8765`）、`path`（`/mcp`）、`requireToken`（`true`）、`token`（随机 48 位十六进制）、`maxOutputChars`（`200000`）、`codexExe`（可选，显式指定 Codex CLI 路径）。

安全要点：除 `/health` 外所有请求需 Bearer 令牌；持有令牌即可调用全部 17 个工具；`config.json`、`data/`、`logs/`、`screenshots/`、`runtime/` 已被 `.gitignore` 忽略；请勿把令牌或 `data/codex-tasks/` 中的任务日志公开。更多见 [SECURITY.md](./SECURITY.md)。

---

## 已知限制

- 仅支持 Windows 10 / 11；明文 HTTP，HTTPS 需前置反向代理。
- 无状态模式，不提供 GET SSE 流与服务端主动推送。
- `take_screenshot` 需要交互式桌面会话；锁屏或 Session 0 下可能失败。
- `codex_*` 工具依赖本机已安装且模型配置可用的 Codex CLI；模型提供方报错或网络失败会原样返回在任务结果/日志中。
- 同步 `codex_run_task` 最长 600 秒且受 MCP 客户端工具超时限制；长任务请用 `codex_start_task` 后轮询。
- Windows `.cmd` 包装器场景的后台任务不保证跨 MCP 服务重启存活。

## 自检与验证

```powershell
.\runtime\node.exe .\test-client.mjs
.\runtime\node.exe .\test-client.mjs --url http://<本机IP>:8765/mcp --token <访问令牌>
```

覆盖 46 项检查（`/health`、401 鉴权、握手、`tools/list` 17 工具、本机与 Codex 只读/缺参检查等）。已在 Windows 11 + Node.js v22.23.2 + `codex-cli 0.180.0-alpha.5.1` 上验证：自检 46/46 通过；隔离模拟 Codex 环境验证同步任务、续接、后台任务、状态、取消与超时；真实 Codex 验证会话创建、session_id 捕获、服务重启后任务持久化与取消。v1.0.1 全量审查见 [CODE_REVIEW.md](./CODE_REVIEW.md)，变更见 [CHANGELOG.md](./CHANGELOG.md)。

## License

[MIT](./LICENSE)
