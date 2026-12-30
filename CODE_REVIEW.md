# 代码审查报告（codex-mcp-http-plugin）

- **审查对象**：公开仓库 `codex-mcp-http-plugin`（起始提交 `5f95b5d`，审查并修复后版本 `v1.2.0`）
- **审查范围**：仓库内全部受版本控制文件（`server.mjs`、`install.ps1`、`uninstall.ps1`、`service.ps1`、`test-client.mjs`、`cli.mjs`、`query-tools.mjs`、`package.json`、`config.example.json`、`.gitignore`、`LICENSE`、`README.md`、`SECURITY.md`、`CHANGELOG.md`、`doubao/SKILL.md`、`skills/`、`.codex-plugin/` 等）
- **审查日期**：2026-12-29（初版）；2026-12-30（v1.1.0 / v1.2.0 增量）
- **审查环境**：Windows 11、Node.js v22.23.2、PowerShell 7.6.4、Windows PowerShell 5.1
- **审查方法**：完整阅读每个文件（非片段 grep）；对每条结论锚定证据；对疑似缺陷先在临时副本中做复现实验，再修复并做全链路回归（符合 `rigorous-code-work` 准则）

## v1.2.0 安全整改审查（2026-12-30）

背景：社区 PR 维护者安全审查提出阻塞项——安装器默认监听所有网卡并以管理员权限对 `Any` 配置文件开放防火墙，单一凭据即可执行 PowerShell、读写文件、截图、剪贴板。v1.2.0 按以下要求整改并复核：

| # | 级别 | 问题 | 整改措施 | 验证 |
|---|---|---|---|---|
| 1 | 高 | `install.ps1` / `server.mjs` 默认监听 `0.0.0.0:8765`，局域网 HTTP 明文暴露 | HTTP 只监听 `127.0.0.1:8765`；`loadConfig` 与安装脚本强制把旧 `host: 0.0.0.0` 等非回环值校正为 `127.0.0.1` 并写回告警 | 临时配置 `host: 0.0.0.0` 启动后配置被改写为 `127.0.0.1`，`Get-NetTCPConnection` 仅见 `127.0.0.1:18765` |
| 2 | 高 | 默认以管理员权限对防火墙 `Profile Any` 放行 8765，范围过宽 | 局域网访问改为显式 `-EnableLan` 才启用独立 HTTPS 端口（默认 8766）；防火墙仅针对 HTTPS 端口，参数 `-Profile Private -RemoteAddress LocalSubnet`，不再使用 `Profile Any`；未启用时清理旧规则；非管理员输出需管理员执行的命令 | 临时安装 `-EnableLan -Port 18765 -LanPort 18766` 生成自签证书与配置；当前环境非管理员，输出受限管理员命令且未创建宽泛规则；管理员路径代码审查无 `Profile Any` |
| 3 | 高 | 局域网 HTTP 明文，凭据可被窃听 | `-EnableLan` 使用当前用户证书存储生成 RSA 2048/SHA256 自签证书（SAN 含 `localhost`、计算机名、`127.0.0.1`、当前局域网 IPv4），导出 `certs/lan-server.pfx/.cer/.pem`；服务端 `node:https` 仅对 LAN 端口启用 TLS；PFX 密码随机生成并保存在本地 `config.json` | 临时服务监听 `0.0.0.0:18766` HTTPS，`https://127.0.0.1:18766/health` 与 `https://192.168.1.5:18766/health` 返回正常，HTTPS `tools/list` 返回 17 个工具 |
| 4 | 中 | `?token=` 查询参数鉴权会把令牌带入 URL、历史与代理日志 | `isAuthorized` 只读取 `Authorization: Bearer <token>` 请求头；401 文案明确不接受 URL 查询参数；测试第 14 项改为断言 `?token=` 返回 401 | 临时服务与部署服务均实测 `?token=` 返回 401；自检 46/46 通过 |
| 5 | 中 | 证书私钥可能误提交 | `.gitignore` / `.codexignore` 增加 `certs/`、`*.pfx`、`*.pem`、`*.key`；README/SECURITY 标明 `certs/` 不得公开；临时证书仅生成在临时目录并已清理 | `git` 忽略规则与公开副本文件清单核对，无证书/私钥/真实 `config.json` 进入公开副本 |
| 6 | 低 | 文档与元数据把项目描述成主要服务 Codex/豆包 | README、插件元数据、技能描述统一改为“面向 Codex 及任意支持 Streamable HTTP 的 MCP 客户端”；豆包本地技能模板降级为可选适配，并在 README 第 6 节明确“非项目前提” | 全文检索确认无“仅支持豆包/只服务豆包”表述；`package.json` / `.codex-plugin/plugin.json` / 两个 `SKILL.md` 版本均为 `1.2.0` |

### v1.2.0 改动文件

