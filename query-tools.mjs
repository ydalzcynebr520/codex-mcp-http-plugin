#!/usr/bin/env node
/**
 * 查询 Codex MCP HTTP 插件暴露的工具（接口）
 * 可在局域网任意设备上运行，只需要 Node.js 18+（内置 fetch，无任何依赖）。
 *
 * 用法:
 *   node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌>
 *   node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌> --json
 *   node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌> --call get_system_info
 *   node query-tools.mjs --url http://<本机IP>:8765/mcp --token <访问令牌> --call run_powershell --args '{"command":"hostname"}'
 *
 * 在插件目录内运行时，可以不传 --url / --token，默认读取同目录 config.json。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
function hasFlag(name) {
  return process.argv.includes(name);
}

// 可选读取同目录 config.json（不存在也不影响远程使用）
let cfg = {};
try {
  const p = path.join(__dirname, 'config.json');
  if (fs.existsSync(p)) cfg = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
} catch {
  /* 忽略 */
}

const baseUrl = arg('--url', `http://127.0.0.1:${cfg.port || 8765}${cfg.path || '/mcp'}`);
const token = arg('--token', cfg.token || '');
const asJson = hasFlag('--json');
const callTool = arg('--call', null);
const callArgsRaw = arg('--args', '{}');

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
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, text, json };
}

async function rpc(method, params) {
  const id = nextId++;
  const r = await post({ jsonrpc: '2.0', id, method, params });
  if (r.status === 401) throw new Error('401 未授权：访问令牌错误或缺失（--token）');
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 300)}`);
  if (r.json && r.json.error) throw new Error(`JSON-RPC 错误 ${r.json.error.code}: ${r.json.error.message}`);
  return r.json ? r.json.result : null;
}

function summarizeParams(tool) {
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const keys = Object.keys(props);
  if (keys.length === 0) return ['   参数: 无'];
  const lines = ['   参数:'];
  for (const k of keys) {
    const p = props[k] || {};
    let type = p.type || 'any';
    if (Array.isArray(p.enum)) type += ` [${p.enum.join(' | ')}]`;
    const req = required.has(k) ? '必填' : '可选';
    const desc = p.description ? ` — ${p.description}` : '';
    lines.push(`     - ${k} (${type}, ${req})${desc}`);
  }
  return lines;
}

function printTools(tools) {
  console.log(`\n共 ${tools.length} 个工具：\n`);
  tools.forEach((t, i) => {
    console.log(`${i + 1}. ${t.name} — ${t.description || ''}`);
    for (const l of summarizeParams(t)) console.log(l);
    console.log('');
  });
}

async function main() {
  // 0. 健康检查（免令牌，顺便确认地址可达）
  try {
    const u = new URL(baseUrl);
    u.pathname = '/health';
    u.search = '';
    const hRes = await fetch(u, { signal: AbortSignal.timeout(4000) });
    const h = await hRes.json();
    if (!asJson) {
      console.log(`MCP 服务器: ${h.name} v${h.version}（${h.status}，pid ${h.pid}，运行 ${h.uptimeSec}s，暴露 ${h.tools} 个工具）`);
      console.log(`端点: ${baseUrl}`);
    }
  } catch (err) {
    console.error(`无法连接 ${baseUrl}：${(err && err.message) || err}`);
    console.error('请检查：1) 服务是否在运行；2) IP/端口是否正确；3) 本机防火墙是否放行 TCP 端口。');
    process.exit(1);
  }

  // 1. MCP 握手：initialize → notifications/initialized
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'mcp-query-tools', version: '1.0.0' },
  });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  if (!asJson) {
    console.log(
      `协议版本: ${init.protocolVersion} | 服务器: ${init.serverInfo && init.serverInfo.name} v${init.serverInfo && init.serverInfo.version}`
    );
  }

  // 2. tools/list
  const list = await rpc('tools/list', {});
  const tools = (list && list.tools) || [];
  if (asJson && !callTool) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (!asJson) printTools(tools);

  // 3. 可选：直接调用某个工具
  if (callTool) {
    let args;
    try {
      args = JSON.parse(callArgsRaw);
    } catch {
      console.error(`--args 不是合法 JSON: ${callArgsRaw}`);
      process.exit(64);
    }
    const result = await rpc('tools/call', { name: callTool, arguments: args });
    const content = (result && result.content) || [];
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`\n=== tools/call ${callTool} ${result && result.isError ? '[isError]' : ''} ===`);
      for (const c of content) {
        if (c.type === 'text') console.log(c.text);
        else if (c.type === 'image') console.log(`[图片内容: ${c.mimeType}, base64 ${String(c.data || '').length} 字符]`);
        else console.log(JSON.stringify(c));
      }
    }
    if (result && result.isError) process.exit(2);
  }
}

main().catch((err) => {
  console.error(`查询失败: ${(err && err.message) || err}`);
  process.exit(1);
});