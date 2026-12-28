#!/usr/bin/env node
/**
 * Codex MCP HTTP Plugin (codex-http-tools)
 * ----------------------------------------
 * 零依赖的 MCP (Model Context Protocol) Streamable HTTP 服务器。
 *
 * - 端点:      http://<host>:<port>/mcp   (POST, JSON-RPC 2.0)
 * - 健康检查:  http://<host>:<port>/health
 * - 配置:      同目录 config.json
 * - 日志:      同目录 logs/server.log
 *
 * 用法: node server.mjs
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLUGIN_VERSION = '1.0.1';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.join(__dirname, 'config.json');
const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'server.log');
const PID_PATH = path.join(DATA_DIR, 'server.pid');
const SHOTS_DIR = path.join(__dirname, 'screenshots');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const MAX_FETCH_RESPONSE_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 配置与日志
// ---------------------------------------------------------------------------

function normalizePath(p) {
  p = '/' + String(p || '/mcp').replace(/^\/+/, '');
  p = p.replace(/\/+$/, '');
  return p || '/mcp';
}

function buildDefaultConfig() {
  return {
    name: 'codex-http-tools',
    host: '0.0.0.0',
    port: 8765,
    path: '/mcp',
    requireToken: true,
    token: crypto.randomBytes(24).toString('hex'),
    maxOutputChars: 200000,
  };
}

function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size > 5 * 1024 * 1024) fs.renameSync(LOG_PATH, LOG_PATH + '.1');
  } catch {
    /* 文件不存在等，忽略 */
  }
}

function log(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  try {
    fs.appendFileSync(LOG_PATH, line + '\n');
  } catch {
    /* 忽略写日志失败 */
  }
  if (level === 'ERROR') console.error(line);
  else console.log(line);
}

function loadConfig() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  rotateLogIfNeeded();

  let raw = null;
  let needWrite = false;
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      // 解析失败时先备份原文件，避免直接覆盖导致用户原配置（含令牌）丢失
      const brokenPath = CONFIG_PATH + '.broken-' + timestampForFile();
      try {
        fs.copyFileSync(CONFIG_PATH, brokenPath);
        log('ERROR', `config.json 解析失败，已备份到 ${brokenPath}，将使用默认配置: ${err.message}`);
      } catch {
        log('ERROR', `config.json 解析失败，将使用默认配置: ${err.message}`);
      }
      needWrite = true;
    }
  } else {
    needWrite = true;
  }

  const cfg = { ...buildDefaultConfig(), ...(raw || {}) };
  if (!cfg.token) {
    cfg.token = crypto.randomBytes(24).toString('hex');
    needWrite = true;
  }
  cfg.name = String(cfg.name || 'codex-http-tools');
  cfg.host = String(cfg.host || '0.0.0.0');
  const portNum = Number(cfg.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    if (raw && raw.port !== undefined) log('WARN', `config.json 中的 port 无效 (${JSON.stringify(raw.port)})，改用 8765`);
    cfg.port = 8765;
  } else {
    cfg.port = portNum;
  }
  cfg.path = normalizePath(cfg.path);
  cfg.requireToken = cfg.requireToken !== false;
  const maxOut = Math.floor(Number(cfg.maxOutputChars));
  cfg.maxOutputChars = Number.isFinite(maxOut) && maxOut >= 1 ? maxOut : 200000;

  if (needWrite) {
    try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    } catch {
      /* 忽略 */
    }
  }
  return cfg;
}

// ---------------------------------------------------------------------------
// 通用工具函数
// ---------------------------------------------------------------------------

function expandPath(p) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('缺少路径参数');
  let s = p.trim();
  if (s === '~') s = os.homedir();
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

function truncate(s, max) {
  s = String(s ?? '');
  const limit = max || cfg.maxOutputChars;
  if (s.length <= limit) return s;
  return s.slice(0, limit) + `\n…（输出过长，已截断：共 ${s.length} 字符，仅显示前 ${limit} 字符）`;
}

function timestampForFile() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function textResult(text, isError = false) {
  const r = { content: [{ type: 'text', text: String(text) }] };
  if (isError) r.isError = true;
  return r;
}

// ---------------------------------------------------------------------------
// 子进程执行
// ---------------------------------------------------------------------------