- `server.mjs`：`import https`、版本 `1.2.0`、`isLoopbackHost` / `normalizePort` / `buildDefaultLanConfig`、默认 `host: 127.0.0.1` 与 `lan` 块、`loadConfig` 迁移与校验、仅请求头鉴权、`health` 与 `codex_cli_status` 的 LAN 状态、HTTP/HTTPS 双监听与启动失败退出
- `install.ps1`：`-EnableLan` / `-LanPort`、自签证书生成与导出、受限防火墙规则与旧规则清理、配置迁移与输出提示
- `service.ps1`：状态显示回环/HTTPS 监听与仅请求头认证
- `cli.mjs`：clientInfo 版本 `1.2.0`
- `test-client.mjs`：版本断言 `1.2.0`、`?token=` 401 断言
- `config.example.json`：默认回环 + `lan` 块
- `.gitignore` / `.codexignore`：证书私钥忽略规则
- `package.json`、`package-lock.json`、`.codex-plugin/plugin.json`、`skills/codex-mcp-http/SKILL.md`、`doubao/SKILL.md`、`README.md`、`CHANGELOG.md`、`SECURITY.md`、`CODE_REVIEW.md`：版本、定位与安全说明同步

### v1.2.0 验证记录

- `node --check server.mjs` / `cli.mjs` / `test-client.mjs` 均 exit 0；PowerShell 7.6 与 Windows PowerShell 5.1 解析 `install.ps1` / `service.ps1` / `uninstall.ps1` 均 0 错误
- 临时隔离端口 `18765`（HTTP）/ `18766`（HTTPS）安装与启动验证：
  - `Get-NetTCPConnection` 仅见 `127.0.0.1:18765` 与 `0.0.0.0:18766`（HTTPS 为显式 `-EnableLan` 启用）
  - `/health` 返回 `version: "1.2.0"`、`tools: 17`、`lan.enabled: true`
  - HTTPS `/health`（`127.0.0.1` 与局域网 IP `192.168.1.5`）正常；HTTPS `tools/list` 返回 17 个工具
  - `test-client.mjs` **46 / 46** 通过；`?token=` 返回 401
  - 改为 `host: 0.0.0.0`、`lan.enabled: false` 后重启：仅监听 `127.0.0.1:18765`，`config.json` 被写回 `host: 127.0.0.1`，`/health` 显示 `lan.enabled: false`
- 本机升级部署（`install.ps1 -EnableLan -NoCodexConfig`）后服务 PID 更新、`/health` 为 `1.2.0`；再次运行自检 46/46 通过；原 `config.json` 的 token 保留、`host` 从 `0.0.0.0` 迁移为 `127.0.0.1`
- 当前执行环境非管理员，未能实际写入防火墙规则；安装脚本输出需管理员执行的命令，规则参数为 `-Profile Private -RemoteAddress LocalSubnet`，仅针对 HTTPS 端口

### 残留风险与说明

- 令牌持有者仍等同当前 Windows 用户权限（设计边界，未提供工具级白名单）；请仅在可信设备保存令牌
- 自签名证书需客户端手动信任，且默认 SAN 不含自定义域名；自定义域名 HTTPS 建议使用反向代理 + 内部 CA / mkcert
- 局域网 HTTPS 端口在 `-EnableLan` 时绑定 `0.0.0.0`，其实际可达范围依赖 Windows 防火墙规则；管理员需确认规则已生效且仅限 `Private` + `LocalSubnet`（当前非管理员测试环境未验证实际入站连通性）
- 无请求限流 / OAuth；不面向公网多租户场景

## v1.1.0 增量审查（2026-12-30）

在 v1.0.1 基础上新增 Codex 集成（8 个工具）与 `cli.mjs`，并对增量代码做了审查与实测：

| 项目 | 结论 / 处理 |
|---|---|
| `codex exec resume` 不支持 `-s/--sandbox` | 续接任务不传该参数，沿用原会话设置，并在工具说明与 README 中注明 |
| 新版 Codex CLI `--json` 事件为 `thread.started` / `turn.completed` / `item.completed` 等 | 事件解析兼容新旧字段；最终回复优先读 `-o` 输出文件，缺失时回退到 `agent_message` 项；usage 与命令数按事件统计 |
| Windows `.cmd` 包装器后台启动出现参数拆分与 stdin EOF 问题 | `.cmd/.bat` 使用 `windowsVerbatimArguments: true` + 临时 prompt 文件重定向，非 detached；真实 `.exe` 使用 detached + stdin 管道，可跨服务重启存活 |
| 后台任务超时与取消 | 超时检查在 `codex_task_status` 刷新阶段执行并 `taskkill /T /F`；取消后写入 `cancelled`；进程消失且未完成标记 `failed` |
| `codex exec resume` 缺少 `--json` 或参数顺序问题 | 经隔离环境实测同步/后台续接均通过（`exec resume --json ... <session_id>`） |
| 会话标题缺失 | `session_index.jsonl` 缺失标题时回退到 rollout `session_meta` / `user_message` 首行摘要 |
| 路径与令牌安全 | `codexExe` 只从配置/环境变量/已知安装位置获取，不拼接用户输入执行；`codex_cli_status` 返回脱敏模型配置摘要（不返回 token / API Key）；`data/codex-tasks/` 已加入 `.gitignore` |

