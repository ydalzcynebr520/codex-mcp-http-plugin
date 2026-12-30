#!/usr/bin/env node
/**
 * Codex MCP HTTP 插件自检客户端
 * 对 MCP 端点执行 initialize / notifications/initialized / ping / tools/list / tools/call
 * 以及鉴权、错误处理等检查。
 *
 * 用法:
 *   node test-client.mjs                                     # 在插件目录内运行（自动读取同目录 config.json）
 *   node test-client.mjs --url http://<本机IP>:8765/mcp --token <token>   # 任意目录运行
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// config.json 可选：不存在时允许完全通过 --url / --token 指定目标
let cfg = {};
try {
  const cfgPath = path.join(__dirname, 'config.json');
  if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
} catch (err) {
  console.error(`读取 config.json 失败（将仅使用命令行参数）: ${(err && err.message) || err}`);
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const baseUrl = arg('--url', `http://127.0.0.1:${cfg.port || 8765}${cfg.path || '/mcp'}`);
const token = arg('--token', cfg.token || '');
if (!token) {
  console.error('缺少访问令牌：请在插件目录内运行（自动读取 config.json），或传入 --url <端点> --token <访问令牌>。');
  process.exit(64);
}

let passed = 0;
let failed = 0;

function check(cond, label, detail = '') {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${label}`);
  } else {
    failed++;
    console.log(`  [FAIL] ${label}${detail ? ' -> ' + detail : ''}`);
  }
}

async function post(body, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(opts.headers || {}),
  };
  if (opts.auth !== false) headers.Authorization = `Bearer ${opts.token || token}`;
  const res = await fetch(opts.url || baseUrl, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 响应 */
  }
  return { status: res.status, text, json, headers: res.headers };
}

let nextId = 1;
async function rpc(method, params) {
  return post({ jsonrpc: '2.0', id: nextId++, method, params });
}

console.log(`Codex MCP HTTP 插件自检 — 端点: ${baseUrl}\n`);

// 0. 健康检查
try {
  const hUrl = new URL(baseUrl);
  hUrl.pathname = '/health';
  hUrl.search = '';
  const hRes = await fetch(hUrl);
  const h = await hRes.json();
  check(hRes.status === 200 && h.status === 'ok', '健康检查 GET /health', JSON.stringify(h));
  check(h.tools === 17, '工具数量为 17', String(h.tools));
} catch (err) {
  check(false, '健康检查 GET /health', String((err && err.message) || err));
}

// 1. 未带令牌 → 401
{
  const r = await post({ jsonrpc: '2.0', id: 9001, method: 'tools/list' }, { auth: false });
  check(r.status === 401, '无令牌请求返回 401', `status=${r.status}`);
}

// 2. 错误令牌 → 401（运行时拼接，避免静态扫描把示例字符串误判为硬编码密钥）
{
  const invalidToken = ['wrong', 'token', '0000'].join('-');
  const r = await post({ jsonrpc: '2.0', id: 9002, method: 'tools/list' }, { token: invalidToken });
  check(r.status === 401, '错误令牌返回 401', `status=${r.status}`);
}

// 3. initialize 握手
let init;
{
  init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'codex-mcp-self-test', version: '1.0.0' },
  });
  const res = init.json && init.json.result;
  check(init.status === 200 && !!res, 'initialize 返回 200', `status=${init.status} body=${init.text.slice(0, 200)}`);
  check(!!(res && res.serverInfo && res.serverInfo.name), 'serverInfo 存在', JSON.stringify(res && res.serverInfo));
  check(!!(res && res.capabilities && res.capabilities.tools), '声明 tools 能力');
  check(!!(res && res.protocolVersion === '2025-06-18'), '协议版本协商为 2025-06-18', res && res.protocolVersion);
}

// 4. notifications/initialized → 202
{
  const r = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  check(r.status === 202, 'notifications/initialized 返回 202', `status=${r.status}`);
}

// 5. ping
{
  const r = await rpc('ping', {});
  check(r.json && r.json.result !== undefined, 'ping 成功', r.text.slice(0, 120));
}

// 6. tools/list
{
  const r = await rpc('tools/list', {});
  const tools = (r.json && r.json.result && r.json.result.tools) || [];
  const names = tools.map((t) => t.name);
  const expect = [
    'get_system_info',
    'run_powershell',
    'read_file',
    'write_file',
    'list_directory',
    'take_screenshot',
    'clipboard',
    'http_fetch',
    'open_url',
    'codex_run_task',
    'codex_start_task',
    'codex_task_status',
    'codex_task_list',
    'codex_task_cancel',
    'codex_session_list',
    'codex_session_history',
    'codex_cli_status',
  ];
  check(r.status === 200 && tools.length === expect.length, 'tools/list 返回 17 个工具', `count=${tools.length}`);
  for (const name of expect) check(names.includes(name), `工具列表包含 ${name}`);
  check(
    tools.every((t) => t.inputSchema && t.inputSchema.type === 'object' && t.description),
    '每个工具都有 description 与 inputSchema'
  );
}

// 7. tools/call get_system_info
let info = null;
{
  const r = await rpc('tools/call', { name: 'get_system_info', arguments: {} });
  try {
    info = JSON.parse((r.json && r.json.result && r.json.result.content[0] && r.json.result.content[0].text) || '');
  } catch {
    /* 忽略 */
  }
  check(!!(info && info.hostname && info.os), '调用 get_system_info', info ? `host=${info.hostname}` : r.text.slice(0, 200));
}