const PS_EXE = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  : 'powershell.exe';
const CMD_EXE = fs.existsSync('C:\\Windows\\System32\\cmd.exe') ? 'C:\\Windows\\System32\\cmd.exe' : 'cmd.exe';

function killProcessTree(pid) {
  if (!pid) return;
  // 交给 taskkill /T /F 结束整棵进程树；必须等 taskkill 自己完成枚举，
  // 不能在它开始前就用 process.kill(pid) 杀掉父进程，否则孙进程会残留（Windows 上已实测）。
  try {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => {
      try {
        process.kill(pid);
      } catch {
        /* 忽略 */
      }
    });
  } catch {
    try {
      process.kill(pid);
    } catch {
      /* 忽略 */
    }
  }
}

function runProcess(exe, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, {
        cwd: options.cwd || os.homedir(),
        env: options.env || process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        code: -1,
        stdout: '',
        stderr: String((err && err.message) || err),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      return;
    }

    const MAX_CAPTURE = 4 * 1024 * 1024;
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let outTruncated = false;
    let errTruncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, options.timeoutMs || 60000);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => {
      if (outLen < MAX_CAPTURE) {
        outChunks.push(chunk);
        outLen += chunk.length;
      } else {
        outTruncated = true;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (errLen < MAX_CAPTURE) {
        errChunks.push(chunk);
        errLen += chunk.length;
      } else {
        errTruncated = true;
      }
    });

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let decoder;
      try {
        decoder = new TextDecoder(options.encoding || 'utf-8');
      } catch {
        decoder = new TextDecoder('utf-8');
      }
      resolve({
        code,
        stdout: decoder.decode(Buffer.concat(outChunks)),
        stderr: decoder.decode(Buffer.concat(errChunks)),
        timedOut,
        stdoutTruncated: outTruncated,
        stderrTruncated: errTruncated,
      });
    };

    child.on('error', (err) => {
      errChunks.push(Buffer.from(String((err && err.message) || err), 'utf8'));
      finish(-1);
    });
    child.on('close', (code) => finish(code === null ? -1 : code));
  });
}

function encodePowershell(script) {
  const prelude =
    "$ErrorActionPreference='Continue'; $ProgressPreference='SilentlyContinue'; " +
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ';
  return Buffer.from(prelude + script, 'utf16le').toString('base64');
}

function runPowerShellScript(script, opts = {}) {
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive'];
  if (opts.sta) args.push('-Sta');
  args.push('-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowershell(script));
  return runProcess(PS_EXE, args, {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    timeoutMs: opts.timeoutMs || 60000,
  });
}

function findPwsh() {
  const candidates = [
    process.env.PWSH_PATH,
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return 'pwsh.exe';
}

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------

function getIPv4Addresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifs)) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) {
        out.push({ interface: name, address: a.address, netmask: a.netmask });
      }
    }
  }
  return out;
}

function getDrives() {
  const drives = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    try {
      if (!fs.existsSync(root)) continue;
      const s = fs.statfsSync(root);
      drives.push({
        drive: root,
        totalGB: Math.round(((s.blocks * s.bsize) / 1073741824) * 10) / 10,
        freeGB: Math.round(((s.bavail * s.bsize) / 1073741824) * 10) / 10,
      });
    } catch {
      /* 忽略不可访问的驱动器 */
    }
  }
  return drives;
}