**验证结果**：

- `node --check server.mjs`、`node --check cli.mjs`、`node --check test-client.mjs` 均 exit 0
- `test-client.mjs` **46 / 46** 通过
- 隔离模拟 Codex CLI 环境：同步任务、会话续接、后台任务启动/完成/查询、取消、超时终止、`--wait` 全部通过
- 真实 Codex CLI：`codex_cli_status`、`codex_session_list`（本机 200+ 会话）、`codex_session_history` 正常；`codex_start_task` 创建后台任务并捕获真实 `session_id`，重启 MCP 服务后 `codex_task_status` 仍识别存活 PID，`codex_task_cancel` 成功终止并标记 `cancelled`
- 真实模型调用受当前模型提供方网络错误影响返回 `timed_out`（错误原样透传），不属于插件编排逻辑缺陷

## 结论

代码整体结构清晰，MCP Streamable HTTP 协议处理（握手、通知返回 202、批量请求、未知方法 -32601、未知工具 -32602、工具错误 `isError`、Bearer 鉴权、恒定时间令牌比较）经自检与实验验证正确；共发现并修复 **13 项问题**：高危 1 项、中危 5 项、低危 7 项。修复后 `test-client.mjs` **31/31** 通过（插件目录内与 `--url/--token` 远程两种模式），其余边界行为均通过实验验证。另有若干设计取舍经核对记录在"已核对、未修改"一节。

## 问题清单

| # | 级别 | 位置（修复前 → 修复后） | 问题 | 状态 |
|---|---|---|---|---|
| 1 | 高 | `install.ps1:1`、`uninstall.ps1:1`、`service.ps1:1`（文件编码） | 三个 `.ps1` 为 UTF-8 无 BOM，Windows PowerShell 5.1 按 ANSI 解码中文，解析报错 5 / 7 / 9 处，`powershell.exe -File` 无法运行 | 已修复（加 UTF-8 BOM，5.1 解析 0 错误） |
| 2 | 中 | `server.mjs:163-176` → `178-198` | 超时清理时 `spawn taskkill /T /F` 后立刻 `process.kill(pid)`，父进程先死导致 taskkill 无法枚举进程树，孙进程残留 | 已修复（仅 taskkill，失败才回退 `process.kill`） |
| 3 | 中 | `server.mjs:577` → `588-624, 657-671` | `http_fetch` 用 `resp.arrayBuffer()` 一次性读入整个响应体，无大小上限，大响应可耗尽内存 | 已修复（分块读取，上限 10 MB，超限 cancel 并提示） |
| 4 | 中 | `server.mjs:813-831, 989-995` → `903-931, 1089-1102` | 请求体超过 10 MB 时 `reject` 后立即 `req.destroy()`，客户端收到 `ECONNRESET` 而非 HTTP 413 | 已修复（返回 413 JSON + `Connection: close`） |
| 5 | 中 | `server.mjs:1040-1041` → `1147-1149` | `server.requestTimeout = 0` 的注释基于误解；该属性只限制接收请求耗时，不影响工具执行时长，置 0 反而关闭慢请求防护 | 已修复（改为 120000 并更正注释） |
| 6 | 中 | `server.mjs:104-107, 1128-1135` → `112-122, 1198-1251` | `port` 无非正数/越界校验；`listen` 抛错或任意未处理异常仅记日志不退出——`port=70000` 实测以退出码 0 静默结束、无服务 | 已修复（端口校验回退 8765；启动异常/未处理拒绝记录后 `exit(1)`） |
| 7 | 低 | `server.mjs:89-95` → `90-100`；`install.ps1:97-99` → `96-105` | `config.json` 解析失败时直接覆盖为默认配置（生成新令牌，Codex 配置里的旧令牌随之失效），无备份 | 已修复（先备份 `config.json.broken-<时间>`） |
| 8 | 低 | `server.mjs:1064-1068` → `1172-1179` | `checkAlreadyRunning` 仅凭 `/health` 返回 200 即判定"已在运行"，未校验响应体身份 | 已修复（校验 `status === 'ok' && name === SERVER_NAME`） |
| 9 | 低 | `server.mjs:207-218, 381-382` → `238-250, 418-423` | 子进程输出超过 4 MB 后静默丢弃，调用方无法感知被截断 | 已修复（标记截断并在 stdout/stderr 标题标注） |
| 10 | 低 | `install.ps1:190-196` → `187-201, 322` | 写入 Codex 配置时硬编码 `/mcp`，忽略 `config.json` 中的自定义 `path` | 已修复（传入 `-EndpointPath $cfg['path']`，并规范化前导 `/`） |
| 11 | 低 | `test-client.mjs:17, 169, 177` → `18-37, 177-206` | 顶层无条件读取 `config.json`，无配置文件即 `ENOENT` 崩溃（即使传了 `--url/--token`）；`read_file`/`list_directory` 检查依赖本机 `__dirname`，远程模式失败（实测 28/30） | 已修复（配置可选、缺令牌 exit 64；改为在服务端主目录创建临时探针并清理） |
| 12 | 低 | `server.mjs:745` → `829-835` | `http_fetch` 的 `max_chars` 实现有 100–500000 的 clamp，但 `inputSchema` 未声明范围 | 已修复（补充 `minimum` / `maximum` 与描述） |
| 13 | 低 | `uninstall.ps1:52-60` | `Get-ConfiguredPort` 函数定义后从未被调用（死代码） | 已删除 |

