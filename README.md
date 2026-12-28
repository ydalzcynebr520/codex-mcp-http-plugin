# codex-mcp-http-plugin

给 [Codex](https://github.com/openai/codex) 使用的 MCP 插件（Model Context Protocol Server）：以 **Streamable HTTP** 方式提供服务，端点为 `http://<IP>:<端口>/mcp`，并支持 **随 Windows 登录静默自启动、不显示任何窗口**。

- 传输协议：MCP Streamable HTTP（JSON-RPC 2.0，兼容协议版本 `2025-06-18` / `2025-03-26` / `2024-11-05`）
- 零 npm 依赖：只用 Node.js 内置模块（`node:http`、`node:child_process`、`fetch` 等）
- 内置 9 个常用 Windows 本机工具（PowerShell、文件读写、目录、截图、剪贴板、HTTP、打开网址、系统信息）
- Bearer Token 鉴权（首次安装自动生成随机令牌）
- 一键注册到 Codex（`~/.codex/config.toml`），Codex 启动时自动加载
- 登录自启动：启动文件夹 VBS + 隐藏窗口运行，无控制台窗口、无任何界面
- 一键安装 / 卸载 / 服务管理（`status` / `start` / `stop` / `restart`）

> 适用环境：Windows 10 / 11；Node.js 18+；Codex CLI / 桌面版（支持 Streamable HTTP MCP 的版本，如 `codex-cli 0.180+`）。

---

## 目录结构

```
codex-mcp-http-plugin/
├─ server.mjs          MCP Streamable HTTP 服务器（零依赖）
├─ install.ps1         一键安装：注册 Codex 配置 + 自启动 + 启动服务 + 防火墙
├─ uninstall.ps1       卸载：停服务、删自启动、移除 Codex 配置段、可选删目录
├─ service.ps1         服务管理：status / start / stop / restart
├─ test-client.mjs     MCP 自检客户端（30 项检查，在插件目录内运行）
├─ query-tools.mjs     远程查询工具清单 / 调用工具（可拷到其他局域网设备，零依赖）
├─ config.example.json 配置文件示例（实际 config.json 由 install.ps1 生成，不提交到仓库）
├─ package.json
├─ LICENSE             MIT
└─ README.md
```

安装后还会生成（已在 `.gitignore` 中忽略，不会被提交）：

- `config.json`：运行时配置（含访问令牌，**不要提交/公开**）
- `runtime/node.exe`：Node.js 运行时副本（系统没有 Node 时由 `install.ps1` 复制）
- `data/server.pid`、`logs/server.log`、`screenshots/`

---

## 安装

```powershell
git clone https://github.com/ydalzcynebr520/codex-mcp-http-plugin.git
cd codex-mcp-http-plugin
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` 会依次完成：

1. 准备 Node.js 运行时：优先用系统 Node.js；没有则把当前可用的 `node.exe` 复制到 `runtime\`
2. 生成 / 更新 `config.json`（默认端口 `8765`、监听 `0.0.0.0`、路径 `/mcp`、随机访问令牌）
3. 停止旧的服务实例
4. 写入 Codex 配置 `~/.codex/config.toml`（修改前自动备份为 `config.toml.bak-codex-mcp-<时间>`）：

   ```toml
   [mcp_servers.codex_http_tools]
   url = "http://127.0.0.1:8765/mcp"
   http_headers = { "Authorization" = "Bearer <访问令牌>" }
   startup_timeout_sec = 20
   tool_timeout_sec = 300
   ```

5. 在启动文件夹写入 `CodexMcpPlugin.vbs`：登录 Windows 时由 `wscript` 以隐藏窗口方式启动服务（静默、无界面）
6. 后台隐藏启动服务并等待 `/health` 就绪；若是管理员则放行防火墙入站端口（非管理员会在结尾给出命令提示）

常用参数：

| 参数 | 说明 |
|---|---|
| `-Port 9630` | 修改监听端口（同时同步 Codex 配置里的 url） |
| `-ServerName my_tools` | 修改 Codex 配置中的 MCP 服务器名（默认 `codex_http_tools`） |
| `-NoAutoStart` | 不写入登录自启动 |
| `-NoCodexConfig` | 不修改 `~/.codex/config.toml` |
| `-NoStart` | 安装后不启动服务 |

> 安装或修改配置后，**重启 Codex（桌面版或 CLI）** 即会自动加载本插件。

---

## 调用方式

### 1）Codex 自动加载（默认）

Codex 启动时读取 `~/.codex/config.toml`，看到 `[mcp_servers.codex_http_tools]` 的 `url` 后，通过 Streamable HTTP 自动连接本插件并加载全部工具，无需手动操作。

验证 Codex 是否识别到配置：

```powershell
codex mcp get codex_http_tools
# 应显示 enabled: true / transport: streamable_http / url: http://127.0.0.1:8765/mcp
```

在 Codex 对话中直接说「调用 get_system_info 看看本机信息」即可触发本插件的工具。

### 2）通过 `IP/mcp` 地址调用（局域网其他设备 / 其他 MCP 客户端）

端点格式：`http://<本机IP>:<端口>/mcp`；健康检查（免令牌）：`http://<本机IP>:<端口>/health`。
访问令牌：安装完成后终端会打印；也可运行 `.\service.ps1 status` 查看（或看 `config.json` 的 `token`）。

请求要求：

| 请求头 | 值 |
|---|---|
| `Content-Type` | `application/json` |
| `Accept` | `application/json, text/event-stream` |
| `Authorization` | `Bearer <访问令牌>`（也支持 `?token=<访问令牌>` 查询参数） |

**curl 示例**

```bash
curl -s http://<本机IP>:8765/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer <访问令牌>" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

**PowerShell 示例**

```powershell
$u = 'http://<本机IP>:8765/mcp'
$h = @{ Authorization = 'Bearer <访问令牌>'; Accept = 'application/json, text/event-stream' }
$body = @{ jsonrpc = '2.0'; id = 1; method = 'tools/list' } | ConvertTo-Json
(Invoke-RestMethod -Method Post -Uri $u -Headers $h -ContentType 'application/json' -Body $body).result.tools |
  Select-Object name, description
```

**其他 MCP 客户端**：添加 Streamable HTTP 类型的 MCP 服务器，URL 填 `http://<本机IP>:8765/mcp`，并添加请求头 `Authorization: Bearer <访问令牌>`。

> ⚠️ **防火墙**：如果当前不是管理员，安装脚本无法自动添加 Windows 防火墙入站规则。局域网其他设备连不上时，请用**管理员 PowerShell** 执行一次：
>
> ```powershell
> New-NetFirewallRule -DisplayName "Codex MCP HTTP Plugin (TCP 8765)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Any
> ```

### 3）自定义域名

服务端不校验 `Host` 请求头，只要客户端能把自定义域名解析到这台电脑，就能用 `http://<你的域名>:8765/mcp` 调用。常用做法：

- **路由器本地 DNS**：在路由器的「静态 DNS / 主机名映射」里加一条 `mcp.lan → <本机IP>`（同一局域网所有设备生效）
- **单台设备 hosts**：在 `C:\Windows\System32\drivers\etc\hosts` 加 `<本机IP> mcp.lan`（需管理员）
- **自有域名的 A 记录**：把 `mcp.example.com` 的 A 记录指向 `<本机IP>`（不要开 CDN 代理；仅内网有效）

改完域名后，把 Codex 配置的 `url`（或调用方的 URL）换成域名地址即可，令牌与请求头不变。

### 4）查询已暴露的工具清单（其他局域网设备）

**方式 A：`query-tools.mjs`（推荐，零依赖，Node.js 18+）** — 把该文件拷到任意设备后：

```powershell
node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌>
# 输出每个工具的名称、说明、全部参数（类型/必填/说明）
node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌> --json    # 原始 tools/list JSON
node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌> --call get_system_info
node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌> --call run_powershell --args '{"command":"hostname"}'
```

**方式 B：PowerShell 直接发 JSON-RPC**（见上文 PowerShell 示例，方法名 `tools/list`）。

**方式 C：健康检查** — 浏览器打开 `http://<本机IP>:8765/health`（免令牌），返回 `{"status":"ok","tools":9,...}`。

> 本插件为无状态模式，`tools/list` 可以不经过 `initialize` 直接调用；标准 MCP 客户端仍会先 `initialize` → `notifications/initialized` 再 `tools/list`（两种都支持）。

### 5）自检脚本（插件目录内运行）

```powershell
.\runtime\node.exe .\test-client.mjs      # 或 node .\test-client.mjs
```

覆盖：`/health`、401 鉴权、`initialize` 握手、`notifications/initialized`（202）、`ping`、`tools/list`、`tools/call`（含中文编码）、未知方法/工具错误码、`isError` 等 30 项检查。

---

## 提供的工具（9 个）

| 工具 | 说明 | 主要参数 |
|---|---|---|
| `get_system_info` | 主机名、用户、系统版本、CPU、内存、磁盘、IPv4、时间 | — |
| `run_powershell` | 执行 PowerShell 命令（可选 pwsh / cmd），返回退出码/stdout/stderr | `command`、`cwd`、`timeout_sec`(默认60，最大600)、`shell` |
| `read_file` | 按行读取文本文件 | `path`、`offset`、`limit`(默认400，最大2000) |
| `write_file` | 写入/追加文本文件，自动建父目录 | `path`、`content`、`mode`(overwrite/append) |
| `list_directory` | 列出目录（目录/文件、大小、修改时间） | `path`、`max_entries` |
| `take_screenshot` | 截取整块虚拟屏幕保存 PNG，并返回图片内容 | `save_path`(可选) |
| `clipboard` | 读取/设置 Windows 剪贴板文本 | `action`(get/set)、`text` |
| `http_fetch` | 发起 HTTP(S) 请求并返回状态码/响应头/正文 | `url`、`method`、`headers`、`body`、`timeout_sec`、`max_chars` |
| `open_url` | 在默认浏览器打开 http/https 网址 | `url` |

所有工具操作的都是**运行本服务的那台 Windows 电脑**，子进程均以隐藏窗口方式启动（`windowsHide`），不会闪黑框。

---

## 自启动与静默运行

- 自启动脚本：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\CodexMcpPlugin.vbs`
- 原理：登录 Windows 后由 `wscript.exe` 执行该 VBS，`WScript.Shell.Run(..., 0, False)` 以**窗口样式 0（隐藏）** 启动 `runtime\node.exe server.mjs`，全程不出现任何窗口或界面
- 服务进程无窗口（`MainWindowHandle = 0`），日志写入 `logs\server.log`
- 单实例保护：启动时检查 PID 与 `/health`，已在运行则直接退出；端口被占用时自动退出
- 服务管理（全部隐藏窗口运行）：

```powershell
.\service.ps1 status     # 状态、端点、令牌、自启动/Codex 配置情况
.\service.ps1 start      # 启动
.\service.ps1 stop       # 停止
.\service.ps1 restart    # 重启（修改 server.mjs / config.json 后使用）
```

- 也可手动运行：`.\runtime\node.exe .\server.mjs`

### config.json 字段

| 字段 | 默认值 | 说明 |
|---|---|---|
| `name` | `codex-http-tools` | 服务器名（`serverInfo.name`） |
| `host` | `0.0.0.0` | 监听地址（`0.0.0.0` 才允许局域网 IP 访问；只给本机用可改 `127.0.0.1`） |
| `port` | `8765` | TCP 端口 |
| `path` | `/mcp` | MCP 端点路径 |
| `requireToken` | `true` | 是否开启 Bearer 令牌鉴权 |
| `token` | 随机 48 位十六进制 | 访问令牌（修改后需重启服务并同步 Codex 配置里的 header） |
| `maxOutputChars` | `200000` | 单个工具返回文本的最大字符数（超出截断） |

---

## 安全说明

- 默认开启令牌鉴权：除 `/health` 外所有请求都要带 `Authorization: Bearer <token>`（或 `?token=`）
- `run_powershell`、`write_file` 等工具拥有当前用户权限；**不要把令牌泄露给不可信设备**
- 如确实需要免密调用（例如仅本机调试），把 `config.json` 的 `"requireToken"` 改为 `false` 后 `.\service.ps1 restart`
- 每次 `install.ps1` / `uninstall.ps1` 修改 `config.toml` 前都会生成 `config.toml.bak-codex-mcp-*` 备份
- `config.json`、`logs/`、`data/`、`screenshots/`、`runtime/` 已在 `.gitignore` 中忽略，不会进入 git 仓库
- `take_screenshot` 生成的 PNG 保存在 `screenshots\`；`logs\server.log` 超过 5MB 自动轮转为 `server.log.1`

---

## 常见问题

**Q：修改了端口怎么办？**
重新运行 `.\install.ps1 -Port 9630`（会同步更新 `config.json`、Codex 配置 url、重启服务；自启动 VBS 不需要变，它只启动 `server.mjs`，端口从 `config.json` 读取）。

**Q：重启 Codex 后没看到工具？**
1. 确认服务在跑：`.\service.ps1 status`，或访问 `http://127.0.0.1:8765/health`
2. 确认 Codex 识别到配置：`codex mcp get codex_http_tools` 应为 `enabled: true`、`transport: streamable_http`
3. 完全退出并重新打开 Codex（桌面版与 CLI 读取同一份 `~/.codex/config.toml`）

**Q：局域网其他设备访问不了？**
先在本机访问 `http://127.0.0.1:8765/health` 确认监听正常；若其他设备不通，用管理员 PowerShell 添加防火墙规则（见上文「2）」）。

**Q：如何临时关闭登录自启动？**
运行 `.\uninstall.ps1 -KeepCodexConfig`（只删自启动 VBS 并停服务，保留 Codex 配置），或直接删除启动文件夹中的 `CodexMcpPlugin.vbs`。

**Q：如何卸载？**
```powershell
.\uninstall.ps1                 # 停服务 + 删自启动 + 移除 Codex 配置段，保留插件文件
.\uninstall.ps1 -RemoveFiles    # 再额外删除整个插件目录
```

**Q：把插件目录整个移动到别处还能用吗？**
需要在新位置重新运行一次 `.\install.ps1`（自启动 VBS 记录的是 `node.exe` 与 `server.mjs` 的绝对路径，重跑安装即可更新；`config.json` 里的令牌和端口会保留）。

**Q：需要 HTTPS（`https://域名/mcp`）怎么办？**
本插件只提供明文 HTTP；可在本机加一层反向代理（如 Caddy / Nginx）负责 TLS，再把 `/mcp` 转发到 `http://127.0.0.1:8765/mcp`，并在客户端信任对应证书。

**Q：如何增加自己的工具？**
在 `server.mjs` 的 `TOOL_DEFS` 数组加一条工具定义（含 `name`、`description`、`inputSchema`），在 `TOOL_HANDLERS` 对象加同名处理函数，然后 `.\service.ps1 restart`。

---

## 验证记录

已在 Windows 11 + `codex-cli 0.180.0-alpha.5.1` 上验证：

- `test-client.mjs` 自检 30 / 30 通过（握手、鉴权、工具调用、中文编码、错误处理）
- `codex mcp get codex_http_tools` 显示 `enabled: true`、`transport: streamable_http`
- Codex 端到端调用 `codex_http_tools/get_system_info` 成功返回主机名与系统版本
- 模拟登录运行启动文件夹 VBS 后服务自动拉起，进程无窗口（`MainWindowHandle = 0`）
- 通过局域网 IP 访问 `/health` 与 `/mcp`（`tools/list`、`tools/call`）正常

---

## License

[MIT](./LICENSE)