async function toolGetSystemInfo() {
  const cpus = os.cpus();
  const info = {
    hostname: os.hostname(),
    username: os.userInfo().username,
    os: `${os.type()} ${os.release()} (${typeof os.version === 'function' ? os.version() : os.arch()})`,
    arch: os.arch(),
    cpu: { model: (cpus[0] && cpus[0].model) || 'unknown', logicalCores: cpus.length },
    memory: {
      totalGB: Math.round((os.totalmem() / 1073741824) * 10) / 10,
      freeGB: Math.round((os.freemem() / 1073741824) * 10) / 10,
    },
    uptimeHours: Math.round((os.uptime() / 3600) * 10) / 10,
    homeDir: os.homedir(),
    cwd: process.cwd(),
    ipv4: getIPv4Addresses(),
    drives: getDrives(),
    time: {
      local: new Date().toLocaleString('zh-CN', { hour12: false }),
      iso: new Date().toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    nodeVersion: process.version,
    plugin: {
      name: SERVER_NAME,
      version: PLUGIN_VERSION,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    },
  };
  return textResult(JSON.stringify(info, null, 2));
}

async function toolRunPowerShell(args) {
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command.trim()) throw new Error('command 不能为空');
  const shell = String(args.shell || 'powershell').toLowerCase();
  const timeoutSec = clamp(Number(args.timeout_sec) || 60, 1, 600);

  let cwd = os.homedir();
  if (args.cwd) {
    cwd = expandPath(args.cwd);
    let st;
    try {
      st = await fsp.stat(cwd);
    } catch {
      throw new Error(`工作目录不存在: ${cwd}`);
    }
    if (!st.isDirectory()) throw new Error(`cwd 不是目录: ${cwd}`);
  }

  const timeoutMs = timeoutSec * 1000;
  let result;
  if (shell === 'cmd') {
    // cmd 的管道输出使用系统 OEM 代码页（中文系统为 GBK），单独解码
    result = await runProcess(CMD_EXE, ['/d', '/s', '/c', command], { cwd, timeoutMs, encoding: 'gbk' });
  } else if (shell === 'pwsh') {
    result = await runProcess(
      findPwsh(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowershell(command)],
      { cwd, timeoutMs }
    );
  } else {
    result = await runPowerShellScript(command, { cwd, timeoutMs });
  }

  const lines = [];
  lines.push(`exit_code: ${result.code}${result.timedOut ? ` (超时 ${timeoutSec}s，进程已终止)` : ''}`);
  lines.push(`shell: ${shell}`);
  lines.push(`cwd: ${cwd}`);
  const outFlag = result.stdoutTruncated ? '（超过 4 MB，超出部分已丢弃）' : '';
  lines.push(`--- stdout${outFlag} ---\n` + (result.stdout.trim() ? truncate(result.stdout) : '(空)'));
  if (result.stderr.trim()) {
    const errFlag = result.stderrTruncated ? '（超过 4 MB，超出部分已丢弃）' : '';
    lines.push(`--- stderr${errFlag} ---\n` + truncate(result.stderr));
  }

  const text = truncate(lines.join('\n'));
  return textResult(text, result.code !== 0 || result.timedOut);
}

async function toolReadFile(args) {
  const p = expandPath(args.path);
  let st;
  try {
    st = await fsp.stat(p);
  } catch {
    throw new Error(`文件不存在: ${p}`);
  }
  if (st.isDirectory()) throw new Error(`这是目录，不是文件: ${p}（请使用 list_directory）`);
  if (st.size > 30 * 1024 * 1024) throw new Error(`文件过大 (${st.size} 字节)，请用 run_powershell 分段读取`);

  const buf = await fsp.readFile(p);
  if (buf.subarray(0, Math.min(8192, buf.length)).includes(0)) {
    throw new Error(`看起来是二进制文件 (${p})，无法按文本读取`);
  }
  const text = buf.toString('utf8');
  const allLines = text.split(/\r?\n/);
  const total = allLines.length;
  const offset = clamp(parseInt(args.offset, 10) || 1, 1, Math.max(total, 1));
  const limit = clamp(parseInt(args.limit, 10) || 400, 1, 2000);
  const slice = allLines.slice(offset - 1, offset - 1 + limit);

  let out = `文件: ${p}\n总行数: ${total} | 显示行: ${offset}-${offset + slice.length - 1}\n\n` + slice.join('\n');
  const remaining = total - (offset - 1 + slice.length);
  if (remaining > 0) out += `\n\n…（还有 ${remaining} 行未显示，可用 offset 继续读取）`;
  return textResult(truncate(out));
}

async function toolWriteFile(args) {
  const p = expandPath(args.path);
  if (typeof args.content !== 'string') throw new Error('content 必须是字符串');
  const mode = args.mode === 'append' ? 'append' : 'overwrite';
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, args.content, { encoding: 'utf8', flag: mode === 'append' ? 'a' : 'w' });
  const bytes = Buffer.byteLength(args.content, 'utf8');
  return textResult(`已${mode === 'append' ? '追加' : '写入'} ${bytes} 字节到 ${p}`);
}