---

## 逐条详情

### 1. [高] PowerShell 脚本缺少 UTF-8 BOM，Windows PowerShell 5.1 无法解析

- **证据（修复前）**：三个 `.ps1` 文件首字节为 `23 52 65`（`#Re`，无 BOM），文件内含大量中文注释/字符串，且首行声明 `#Requires -Version 5.1`。
- **实测**：用 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` 的 `[System.Management.Automation.Language.Parser]::ParseFile()` 解析：`install.ps1` 5 处错误、`uninstall.ps1` 7 处错误、`service.ps1` 9 处错误（如 `install.ps1:88` 附近中文串吞掉引号导致 `Unexpected token`）。PowerShell 7 解析 0 错误，所以此前用 `pwsh` 测试未暴露。
- **影响**：Windows 默认自带的 `powershell.exe` 5.1 无法运行安装/卸载/服务管理脚本（例如右键"使用 PowerShell 运行"），与 `#Requires -Version 5.1` 的兼容声明矛盾。
- **修复**：三个 `.ps1` 统一改为 **UTF-8 with BOM**（`EF BB BF`），内容不变；`install.ps1` 另做 #7、#10 的逻辑修改。
- **验证**：修复后 `Parser::ParseFile` 在 pwsh 7 与 PowerShell 5.1 下均为 0 错误；在临时沙箱中用 PowerShell 5.1 实际运行 `install.ps1 -NoAutoStart -NoStart` 成功（见"验证"）。

### 2. [中] 超时清理子进程时存在竞态，孙进程残留

- **证据（修复前 `server.mjs:163-176`）**：

  ```js
  const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  killer.on('error', () => {});
  ...
  try { process.kill(pid); } catch {}
  ```

- **实测（复现脚本）**：父进程为 PowerShell，其再启动 `ping` 孙进程。旧逻辑下 `parent alive: false, grandchild alive: true`；新逻辑（只等 `taskkill /T /F`，仅在其 `error` 或 `spawn` 异常时回退 `process.kill`）下 `parent alive: false, grandchild alive: false`。
- **影响**：`run_powershell` 等调用超时后，PowerShell 启动的子进程（构建工具、下载器等）继续驻留后台。
- **修复（`server.mjs:178-198`）**：移除立即执行的 `process.kill(pid)`，改为在 `taskkill` 的 `error` 事件/同步异常中回退。
- **验证**：同上复现实验；`run_powershell` 超时路径仍由 `child.on('close')` 正常结束。

### 3. [中] `http_fetch` 响应体无上限，一次性读入内存

- **证据（修复前 `server.mjs:577`）**：`const buf = Buffer.from(await resp.arrayBuffer());`（`max_chars` 只在读取完成后截断显示，`server.mjs:560`/`584-586`）。
- **影响**：访问大文件/流式接口时整包进内存，可导致服务 OOM，进而让 Codex 侧的 MCP 连接中断。
- **修复（`server.mjs:588-624, 657-671`）**：新增 `readResponseLimited(resp, maxBytes)` 按 chunk 读取，达到 `MAX_FETCH_RESPONSE_BYTES`（10 MB，`server.mjs:36`）后 `reader.cancel()` 并附提示"响应体超过 10 MB 上限，仅读取前 10 MB"。
- **验证**：对 12 MB 的本地 HTTP 响应调用 `http_fetch` → 返回 `HTTP 200`、正文 1000 字符截断、含"响应体超过 10 MB 上限"与"正文已截断，共 10485760 字节"；小响应（JSON）正常。

### 4. [中] 请求体超限返回连接重置而非 413

