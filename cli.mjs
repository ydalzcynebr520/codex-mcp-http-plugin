#!/usr/bin/env node
/**
 * Codex MCP HTTP 插件命令行客户端（零依赖）
 *
 * 用法：
 *   node cli.mjs health
 *   node cli.mjs tools
 *   node cli.mjs call <tool> --args '{"key":"value"}'
 *   node cli.mjs codex run "检查项目并修复测试"
 *   node cli.mjs codex start "后台运行一个任务" --cwd D:\project\demo
 *   node cli.mjs codex status <task_id>
 *   node cli.mjs codex tasks
 *   node cli.mjs codex cancel <task_id>
 *   node cli.mjs codex sessions --limit 10
 *   node cli.mjs codex history <session_id> --limit 10
 *   node cli.mjs codex resume <session_id> "继续上一个任务"
 *   node cli.mjs codex doctor
 *
 * 全局参数：--url <mcp地址> --token <令牌> --json
 * 默认读取同目录 config.json 中的端口、路径和令牌。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let cfg = {};
try {
  const p = path.join(__dirname, 'config.json');
  if (fs.existsSync(p)) cfg = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
} catch {
  /* 忽略配置读取失败 */
}

const VALUE_OPTS = new Set([
  '--url', '--token', '--args', '--args-file', '--cwd', '--model', '--sandbox', '--effort',
  '--timeout', '--timeout-sec', '--session', '--session-id', '--tail', '--tail-chars',
  '--limit', '--query', '--status', '--prompt', '--poll-sec',
]);
const BOOL_OPTS = new Set([
  '--json', '--help', '-h', '--full-auto', '--no-skip-git-repo-check',
  '--background', '--start', '--wait', '--all',
]);

function parseArgv(argv) {
  const positional = [];
  const options = {};
  const flags = new Set();
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--') && a.includes('=')) {
      const idx = a.indexOf('=');
      const k = a.slice(0, idx);
      const v = a.slice(idx + 1);
      if (BOOL_OPTS.has(k)) flags.add(k);
      else options[k] = v;
      i++;
      continue;
    }
    if (BOOL_OPTS.has(a)) {
      flags.add(a);
      i++;
      continue;
    }
    if (VALUE_OPTS.has(a)) {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少取值`);
      options[a] = argv[i + 1];
      i += 2;
      continue;
    }
    if (a.startsWith('-') && a !== '-') {
      throw new Error(`未知参数: ${a}`);
    }
    positional.push(a);
    i++;
  }
  return { positional, options, flags };
}

function hostForLocalConnect(host) {
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') return '127.0.0.1';
  return host;
}

let parsedArgs;
try {
  parsedArgs = parseArgv(process.argv.slice(2));
} catch (err) {
  console.error((err && err.message) || String(err));
  process.exit(64);
}

const { positional, options, flags } = parsedArgs;
const asJson = flags.has('--json');
const baseUrl = options['--url']
  || `http://${hostForLocalConnect(cfg.host)}:${cfg.port || 8765}${cfg.path || '/mcp'}`;
const token = options['--token'] || cfg.token || '';

function showHelp() {
  console.log(`Codex MCP HTTP 插件 CLI（零依赖）

用法:
  node cli.mjs health
  node cli.mjs tools
  node cli.mjs call <tool> --args '{"key":"value"}'
  node cli.mjs codex run "任务说明" [--cwd 目录] [--model 模型] [--sandbox 模式] [--effort 强度] [--timeout 秒] [--full-auto]
  node cli.mjs codex start "任务说明" [同上参数] [--wait]
  node cli.mjs codex status <task_id> [--tail 4000]
  node cli.mjs codex tasks [--limit 20] [--status running]
  node cli.mjs codex cancel <task_id>
  node cli.mjs codex sessions [--limit 20] [--query 关键词] [--cwd 目录]
  node cli.mjs codex history <session_id> [--limit 20]
  node cli.mjs codex resume <session_id> "继续任务" [--background] [同上参数]
  node cli.mjs codex doctor

全局参数:
  --url <端点>     默认 http://127.0.0.1:${cfg.port || 8765}${cfg.path || '/mcp'}
  --token <令牌>   默认读取同目录 config.json
  --json           输出原始 JSON

示例:
  node cli.mjs codex run "列出当前目录文件并总结" --cwd D:\\project\\demo
  node cli.mjs codex start "后台审查代码并给出报告" --cwd D:\\project\\demo
  node cli.mjs codex resume 01a2c64d-af84-7b91-9981-8f2b9aad2fad "继续刚才的任务"
`);
}

if (positional.length === 0 || flags.has('--help') || flags.has('-h')) {
  showHelp();
  process.exit(positional.length === 0 ? 64 : 0);
}

if (!token) {
  console.error('缺少访问令牌：请用 --token <访问令牌>，或在插件目录内运行（自动读取 config.json）。');
  process.exit(64);
}

const headers = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${token}`,
};

let nextId = 1;
async function post(body) {
  const res = await fetch(baseUrl, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { status: res.status, text, json };
}

async function rpc(method, params) {
  const id = nextId++;
  const r = await post({ jsonrpc: '2.0', id, method, params });
  if (r.status === 401) throw new Error('401 未授权：访问令牌错误或缺失（--token）');
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 400)}`);
  if (r.json && r.json.error) throw new Error(`JSON-RPC 错误 ${r.json.error.code}: ${r.json.error.message}`);
  return r.json ? r.json.result : null;
}