async function toolListDirectory(args) {
  const dir = args.path ? expandPath(args.path) : os.homedir();
  let st;
  try {
    st = await fsp.stat(dir);
  } catch {
    throw new Error(`目录不存在: ${dir}`);
  }
  if (!st.isDirectory()) throw new Error(`不是目录: ${dir}`);

  const max = clamp(parseInt(args.max_entries, 10) || 200, 1, 2000);
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => {
    const da = a.isDirectory() ? 0 : 1;
    const db = b.isDirectory() ? 0 : 1;
    if (da !== db) return da - db;
    return a.name.localeCompare(b.name);
  });

  const shown = entries.slice(0, max);
  const lines = [];
  for (const e of shown) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      lines.push(`[DIR ] ${e.name}`);
    } else {
      let info = '';
      try {
        const s = await fsp.stat(full);
        info = `  ${s.size} B  ${s.mtime.toISOString()}`;
      } catch {
        /* 忽略 */
      }
      lines.push(`[FILE] ${e.name}${info}`);
    }
  }
  const header = `目录: ${dir}\n共 ${entries.length} 项，显示 ${shown.length} 项\n\n`;
  const more = entries.length > shown.length ? `\n…（还有 ${entries.length - shown.length} 项未显示）` : '';
  return textResult(truncate(header + lines.join('\n') + more));
}

