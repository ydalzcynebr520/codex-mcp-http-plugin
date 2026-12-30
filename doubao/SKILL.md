---
name: codex-mcp-http
version: 1.2.0
description: 在豆包中通过本地 Codex MCP HTTP 插件的零依赖 CLI 操作本机 Windows 电脑，以及创建、续接、查询和取消 Codex 任务/会话。当用户要求运行 PowerShell、读写本机文件、查看系统信息、截图、剪贴板、HTTP 请求、打开链接，或让 Codex 执行任务、创建会话、查看会话历史时使用。
---

# Codex MCP HTTP（可选客户端技能模板：豆包本地技能）

本技能让豆包通过 `codex-mcp-http-plugin` 的零依赖 CLI 调用本机 MCP 服务（`codex_http_tools`，17 个工具：9 个 Windows 本机工具 + 8 个 Codex 任务/会话工具）。

## 安装前准备

1. 先按仓库 README 安装并启动插件服务。
2. 修改下方 `$dir` 为本机插件安装目录（`server.mjs`、`cli.mjs`、`config.json` 所在目录）。
3. 把本文件复制到豆包用户技能目录：
   - Windows：`%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace\.user_skills\codex-mcp-http\SKILL.md`

## 固定路径

```powershell
# 改成你的实际安装目录
$dir = 'C:\codex-mcp-http-plugin'
$node = "$dir\runtime\node.exe"
$cli  = "$dir\cli.mjs"
```

CLI 会自动读取同目录 `config.json` 中的地址与访问令牌，**不要**把令牌打印到回复里，也不要把它写入对外分享的内容。

## 使用流程

先检查服务是否在线（返回 `"status": "ok"`、`tools: 17` 即正常）：

```powershell
& $node $cli health --json
```

如服务未运行，执行启动脚本并再次检查：

```powershell
& powershell -NoProfile -ExecutionPolicy Bypass -File "$dir\service.ps1" start
& $node $cli health --json
```

## 命令

```powershell
# 服务与工具
& $node $cli health --json
& $node $cli tools --json

# 调用任意 MCP 工具（--args 传 JSON 对象）
& $node $cli call get_system_info --json
& $node $cli call run_powershell --args '{"command":"Get-Date"}' --json

# Codex 同步任务
& $node $cli codex run "任务说明" --cwd "D:\project\demo" --json

# Codex 后台任务（推荐用于耗时任务）
& $node $cli codex start "后台审查代码并给出报告" --cwd "D:\project\demo" --json
& $node $cli codex status <task_id> --json
& $node $cli codex tasks --json
& $node $cli codex cancel <task_id> --json

# Codex 会话
& $node $cli codex sessions --limit 20 --json
& $node $cli codex sessions --query 关键词 --json
& $node $cli codex history <session_id> --limit 20 --json
& $node $cli codex resume <session_id> "继续刚才的任务" --json

# 诊断
& $node $cli codex doctor --json
```

`codex run` / `codex start` 支持参数：`--cwd 目录`、`--model 模型`、`--sandbox 模式`、`--effort 强度`、`--timeout 秒`、`--full-auto`；`codex start` 可加 `--wait` 等待完成；`codex resume` 可加 `--background`。

## 工具清单（17）

### Windows 本机工具（9）

- `get_system_info` — 主机名、系统版本、CPU、内存、磁盘摘要
- `run_powershell` — 执行 PowerShell 命令并返回 stdout / stderr
- `read_file` / `write_file` — 读取或写入文本文件
- `list_directory` — 列出目录内容
- `take_screenshot` — 截取当前桌面并保存为 PNG
- `clipboard` — 读取或写入剪贴板
- `http_fetch` — 请求 HTTP/HTTPS URL 并返回响应内容
- `open_url` — 用默认浏览器打开 URL

### Codex 任务与会话工具（8）

- `codex_run_task` — 同步执行 Codex 任务（`codex exec --json`），支持 `session_id` 续接
- `codex_start_task` — 后台启动 Codex 任务，返回 `task_id` / `session_id`
- `codex_task_status` — 查询后台任务状态、PID、会话 ID、最终回复与日志尾部
- `codex_task_list` — 列出后台任务
- `codex_task_cancel` — 取消后台任务并结束进程树
- `codex_session_list` — 列出本机 Codex 会话，支持 `query` / `cwd` 过滤
- `codex_session_history` — 读取指定会话最近消息
- `codex_cli_status` — 发现本机 Codex CLI，返回版本、模型配置摘要、守护状态与任务统计

## 规则与注意事项

1. 调用前先 `health --json`；失败时用 `service.ps1 start` 恢复，仍失败则用 `service.ps1 status` 查看原因，不要擅自修改 `config.json`。
2. 只读查询可直接执行；写入、删除、安装软件、修改系统设置等操作必须先向用户确认（除非用户已明确授权）。
3. `codex run` 是同步任务，可能耗时较长；耗时或不确定的任务优先用 `codex start` 后台执行，再轮询 `codex status`。
4. `--cwd` 传绝对路径，且目录必须存在。
5. 不要用 `--full-auto` 绕过审批，除非用户明确授权。
6. 返回内容过长时只总结关键信息，不要原样粘贴整段日志或大文件。
7. 局域网其他设备访问地址为 `https://<本机IP>:8766/mcp`（默认关闭；需在服务端运行 `install.ps1 -EnableLan` 显式启用 HTTPS 局域网监听），需带 `Authorization: Bearer <令牌>`；令牌在 `$dir\config.json` 中，禁止外泄。
