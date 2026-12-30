# 变更日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.1.0] - 2026-12-30

### 新增

- `server.mjs`：新增 8 个 Codex 集成工具（总数 9 → 17）：`codex_run_task`、`codex_start_task`、`codex_task_status`、`codex_task_list`、`codex_task_cancel`、`codex_session_list`、`codex_session_history`、`codex_cli_status`
- `cli.mjs`：零依赖命令行客户端（`health` / `tools` / `call` / `codex run|start|status|tasks|cancel|sessions|history|resume|doctor`）
- Codex 可执行文件自动发现（`CODEX_EXE`、`CODEX_CLI_PATH`、`config.json` 的 `codexExe`、PATH、WindowsApps `OpenAI.Codex`）
- 后台任务元数据与 JSONL 日志持久化（`data/codex-tasks/`），支持服务重启后查询/取消
- `package.json` 新增 `bin.codex-mcp-http` 与 `scripts.cli`

### 变更

- `test-client.mjs` 更新为 17 个工具、46 项检查
- 更新 `.codex-plugin/plugin.json`、`skills/codex-mcp-http/SKILL.md`、`README.md`、`SECURITY.md` 到 v1.1.0
- `runProcess` 支持 stdin 输入与原始参数透传；兼容 Windows `.cmd` 包装器后台启动

## [1.0.1] - 2026-12-29

- 修复进程树清理竞态、`http_fetch` 大响应内存上限、413 响应、端口校验、配置损坏备份、单实例身份校验等问题
- 管理脚本统一 UTF-8 BOM，兼容 Windows PowerShell 5.1
- 自检 31 项；新增 SECURITY.md、CODE_REVIEW.md、CHANGELOG.md

## [1.0.0] - 2026-12-29

- 首次发布：零依赖 MCP Streamable HTTP 服务器、9 个 Windows 工具、安装/卸载/服务脚本、静默自启动、自检客户端、`query-tools.mjs`