async function toolTakeScreenshot(args) {
  await fsp.mkdir(SHOTS_DIR, { recursive: true });
  const savePath = args.save_path
    ? expandPath(args.save_path)
    : path.join(SHOTS_DIR, `screenshot-${timestampForFile()}.png`);
  await fsp.mkdir(path.dirname(savePath), { recursive: true });

  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
try { $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $b.Size) } finally { $g.Dispose() }
try { $bmp.Save($env:MCP_SCREENSHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose() }
Write-Output ("{0}x{1}" -f $b.Width, $b.Height)
`;
  const r = await runPowerShellScript(script, {
    env: { MCP_SCREENSHOT_PATH: savePath },
    timeoutMs: 30000,
    sta: true,
  });
  if (r.code !== 0) {
    return textResult(`截图失败 (exit ${r.code}): ${truncate(r.stderr || r.stdout, 4000)}`, true);
  }
  let st = null;
  try {
    st = await fsp.stat(savePath);
  } catch {
    /* 忽略 */
  }
  if (!st) return textResult(`截图失败：未生成文件 ${savePath}`, true);

  const dims = (r.stdout || '').trim();
  const content = [
    {
      type: 'text',
      text: `截图已保存: ${savePath}\n分辨率: ${dims || 'unknown'}\n大小: ${Math.round(st.size / 1024)} KB`,
    },
  ];
  if (st.size <= 15 * 1024 * 1024) {
    content.push({ type: 'image', data: (await fsp.readFile(savePath)).toString('base64'), mimeType: 'image/png' });
  }
  return { content };
}

async function toolClipboard(args) {
  const action = String(args.action || '').toLowerCase();
  if (action === 'get') {
    const r = await runPowerShellScript(
      '$t = Get-Clipboard -Raw -ErrorAction SilentlyContinue; if ($null -eq $t) { $t = "" }; ' +
        '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$t)))',
      { sta: true, timeoutMs: 15000 }
    );
    if (r.code !== 0) return textResult(`读取剪贴板失败: ${truncate(r.stderr || r.stdout, 2000)}`, true);
    const b64 = (r.stdout || '').replace(/\s+/g, '');
    let txt = '';
    try {
      txt = Buffer.from(b64, 'base64').toString('utf8');
    } catch {
      txt = r.stdout || '';
    }
    return textResult(`剪贴板内容（${txt.length} 字符）:\n${truncate(txt, 100000)}`);
  }
  if (action === 'set') {
    const text = typeof args.text === 'string' ? args.text : '';
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const r = await runPowerShellScript(
      "$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:MCP_CLIPBOARD_B64)); " +
        'Set-Clipboard -Value $t; Write-Output "OK"',
      { sta: true, env: { MCP_CLIPBOARD_B64: b64 }, timeoutMs: 15000 }
    );
    if (r.code !== 0) return textResult(`写入剪贴板失败: ${truncate(r.stderr || r.stdout, 2000)}`, true);
    return textResult(`已写入剪贴板（${text.length} 字符）`);
  }
  throw new Error('action 必须是 "get" 或 "set"');
}

// 分块读取响应体，最多读取 maxBytes 字节后中止，避免大响应一次性读入内存
async function readResponseLimited(resp, maxBytes) {
  if (!resp.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remain = maxBytes - total;
        if (remain > 0) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, remain));
          total += remain;
        }
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          /* 忽略 */
        }
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 忽略 */
    }
  }
  return { buf: Buffer.concat(chunks), truncated };
}

async function toolHttpFetch(args) {
  let url;
  try {
    url = new URL(String(args.url || ''));
  } catch {
    throw new Error('无效的 URL');
  }
  if (!/^https?:$/i.test(url.protocol)) throw new Error('只支持 http/https URL');

  const method = String(args.method || 'GET').toUpperCase();
  const allowed = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
  if (!allowed.includes(method)) throw new Error(`不支持的 method: ${method}`);

  const timeoutSec = clamp(Number(args.timeout_sec) || 30, 1, 120);
  const maxChars = clamp(parseInt(args.max_chars, 10) || 50000, 100, 500000);
  const headers = {};
  if (args.headers && typeof args.headers === 'object') {
    for (const [k, v] of Object.entries(args.headers)) headers[String(k)] = String(v);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  try {
    const resp = await fetch(url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : args.body == null ? undefined : String(args.body),
      redirect: 'follow',
      signal: controller.signal,
    });
    const ct = resp.headers.get('content-type') || '';
    const { buf, truncated } = await readResponseLimited(resp, MAX_FETCH_RESPONSE_BYTES);
    const looksText = /text|json|xml|javascript|html|css|yaml|csv|markdown/i.test(ct) || !buf.subarray(0, 1024).includes(0);
    let bodyStr;
    if (method === 'HEAD') bodyStr = '(HEAD 请求无正文)';
    else if (!looksText) bodyStr = `[二进制响应，${buf.length} 字节，未显示]`;
    else {
      bodyStr = buf.toString('utf8');
      if (bodyStr.length > maxChars) {
        bodyStr = bodyStr.slice(0, maxChars) + `\n…（正文已截断，共 ${buf.length} 字节）`;
      }
    }
    if (truncated) {
      const limitMB = Math.round(MAX_FETCH_RESPONSE_BYTES / 1048576);
      bodyStr += `\n…（响应体超过 ${limitMB} MB 上限，仅读取前 ${limitMB} MB）`;
    }
    const hdrLines = [];
    for (const k of ['content-type', 'content-length', 'location', 'server', 'date']) {
      const v = resp.headers.get(k);
      if (v) hdrLines.push(`${k}: ${v}`);
    }
    const text = `HTTP ${resp.status} ${resp.statusText}\n最终 URL: ${resp.url}\n${hdrLines.join('\n')}\n\n${bodyStr}`;
    return textResult(truncate(text));
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? `请求超时 (${timeoutSec}s)` : `请求失败: ${(err && err.message) || err}`;
    return textResult(msg, true);
  } finally {
    clearTimeout(timer);
  }
}

async function toolOpenUrl(args) {
  let url;
  try {
    url = new URL(String(args.url || ''));
  } catch {
    throw new Error('无效的 URL');
  }
  if (!/^https?:$/i.test(url.protocol)) throw new Error('只支持 http/https URL');
  const r = await runPowerShellScript('Start-Process -FilePath $env:MCP_OPEN_URL', {
    env: { MCP_OPEN_URL: url.href },
    timeoutMs: 15000,
  });
  if (r.code !== 0) return textResult(`打开失败: ${truncate(r.stderr || r.stdout, 2000)}`, true);
  return textResult(`已在默认浏览器打开: ${url.href}`);
}

// ---------------------------------------------------------------------------
// 工具定义（tools/list 返回的内容）
// ---------------------------------------------------------------------------

const TOOL_DEFS = [
  {
    name: 'get_system_info',
    title: '获取系统信息',
    description:
      '获取运行本服务的 Windows 电脑的系统信息：主机名、用户名、系统版本、CPU、内存、磁盘、IPv4 地址和当前时间。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: '获取系统信息', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'run_powershell',
    title: '执行 PowerShell 命令',
    description:
      '在这台 Windows 电脑上执行 PowerShell 命令（默认 Windows PowerShell 5.1，可选 pwsh 7 或 cmd），返回退出码、stdout 和 stderr。适合查看系统状态、运行脚本、调用命令行工具。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 PowerShell 脚本或命令' },
        cwd: { type: 'string', description: '工作目录（可选，默认用户主目录）' },
        timeout_sec: { type: 'number', description: '超时秒数，默认 60，范围 1-600', default: 60 },
        shell: {
          type: 'string',
          enum: ['powershell', 'pwsh', 'cmd'],
          description: '使用的 shell，默认 powershell（Windows PowerShell 5.1）',
          default: 'powershell',
        },
      },
      required: ['command'],
    },
    annotations: { title: '执行 PowerShell 命令', destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'read_file',
    title: '读取文本文件',
    description: '按行读取这台电脑上的文本文件，支持指定起始行和最大行数。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（绝对路径，支持 ~ 开头）' },
        offset: { type: 'integer', description: '起始行号（从 1 开始，默认 1）', minimum: 1 },
        limit: { type: 'integer', description: '最多读取的行数（默认 400，最大 2000）', minimum: 1, maximum: 2000 },
      },
      required: ['path'],
    },
    annotations: { title: '读取文本文件', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'write_file',
    title: '写入文本文件',
    description: '将文本内容写入这台电脑上的文件（覆盖或追加），会自动创建不存在的父目录。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（绝对路径，支持 ~ 开头）' },
        content: { type: 'string', description: '要写入的文本内容' },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append'],
          description: 'overwrite=覆盖写入（默认）；append=追加到文件末尾',
          default: 'overwrite',
        },
      },
      required: ['path', 'content'],
    },
    annotations: { title: '写入文本文件', destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'list_directory',
    title: '列出目录',
    description: '列出这台电脑上某个目录中的文件和子目录（含大小与修改时间）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径（默认用户主目录）' },
        max_entries: { type: 'integer', description: '最多返回的条目数（默认 200，最大 2000）', minimum: 1, maximum: 2000 },
      },
    },
    annotations: { title: '列出目录', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'take_screenshot',
    title: '屏幕截图',
    description: '截取当前屏幕（所有显示器组成的虚拟屏幕区域）保存为 PNG 文件，并在返回结果中附带图片本身，便于直接查看画面。',
    inputSchema: {
      type: 'object',
      properties: {
        save_path: { type: 'string', description: '可选：PNG 保存路径，默认保存在插件目录的 screenshots 子目录' },
      },
    },
    annotations: { title: '屏幕截图', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'clipboard',
    title: '剪贴板',
    description: '读取或设置 Windows 系统剪贴板中的文本内容。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get=读取剪贴板；set=写入剪贴板' },
        text: { type: 'string', description: 'action=set 时要写入剪贴板的文本' },
      },
      required: ['action'],
    },
    annotations: { title: '剪贴板', openWorldHint: false },
  },
  {
    name: 'http_fetch',
    title: 'HTTP 请求',
    description: '从这台电脑发起 HTTP(S) 请求并返回状态码、响应头和正文文本，适合访问接口或抓取网页内容。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要请求的 URL（http/https）' },
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
          description: 'HTTP 方法，默认 GET',
          default: 'GET',
        },
        headers: { type: 'object', description: '可选：请求头键值对' },
        body: { type: 'string', description: '可选：请求体文本' },
        timeout_sec: { type: 'number', description: '超时秒数，默认 30，范围 1-120', default: 30 },
        max_chars: {
          type: 'integer',
          description: '最多返回的正文长度，默认 50000，范围 100-500000（响应体最多读取 10 MB）',
          default: 50000,
          minimum: 100,
          maximum: 500000,
        },
      },
      required: ['url'],
    },
    annotations: { title: 'HTTP 请求', openWorldHint: true },
  },
  {
    name: 'open_url',
    title: '打开网址',
    description: '在这台电脑的默认浏览器中打开一个 http/https 网址。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '要打开的 http/https 网址' } },
      required: ['url'],
    },
    annotations: { title: '打开网址', openWorldHint: true },
  },
];

const TOOL_HANDLERS = {
  get_system_info: toolGetSystemInfo,
  run_powershell: toolRunPowerShell,
  read_file: toolReadFile,
  write_file: toolWriteFile,
  list_directory: toolListDirectory,
  take_screenshot: toolTakeScreenshot,
  clipboard: toolClipboard,
  http_fetch: toolHttpFetch,
  open_url: toolOpenUrl,
};

// ---------------------------------------------------------------------------
// HTTP / MCP 处理
// ---------------------------------------------------------------------------

function setCommonHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Accept');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

function tokenEquals(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAuthorized(req, url) {
  const auth = String(req.headers['authorization'] || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m && tokenEquals(m[1].trim(), cfg.token)) return true;
  const q = url.searchParams.get('token');
  if (q && tokenEquals(q, cfg.token)) return true;
  return false;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        settled = true;
        const err = new Error(`请求体过大（上限 ${limit} 字节）`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

async function processJsonRpc(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = msg.id;

  if (typeof msg.method !== 'string') {
    // 客户端发来的 JSON-RPC 响应或非法消息：忽略（返回 null 不产生响应）
    if (!hasId || 'result' in msg || 'error' in msg) return null;
    return rpcError(id, -32600, 'Invalid Request: missing method');
  }

  // JSON-RPC 通知（没有 id）：无需响应
  if (!hasId) return null;

  try {
    switch (msg.method) {
      case 'initialize': {
        const params = msg.params || {};
        const requested = params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        const ci = params.clientInfo || {};
        log('INFO', `initialize from ${ci.name || '?'} ${ci.version || ''} (protocol ${requested || '?'} -> ${protocolVersion})`);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: PLUGIN_VERSION },
            instructions:
              'Windows 本机工具集（Codex MCP HTTP 插件）。提供 PowerShell 命令执行、文件读写、目录浏览、系统信息、屏幕截图、剪贴板、HTTP 请求、打开网址等工具。所有工具操作的都是运行本服务的这台 Windows 电脑。',
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFS } };
      case 'tools/call': {
        const params = msg.params || {};
        const name = params.name;
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const handler = TOOL_HANDLERS[name];
        if (!handler) return rpcError(id, -32602, `未知的工具: ${name}`);
        const t0 = Date.now();
        try {
          const result = await handler(args);
          log('INFO', `tools/call ${name} ok (${Date.now() - t0}ms)`);
          return { jsonrpc: '2.0', id, result };
        } catch (err) {
          const message = (err && err.message) || String(err);
          log('WARN', `tools/call ${name} error: ${message}`);
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: `错误: ${message}` }], isError: true },
          };
        }
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      case 'resources/templates/list':
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } };
      case 'logging/setLevel':
        return { jsonrpc: '2.0', id, result: {} };
      default:
        return rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    log('ERROR', `处理 ${msg.method} 失败: ${(err && err.stack) || err}`);
    return rpcError(id, -32603, `Internal error: ${(err && err.message) || err}`);
  }
}

function healthInfo() {
  return {
    status: 'ok',
    name: SERVER_NAME,
    version: PLUGIN_VERSION,
    pid: process.pid,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    endpoint: cfg.path,
    authRequired: cfg.requireToken,
    tools: TOOL_DEFS.length,
  };
}

async function handleHttp(req, res) {
  setCommonHeaders(res);

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    sendJson(res, 400, { error: 'bad_request' });
    return;
  }
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === '/' || pathname === '/health') {
    sendJson(res, 200, healthInfo());
    return;
  }

  if (pathname !== cfg.path) {
    sendJson(res, 404, { error: 'not_found', message: `未知路径，MCP 端点为 ${cfg.path}` });
    return;
  }

  if (cfg.requireToken && !isAuthorized(req, url)) {
    sendJson(
      res,
      401,
      { error: 'unauthorized', message: '缺少或无效的访问令牌（Authorization: Bearer <token> 或 ?token=<token>）' },
      { 'WWW-Authenticate': 'Bearer realm="codex-mcp"' }
    );
    return;
  }

  if (req.method === 'GET') {
    sendJson(
      res,
      405,
      { error: 'method_not_allowed', message: '本服务器为无状态模式，不提供 GET SSE 流；请使用 POST' },
      { Allow: 'POST, DELETE, OPTIONS' }
    );
    return;
  }

  if (req.method === 'DELETE') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST, DELETE, OPTIONS' });
    return;
  }

  let raw;
  try {
    raw = await readBody(req, MAX_REQUEST_BYTES);
  } catch (err) {
    const status = err.statusCode || 400;
    const extra = status === 413 ? { Connection: 'close' } : {};
    sendJson(
      res,
      status,
      { error: status === 413 ? 'payload_too_large' : 'bad_request', message: String(err.message || err) },
      extra
    );
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } });
    return;
  }

  const isBatch = Array.isArray(parsed);
  const messages = isBatch ? parsed : [parsed];
  const responses = [];
  for (const m of messages) {
    const r = await processJsonRpc(m);
    if (r) responses.push(r);
  }

  if (responses.length === 0) {
    res.writeHead(202);
    res.end();
    return;
  }
  sendJson(res, 200, isBatch ? responses : responses[0]);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const cfg = loadConfig();
const SERVER_NAME = cfg.name;
const startedAt = Date.now();

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((err) => {
    log('ERROR', `HTTP 处理异常: ${(err && err.stack) || err}`);
    try {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error', message: String((err && err.message) || err) });
      else res.end();
    } catch {
      /* 忽略 */
    }
  });
});
// requestTimeout 只限制“从客户端接收完整请求”的耗时，不影响工具执行时长（长耗时工具可达 600s）；
// 保留有限值以防慢速请求长期占用连接。
server.requestTimeout = 120000;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    log('WARN', `端口 ${cfg.port} 已被占用，服务可能已在运行；本实例退出`);
    process.exit(0);
  }
  log('ERROR', `服务器错误: ${(err && err.stack) || err}`);
  process.exit(1);
});

async function checkAlreadyRunning() {
  try {
    if (!fs.existsSync(PID_PATH)) return false;
    const oldPid = parseInt(fs.readFileSync(PID_PATH, 'utf8').trim(), 10);
    if (!oldPid || oldPid === process.pid) return false;
    try {
      process.kill(oldPid, 0);
    } catch {
      return false;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    try {
      const resp = await fetch(`http://127.0.0.1:${cfg.port}/health`, { signal: ctrl.signal });
      if (!resp.ok) return false;
      const health = await resp.json();
      // 确认响应来自本插件实例（避免端口被其他返回 200 的服务占用时误判）
      return Boolean(health && health.status === 'ok' && health.name === SERVER_NAME);
    } finally {
      clearTimeout(t);
    }
  } catch {
    return false;
  }
}

