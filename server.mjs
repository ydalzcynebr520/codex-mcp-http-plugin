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
import https from 'node:https';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLUGIN_VERSION = '1.2.0';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.join(__dirname, 'config.json');
const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'server.log');
const PID_PATH = path.join(DATA_DIR, 'server.pid');
const SHOTS_DIR = path.join(__dirname, 'screenshots');
const CODEX_TASKS_DIR = path.join(DATA_DIR, 'codex-tasks');
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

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

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function normalizePort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function buildDefaultLanConfig() {
  return {
    enabled: false,
    port: 8766,
    pfxPath: 'certs/lan-server.pfx',
    pfxPassphrase: '',
  };
}

function buildDefaultConfig() {
  return {
    name: 'codex-http-tools',
    host: '127.0.0.1',
    port: 8765,
    path: '/mcp',
    requireToken: true,
    token: crypto.randomBytes(24).toString('hex'),
    maxOutputChars: 200000,
    lan: buildDefaultLanConfig(),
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
  const rawHost = String(cfg.host || '127.0.0.1').trim() || '127.0.0.1';
  if (!isLoopbackHost(rawHost)) {
    log('WARN', `config.json 中的 host=${JSON.stringify(rawHost)} 不是回环地址，HTTP 监听已强制改为 127.0.0.1；如需局域网访问请运行 install.ps1 -EnableLan 启用 HTTPS 局域网监听`);
    cfg.host = '127.0.0.1';
    if (raw && raw.host !== undefined) needWrite = true;
  } else {
    cfg.host = rawHost;
  }
  const portNum = Number(cfg.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    if (raw && raw.port !== undefined) log('WARN', `config.json 中的 port 无效 (${JSON.stringify(raw.port)})，改用 8765`);
    cfg.port = 8765;
  } else {
    cfg.port = portNum;
  }
  const rawLan = raw && raw.lan && typeof raw.lan === 'object' && !Array.isArray(raw.lan) ? raw.lan : {};
  cfg.lan = { ...buildDefaultLanConfig(), ...rawLan };
  cfg.lan.enabled = cfg.lan.enabled === true;
  let lanPort = normalizePort(cfg.lan.port, 8766);
  if (lanPort === cfg.port) {
    lanPort = cfg.port === 8766 ? 8767 : 8766;
    if (raw && raw.lan !== undefined) log('WARN', `config.json 中的 lan.port 与 port 冲突，已改用 ${lanPort}`);
    needWrite = true;
  }
  cfg.lan.port = lanPort;
  cfg.lan.pfxPath = String(cfg.lan.pfxPath || 'certs/lan-server.pfx');
  cfg.lan.pfxPassphrase = String(cfg.lan.pfxPassphrase || '');
  if (cfg.lan.enabled && !cfg.lan.pfxPassphrase) {
    cfg.lan.pfxPassphrase = crypto.randomBytes(16).toString('hex');
    needWrite = true;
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
    const hasStdin = options.stdin !== undefined && options.stdin !== null;
    try {
      child = spawn(exe, args, {
        cwd: options.cwd || os.homedir(),
        env: options.env || process.env,
        windowsHide: true,
        windowsVerbatimArguments: !!options.verbatimArgs,
        stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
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

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {});
      try {
        child.stdin.end(options.stdin);
      } catch {
        /* 子进程提前退出时忽略 */
      }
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

    const timeoutMs = options.timeoutMs === 0 ? 0 : (options.timeoutMs || 60000);
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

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
      const decode = (buf) => {
        if (options.encoding) {
          try { return new TextDecoder(options.encoding).decode(buf); } catch { /* fall through */ }
        }
        try {
          return new TextDecoder('utf-8', { fatal: true }).decode(buf);
        } catch {
          try { return new TextDecoder('gbk').decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
        }
      };
      resolve({
        code,
        stdout: decode(Buffer.concat(outChunks)),
        stderr: decode(Buffer.concat(errChunks)),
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
// Codex CLI 集成（任务、会话与状态）
// ---------------------------------------------------------------------------

const CODEX_SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');
const CODEX_ARCHIVED_SESSIONS_DIR = path.join(CODEX_HOME, 'archived_sessions');
const CODEX_SESSION_INDEX_PATH = path.join(CODEX_HOME, 'session_index.jsonl');
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

let cachedCodexInfo = null;

function isExecutableFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      throw err;
    }
  }
}

function quoteCmdArg(s) {
  s = String(s);
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return '"' + s.replace(/"/g, '\\"') + '"';
}

async function findCodexExe(force = false) {
  if (!force && cachedCodexInfo && isExecutableFile(cachedCodexInfo.exe)) return cachedCodexInfo;

  const candidates = [];
  const add = (p, source) => {
    if (p && typeof p === 'string') candidates.push({ exe: p.trim(), source });
  };

  add(process.env.CODEX_EXE, 'env:CODEX_EXE');
  add(process.env.CODEX_CLI_PATH, 'env:CODEX_CLI_PATH');
  if (typeof cfg !== 'undefined' && cfg && cfg.codexExe) {
    try { add(expandPath(cfg.codexExe), 'config.json:codexExe'); } catch { /* 忽略无效配置路径 */ }
  }

  try {
    const whereCmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const whereArgs = process.platform === 'win32' ? ['codex'] : ['codex'];
    const r = await runProcess(whereCmd, whereArgs, { timeoutMs: 5000 });
    if (r.code === 0) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const p = line.trim();
        if (p) add(p, 'PATH');
      }
    }
  } catch { /* 忽略 */ }

  if (process.platform === 'win32') {
    const psScript = [
      "$ErrorActionPreference='SilentlyContinue';",
      "$pkg = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1;",
      "if ($pkg) {",
      "  $candidates = @(",
      "    (Join-Path $pkg.InstallLocation 'app\\resources\\codex.exe'),",
      "    (Join-Path $pkg.InstallLocation 'app\\codex.exe')",
      "  );",
      "  foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { [Console]::Out.Write($c); break } }",
      "}",
    ].join(' ');
    try {
      const r = await runPowerShellScript(psScript, { timeoutMs: 12000 });
      const p = r.stdout.trim();
      if (p) add(p, 'WindowsApps:OpenAI.Codex');
    } catch { /* 忽略 */ }

    if (process.env.APPDATA) add(path.join(process.env.APPDATA, 'npm', 'codex.cmd'), 'npm');
    if (process.env.LOCALAPPDATA) {
      add(path.join(process.env.LOCALAPPDATA, 'Programs', 'codex', 'codex.exe'), 'local-install');
      add(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'codex.exe'), 'WindowsApps');
    }
  } else {
    for (const p of ['/usr/local/bin/codex', '/usr/bin/codex', '/opt/homebrew/bin/codex']) add(p, 'common-path');
  }

  for (const c of candidates) {
    if (isExecutableFile(c.exe)) {
      cachedCodexInfo = c;
      return c;
    }
  }

  throw new Error(
    '未找到 Codex CLI 可执行文件。请确认已安装 Codex Desktop/CLI，或在 config.json 设置 "codexExe" 或环境变量 CODEX_EXE。'
  );
}

async function runCodexCli(args, options = {}) {
  const info = await findCodexExe();
  let exe = info.exe;
  let finalArgs = args;
  let verbatimArgs = false;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
    exe = CMD_EXE;
    const cmdLine = [info.exe, ...args].map(quoteCmdArg).join(' ');
    finalArgs = ['/d', '/s', '/c', `"${cmdLine}"`];
    verbatimArgs = true;
  }
  return runProcess(exe, finalArgs, {
    cwd: options.cwd || os.homedir(),
    env: options.env || process.env,
    timeoutMs: options.timeoutMs ?? 120000,
    stdin: options.stdin,
    verbatimArgs,
  });
}

function validateTaskId(taskId) {
  const id = String(taskId || '').trim();
  if (!/^[A-Za-z0-9._-]{3,128}$/.test(id)) throw new Error('无效的 task_id');
  return id;
}

function taskMetaPath(taskId) {
  return path.join(CODEX_TASKS_DIR, `${validateTaskId(taskId)}.json`);
}

function taskLogPath(meta) {
  return path.join(CODEX_TASKS_DIR, meta.log_file || `${meta.task_id}.jsonl`);
}

function normalizeTaskRequest(args, opts = {}) {
  const forBackground = !!opts.forBackground;
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) throw new Error('缺少 prompt（要交给 Codex 执行的任务说明）');
  if (prompt.length > 500000) throw new Error('prompt 过长（最多 500000 字符）');

  let sessionId = '';
  if (args.session_id !== undefined && args.session_id !== null && String(args.session_id).trim() !== '') {
    sessionId = String(args.session_id).trim();
    if (sessionId.length > 200 || sessionId.startsWith('-') || /[\r\n\0]/.test(sessionId)) {
      throw new Error('无效的 session_id');
    }
  }

  let cwd = '';
  if (args.cwd !== undefined && args.cwd !== null && String(args.cwd).trim() !== '') {
    cwd = expandPath(String(args.cwd));
    let st;
    try { st = fs.statSync(cwd); } catch { throw new Error(`cwd 不存在: ${cwd}`); }
    if (!st.isDirectory()) throw new Error(`cwd 不是目录: ${cwd}`);
  } else if (sessionId) {
    try {
      const resolvedId = resolveSessionId(sessionId);
      const meta = readSessionMetaFromFile(findSessionFile(resolvedId));
      if (meta && meta.cwd) cwd = meta.cwd;
    } catch { /* 忽略：无法定位旧会话目录时使用默认目录 */ }
  }
  if (!cwd) cwd = os.homedir();

  const model = args.model ? String(args.model).trim() : '';
  if (model && (model.length > 200 || model.startsWith('-') || /[\r\n\0]/.test(model))) throw new Error('无效的 model');

  const effort = args.effort ? String(args.effort).trim() : '';
  if (effort && (effort.length > 40 || effort.startsWith('-') || /[\r\n\0]/.test(effort))) throw new Error('无效的 effort');

  const sandbox = args.sandbox ? String(args.sandbox).trim() : '';
  if (sandbox && !SANDBOX_MODES.has(sandbox)) {
    throw new Error(`无效的 sandbox: ${sandbox}（可选 read-only / workspace-write / danger-full-access）`);
  }

  const defaultTimeout = forBackground ? 1800 : 180;
  const maxTimeout = forBackground ? 86400 : 600;
  const rawTimeout = Number(args.timeout_sec);
  const timeoutSec = clamp(Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : defaultTimeout, 1, maxTimeout);

  return {
    prompt,
    cwd,
    model,
    effort,
    sandbox,
    timeoutSec,
    sessionId,
    skipGit: args.skip_git_repo_check !== false,
    fullAuto: args.full_auto === true,
  };
}

function buildCodexExecArgs(req, outputLastPath = '') {
  const args = req.sessionId ? ['exec', 'resume', '--json'] : ['exec', '--json'];
  if (req.skipGit) args.push('--skip-git-repo-check');
  if (req.model) args.push('--model', req.model);
  if (!req.sessionId) {
    args.push('-C', req.cwd);
    if (req.sandbox) args.push('-s', req.sandbox);
  }
  if (req.effort) args.push('--effort', req.effort);
  if (req.fullAuto) args.push('--dangerously-bypass-approvals-and-sandbox');
  if (outputLastPath) args.push('-o', outputLastPath);
  if (req.sessionId) args.push(req.sessionId);
  return args;
}

function parseCodexJsonl(text) {
  const out = {
    thread_id: null,
    final_message: '',
    messages: [],
    usage: null,
    completed: false,
    failed: false,
    errors: [],
    event_count: 0,
    command_count: 0,
  };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    out.event_count++;
    if (evt.type === 'thread.started' && evt.thread_id) {
      out.thread_id = String(evt.thread_id);
    } else if (evt.type === 'item.completed' && evt.item) {
      const item = evt.item;
      if (item.type === 'agent_message') {
        const msg = String(item.text || '').trim();
        if (msg) {
          out.messages.push(msg);
          if (out.messages.length > 50) out.messages.shift();
          out.final_message = msg;
        }
      } else if (item.type === 'command_execution') {
        out.command_count++;
      } else if (item.type === 'error') {
        out.failed = true;
        out.errors.push(String(item.message || item.text || 'Codex item error'));
      }
    } else if (evt.type === 'turn.completed') {
      out.completed = true;
      if (evt.usage) out.usage = evt.usage;
    } else if (evt.type === 'turn.failed') {
      out.failed = true;
      const err = evt.error;
      out.errors.push(String((err && (err.message || err)) || 'turn.failed'));
    } else if (evt.type === 'error') {
      out.failed = true;
      out.errors.push(String(evt.message || evt.error || JSON.stringify(evt)));
    }
  }
  return out;
}