- **证据（修复前 `server.mjs:813-831, 989-995`）**：`reject(err); req.destroy();` 后由 `handleHttp` 的 `catch` 尝试 `sendJson(res, 413, ...)`。
- **实测（修复前）**：发送 11 MB 请求体 → 客户端 `TypeError fetch failed (cause=ECONNRESET)`，收不到 413。
- **修复（`server.mjs:903-931, 1089-1102`）**：`readBody` 超限时只 `reject`（不再 `destroy`，通过 `settled` 丢弃后续 chunk，保持流被消费）；`handleHttp` 捕获后发送 `413 {"error":"payload_too_large","message":"请求体过大（上限 10485760 字节）"}` 并附加 `Connection: close`。
- **验证（修复后）**：同一 11 MB 请求 → `HTTP 413 {"error":"payload_too_large","message":"请求体过大（上限 10485760 字节）"}`。

### 5. [中] `server.requestTimeout = 0` 基于错误理解关闭了慢请求防护

- **证据（修复前 `server.mjs:1040-1041`）**：

  ```js
  // 工具调用可能持续很久（如 timeout_sec=600 的 PowerShell），关闭 Node 默认请求超时
  server.requestTimeout = 0;
  ```

- **实测**：`requestTimeout = 1000` 的测试服务器，处理器延迟 2500 ms 后响应 → 仍返回 `HTTP 200`。说明该属性只限制"从客户端接收完整请求"的耗时，不限制响应/工具执行时长；置 0 让慢速/慢读请求可无限占用连接。
- **修复（`server.mjs:1147-1151`）**：`server.requestTimeout = 120000`，注释更正；`headersTimeout` 60000 与 `keepAliveTimeout` 65000 保留。
- **验证**：自检中 `run_powershell`、`get_system_info` 等请求均正常；上述 2500 ms 响应实验证明有限值不影响长耗时工具。

### 6. [中] 启动异常/未处理拒绝仅记日志不退出；非法端口静默失败

- **证据（修复前 `server.mjs:104, 1128-1135`）**：`cfg.port = Number(cfg.port) || 8765;`（`-1`、`70000` 可通过）；`uncaughtException` / `unhandledRejection` 处理器只 `log` 不退出；`main()` 无 try/catch。
- **实测（修复前）**：配置 `port: 70000` 启动 → stderr 记录 `unhandledRejection: RangeError [ERR_SOCKET_BAD_PORT]`，进程 **exitCode=0**，服务未启动。
- **修复**：
  - `loadConfig`（`server.mjs:112-122`）：`port` 非 1–65535 整数时记录 `WARN` 并回退 8765；`maxOutputChars` 取正整数否则 200000。
  - `main()`（`server.mjs:1198-1229`）整体 try/catch，异常记录"启动失败"后 `process.exit(1)`。
  - `uncaughtException` / `unhandledRejection`（`server.mjs:1244-1251`）记录后 `process.exit(1)`。
- **验证（修复后）**：`port: 70000` → 日志出现 `WARN config.json 中的 port 无效 (70000)，改用 8765` 并继续按 8765 启动；正常配置启动、退出码处理不变。

### 7. [低] `config.json` 解析失败时静默覆盖原配置

- **证据（修复前 `server.mjs:89-95, 109-115`）**：`JSON.parse` 失败 → `needWrite = true` → 用默认配置覆盖写回 `config.json`，用户原令牌丢失。
- **修复**：
  - `server.mjs:90-100`：解析失败先 `copyFileSync` 到 `config.json.broken-<时间>`，日志打印备份路径。
  - `install.ps1:96-105`：`ConvertFrom-Json` 失败时同样备份为 `config.json.broken-<时间>` 后再重新生成。
- **验证**：损坏的 `config.json` 启动服务 → 生成 `config.json.broken-20261229-020402`，新 `config.json` 合法（port 8765、token 48 位）；`install.ps1` 沙箱下同样生成 `config.json.broken-*`。

### 8. [低] `checkAlreadyRunning` 未校验健康检查身份

- **证据（修复前 `server.mjs:1064-1068`）**：`const resp = await fetch(.../health); return resp.ok;`。
- **修复（`server.mjs:1172-1179`）**：读取 JSON 并校验 `health.status === 'ok' && health.name === SERVER_NAME`。
- **验证**：配置 `name: "other-name"`、PID 文件指向存活进程、端口指向真实服务（其 `/health` 的 `name` 为 `codex-http-tools`）→ 修复后不再误判"服务已在运行"（日志显示按新实例启动），符合预期。

### 9. [低] 子进程输出超过 4 MB 被静默丢弃

- **证据（修复前 `server.mjs:193-218, 381-382`）**：`outLen >= MAX_CAPTURE` 后直接不再收集，无任何标记。
- **修复（`server.mjs:222-275, 418-423`）**：记录 `stdoutTruncated` / `stderrTruncated` 并随结果返回；`run_powershell` 在对应标题标注"（超过 4 MB，超出部分已丢弃）"（放在标题行，避免被外层 `maxOutputChars` 截断掉）。
- **验证**：`run_powershell` 输出 4.5 MB → 返回文本头部为 `--- stdout（超过 4 MB，超出部分已丢弃） ---`，`isError=false`。

### 10. [低] `install.ps1` 硬编码 `/mcp`，忽略自定义 `path`