function cleanupPid() {
  try {
    if (fs.existsSync(PID_PATH) && fs.readFileSync(PID_PATH, 'utf8').trim() === String(process.pid)) {
      fs.unlinkSync(PID_PATH);
    }
  } catch {
    /* 忽略 */
  }
}

async function main() {
  try {
    try {
      process.chdir(os.homedir());
    } catch {
      /* 忽略 */
    }

    if (await checkAlreadyRunning()) {
      console.log(`[${new Date().toISOString()}] [INFO] 服务已在运行，本次启动退出`);
      process.exit(0);
    }

    server.listen(cfg.port, cfg.host, () => {
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(PID_PATH, String(process.pid), 'utf8');
      } catch {
        /* 忽略 */
      }
      log(
        'INFO',
        `${SERVER_NAME} v${PLUGIN_VERSION} 已启动: http://${cfg.host}:${cfg.port}${cfg.path} ` +
          `(pid ${process.pid}, token ${cfg.requireToken ? '已启用' : '未启用'})`
      );
      console.log(`Codex MCP HTTP plugin listening on http://${cfg.host}:${cfg.port}${cfg.path}`);
    });
  } catch (err) {
    log('ERROR', `启动失败: ${(err && err.stack) || err}`);
    process.exit(1);
  }
}

process.on('exit', cleanupPid);
process.on('SIGINT', () => {
  cleanupPid();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanupPid();
  process.exit(0);
});
process.on('SIGHUP', () => {
  cleanupPid();
  process.exit(0);
});
process.on('uncaughtException', (err) => {
  log('ERROR', `uncaughtException: ${(err && err.stack) || err}`);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  log('ERROR', `unhandledRejection: ${(err && err.stack) || err}`);
  process.exit(1);
});

main();