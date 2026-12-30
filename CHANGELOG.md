# 变更日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.1.0] - 2026-12-30

### 新增

- `server.mjs`：新增 8 个 Codex 集成工具（工具总数 9 → 17）
  - `codex_run_task`：同步调用 `codex exec --json` 执行任务，或带 `session_id` 续接已有会话；返回 session_id、最终消息、用量、命令数、错误
  - `codex_start_task`：创建后台 Codex 会话任务，持久化元数据与 JSONL 日志到 `data/codex-tasks/`，服务重启后仍可查询/取消
  - `codex_task_status`：查询后台任务状态、PID、session_id、最终消息、用量与日志尾部；支持进程退出/服务重启后的状态修正与超时自动终止
  - `codex_task_list`：列出后台任务与状态统计
  - `codex_task_cancel`：终止后台任务进程树并标记 cancelled
  - `codex_session_list`：列出本机 Codex 会话（读取 `~/.codex/session_index.jsonl` 与 sessions/archived_sessions rollout），支持关键词与 cwd 过滤
  - `codex_session_history`：读取指定会话近期 user/assistant 消息，过滤环境上下文等内部消息
  - `codex_cli_status`：发现 Codex CLI 可执行文件、查询版本与 daemon 状态、脱敏模型配置摘要、插件与任务概况
- `server.mjs`：Codex 可执行文件自动发现（`CODEX_EXE` / `CODEX_CLI_PATH` / `config.json` 的 `codexExe` / PATH / WindowsApps `OpenAI.Codex` / 常见路径）
- `cli.mjs`：零依赖命令行客户端，支持 `health`、`tools`、`call`、`codex run|start|status|tasks|cancel|sessions|history|resume|doctor`
- `config.json`：新增可选字段 `codexExe`
- `package.json`：新增 `bin.codex-mcp-http` 与 `scripts.cli`
- `doubao/SKILL.md`：新增豆包本地技能模板，支持通过 `cli.mjs` 在豆包中使用全部 17 个 MCP 工具与 Codex 任务/会话命令

### 变更

- `runProcess` 支持 stdin 输入与原始参数透传；Windows `.cmd` 包装器场景兼容 `windowsVerbatimArguments` 与 prompt 文件重定向
- `test-client.mjs` 更新为 17 个工具、46 项检查（新增 Codex 工具定义与只读/缺参校验）
- `README.md` 更新版本、目录结构、工具表（17 个）、CLI 用法、豆包本地技能接入、Codex 任务/会话说明与验证记录

### 验证

- 自检 46 / 46 通过
- 隔离模拟 Codex 环境验证同步任务、会话续接、后台任务、状态查询、取消、超时终止与 CLI
- 真实 Codex 验证后台任务创建、session_id 捕获、服务重启后状态持久化与取消

## [1.0.1] - 2026-12-29

代码审查后的修复与文档整理（详见 [CODE_REVIEW.md](./CODE_REVIEW.md)）。

### 修复

- `server.mjs`：超时结束子进程时可能因 `process.kill` 抢先终止父进程而遗留孙进程，改为仅由 `taskkill /T /F` 清理整棵进程树
- `server.mjs`：`http_fetch` 响应体改为分块读取并限制 10 MB 上限（超限标注截断），避免大响应耗尽内存
- `server.mjs`：请求体超过 10 MB 时返回 HTTP `413` JSON（`payload_too_large`）而非直接断开连接
- `server.mjs`：`server.requestTimeout` 改回有限值 `120000`（该属性只限制接收请求耗时，不影响长耗时工具）
- `server.mjs`：校验 `port`（1–65535，非法值告警并回退 8765）与 `maxOutputChars`；启动异常、`uncaughtException`、`unhandledRejection` 记录后以退出码 1 结束
- `server.mjs`：`config.json` 解析失败时先备份为 `config.json.broken-<时间>` 再重新生成
- `server.mjs`：`checkAlreadyRunning` 校验 `/health` 返回的 `name` 与本实例一致
- `server.mjs`：`run_powershell` 输出超过 4 MB 时在 stdout/stderr 标题标注"超出部分已丢弃"
- `server.mjs`：`http_fetch` 的 `max_chars` schema 补充 `minimum: 100` / `maximum: 500000`
- `install.ps1`：写入 Codex 配置时使用 `config.json` 中的 `path`（不再硬编码 `/mcp`），并规范化路径前导 `/`
- `install.ps1`：`config.json` 解析失败时备份为 `config.json.broken-<时间>`
- `install.ps1` / `uninstall.ps1` / `service.ps1`：统一为 UTF-8 with BOM，修复 Windows PowerShell 5.1 下中文内容导致的解析错误
- `uninstall.ps1`：删除未使用的 `Get-ConfiguredPort` 死代码
- `test-client.mjs`：`config.json` 改为可选（可直接用 `--url/--token` 在任意目录运行，缺少令牌时给出提示并 exit 64）；`read_file`/`list_directory` 改用服务端主目录临时探针并自动清理；自检项 30 → 31

### 文档

- 重写 `README.md`：新增项目介绍、已知限制，更新工具表、配置字段、验证记录与 PowerShell 5.1 兼容说明
- 新增 `SECURITY.md`：安全模型、工具风险清单、加固建议、漏洞报告渠道
- 新增 `CODE_REVIEW.md`：逐条审查发现、`file:line` 证据、实验与回归验证记录
- 新增 `CHANGELOG.md`（本文件）
- `package.json`：版本号更新为 `1.0.1`，描述同步

## [1.0.0] - 2026-12-29

首次公开发布。

### 新增

- `server.mjs`：零依赖 MCP Streamable HTTP 服务器（`/mcp` POST，JSON-RPC 2.0，兼容协议版本 `2025-06-18` / `2025-03-26` / `2024-11-05`），Bearer Token 鉴权，`/health` 健康检查，日志文件（5 MB 轮转）
- 9 个内置 Windows 工具：`get_system_info`、`run_powershell`、`read_file`、`write_file`、`list_directory`、`take_screenshot`、`clipboard`、`http_fetch`、`open_url`
- `install.ps1`：Node 运行时准备、`config.json` 生成、Codex `~/.codex/config.toml` 注册（自动备份）、启动文件夹 VBS 静默自启动、隐藏窗口启动服务与健康检查、管理员下自动添加防火墙规则
- `uninstall.ps1`：停止服务、删除自启动 VBS、清理防火墙规则、移除 Codex 配置段（自动备份）、可选 `-RemoveFiles` 删除插件目录
- `service.ps1`：`status` / `start` / `stop` / `restart` 服务管理（隐藏窗口）
- `test-client.mjs`：MCP 自检客户端（30 项检查）
- `query-tools.mjs`：局域网任意设备查询工具清单 / 调用工具（零依赖，Node.js 18+）
- 配置示例 `config.example.json`、`.gitignore`、MIT `LICENSE`、`README.md`