- **证据（修复前 `install.ps1:192`）**：`"url = `"http://127.0.0.1:$Port/mcp`""`。
- **修复**：`Update-CodexConfig` 增加 `-EndpointPath`（`install.ps1:187`），URL 使用 `$Port$EndpointPath`（`install.ps1:200`），调用处传入 `$cfg['path']`（`install.ps1:322`）；`Read-Config` 规范化路径为 `/xxx` 形式（`install.ps1:105-113`）。
- **验证**：临时沙箱中 `config.json` 的 `path` 为 `custom-mcp`、端口 18767 → `config.toml` 写入 `url = "http://127.0.0.1:18767/custom-mcp"`，`config.json` 中路径规范化为 `/custom-mcp`，令牌保持 `sandboxtoken0123456789`。

### 11. [低] `test-client.mjs` 强依赖同目录 `config.json`，且远程模式 2 项必失败

- **证据（修复前 `test-client.mjs:17, 169, 177`）**：首屏 `fs.readFileSync(path.join(__dirname, 'config.json'))`；`read_file` 读取 `__dirname\server.mjs`、`list_directory` 列 `__dirname`。
- **实测（修复前）**：仅拷贝 `test-client.mjs` 到空目录并传 `--url/--token` → 直接 `ENOENT` 崩溃；即便不崩溃，`__dirname` 不是服务端路径，远程主机上不成立（修复中实测该问题表现为 28/30）。
- **修复（`test-client.mjs:18-37, 177-206`）**：
  - `config.json` 改为存在才读；无令牌时给出用法并 `exit(64)`。
  - `read_file` / `list_directory` 改为基于 `get_system_info` 返回的 `homeDir` 在**服务端**创建 `.codex-mcp-selftest-<时间>/probe.txt`（`write_file`）→ 读取 → 列目录 → `run_powershell` 清理。
- **验证**：插件目录内 31/31 通过；空目录 `--url/--token` 模式 31/31 通过；无参数时输出中文用法并以 64 退出；运行后 `%USERPROFILE%` 下无 `.codex-mcp-selftest-*` 残留。

### 12. [低] `http_fetch` 的 `max_chars` schema 未声明取值范围

- **证据（修复前 `server.mjs:745` 与 `560`）**：schema 仅写"最多返回的正文长度，默认 50000"，实现为 `clamp(..., 100, 500000)`。
- **修复（`server.mjs:829-835`）**：补充 `minimum: 100`、`maximum: 500000` 及"响应体最多读取 10 MB"说明。
- **验证**：`tools/list` 输出中该工具 schema 包含范围字段；README 工具表同步。

### 13. [低] `uninstall.ps1` 存在未使用的死代码

- **证据（修复前 `uninstall.ps1:52-60`）**：`Get-ConfiguredPort` 定义后全文无调用点（`Grep` 确认仅 1 处）。
- **修复**：删除该函数（`uninstall.ps1` 现 5 个步骤无变化）。
- **验证**：pwsh 7 与 PowerShell 5.1 解析 0 错误。

---

## 已核对、未修改的设计取舍与限制

| 项 | 位置 | 结论 |
|---|---|---|
| `/health` 与 `/` 免鉴权，返回 pid/版本/uptime/工具数 | `server.mjs:1017-1028, 1048-1051` | 便于排障与自动启动探活，不含敏感数据；已在 SECURITY.md 标明。若需更严格可在 `config.json` 增加开关（未改） |
| CORS `Access-Control-Allow-Origin: *` | `server.mjs:870-875` | 仅影响浏览器跨域读取，仍需有效 token；为兼容浏览器类 MCP 客户端保留，SECURITY.md 提示风险 |
| 支持 `?token=<令牌>` 查询参数 | `server.mjs:894-901` | 便于 curl/浏览器快速调用；会出现在 URL 中，文档建议优先使用 `Authorization` 头 |
| 默认 `host: 0.0.0.0` + 高危工具 | `server.mjs:48-58` | 产品定位（局域网访问）所需；依赖 token + 防火墙；SECURITY.md 给出收紧到 `127.0.0.1` / 子网的方案 |
| `truncate()` 使用模块后部初始化的 `cfg` | `server.mjs:150-155`（`cfg` 声明于 `1132`） | 所有调用均发生在 `const cfg = loadConfig()` 之后，无 TDZ 问题；后续不要在模块顶层初始化阶段调用 |
| 日志轮转 `renameSync(log, log.1)` | `server.mjs:60-67` | 曾怀疑 Windows 上目标存在会失败；实测 Node v22.23.2 下覆盖成功（`rename ok`），非缺陷 |
| 无状态模式：GET `/mcp` 返回 405、DELETE 204 | `server.mjs:1068-1082` | 符合无状态 Streamable HTTP 用法；`capabilities` 仅声明 `tools`，`resources/list`、`prompts/list` 兜底返回空列表（`server.mjs:1000-1007`） |
| `run_powershell` 的 `shell` 非枚举值回退 powershell | `server.mjs:381-412` | schema 已用 `enum` 约束；运行时宽松处理，无安全问题 |
| `normalizePath('/')` 返回 `/mcp` | `server.mjs:42-46` | 不支持根路径作为端点；已在 README 已知限制中说明 |
| `take_screenshot` 需交互式桌面会话 | `server.mjs:508-553` | Windows 会话 0 / 锁屏下可能失败或黑屏，属系统限制，已写入 README 已知限制 |
| `getDrives` 使用 `fs.statfsSync` | `server.mjs:330-347` | Node.js 18.15+ 才提供；更早的 18.x 会走 catch 返回空列表（已写入已知限制） |
| `read_file` 以"前 8 KB 含 NUL"判定二进制 | `server.mjs:429-455` | 合理启发式；正常文本不受影响 |
| 批量 JSON-RPC 串行执行 | `server.mjs:1112-1118` | 简化实现且避免并发副作用，非缺陷 |
| 无请求限流 | 全局 | 定位为可信局域网工具；已在 SECURITY.md 提示不要暴露公网 |