function readLogFileSummary(logPath) {
  let text = '';
  try {
    const st = fs.statSync(logPath);
    if (st.size <= 2 * 1024 * 1024) {
      text = fs.readFileSync(logPath, 'utf8');
    } else {
      const fd = fs.openSync(logPath, 'r');
      try {
        const head = Buffer.alloc(128 * 1024);
        const n1 = fs.readSync(fd, head, 0, head.length, 0);
        const tail = Buffer.alloc(1024 * 1024);
        const n2 = fs.readSync(fd, tail, 0, tail.length, Math.max(0, st.size - tail.length));
        text = head.subarray(0, n1).toString('utf8') + '\n' + tail.subarray(0, n2).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return parseCodexJsonl('');
  }
  return parseCodexJsonl(text);
}

function readFileTail(file, maxChars) {
  const limit = clamp(Number(maxChars) || 4000, 0, 50000);
  if (limit <= 0) return '';
  try {
    const st = fs.statSync(file);
    const bytes = Math.min(st.size, limit * 4 + 4096);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = fs.readSync(fd, buf, 0, bytes, Math.max(0, st.size - bytes));
      let s = buf.subarray(0, n).toString('utf8');
      if (st.size > bytes) s = '…（仅显示日志末尾）\n' + s;
      return s.length > limit ? s.slice(-limit) : s;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function killProcessTreeAsync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { code: 0, stdout: '', stderr: '' };
  if (process.platform === 'win32') {
    return runProcess('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 10000 });
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ } }
  await sleep(500);
  if (pidAlive(pid)) {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  }
  return { code: 0, stdout: '', stderr: '' };
}

function loadTaskMeta(taskId) {
  const p = taskMetaPath(taskId);
  if (!fs.existsSync(p)) throw new Error(`任务不存在: ${taskId}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function listTaskMetas() {
  fs.mkdirSync(CODEX_TASKS_DIR, { recursive: true });
  const out = [];
  for (const ent of fs.readdirSync(CODEX_TASKS_DIR, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(CODEX_TASKS_DIR, ent.name), 'utf8'));
      if (m && m.task_id) out.push(m);
    } catch { /* 忽略损坏的任务元数据 */ }
  }
  return out;
}

async function refreshTaskMeta(meta) {
  if (!meta || meta.status !== 'running') return meta;

  let changed = false;
  const logPath = taskLogPath(meta);
  const parsed = readLogFileSummary(logPath);
  if (parsed.thread_id && meta.thread_id !== parsed.thread_id) {
    meta.thread_id = parsed.thread_id;
    changed = true;
  }

  const now = Date.now();
  const createdAt = Date.parse(meta.created_at || '');
  const elapsedMs = Number.isFinite(createdAt) ? now - createdAt : 0;
  const deadlineMs = Number(meta.timeout_sec || 0) * 1000;
  const timedOut = deadlineMs > 0 && elapsedMs > deadlineMs;

  if (meta.cancelled) {
    meta.status = 'cancelled';
    meta.finished_at = meta.finished_at || new Date().toISOString();
    meta.updated_at = meta.finished_at;
    changed = true;
  } else if (parsed.completed) {
    meta.status = 'completed';
    meta.exit_code = 0;
    meta.finished_at = new Date().toISOString();
    meta.updated_at = meta.finished_at;
    changed = true;
  } else if (timedOut && pidAlive(meta.pid)) {
    try { await killProcessTreeAsync(meta.pid); } catch { /* 忽略 */ }
    meta.status = 'timed_out';
    meta.finished_at = new Date().toISOString();
    meta.updated_at = meta.finished_at;
    meta.error = `任务超过 ${meta.timeout_sec}s 超时限制，已终止`;
    changed = true;
  } else if (!pidAlive(meta.pid)) {
    meta.status = 'failed';
    meta.finished_at = new Date().toISOString();
    meta.updated_at = meta.finished_at;
    const lastErr = parsed.errors.length ? parsed.errors[parsed.errors.length - 1] : null;
    meta.error = lastErr || 'Codex 进程已退出，但未记录 turn.completed 完成事件';
    changed = true;
  }

  if (changed) {
    try { atomicWriteJson(taskMetaPath(meta.task_id), meta); } catch { /* 忽略持久化失败 */ }
  }
  return meta;
}

function readTaskLastMessage(meta) {
  try {
    if (meta && meta.last_file) {
      return fs.readFileSync(path.join(CODEX_TASKS_DIR, meta.last_file), 'utf8').trim();
    }
  } catch { /* 忽略 */ }
  return '';
}

function buildTaskSummary(meta, parsed) {
  const createdAt = Date.parse(meta.created_at || '');
  const endAt = Date.parse(meta.finished_at || '') || Date.now();
  return {
    task_id: meta.task_id,
    status: meta.status,
    session_id: parsed.thread_id || meta.thread_id || meta.resume_session_id || null,
    pid: meta.pid ?? null,
    pid_alive: pidAlive(meta.pid),
    cwd: meta.cwd || null,
    model: meta.model || null,
    resume_session_id: meta.resume_session_id || null,
    created_at: meta.created_at || null,
    updated_at: meta.updated_at || null,
    finished_at: meta.finished_at || null,
    elapsed_sec: Number.isFinite(createdAt) ? Math.round(((meta.status === 'running' ? Date.now() : endAt) - createdAt) / 100) / 10 : null,
    timeout_sec: meta.timeout_sec ?? null,
    prompt_preview: meta.prompt_preview || '',
    usage: parsed.usage || null,
    final_message: parsed.final_message || readTaskLastMessage(meta) || '',
    errors: parsed.errors.slice(-5),
    command_count: parsed.command_count,
    log_file: meta.log_file || null,
  };
}

async function toolCodexRunTask(args) {
  const req = normalizeTaskRequest(args, { forBackground: false });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-run-'));
  const outputLastPath = path.join(tmpDir, 'last-message.txt');
  const cliArgs = buildCodexExecArgs(req, outputLastPath);
  const started = Date.now();
  let r;
  let lastFromFile = '';
  try {
    r = await runCodexCli(cliArgs, {
      cwd: req.cwd,
      stdin: req.prompt,
      timeoutMs: Math.round(req.timeoutSec * 1000),
    });
    try {
      if (fs.existsSync(outputLastPath)) lastFromFile = fs.readFileSync(outputLastPath, 'utf8').trim();
    } catch { /* 忽略 */ }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  const parsed = parseCodexJsonl(r.stdout);
  if (!parsed.final_message && lastFromFile) parsed.final_message = lastFromFile;
  const errors = [...parsed.errors];
  if (r.timedOut) errors.push(`任务在 ${req.timeoutSec}s 后超时并已终止`);
  if (r.stderr && r.code !== 0 && !errors.length) {
    const tail = r.stderr.trim().slice(-1200);
    if (tail) errors.push(tail);
  }
  const ok = r.code === 0 && !r.timedOut && !parsed.failed;
  const summary = {
    ok,
    status: r.timedOut ? 'timed_out' : (ok ? 'completed' : 'failed'),
    exit_code: r.code,
    session_id: parsed.thread_id || req.sessionId || null,
    cwd: req.cwd,
    model: req.model || null,
    resume_session_id: req.sessionId || null,
    elapsed_ms: Date.now() - started,
    usage: parsed.usage,
    command_count: parsed.command_count,
    final_message: parsed.final_message,
    errors: errors.slice(-5),
    stdout_truncated: r.stdoutTruncated,
    stderr_truncated: r.stderrTruncated,
  };
  if (req.sandbox && !req.sessionId) summary.sandbox = req.sandbox;
  if (req.sandbox && req.sessionId) {
    summary.note = 'codex exec resume 不支持 sandbox 参数，已沿用会话设置；如需更改沙箱请新建会话或使用 full_auto。';
  }
  return textResult(truncate(JSON.stringify(summary, null, 2)), !ok);
}

async function waitForThreadId(logPath, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const parsed = readLogFileSummary(logPath);
    if (parsed.thread_id) return parsed.thread_id;
    await sleep(150);
  }
  return null;
}

async function toolCodexStartTask(args) {
  const req = normalizeTaskRequest(args, { forBackground: true });
  const info = await findCodexExe();
  fs.mkdirSync(CODEX_TASKS_DIR, { recursive: true });

  const taskId = `ctask_${timestampForFile().replace(/[-]/g, '')}_${crypto.randomBytes(3).toString('hex')}`;
  const logFile = `${taskId}.jsonl`;
  const lastFile = `${taskId}.last.txt`;
  const logPath = path.join(CODEX_TASKS_DIR, logFile);
  const lastPath = path.join(CODEX_TASKS_DIR, lastFile);
  const metaPath = taskMetaPath(taskId);
  const nowIso = new Date().toISOString();
  const cliArgs = buildCodexExecArgs(req, lastPath);

  let exe = info.exe;
  let finalArgs = cliArgs;
  let verbatimArgs = false;
  let promptFile = null;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
    promptFile = path.join(CODEX_TASKS_DIR, `${taskId}.prompt.txt`);
    fs.writeFileSync(promptFile, req.prompt, 'utf8');
    const cmdLine = [info.exe, ...cliArgs].map(quoteCmdArg).join(' ');
    exe = CMD_EXE;
    finalArgs = ['/d', '/s', '/c', `"${cmdLine} < "${promptFile}""`];
    verbatimArgs = true;
  }

  const meta = {
    task_id: taskId,
    status: 'running',
    pid: null,
    thread_id: req.sessionId || null,
    created_at: nowIso,
    updated_at: nowIso,
    finished_at: null,
    cwd: req.cwd,
    model: req.model || null,
    sandbox: req.sessionId ? null : (req.sandbox || null),
    effort: req.effort || null,
    resume_session_id: req.sessionId || null,
    full_auto: req.fullAuto,
    timeout_sec: req.timeoutSec,
    prompt_preview: req.prompt.replace(/\s+/g, ' ').slice(0, 200),
    log_file: logFile,
    last_file: lastFile,
    exit_code: null,
    cancelled: false,
  };

  let child;
  let spawnErr = null;
  let fd = null;
  try {
    fd = fs.openSync(logPath, 'a');
    child = spawn(exe, finalArgs, {
      cwd: req.cwd,
      env: process.env,
      detached: !verbatimArgs,
      windowsHide: true,
      windowsVerbatimArguments: verbatimArgs,
      stdio: [promptFile ? 'ignore' : 'pipe', fd, fd],
    });
    child.on('error', (err) => {
      spawnErr = err;
      meta.status = 'failed';
      meta.error = String((err && err.message) || err);
      meta.updated_at = new Date().toISOString();
      meta.finished_at = meta.updated_at;
      try { atomicWriteJson(metaPath, meta); } catch { /* 忽略 */ }
    });
  } catch (err) {
    spawnErr = err;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
  }

  if (!child || spawnErr) {
    meta.status = 'failed';
    meta.error = String((spawnErr && spawnErr.message) || spawnErr || '无法启动 Codex 进程');
    meta.updated_at = new Date().toISOString();
    meta.finished_at = meta.updated_at;
    atomicWriteJson(metaPath, meta);
    return textResult(JSON.stringify({ ok: false, task_id: taskId, error: meta.error }, null, 2), true);
  }

  meta.pid = Number.isInteger(child.pid) ? child.pid : null;
  if (!promptFile && child.stdin) {
    child.stdin.on('error', () => {});
    try { child.stdin.end(req.prompt); } catch { /* 忽略 */ }
  }
  child.unref();
  atomicWriteJson(metaPath, meta);

  await sleep(120);
  if (spawnErr || !meta.pid) {
    await refreshTaskMeta(meta);
    return textResult(JSON.stringify({ ok: false, task_id: taskId, error: meta.error || 'Codex 进程启动失败', log_file: path.relative(__dirname, logPath) }, null, 2), true);
  }

  if (!req.sessionId) {
    const threadId = await waitForThreadId(logPath, 2500);
    if (threadId) {
      meta.thread_id = threadId;
      meta.updated_at = new Date().toISOString();
      try { atomicWriteJson(metaPath, meta); } catch { /* 忽略 */ }
    }
  }

  return textResult(JSON.stringify({
    ok: true,
    task_id: taskId,
    status: meta.status,
    pid: meta.pid,
    session_id: meta.thread_id || null,
    cwd: req.cwd,
    model: req.model || null,
    timeout_sec: req.timeoutSec,
    log_file: path.relative(__dirname, logPath),
    message: '后台任务已创建，请使用 codex_task_status 查看进度；用 codex_task_cancel 取消。',
  }, null, 2));
}

async function toolCodexTaskStatus(args) {
  const taskId = validateTaskId(args.task_id);
  const meta = loadTaskMeta(taskId);
  await refreshTaskMeta(meta);
  const parsed = readLogFileSummary(taskLogPath(meta));
  const summary = buildTaskSummary(meta, parsed);
  const tailChars = args.tail_chars === undefined ? 4000 : clamp(Number(args.tail_chars) || 0, 0, 50000);
  summary.log_tail = readFileTail(taskLogPath(meta), tailChars);
  if (meta.error) summary.error = meta.error;
  return textResult(truncate(JSON.stringify(summary, null, 2)));
}

async function toolCodexTaskList(args) {
  const limit = clamp(Number(args.limit) || 20, 1, 100);
  const statusFilter = args.status ? String(args.status).trim() : '';
  const all = listTaskMetas();
  for (const meta of all) {
    if (meta.status === 'running') {
      try { await refreshTaskMeta(meta); } catch { /* 忽略单个任务刷新失败 */ }
    }
  }
  all.sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0));
  const filtered = statusFilter ? all.filter((m) => m.status === statusFilter) : all;
  const tasks = filtered.slice(0, limit).map((m) => ({
    task_id: m.task_id,
    status: m.status,
    session_id: m.thread_id || m.resume_session_id || null,
    pid: m.pid ?? null,
    pid_alive: pidAlive(m.pid),
    cwd: m.cwd || null,
    model: m.model || null,
    created_at: m.created_at || null,
    updated_at: m.updated_at || null,
    finished_at: m.finished_at || null,
    prompt_preview: m.prompt_preview || '',
    error: m.error || null,
  }));
  const counts = {};
  for (const m of all) counts[m.status] = (counts[m.status] || 0) + 1;
  return textResult(truncate(JSON.stringify({ total: all.length, matched: filtered.length, counts, tasks }, null, 2)));
}

async function toolCodexTaskCancel(args) {
  const taskId = validateTaskId(args.task_id);
  const meta = loadTaskMeta(taskId);
  const wasRunning = meta.status === 'running';
  if (wasRunning) {
    if (pidAlive(meta.pid)) {
      await killProcessTreeAsync(meta.pid);
    }
    meta.cancelled = true;
    meta.status = 'cancelled';
    meta.updated_at = new Date().toISOString();
    meta.finished_at = meta.updated_at;
    atomicWriteJson(taskMetaPath(taskId), meta);
  }
  const parsed = readLogFileSummary(taskLogPath(meta));
  const summary = buildTaskSummary(meta, parsed);
  summary.ok = true;
  summary.was_running = wasRunning;
  summary.cancelled = meta.status === 'cancelled';
  summary.message = wasRunning ? '已发送终止请求并标记任务为 cancelled。' : `任务状态为 ${meta.status}，无需取消。`;
  return textResult(truncate(JSON.stringify(summary, null, 2)));
}

function walkJsonlFiles(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsonlFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function sessionIdFromFileName(file) {
  const m = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  return m ? m[1].toLowerCase() : null;
}

function readFileHead(file, maxBytes = 96 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readSessionIndexMap() {
  const map = new Map();
  let raw = '';
  try { raw = fs.readFileSync(CODEX_SESSION_INDEX_PATH, 'utf8'); } catch { return map; }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (!o || !o.id) continue;
      const prev = map.get(String(o.id).toLowerCase());
      const updated = o.updated_at || null;
      if (!prev || String(updated || '') >= String(prev.updated_at || '')) {
        map.set(String(o.id).toLowerCase(), {
          id: String(o.id).toLowerCase(),
          thread_name: o.thread_name || '',
          updated_at: updated,
        });
      }
    } catch { /* 忽略坏行 */ }
  }
  return map;
}

function buildSessionFileIndex() {
  const index = new Map();
  const addDir = (dir, archived) => {
    for (const file of walkJsonlFiles(dir)) {
      const id = sessionIdFromFileName(file);
      if (!id) continue;
      const existing = index.get(id);
      if (!existing || (existing.archived && !archived)) {
        let mtime = null;
        try { mtime = fs.statSync(file).mtime.toISOString(); } catch { /* 忽略 */ }
        index.set(id, { file, archived, mtime });
      }
    }
  };
  addDir(CODEX_SESSIONS_DIR, false);
  addDir(CODEX_ARCHIVED_SESSIONS_DIR, true);
  return index;
}

function readSessionMetaFromFile(file) {
  let head = '';
  try { head = readFileHead(file, 128 * 1024); } catch { return {}; }
  const result = {
    id: sessionIdFromFileName(file),
    cwd: null,
    model: null,
    source: null,
    originator: null,
    provider: null,
    cli_version: null,
    title: null,
  };
  let foundMeta = false;
  for (const line of head.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let o;
    try { o = JSON.parse(trimmed); } catch { continue; }
    if (o.type === 'session_meta' && o.payload) {
      foundMeta = true;
      const p = o.payload;
      result.id = String(p.id || p.session_id || result.id || '').toLowerCase() || result.id;
      result.cwd = p.cwd || result.cwd;
      result.source = p.source || result.source;
      result.originator = p.originator || result.originator;
      result.provider = p.model_provider || result.provider;
      result.cli_version = p.cli_version || result.cli_version;
    } else if (o.type === 'turn_context' && o.payload) {
      if (o.payload.model) result.model = o.payload.model;
      if (!result.cwd && o.payload.cwd) result.cwd = o.payload.cwd;
    } else if (!result.title && o.type === 'response_item' && o.payload && o.payload.type === 'message' && o.payload.role === 'user') {
      const text = (o.payload.content || [])
        .filter((c) => c && (c.type === 'input_text' || c.type === 'output_text'))
        .map((c) => c.text || '')
        .join('\n')
        .trim();
      if (text && !text.startsWith('<') && !text.startsWith('# AGENTS.md')) {
        result.title = text.replace(/\s+/g, ' ').slice(0, 100);
      }
    }
    if (foundMeta && result.model && result.title) break;
    if (foundMeta && result.model && !result.title && head.indexOf('response_item') === -1) break;
  }
  return result;
}

function resolveSessionId(input) {
  const s = String(input || '').trim();
  if (!s) throw new Error('缺少 session_id');
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return s.toLowerCase();
  const idx = readSessionIndexMap();
  for (const entry of idx.values()) {
    if (entry.thread_name === s) return entry.id;
  }
  return s;
}

function findSessionFile(input, opts = {}) {
  const id = opts.anyName === false ? String(input).toLowerCase() : resolveSessionId(input);
  const index = buildSessionFileIndex();
  const found = index.get(id);
  if (!found) throw new Error(`会话不存在或尚未保存 rollout 文件: ${input}`);
  return found.file;
}

function getSessionMetaById(input) {
  const file = findSessionFile(input);
  const meta = readSessionMetaFromFile(file);
  const idx = readSessionIndexMap().get(String(meta.id || '').toLowerCase());
  return {
    ...meta,
    id: meta.id || resolveSessionId(input),
    thread_name: idx ? idx.thread_name : null,
    updated_at: idx ? idx.updated_at : null,
    file,
  };
}

async function toolCodexSessionList(args) {
  const limit = clamp(Number(args.limit) || 20, 1, 100);
  const query = args.query ? String(args.query).trim().toLowerCase() : '';
  let cwdFilter = '';
  if (args.cwd) {
    const resolved = expandPath(String(args.cwd));
    cwdFilter = resolved.toLowerCase();
  }

  const indexMap = readSessionIndexMap();
  const fileIndex = buildSessionFileIndex();
  const ids = new Set([...indexMap.keys(), ...fileIndex.keys()]);
  const rows = [];
  for (const id of ids) {
    const fi = fileIndex.get(id);
    if (!fi) continue;
    const meta = readSessionMetaFromFile(fi.file);
    const idx = indexMap.get(id);
    const updated = (idx && idx.updated_at) || fi.mtime;
    const title = (idx && idx.thread_name) || meta.title || '';
    rows.push({
      id,
      thread_name: title,
      updated_at: updated,
      cwd: meta.cwd || null,
      model: meta.model || null,
      source: meta.source || null,
      originator: meta.originator || null,
      provider: meta.provider || null,
      cli_version: meta.cli_version || null,
      archived: !!fi.archived,
      rollout_file: fi.file,
    });
  }

  rows.sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0));
  const filtered = rows.filter((r) => {
    if (cwdFilter && String(r.cwd || '').toLowerCase() !== cwdFilter) return false;
    if (query) {
      const hay = `${r.thread_name} ${r.id} ${r.cwd || ''} ${r.model || ''} ${r.source || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  return textResult(truncate(JSON.stringify({
    total_sessions: rows.length,
    matched: filtered.length,
    sessions: filtered.slice(0, limit),
  }, null, 2)));
}

async function toolCodexSessionHistory(args) {
  const input = String(args.session_id || '').trim();
  if (!input) throw new Error('缺少 session_id');
  const file = findSessionFile(input);
  const meta = readSessionMetaFromFile(file);
  const id = String(meta.id || resolveSessionId(input)).toLowerCase();
  const limit = clamp(Number(args.limit) || 20, 1, 100);
  const idx = readSessionIndexMap().get(id);

  let text = '';
  const st = fs.statSync(file);
  const MAX_HISTORY_BYTES = 50 * 1024 * 1024;
  if (st.size <= MAX_HISTORY_BYTES) {
    text = fs.readFileSync(file, 'utf8');
  } else {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(MAX_HISTORY_BYTES);
      const n = fs.readSync(fd, buf, 0, MAX_HISTORY_BYTES, st.size - MAX_HISTORY_BYTES);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  const skipPrefixes = ['<environment_context>', '<permissions instructions>', '<skills_instructions>', '<collaboration_mode>', '<turn_aborted>', '# AGENTS.md'];
  const messages = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let o;
    try { o = JSON.parse(trimmed); } catch { continue; }
    if (o.type !== 'response_item' || !o.payload || o.payload.type !== 'message') continue;
    const role = o.payload.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = Array.isArray(o.payload.content) ? o.payload.content : [];
    const msgText = content
      .filter((c) => c && (c.type === 'input_text' || c.type === 'output_text'))
      .map((c) => c.text || '')
      .join('\n')
      .trim();
    if (!msgText) continue;
    if (role === 'user' && skipPrefixes.some((prefix) => msgText.startsWith(prefix))) continue;
    messages.push({
      timestamp: o.timestamp || null,
      role,
      phase: o.payload.phase || null,
      text: msgText.length > 8000 ? msgText.slice(0, 8000) + '\n…（已截断）' : msgText,
    });
  }

  return textResult(truncate(JSON.stringify({
    session_id: id,
    thread_name: (idx && idx.thread_name) || meta.title || null,
    cwd: meta.cwd || null,
    model: meta.model || null,
    total_messages: messages.length,
    messages: messages.slice(-limit),
  }, null, 2)));
}

async function toolCodexCliStatus() {
  const info = await findCodexExe();
  const versionRes = await runCodexCli(['--version'], { timeoutMs: 10000 });
  const version = (versionRes.stdout || versionRes.stderr || '').trim();

  let daemon = null;
  try {
    const dr = await runCodexCli(['app-server', 'daemon', 'version'], { timeoutMs: 8000 });
    const raw = (dr.stdout || '').trim();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* 非 JSON */ }
    daemon = {
      exit_code: dr.code,
      info: parsed || raw || (dr.stderr || '').trim() || null,
    };
  } catch (err) {
    daemon = { exit_code: -1, error: String((err && err.message) || err) };
  }

  let configSummary = null;
  try {
    const cfgText = fs.readFileSync(path.join(CODEX_HOME, 'config.toml'), 'utf8');
    const safe = {};
    for (const line of cfgText.split(/\r?\n/)) {
      const t = line.trim();
      const m = t.match(/^(model|model_provider|model_reasoning_effort|sandbox_mode|approval_policy)\s*=\s*"?(.*?)"?$/);
      if (m) safe[m[1]] = m[2];
      const b = t.match(/^base_url\s*=\s*"([^"]+)"/);
      if (b && !safe.base_url) safe.base_url = b[1];
    }
    configSummary = safe;
  } catch { /* 忽略配置读取失败 */ }

  const metas = listTaskMetas();
  const counts = {};
  for (const m of metas) counts[m.status] = (counts[m.status] || 0) + 1;

  const summary = {
    ok: versionRes.code === 0,
    codex: {
      exe: info.exe,
      source: info.source,
      version: version || null,
      version_exit_code: versionRes.code,
    },
    daemon,
    config: configSummary,
    plugin: {
      name: SERVER_NAME,
      version: PLUGIN_VERSION,
      codex_home: CODEX_HOME,
      sessions_dir: CODEX_SESSIONS_DIR,
      tasks_dir: CODEX_TASKS_DIR,
      endpoint: `http://${cfg.host}:${cfg.port}${cfg.path}`,
      lan: cfg.lan.enabled ? { enabled: true, https_port: cfg.lan.port, path: cfg.path } : { enabled: false },
      tools: TOOL_DEFS.length,
    },
    tasks: {
      total: metas.length,
      counts,
    },
  };
  return textResult(truncate(JSON.stringify(summary, null, 2)), versionRes.code !== 0);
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
  {
    name: 'codex_run_task',
    title: '运行 Codex 任务（同步）',
    description:
      '调用本机 Codex CLI 执行一个任务并等待完成：新建会话或通过 session_id 续接已有会话。返回 session_id、最终回复、用量与错误信息。长任务请改用 codex_start_task。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '要交给 Codex 执行的任务说明' },
        cwd: { type: 'string', description: '工作目录（可选，默认用户主目录；续接会话时默认沿用原会话目录）' },
        model: { type: 'string', description: '可选：模型名，覆盖 Codex 配置' },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: '可选：新会话的沙箱模式（codex exec resume 不支持该参数）',
        },
        effort: { type: 'string', description: '可选：推理强度，例如 low / medium / high / xhigh' },
        timeout_sec: { type: 'number', description: '同步等待超时秒数，默认 180，范围 1-600', default: 180, minimum: 1, maximum: 600 },
        session_id: { type: 'string', description: '可选：已有会话的 UUID 或会话名，提供后执行 codex exec resume' },
        skip_git_repo_check: { type: 'boolean', description: '非 Git 目录也允许运行，默认 true', default: true },
        full_auto: { type: 'boolean', description: '危险选项：映射为 --dangerously-bypass-approvals-and-sandbox，默认 false', default: false },
      },
      required: ['prompt'],
    },
    annotations: { title: '运行 Codex 任务（同步）', destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'codex_start_task',
    title: '创建 Codex 后台会话任务',
    description:
      '创建一个后台 Codex 任务（独立进程，写入 Codex 会话），立即返回 task_id 与 session_id。任务元数据和 JSONL 日志持久化，服务重启后仍可查询/取消。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '要交给 Codex 执行的任务说明' },
        cwd: { type: 'string', description: '工作目录（可选，默认用户主目录；续接会话时默认沿用原会话目录）' },
        model: { type: 'string', description: '可选：模型名，覆盖 Codex 配置' },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: '可选：新会话的沙箱模式（续接已有会话时忽略）',
        },
        effort: { type: 'string', description: '可选：推理强度，例如 low / medium / high / xhigh' },
        timeout_sec: { type: 'number', description: '后台任务超时秒数，默认 1800，范围 1-86400', default: 1800, minimum: 1, maximum: 86400 },
        session_id: { type: 'string', description: '可选：已有会话的 UUID 或会话名，提供后创建续接该会话的后台任务' },
        skip_git_repo_check: { type: 'boolean', description: '非 Git 目录也允许运行，默认 true', default: true },
        full_auto: { type: 'boolean', description: '危险选项：映射为 --dangerously-bypass-approvals-and-sandbox，默认 false', default: false },
      },
      required: ['prompt'],
    },
    annotations: { title: '创建 Codex 后台会话任务', destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'codex_task_status',
    title: '查询 Codex 任务状态',
    description: '按 task_id 查询后台 Codex 任务的状态、session_id、最终消息、用量和日志尾部；服务重启后仍可用。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'codex_start_task 返回的 task_id' },
        tail_chars: { type: 'integer', description: '日志尾部字符数，默认 4000，范围 0-50000', default: 4000, minimum: 0, maximum: 50000 },
      },
      required: ['task_id'],
    },
    annotations: { title: '查询 Codex 任务状态', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'codex_task_list',
    title: '列出 Codex 后台任务',
    description: '列出由本插件创建的 Codex 后台任务及状态统计，可按状态过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多返回数量，默认 20，范围 1-100', default: 20, minimum: 1, maximum: 100 },
        status: { type: 'string', description: '可选：按状态过滤，如 running / completed / failed / cancelled / timed_out' },
      },
    },
    annotations: { title: '列出 Codex 后台任务', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'codex_task_cancel',
    title: '取消 Codex 后台任务',
    description: '终止指定 task_id 对应的后台 Codex 进程树并标记为已取消。',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', description: '要取消的 task_id' } },
      required: ['task_id'],
    },
    annotations: { title: '取消 Codex 后台任务', destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'codex_session_list',
    title: '列出 Codex 会话',
    description: '读取本机 Codex 会话索引与 rollout 文件，返回最近会话的 id、标题、更新时间、工作目录、模型等信息，可按关键词或 cwd 过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多返回数量，默认 20，范围 1-100', default: 20, minimum: 1, maximum: 100 },
        query: { type: 'string', description: '可选：按标题、会话 id、cwd、模型、来源做包含匹配' },
        cwd: { type: 'string', description: '可选：只返回指定工作目录的会话' },
      },
    },
    annotations: { title: '列出 Codex 会话', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'codex_session_history',
    title: '读取 Codex 会话记录',
    description: '读取指定 Codex 会话的近期 user/assistant 消息记录，支持会话 UUID 或会话名。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '会话 UUID 或会话名' },
        limit: { type: 'integer', description: '返回最近多少条消息，默认 20，范围 1-100', default: 20, minimum: 1, maximum: 100 },
      },
      required: ['session_id'],
    },
    annotations: { title: '读取 Codex 会话记录', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'codex_cli_status',
    title: '检查 Codex CLI 状态',
    description: '检测本机 Codex CLI 可执行文件、版本、daemon 状态、当前模型配置摘要（脱敏）以及插件后台任务概况。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: '检查 Codex CLI 状态', readOnlyHint: true, openWorldHint: false },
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
  codex_run_task: toolCodexRunTask,
  codex_start_task: toolCodexStartTask,
  codex_task_status: toolCodexTaskStatus,
  codex_task_list: toolCodexTaskList,
  codex_task_cancel: toolCodexTaskCancel,
  codex_session_list: toolCodexSessionList,
  codex_session_history: toolCodexSessionHistory,
  codex_cli_status: toolCodexCliStatus,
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

function isAuthorized(req) {
  const auth = String(req.headers['authorization'] || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return !!(m && tokenEquals(m[1].trim(), cfg.token));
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
              'Windows 本机工具集（Codex MCP HTTP 插件）。提供 PowerShell 命令执行、文件读写、目录浏览、系统信息、屏幕截图、剪贴板、HTTP 请求、打开网址等本机工具；并可通过 Codex CLI 同步/后台执行 Codex 任务、管理任务状态与取消、查看和续接 Codex 会话及检查 CLI 状态。所有工具操作的都是运行本服务的这台 Windows 电脑。',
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
    lan: cfg.lan.enabled ? { enabled: true, httpsPort: cfg.lan.port, path: cfg.path } : { enabled: false },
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

  if (cfg.requireToken && !isAuthorized(req)) {
    sendJson(
      res,
      401,
      { error: 'unauthorized', message: '缺少或无效的访问令牌（仅支持请求头 Authorization: Bearer <token>，不接受 URL 查询参数）' },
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

function requestHandler(req, res) {
  handleHttp(req, res).catch((err) => {
    log('ERROR', `HTTP 处理异常: ${(err && err.stack) || err}`);
    try {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error', message: String((err && err.message) || err) });
      else res.end();
    } catch {
      /* 忽略 */
    }
  });
}

function configureServerTimeouts(srv) {
  // requestTimeout 只限制“从客户端接收完整请求”的耗时，不影响工具执行时长（长耗时工具可达 600s）；
  // 保留有限值以防慢速请求长期占用连接。
  srv.requestTimeout = 120000;
  srv.headersTimeout = 60000;
  srv.keepAliveTimeout = 65000;
}

function listenServer(srv, port, host, label) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      srv.removeListener('listening', onListening);
      if (err && err.code === 'EADDRINUSE') {
        log('WARN', `${label} 端口 ${host}:${port} 已被占用，服务可能已在运行；本实例退出`);
        process.exit(0);
      }
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onError);
      resolve();
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(port, host);
  });
}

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

    const httpServer = http.createServer(requestHandler);
    configureServerTimeouts(httpServer);
    await listenServer(httpServer, cfg.port, cfg.host, 'HTTP');

    let httpsServer = null;
    if (cfg.lan.enabled) {
      const pfxFile = path.isAbsolute(cfg.lan.pfxPath) ? cfg.lan.pfxPath : path.join(__dirname, cfg.lan.pfxPath);
      if (!fs.existsSync(pfxFile)) {
        throw new Error(`已启用局域网 HTTPS，但证书文件不存在: ${pfxFile}。请重新运行 install.ps1 -EnableLan 生成证书。`);
      }
      let pfx;
      try {
        pfx = fs.readFileSync(pfxFile);
      } catch (err) {
        throw new Error(`读取局域网 HTTPS 证书失败 (${pfxFile}): ${(err && err.message) || err}`);
      }
      httpsServer = https.createServer({ pfx, passphrase: cfg.lan.pfxPassphrase }, requestHandler);
      configureServerTimeouts(httpsServer);
      await listenServer(httpsServer, cfg.lan.port, '0.0.0.0', 'HTTPS(LAN)');
    }

    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(PID_PATH, String(process.pid), 'utf8');
    } catch {
      /* 忽略 */
    }
    const lanText = cfg.lan.enabled ? `，局域网 HTTPS: https://0.0.0.0:${cfg.lan.port}${cfg.path}` : '，局域网监听: 未启用';
    log(
      'INFO',
      `${SERVER_NAME} v${PLUGIN_VERSION} 已启动: http://${cfg.host}:${cfg.port}${cfg.path}${lanText} ` +
        `(pid ${process.pid}, token ${cfg.requireToken ? '已启用' : '未启用'})`
    );
    console.log(`Codex MCP HTTP plugin listening on http://${cfg.host}:${cfg.port}${cfg.path}`);
    if (cfg.lan.enabled) console.log(`LAN HTTPS listening on https://0.0.0.0:${cfg.lan.port}${cfg.path}`);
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