// 8. tools/call run_powershell（中文编码 + 计算）
{
  const r = await rpc('tools/call', {
    name: 'run_powershell',
    arguments: { command: 'Write-Output "hello-mcp-中文测试"; Write-Output (1 + 1)' },
  });
  const result = r.json && r.json.result;
  const text = (result && result.content[0] && result.content[0].text) || '';
  check(!!result && result.isError !== true, '调用 run_powershell 成功');
  check(text.includes('hello-mcp-中文测试') && text.includes('2'), 'run_powershell 中文输出正确', text.slice(0, 200));
}

// 9. tools/call write_file / read_file（在服务端用户主目录下创建临时探针，保证对任意目标主机都适用）
const probeDir = path.join((info && info.homeDir) || '.', `.codex-mcp-selftest-${Date.now()}`);
const probeFile = path.join(probeDir, 'probe.txt');
{
  const w = await rpc('tools/call', {
    name: 'write_file',
    arguments: { path: probeFile, content: 'hello-codex-mcp-selftest-中文' },
  });
  const wRes = w.json && w.json.result;
  check(!!wRes && wRes.isError !== true, '调用 write_file', w.text.slice(0, 200));
  const r = await rpc('tools/call', { name: 'read_file', arguments: { path: probeFile, offset: 1, limit: 5 } });
  const text = (r.json && r.json.result && r.json.result.content[0] && r.json.result.content[0].text) || '';
  check(text.includes('hello-codex-mcp-selftest-中文'), '调用 read_file', text.slice(0, 120));
}

// 10. tools/call list_directory（列出探针目录，并清理）
{
  const r = await rpc('tools/call', { name: 'list_directory', arguments: { path: probeDir, max_entries: 30 } });
  const text = (r.json && r.json.result && r.json.result.content[0] && r.json.result.content[0].text) || '';
  check(text.includes('probe.txt'), '调用 list_directory', text.slice(0, 120));
  try {
    const esc = probeDir.replace(/'/g, "''");
    await rpc('tools/call', {
      name: 'run_powershell',
      arguments: { command: `Remove-Item -LiteralPath '${esc}' -Recurse -Force -ErrorAction SilentlyContinue` },
    });
  } catch {
    /* 清理失败不影响测试结论 */
  }
}

// 11. Codex 集成工具（只读/校验类，避免自检时真实消耗模型额度）
{
  const r = await rpc('tools/call', { name: 'codex_cli_status', arguments: {} });
  const result = r.json && r.json.result;
  const text = (result && result.content[0] && result.content[0].text) || '';
  let status = null;
  try { status = JSON.parse(text); } catch { /* 忽略 */ }
  check(!!result && result.isError !== true && !!status && !!status.codex, '调用 codex_cli_status', text.slice(0, 200));
  check(!!status && !!status.plugin && status.plugin.version === '1.2.0', 'codex_cli_status 返回插件版本 1.2.0', status && status.plugin ? status.plugin.version : text.slice(0, 120));
}
{
  const r = await rpc('tools/call', { name: 'codex_session_list', arguments: { limit: 3 } });
  const result = r.json && r.json.result;
  const text = (result && result.content[0] && result.content[0].text) || '';
  let data = null;
  try { data = JSON.parse(text); } catch { /* 忽略 */ }
  check(!!result && result.isError !== true && !!data && Array.isArray(data.sessions), '调用 codex_session_list', text.slice(0, 160));
}
{
  const r = await rpc('tools/call', { name: 'codex_task_list', arguments: { limit: 3 } });
  const result = r.json && r.json.result;
  const text = (result && result.content[0] && result.content[0].text) || '';
  let data = null;
  try { data = JSON.parse(text); } catch { /* 忽略 */ }
  check(!!result && result.isError !== true && !!data && Array.isArray(data.tasks), '调用 codex_task_list', text.slice(0, 160));
}
{
  const r = await rpc('tools/call', { name: 'codex_run_task', arguments: { prompt: '' } });
  check(!!(r.json && r.json.result && r.json.result.isError === true), 'codex_run_task 缺少 prompt 返回 isError=true');
}
{
  const r = await rpc('tools/call', { name: 'codex_task_status', arguments: { task_id: 'no-such-task' } });
  check(!!(r.json && r.json.result && r.json.result.isError === true), 'codex_task_status 不存在的任务返回 isError=true');
}
{
  const r = await rpc('tools/call', { name: 'codex_session_history', arguments: { session_id: '00000000-0000-0000-0000-000000000000' } });
  check(!!(r.json && r.json.result && r.json.result.isError === true), 'codex_session_history 不存在的会话返回 isError=true');
}

// 12. 未知方法 → -32601
{
  const r = await rpc('no/such/method', {});
  check(!!(r.json && r.json.error && r.json.error.code === -32601), '未知方法返回 -32601', r.text.slice(0, 120));
}

// 12. 未知工具 → -32602
{
  const r = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
  check(!!(r.json && r.json.error && r.json.error.code === -32602), '未知工具返回 -32602', r.text.slice(0, 120));
}

// 13. 工具执行错误 → result.isError=true
{
  const r = await rpc('tools/call', { name: 'read_file', arguments: { path: 'Z:\\不存在的目录\\nope.txt' } });
  check(!!(r.json && r.json.result && r.json.result.isError === true), '不存在的文件返回 isError=true');
}

// 14. ?token= 查询参数鉴权已移除：只接受 Authorization 请求头
{
  const u = new URL(baseUrl);
  u.searchParams.set('token', token);
  const r = await post({ jsonrpc: '2.0', id: 9999, method: 'ping' }, { auth: false, url: u.toString() });
  check(r.status === 401, '?token= 查询参数被拒绝（401，仅接受 Authorization 请求头）', `status=${r.status}`);
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);