---

## 改动清单

| 文件 | 改动 | 对应问题 |
|---|---|---|
| `server.mjs` | 版本 `1.0.0` → `1.0.1`（`:24`）；配置损坏备份与端口/输出上限校验（`:90-122`）；`killProcessTree`（`:178-198`）；输出截断标记（`:222-275`、`:418-423`）；`readResponseLimited` 与 `http_fetch` 上限（`:36`、`:588-624`、`:657-671`）；`max_chars` schema（`:829-835`）；`readBody` 与 413 响应（`:903-931`、`:1089-1102`）；`requestTimeout`（`:1147-1151`）；`checkAlreadyRunning`（`:1172-1179`）；启动/异常退出（`:1198-1251`） | #2 #3 #4 #5 #6 #7 #8 #9 #12 |
| `install.ps1` | 加 UTF-8 BOM；配置损坏备份；路径规范化；`Update-CodexConfig -EndpointPath` 与调用点 | #1 #7 #10 |
| `uninstall.ps1` | 加 UTF-8 BOM；删除 `Get-ConfiguredPort` 死代码 | #1 #13 |
| `service.ps1` | 加 UTF-8 BOM（逻辑未改） | #1 |
| `test-client.mjs` | `config.json` 可选 + 缺令牌提示；`read_file`/`list_directory` 改用服务端临时探针并清理；检查项 30 → 31 | #11 |
| `package.json` | 版本 `1.0.1`，描述微调 | — |
| `README.md` | 重写整理：项目介绍、目录结构、安装/调用、工具表、已知限制、FAQ、验证记录；补充 413、10 MB/4 MB 上限、PS 5.1 兼容说明 | 文档 |
| `SECURITY.md` | 新增：安全模型、工具风险、加固建议、漏洞报告 | 文档 |
| `CHANGELOG.md` | 新增：1.0.1 / 1.0.0 变更记录 | 文档 |
| `CODE_REVIEW.md` | 新增：本报告 | 文档 |

## 影响面

- **协议兼容性**：对外的 9 个工具名称、参数（除 `http_fetch.max_chars` 增加范围声明外）、JSON-RPC 方法、鉴权方式与 `config.json` 字段均未变，Codex 与 `query-tools.mjs` 无需改动。
- **行为变化**：请求体超限由"连接重置"改为"HTTP 413 JSON"；`http_fetch` 响应体超过 10 MB 会截断并标注；`run_powershell` 输出超过 4 MB 的标题带截断标注；`config.json` 解析失败会先生成 `.broken-*` 备份；版本号 `serverInfo.version` / `/health.version` 变为 `1.0.1`。
- **脚本运行环境**：`install.ps1` / `uninstall.ps1` / `service.ps1` 由"仅 pwsh 7 可解析"变为 PowerShell 5.1 与 7 均可解析运行（UTF-8 BOM）。
- **本地已安装实例**：开发者本机单独安装的插件目录（含真实 token）本次**未改动**，仍以 v1.0.0 运行；如需同步修复，把公开副本的同名文件（`server.mjs`、`*.ps1`、`test-client.mjs`）拷到已安装目录后执行 `.\service.ps1 restart`（不要拷贝 `config.json`）。
- **测试**：`test-client.mjs` 检查数从 30 增至 31；README、验证记录已同步。

## 验证