let initialized = false;
async function ensureInitialized() {
  if (initialized) return;
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'codex-mcp-cli', version: '1.2.0' },
  });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  initialized = true;
}

async function callTool(name, args = {}) {
  await ensureInitialized();
  const result = await rpc('tools/call', { name, arguments: args });
  return result || {};
}

function toolText(result) {
  const content = (result && result.content) || [];
  const parts = [];
  for (const c of content) {
    if (c && c.type === 'text') parts.push(c.text);
    else if (c && c.type === 'image') parts.push(`[图片内容: ${c.mimeType || 'unknown'}, base64 ${String(c.data || '').length} 字符]`);
    else if (c) parts.push(JSON.stringify(c));
  }
  return parts.join('\n');
}

function parseJsonMaybe(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function outputToolResult(name, result) {
  const text = toolText(result);
  if (asJson) {
    const parsed = parseJsonMaybe(text);
    console.log(JSON.stringify(parsed !== null ? parsed : result, null, 2));
    return;
  }
  if (result && result.isError) {
    console.error(`[${name}] 失败:`);
    console.error(text);
    return;
  }
  const data = parseJsonMaybe(text);
  if (data !== null && typeof data === 'object') {
    printHuman(name, data);
  } else {
    console.log(text);
  }
}

function printHuman(name, data) {
  if (name === 'codex_run_task' || name === 'codex_resume_task') {
    console.log(`状态: ${data.status} | session_id: ${data.session_id || '(未知)'} | 耗时: ${data.elapsed_ms}ms`);
    if (data.errors && data.errors.length) console.log(`错误: ${data.errors.join(' | ')}`);
    if (data.note) console.log(`提示: ${data.note}`);
    console.log('\n最终回复:\n' + (data.final_message || '(空)'));
    if (data.usage) console.log('\n用量: ' + JSON.stringify(data.usage));
    return;
  }
  if (name === 'codex_start_task') {
    console.log(`后台任务已创建: ${data.task_id}`);
    console.log(`session_id: ${data.session_id || '(启动后生成，稍后用 status 查看)'}`);
    console.log(`pid: ${data.pid} | cwd: ${data.cwd || ''} | timeout: ${data.timeout_sec}s`);
    console.log(`日志: ${data.log_file || ''}`);
    return;
  }
  if (name === 'codex_task_status') {
    console.log(`任务: ${data.task_id} | 状态: ${data.status} | session_id: ${data.session_id || '(未知)'} | pid: ${data.pid} (${data.pid_alive ? '存活' : '已退出'})`);
    console.log(`cwd: ${data.cwd || ''} | 耗时: ${data.elapsed_sec}s | 命令数: ${data.command_count}`);
    if (data.error) console.log(`错误: ${data.error}`);
    if (data.errors && data.errors.length) console.log(`事件错误: ${data.errors.join(' | ')}`);
    if (data.final_message) console.log('\n最终回复:\n' + data.final_message);
    if (data.log_tail) console.log('\n日志尾部:\n' + data.log_tail);
    return;
  }
  if (name === 'codex_task_list') {
    console.log(`任务总数: ${data.total} | 匹配: ${data.matched} | 状态统计: ${JSON.stringify(data.counts || {})}`);
    for (const t of data.tasks || []) {
      console.log(`- ${t.task_id} [${t.status}] session=${t.session_id || '-'} cwd=${t.cwd || '-'} | ${t.prompt_preview || ''}`);
    }
    return;
  }
  if (name === 'codex_session_list') {
    console.log(`会话总数: ${data.total_sessions} | 匹配: ${data.matched}`);
    for (const s of data.sessions || []) {
      console.log(`- ${s.id} | ${s.thread_name || '(无标题)'} | ${s.updated_at || ''} | ${s.cwd || ''} | ${s.model || ''}`);
    }
    return;
  }
  if (name === 'codex_session_history') {
    console.log(`会话: ${data.session_id} | ${data.thread_name || ''} | cwd: ${data.cwd || ''} | 模型: ${data.model || ''} | 消息数: ${data.total_messages}`);
    for (const m of data.messages || []) {
      console.log(`\n[${m.role}${m.phase ? '/' + m.phase : ''}] ${m.timestamp || ''}\n${m.text}`);
    }
    return;
  }
  if (name === 'codex_cli_status') {
    console.log(`Codex 可执行文件: ${data.codex && data.codex.exe}`);
    console.log(`版本: ${data.codex && data.codex.version} | 来源: ${data.codex && data.codex.source}`);
    console.log(`配置摘要: ${JSON.stringify(data.config || {})}`);
    console.log(`后台任务: ${JSON.stringify(data.tasks || {})}`);
    console.log(`插件: ${data.plugin && data.plugin.name} v${data.plugin && data.plugin.version} | 端点: ${data.plugin && data.plugin.endpoint}`);
    return;
  }
  console.log(JSON.stringify(data, null, 2));
}

async function getHealth() {
  const u = new URL(baseUrl);
  u.pathname = '/health';
  u.search = '';
  const res = await fetch(u, { signal: AbortSignal.timeout(5000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 忽略 */ }
  if (!res.ok) throw new Error(`健康检查失败 HTTP ${res.status}: ${text.slice(0, 200)}`);
  return json || { status: 'ok', raw: text };
}

function taskArgsFromOptions(promptWords) {
  const args = {};
  const prompt = options['--prompt'] !== undefined ? options['--prompt'] : promptWords.join(' ').trim();
  if (!prompt) throw new Error('缺少任务说明（prompt）');
  args.prompt = prompt;
  if (options['--cwd']) args.cwd = options['--cwd'];
  if (options['--model']) args.model = options['--model'];
  if (options['--sandbox']) args.sandbox = options['--sandbox'];
  if (options['--effort']) args.effort = options['--effort'];
  const timeoutRaw = options['--timeout'] ?? options['--timeout-sec'];
  if (timeoutRaw !== undefined) args.timeout_sec = Number(timeoutRaw);
  const session = options['--session'] ?? options['--session-id'];
  if (session) args.session_id = session;
  if (flags.has('--full-auto')) args.full_auto = true;
  if (flags.has('--no-skip-git-repo-check')) args.skip_git_repo_check = false;
  return args;
}

async function waitForTask(taskId) {
  const pollMs = clampNumber(Number(options['--poll-sec']) || 2, 0.3, 30) * 1000;
  for (;;) {
    const result = await callTool('codex_task_status', { task_id: taskId, tail_chars: 0 });
    const text = toolText(result);
    const data = parseJsonMaybe(text) || {};
    if (data.status && data.status !== 'running') return data;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

function clampNumber(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

async function main() {
  const cmd = positional[0];

  if (cmd === 'health') {
    const h = await getHealth();
    if (asJson) console.log(JSON.stringify(h, null, 2));
    else console.log(`MCP 服务器: ${h.name} v${h.version}（${h.status}，pid ${h.pid ?? '?'}，运行 ${h.uptimeSec ?? '?'}s，${h.tools ?? '?'} 个工具）\n端点: ${baseUrl}`);
    return;
  }

  if (cmd === 'tools') {
    await ensureInitialized();
    const list = await rpc('tools/list', {});
    const tools = (list && list.tools) || [];
    if (asJson) {
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    console.log(`共 ${tools.length} 个工具：\n`);
    tools.forEach((t, i) => {
      console.log(`${i + 1}. ${t.name} — ${t.description || ''}`);
      const props = (t.inputSchema && t.inputSchema.properties) || {};
      const req = new Set((t.inputSchema && t.inputSchema.required) || []);
      for (const k of Object.keys(props)) {
        const p = props[k] || {};
        console.log(`   - ${k} (${p.type || 'any'}, ${req.has(k) ? '必填' : '可选'})${p.description ? ' — ' + p.description : ''}`);
      }
      console.log('');
    });
    return;
  }

  if (cmd === 'call') {
    const toolName = positional[1];
    if (!toolName) throw new Error('用法: cli.mjs call <tool> --args \'{"key":"value"}\'');
    let raw = options['--args'] || '{}';
    if (options['--args-file']) raw = fs.readFileSync(options['--args-file'], 'utf8');
    let toolArgs;
    try { toolArgs = JSON.parse(raw); } catch { throw new Error(`--args 不是合法 JSON: ${raw}`); }
    const result = await callTool(toolName, toolArgs);
    outputToolResult(toolName, result);
    if (result && result.isError) process.exit(2);
    return;
  }

  if (cmd === 'codex') {
    const sub = positional[1];
    if (!sub) throw new Error('缺少子命令，可用: run / start / status / tasks / cancel / sessions / history / resume / doctor');

    if (sub === 'doctor' || sub === 'cli-status' || sub === 'status-cli') {
      const result = await callTool('codex_cli_status', {});
      outputToolResult('codex_cli_status', result);
      if (result && result.isError) process.exit(2);
      return;
    }

    if (sub === 'run' || sub === 'resume') {
      let args;
      let words = positional.slice(2);
      if (sub === 'resume') {
        const sessionId = words.shift();
        if (!sessionId) throw new Error('用法: cli.mjs codex resume <session_id> "任务说明"');
        options['--session'] = sessionId;
      }
      args = taskArgsFromOptions(words);
      const toolName = sub === 'resume' && flags.has('--background') ? 'codex_start_task' : 'codex_run_task';
      const result = await callTool(toolName, args);
      outputToolResult(toolName, result);
      if (result && result.isError) process.exit(2);
      return;
    }

    if (sub === 'start') {
      const args = taskArgsFromOptions(positional.slice(2));
      const result = await callTool('codex_start_task', args);
      outputToolResult('codex_start_task', result);
      if (result && result.isError) process.exit(2);
      if (flags.has('--wait')) {
        const started = parseJsonMaybe(toolText(result));
        if (started && started.task_id) {
          const finalData = await waitForTask(started.task_id);
          if (asJson) console.log(JSON.stringify(finalData, null, 2));
          else {
            console.log('\n--- 等待任务完成 ---');
            printHuman('codex_task_status', finalData);
          }
          if (finalData.status === 'failed' || finalData.status === 'timed_out') process.exit(2);
        }
      }
      return;
    }

    if (sub === 'status') {
      const taskId = positional[2];
      if (!taskId) throw new Error('用法: cli.mjs codex status <task_id>');
      const args = { task_id: taskId };
      const tail = options['--tail'] ?? options['--tail-chars'];
      if (tail !== undefined) args.tail_chars = Number(tail);
      const result = await callTool('codex_task_status', args);
      outputToolResult('codex_task_status', result);
      if (result && result.isError) process.exit(2);
      return;
    }

    if (sub === 'tasks') {
      const args = {};
      if (options['--limit']) args.limit = Number(options['--limit']);
      if (options['--status']) args.status = options['--status'];
      const result = await callTool('codex_task_list', args);
      outputToolResult('codex_task_list', result);
      if (result && result.isError) process.exit(2);
      return;
    }

    if (sub === 'cancel') {
      const taskId = positional[2];
      if (!taskId) throw new Error('用法: cli.mjs codex cancel <task_id>');
      const result = await callTool('codex_task_cancel', { task_id: taskId });
      outputToolResult('codex_task_cancel', result);
      if (result && result.isError) process.exit(2);
      return;
    }

    if (sub === 'sessions') {
      const args = {};
      if (options['--limit']) args.limit = Number(options['--limit']);
      if (options['--query']) args.query = options['--query'];
      if (options['--cwd']) args.cwd = options['--cwd'];
      const result = await callTool('codex_session_list', args);
      outputToolResult('codex_session_list', result);
      if (result && result.isError) process.exit(2);
      return;
    }

    if (sub === 'history') {
      const sessionId = positional[2];
      if (!sessionId) throw new Error('用法: cli.mjs codex history <session_id> [--limit 20]');
      const args = { session_id: sessionId };
      if (options['--limit']) args.limit = Number(options['--limit']);
      const result = await callTool('codex_session_history', args);
      outputToolResult('codex_session_history', result);
      if (result && result.isError) process.exit(2);
      return;
    }

    throw new Error(`未知 codex 子命令: ${sub}`);
  }

  throw new Error(`未知命令: ${cmd}（运行 node cli.mjs --help 查看用法）`);
}

main().catch((err) => {
  const msg = (err && err.message) || String(err);
  console.error(`错误: ${msg}`);
  if (/fetch failed|ECONNREFUSED|Unable to connect/i.test(msg)) {
    console.error(`请确认 MCP 服务正在运行且地址可访问: ${baseUrl}`);
  }
  process.exit(1);
});