| 阶段 | 命令 / 方法 | 结果 |
|---|---|---|
| 语法 | `node --check server.mjs / test-client.mjs / query-tools.mjs` | 均 exit 0 |
| 语法 | `package.json`、`config.example.json` 反序列化 | 通过 |
| 解析（修复前） | PowerShell 5.1 `Parser::ParseFile` 解析 3 个 `.ps1` | 5 / 7 / 9 处错误（问题 #1 证据） |
| 解析（修复后） | pwsh 7 与 PowerShell 5.1 解析 3 个 `.ps1` | 全部 0 错误 |
| 实验 | Windows 上 `renameSync(log, log.1)`（目标已存在） | 成功覆盖（排除日志轮转误报） |
| 实验 | `requestTimeout=1000ms` 下 2500 ms 后响应 | HTTP 200（证明不影响响应时长） |
| 实验 | 旧 `killProcessTree` vs 新逻辑 | 旧：孙进程存活；新：孙进程已终止 |
| 实验（修复前） | 11 MB 请求体 | `ECONNRESET` |
| 实验（修复前） | `port: 70000` 启动 | `exitCode=0`，无服务 |
| 实验（修复前） | 空目录 `test-client.mjs --url --token` | `ENOENT` 崩溃 |
| 基线 | 修复前 `test-client.mjs`（目录内） | 30 / 30 通过 |
| 回归 | 修复后 `test-client.mjs`（目录内） | **31 / 31** 通过 |
| 回归 | 修复后 `test-client.mjs --url http://127.0.0.1:18766/mcp --token ...`（无 config.json 空目录） | **31 / 31** 通过；无参数时 exit 64 并提示用法；`%USERPROFILE%` 无探针残留 |
| 回归 | 11 MB 请求体 | `HTTP 413 {"error":"payload_too_large",...}` |
| 回归 | `http_fetch` 访问 12 MB 响应（`max_chars=1000`） | 返回正文 1000 字符 + "正文已截断，共 10485760 字节" + "响应体超过 10 MB 上限，仅读取前 10 MB"；小请求正常 |
| 回归 | `run_powershell` 输出 4.5 MB | 头部 `--- stdout（超过 4 MB，超出部分已丢弃） ---`，`isError=false` |
| 回归 | 损坏 `config.json` 启动 / `install.ps1` | 生成 `.broken-<时间>` 备份并重建合法配置 |
| 回归 | 配置 `port: 70000` | 日志 `WARN ... 改用 8765`，继续启动 |
| 回归 | `name` 与 `/health` 不一致的误判场景 | 不再误判为"已在运行" |
| 回归 | PowerShell 5.1 沙箱运行 `install.ps1 -NoAutoStart -NoStart`（`CODEX_HOME` 指向临时目录，`path=custom-mcp`） | exit 0；`config.toml` 中 `url = "http://127.0.0.1:18767/custom-mcp"`，token 保持不变 |
| 回归 | `service.ps1 status`（pwsh 7 与 PowerShell 5.1，临时副本指向 18766 测试实例） | 两种 PowerShell 均正常输出状态、健康检查 OK |
| 端到端 | 临时停本地服务 → 用公开副本 v1.0.1 在 8765 启动（沿用本机 `config.json`）→ `codex exec --skip-git-repo-check -` 要求调用 `codex_http_tools/get_system_info` → 停临时服务并恢复本地服务 | 日志出现 `mcp: codex_http_tools/get_system_info started` / `(completed)`；Codex 最终回复 `HOST=<主机名> OS=Windows_NT 10.0.26300 (Windows 11 Pro) PLUGIN_VERSION=1.0.1`；恢复后本地服务 `status=ok version=1.0.0 pid=26156` |
| 环境 | 实验全程使用 127.0.0.1 临时端口 18765–18777（仅端到端验证临时占用 8765 并已恢复），未改动本地安装目录文件 | 真实本地服务审查前后均正常（`http://127.0.0.1:8765/health`） |

**未执行项**：

- `uninstall.ps1` 实际运行：会删除当前用户启动文件夹里的真实 `CodexMcpPlugin.vbs`，为避免影响已安装的本地服务，本轮只做 pwsh 7 / PowerShell 5.1 解析校验；上一版本曾在真机完整跑过卸载并验证 `config.toml` 恢复为安装前字节一致。
- Node.js 18 实机运行：本机仅有 Node v22.23.2；代码只使用 Node 18+ API（`fetch`、`AbortSignal`、`fs.statfsSync`），其中 `fs.statfsSync` 需 18.15+，未在 Node 18 上实测。
- 锁屏 / Session 0 下的 `take_screenshot` 行为未实测（已在已知限制说明）。

## 待确认

- GitHub 仓库 About 描述与 topics：当前 GitHub 连接器未提供修改仓库元数据的工具，需要在网页或用 `gh repo edit` 手动更新（建议文案见交付说明/README 顶部「项目介绍」）。
- 是否把公开副本的 v1.0.1 修复同步到本地已安装的 `codex-mcp-plugin\` 目录并重启服务，由用户决定；同步时不要覆盖 `config.json`（含真实令牌）。
- Node 18.0–18.14 下 `getDrives` 返回空列表的结论基于 API 版本历史与代码推断（`fs.statfsSync` 在旧版不存在会进入 `catch`），未在旧版 Node 实机验证。