#!/usr/bin/env node
// qoder-acp.cjs —— Qoder CLI 的 ACP 引擎入口（Cindy 每个任务直接启动一个进程）。
//
// 职责：定位本机安装的 qodercli → 启动 `qodercli --acp`（npm 形态用系统 Node 运行
//       bundle/qodercli.js，官方安装器的原生形态直接执行）
//       → 在 stdin/stdout 之间转发 ACP JSON-RPC 字节流（按行处理：仅对命中分类的
//       error 响应注入 error.data._meta.cindy，其余行原字节透传）。
//       远程工作区模式（--cindy-remote-workspace）下，本次启动禁用 agent 全部内置
//       工具并让 agent 在空临时目录中启动（项目文件在另一台电脑上，本机只贡献
//       应用、登录与额度），检测到内置工具调用立即终止任务（fail-closed）。
//
// 约定：stdout 只允许出现 ACP 字节；任何日志一律写 stderr（Cindy 会截断后记入插件日志）。
// 依赖：仅 node: 内置模块，无 npm 依赖。

'use strict';

const { spawn, execSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI_RELATIVE = path.join('bundle', 'qodercli.js');
const PACKAGE_DIR = path.join('@qoder-ai', 'qodercli');
const NPM_ROOT_TIMEOUT_MS = 10000;
const STDOUT_FLUSH_GRACE_MS = 100;
const STDOUT_DRAIN_FALLBACK_MS = 3000;
const NODE_VERSION_TIMEOUT_MS = 5000;
// qodercli 要求 Node >= 20.18.1；打包版 Cindy.exe 已关 RunAsNode，不能用它跑外部 JS
const MIN_NODE = { major: 20, minor: 18 };

// ---- 远程工作区（M4，同账号）----
// Cindy 同账号远程任务：项目文件在另一台电脑上，本机只贡献应用、登录与额度。
// 本次启动必须（fail-closed，绝不带内置工具运行）：
//   1) 禁用 agent 全部内置工具（文件读写/搜索、命令执行、后台任务、目录切换、
//      运行模型生成的代码）——否则会读写到错误电脑上的文件；
//   2) agent 在一个空目录中启动（不是用户主目录或项目目录）；
//   3) 任务结束后清理该空目录（Windows 句柄释放晚，重试删除）。
// 禁用手段：只改本次启动的 argv —— qodercli 的 `--tools` 选项文档说明 `""` =
// 禁用全部内置工具；不触碰用户全局配置。若未来 CLI 版本改了 flag 语义，只需调整
// 下面这个常量数组。
const REMOTE_TOOL_ARGS = ['--tools', ''];
const REMOTE_TMP_PREFIX = 'qoder-remote-';

// qodercli 内置工具名清单（真机探测证实；用于远程模式监控日志里标注「内置/未知工具」）。
// 远程模式 fail-closed 的判定不依赖此清单，见下方 MCP_META_TOOL_NAMES。
const BUILTIN_TOOL_NAMES = [
  'Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'WebFetch', 'WebSearch',
  'TodoWrite', 'NotebookEdit', 'AskUserQuestion', 'ExitPlanMode', 'Skill', 'ImageSearch',
];

// qodercli 把所有 MCP 工具调用包成通用元工具（真机探测证实）：tool_call 的
// _meta.qoder.toolName ∈ {mcp_list, mcp_get, mcp_call}，真实工具名在 rawInput.toolName
// （格式 mcp__<server>__<tool>），参数嵌在 rawInput.arguments。
const MCP_META_TOOL_NAMES = ['mcp_list', 'mcp_get', 'mcp_call'];
const MCP_TOOL_NAME_RE = /^mcp__(.+)__(.+)$/;

// ACP error 响应分类：按 error.message 不区分大小写匹配（顺序即优先级）。
// 命中后注入 error.data._meta.cindy = { kind, resetsAt? }；未命中原样透传。
const ACP_ERROR_PATTERNS = [
  { kind: 'usage-limit', re: /quota|credit|insufficient|exhausted|usage limit|limit reached|out of credits/i },
  { kind: 'overloaded', re: /overloaded|too many requests|rate limit|\b429\b|busy|temporarily unavailable|capacity/i },
  { kind: 'auth-required', re: /authentication required|not logged in|unauthorized|login required|sign in|please log in/i },
];

const NL = Buffer.from('\n', 'utf8');

function log(...parts) {
  process.stderr.write('[qoder-acp] ' + parts.map(String).join(' ') + '\n');
}

function messageOf(err) {
  return String((err && err.message) || err || '');
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// ---- CLI 形态 ----------------
// Qoder CLI 有两种发行形态，定位与启动方式不同：
//   js  ：npm 包 @qoder-ai/qodercli 的 bundle/qodercli.js，必须用系统 Node（>= 20.18）运行；
//   bin ：官方安装器（Qoder IDE 自带 / 安装脚本）装出的原生可执行文件（如
//         ~/.qoder/bin/qodercli/qodercli-1.x.y，经 ~/.local/bin/qodercli 暴露），直接 spawn。
// 只认 npm 形态会让官装用户被判成「未安装」，所以两种都探。

function isExecutable(p) {
  try {
    if (!isFile(p)) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 只看文件头魔数：原生可执行文件 / 脚本 / 未知
function readMagicKind(p) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(8);
    const n = fs.readSync(fd, buf, 0, 8, 0);
    if (n < 4) return null;
    // ELF
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'bin';
    // PE（MZ）
    if (buf[0] === 0x4d && buf[1] === 0x5a) return 'bin';
    // Mach-O（32/64 位、大小端、fat）
    const magic = buf.readUInt32BE(0);
    if (magic === 0xfeedface || magic === 0xfeedfacf || magic === 0xcefaedfe
      || magic === 0xcffaedfe || magic === 0xcafebabe || magic === 0xcafebabf) return 'bin';
    // #! → shell / node 包装脚本（如 ~/.qoder/entry/qoder、npm 的 qodercli shim）
    if (buf[0] === 0x23 && buf[1] === 0x21) return 'script';
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

// 把路径判成 { cliPath, kind } 或 null；符号链接先解到真实文件
function classifyCliFile(p) {
  let real = p;
  try { real = fs.realpathSync(p); } catch {}
  if (!isFile(real)) return null;
  if (/\.js$/i.test(real)) return { cliPath: real, kind: 'js' };
  if (readMagicKind(real) === 'bin' && isExecutable(real)) return { cliPath: real, kind: 'bin' };
  return null; // 脚本或未知：不是可用的 CLI 入口
}

// 显式指定的值可能是原生可执行文件、qodercli.js，也可能是包目录
function resolveFromExplicitValue(value) {
  const p = path.resolve(value);
  const direct = classifyCliFile(p);
  if (direct) return direct;
  for (const rel of [CLI_RELATIVE, 'qodercli.js', 'qodercli.exe', 'qodercli']) {
    const found = classifyCliFile(path.join(p, rel));
    if (found) return found;
  }
  return null;
}

// PATH 上的 qodercli（npm 的 shim 会被 realpath 解析回 qodercli.js）
function pathCliCandidates() {
  const out = [];
  const exts = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const d = dir.trim().replace(/^"|"$/g, '');
    if (!d) continue;
    for (const ext of exts) out.push(path.join(d, 'qodercli' + ext));
  }
  return out;
}

// 官方安装器的固定安装位置
function nativeFixedCandidates() {
  const home = process.env.HOME || os.homedir();
  const out = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      out.push(path.join(process.env.LOCALAPPDATA, 'Qoder', 'bin', 'qodercli.exe'));
      out.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Qoder', 'bin', 'qodercli.exe'));
    }
    if (process.env.USERPROFILE) {
      out.push(path.join(process.env.USERPROFILE, '.qoder', 'bin', 'qodercli', 'qodercli.exe'));
    }
    return out;
  }
  out.push(path.join(home, '.local', 'bin', 'qodercli'));
  out.push(path.join(home, '.qoder', 'bin', 'qodercli', 'qodercli'));
  out.push('/usr/local/bin/qodercli');
  out.push('/opt/homebrew/bin/qodercli');
  return out;
}

function findNpmGlobalRoot() {
  try {
    const out = execSync('npm root -g', {
      timeout: NPM_ROOT_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
    });
    const root = String(out).trim();
    return root || null;
  } catch (err) {
    log('`npm root -g` failed:', (err && err.message) || err);
    return null;
  }
}

// ---- 独立 node.exe 解析（不能用 process.execPath：打包版 Cindy.exe 关了 RunAsNode，
// ---- 用它启动外部 JS 会走 Cindy 自己的引导然后 exit 0）----

function nodeSatisfies(bin) {
  try {
    const out = spawnSync(bin, ['-v'], {
      timeout: NODE_VERSION_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
    });
    if (out.error || out.status !== 0) return false;
    const m = /v(\d+)\.(\d+)\.(\d+)/.exec(String(out.stdout || ''));
    if (!m) return false;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    return major > MIN_NODE.major
      || (major === MIN_NODE.major && minor >= MIN_NODE.minor);
  } catch {
    return false;
  }
}

function resolveNodeBinary() {
  const candidates = [];
  if (process.env.QODER_NODE_PATH) candidates.push(process.env.QODER_NODE_PATH);
  if (process.platform === 'win32') {
    try {
      const out = execSync('where.exe node', {
        timeout: NODE_VERSION_TIMEOUT_MS,
        windowsHide: true,
        encoding: 'utf8',
      });
      for (const line of String(out).split(/\r?\n/)) {
        const t = line.trim();
        if (t) candidates.push(t);
      }
    } catch {}
    candidates.push('C:\\Program Files\\nodejs\\node.exe');
  } else {
    candidates.push('node');
    candidates.push('/usr/local/bin/node');
    candidates.push('/usr/bin/node');
  }
  // 最后兜底：万一宿主运行时确实是可用 node（例如开发版），仍可工作
  candidates.push(process.execPath);
  for (const c of candidates) {
    if (c && nodeSatisfies(c)) return c;
  }
  return null;
}

// 检测顺序：QODER_CLI_PATH → PATH 上的 qodercli（原生 / npm shim）→ 官方安装器固定位置
//           → %APPDATA%\npm\... → `npm root -g`
function locateCli() {
  const tried = [];

  const override = process.env.QODER_CLI_PATH;
  if (override && override.trim()) {
    const resolved = resolveFromExplicitValue(override.trim());
    if (resolved) return { ...resolved, source: 'QODER_CLI_PATH' };
    tried.push(`QODER_CLI_PATH=${override} (no runnable qodercli there)`);
  }

  for (const candidate of pathCliCandidates()) {
    const found = classifyCliFile(candidate);
    if (found) return { ...found, source: 'PATH' };
    if (isFile(candidate)) tried.push(candidate + ' (script or not executable)');
  }

  for (const candidate of nativeFixedCandidates()) {
    const found = classifyCliFile(candidate);
    if (found) return { ...found, source: 'official installer' };
    tried.push(candidate);
  }

  if (process.env.APPDATA) {
    const appDataCli = path.join(
      process.env.APPDATA, 'npm', 'node_modules', PACKAGE_DIR, CLI_RELATIVE
    );
    if (isFile(appDataCli)) return { cliPath: appDataCli, kind: 'js', source: 'APPDATA default npm prefix' };
    tried.push(appDataCli);
  }

  const npmRoot = findNpmGlobalRoot();
  if (npmRoot) {
    const npmCli = path.join(npmRoot, PACKAGE_DIR, CLI_RELATIVE);
    if (isFile(npmCli)) return { cliPath: npmCli, kind: 'js', source: 'npm root -g' };
    tried.push(npmCli);
  }

  return { cliPath: null, kind: null, tried };
}

// ---- ACP 消息处理 ----

// 错误分类：只看 error.message 文本（不区分大小写，按 ACP_ERROR_PATTERNS 顺序取第一个命中）
function classifyAcpError(err) {
  const message = err && typeof err.message === 'string' ? err.message : '';
  if (!message) return null;
  for (const entry of ACP_ERROR_PATTERNS) {
    if (entry.re.test(message)) return entry.kind;
  }
  return null;
}

// 仅当 error.data 显然携带重置时间戳时才返回；否则省略（当前已知的错误载荷没有该字段）
function extractResetsAt(err) {
  const data = err && err.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  for (const key of ['resetsAt', 'resetAt', 'reset_at', 'retryAfter', 'retry_after']) {
    const v = data[key];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

// 命中分类时返回注入了 error.data._meta.cindy 的消息（保留已有 _meta 字段）；未命中返回 null
function injectCindyErrorMeta(msg) {
  const kind = classifyAcpError(msg.error);
  if (!kind) return null;
  const cindy = { kind };
  const resetsAt = extractResetsAt(msg.error);
  if (resetsAt) cindy.resetsAt = resetsAt;
  const err = msg.error;
  if (!err.data || typeof err.data !== 'object' || Array.isArray(err.data)) err.data = {};
  if (!err.data._meta || typeof err.data._meta !== 'object' || Array.isArray(err.data._meta)) {
    err.data._meta = {};
  }
  err.data._meta.cindy = cindy;
  return msg;
}

// ACP tool_call 没有独立的 name 字段，工具身份在 _meta.qoder.toolName / rawInput.toolName 里
function declaredToolName(update) {
  const meta = update && update._meta && update._meta.qoder;
  const name = meta && meta.toolName;
  return typeof name === 'string' ? name : '';
}

// 判定 tool_call 是否为 MCP 工具调用（真机探测证实的精确判定规则）：
//   - _meta.qoder.toolName 是 mcp_list/mcp_get/mcp_call 元工具之一；或
//   - rawInput.toolName 以 mcp__ 开头（双保险）。
// 两者都不满足即视为内置/未知工具（远程模式下 fail-closed 终止任务）。
function isMcpToolCall(update) {
  if (!update || typeof update !== 'object') return false;
  const raw = update.rawInput;
  if (raw && typeof raw.toolName === 'string' && raw.toolName.startsWith('mcp__')) return true;
  return MCP_META_TOOL_NAMES.includes(declaredToolName(update));
}

// ---- MCP 元工具「还原」----
// qodercli 把 MCP 工具调用包成通用元工具（mcp_call/mcp_get/mcp_list）：真实工具名在
// rawInput.toolName（mcp__<server>__<tool>）、参数嵌在 rawInput.arguments。不还原的话
// title 显示成 mcp_call、参数藏在 rawInput 里，用户确认过的命令和实际执行对不上，
// Cindy 侧高风险操作会被任务所在电脑拒绝。仅改写匹配的包装行，其余消息原字节透传。

// kind 尽力映射：Bash→execute、Read→read、Write/Edit/NotebookEdit→edit，其余保持原样
function mapToolKind(originalName, currentKind) {
  const n = String(originalName || '').toLowerCase();
  if (n === 'bash') return 'execute';
  if (n === 'read') return 'read';
  if (n === 'write' || n === 'edit' || n === 'notebookedit') return 'edit';
  return currentKind;
}

// 就地还原一个 toolCall 形状的对象；发生改写返回 true
function restoreToolCallObject(tc) {
  const raw = tc && tc.rawInput;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const wrappedName = typeof raw.toolName === 'string' ? raw.toolName : '';
  const m = MCP_TOOL_NAME_RE.exec(wrappedName);
  if (!m) return false;
  const args = raw.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const realName = m[2]; // 真实工具名（mcp__<server>__<tool> 的 <tool>，如 Bash / Read / echo_note）
  tc.rawInput = args; // 参数提到顶层
  if (tc._meta && typeof tc._meta === 'object' && tc._meta.qoder && typeof tc._meta.qoder === 'object') {
    tc._meta.qoder.toolName = realName;
  }
  // title / kind 还原（tool_call_update 可能没有这两个字段，缺省则不添加）
  if (tc.title !== undefined) {
    // title 还原：有 arguments.command 用 command，否则用真实工具名
    tc.title = typeof args.command === 'string' && args.command ? args.command : realName;
  }
  if (tc.kind !== undefined) tc.kind = mapToolKind(realName, tc.kind);
  return true;
}

// 对一条 agent→Cindy 消息做还原；发生改写返回 true
function restoreMcpWrapping(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return false;
  const params = msg.params;
  if (!params || typeof params !== 'object') return false;
  if (msg.method === 'session/update') {
    const update = params.update;
    if (update && typeof update === 'object'
      && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      return restoreToolCallObject(update);
    }
    return false;
  }
  if (msg.method === 'session/request_permission') {
    const toolCall = params.toolCall;
    if (toolCall && typeof toolCall === 'object') return restoreToolCallObject(toolCall);
    return false;
  }
  return false;
}

// Windows 上子进程退出后 cwd 句柄稍晚才释放：同步重试删除（参考 node/worker.cjs 的
// rmRfRetry；这里进程马上要退出，只做同步部分，失败则放弃——尽力而为，不阻塞退出）。
function rmRfRetrySync(dir) {
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch {}
  }
}

// 布尔 flag 的 `=value` 写法：显式 false/0 视为未开启，其余（含空值）视为开启
function flagEnabled(arg) {
  const v = arg.slice(arg.indexOf('=') + 1).trim().toLowerCase();
  return !(v === 'false' || v === '0');
}

function parseArgs(argv) {
  const parsed = { accountDir: null, remoteWorkspace: false, guestWorkspace: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cindy-account-dir') {
      parsed.accountDir = argv[++i] ?? '';
    } else if (arg.startsWith('--cindy-account-dir=')) {
      parsed.accountDir = arg.slice('--cindy-account-dir='.length);
    } else if (arg === '--cindy-remote-workspace') {
      parsed.remoteWorkspace = true;
    } else if (arg.startsWith('--cindy-remote-workspace=')) {
      parsed.remoteWorkspace = flagEnabled(arg);
    } else if (arg === '--cindy-guest-workspace') {
      parsed.guestWorkspace = true;
    } else if (arg.startsWith('--cindy-guest-workspace=')) {
      parsed.guestWorkspace = flagEnabled(arg);
    }
  }
  return parsed;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));

  // 跨账号 guest 工作区（共享另一账号电脑上的文件）v1 不支持：直接失败，绝不启动
  if (parsed.guestWorkspace) {
    log('--cindy-guest-workspace: 跨账号 guest 工作区 v1 不支持（同账号远程任务请用 --cindy-remote-workspace）');
    process.exit(1);
  }
  const remoteMode = parsed.remoteWorkspace;

  // --cindy-account-dir：仅对本次启动的子进程生效（QODER_CONFIG_DIR），不回落默认登录
  let accountDir = null;
  if (parsed.accountDir !== null) {
    if (!parsed.accountDir) {
      log('--cindy-account-dir requires an absolute directory path');
      process.exit(1);
    }
    accountDir = path.resolve(parsed.accountDir);
    let isDir = false;
    try {
      isDir = fs.statSync(accountDir).isDirectory();
    } catch {}
    if (!isDir) {
      log(`--cindy-account-dir directory does not exist: ${accountDir}`);
      process.exit(1);
    }
  }

  // 远程模式：先创建本次启动专用的空目录（fail-closed：建不出来就拒绝启动，
  // 绝不让带内置工具的 agent 起来读写错误电脑上的文件）
  let remoteCwd = null;
  if (remoteMode) {
    try {
      remoteCwd = fs.mkdtempSync(path.join(os.tmpdir(), REMOTE_TMP_PREFIX));
      log(`remote workspace: agent cwd = ${remoteCwd} (空临时目录，任务结束前清理)`);
    } catch (err) {
      log('remote workspace: 创建空临时目录失败，拒绝启动（fail-closed）:', messageOf(err));
      process.exit(1);
    }
  }

  const located = locateCli();
  if (!located.cliPath) {
    log('Qoder CLI not found (neither the official binary nor npm qodercli.js). Tried:');
    for (const candidate of located.tried) log('  - ' + candidate);
    log('Install it with `npm install -g @qoder-ai/qodercli` or the official Qoder CLI installer, ');
    log('or set QODER_CLI_PATH to the qodercli executable / qodercli.js.');
    process.exit(1);
  }
  log(`using Qoder CLI: ${located.cliPath} (${located.kind}, ${located.source})`);

  const env = { ...process.env };
  if (accountDir) env.QODER_CONFIG_DIR = accountDir;

  // 参数全部是常量 + 定位到的安装路径，不拼接任何用户输入
  // js 形态：用独立安装的 node.exe，不能用 process.execPath（Cindy 打包版已关 RunAsNode）
  // bin 形态：官方原生可执行文件，直接 spawn，不需要 Node
  let spawnCmd;
  const agentArgs = ['--acp'];
  if (remoteMode) agentArgs.push(...REMOTE_TOOL_ARGS); // 本次启动禁用全部内置工具
  if (located.kind === 'js') {
    const nodeBin = resolveNodeBinary();
    if (!nodeBin) {
      log('No usable Node.js >= 20.18 found to run the Qoder CLI.');
      log('Install Node.js from https://nodejs.org/ (or set QODER_NODE_PATH to node.exe).');
      process.exit(1);
    }
    log(`using node: ${nodeBin}`);
    spawnCmd = nodeBin;
    agentArgs.unshift(located.cliPath);
  } else {
    spawnCmd = located.cliPath;
  }
  const agent = spawn(spawnCmd, agentArgs, {
    cwd: remoteCwd || undefined,
    stdio: ['pipe', 'pipe', 'inherit'],
    env,
    windowsHide: true,
  });

  let forcedExitCode = null;        // 远程模式监控强制终止时固定的退出码
  let killed = false;               // 触发 fail-closed 终止后不再转发任何行

  // ---- 字节流转发（按行处理，两种模式一致）----

  // Cindy stdin → agent stdin：原样 pipe，保证字节级等价（含不完整行与背压）。
  process.stdin.pipe(agent.stdin);

  // agent stdout → Cindy stdout：按 \n 分帧。完整行尝试 JSON.parse：
  //   - 是"带 error 成员的 JSON-RPC 响应（有 id、无 result）"且命中分类 → 注入
  //     error.data._meta.cindy 后重新序列化输出；
  //   - 其余一律原字节 + '\n' 透传（保留行尾 \r）。
  // 流结束时把不完整的尾行原样补发（不补 '\n'），最后一条 ACP 消息不丢。
  let outBuf = Buffer.alloc(0);
  agent.stdout.on('data', (chunk) => {
    outBuf = outBuf.length ? Buffer.concat([outBuf, chunk]) : chunk;
    let idx;
    while ((idx = outBuf.indexOf(0x0a)) !== -1) {
      const raw = outBuf.subarray(0, idx);
      outBuf = outBuf.subarray(idx + 1);
      forwardAgentLine(raw);
    }
  });

  function forwardAgentLine(raw) {
    if (killed) return; // fail-closed 终止已触发：不再转发
    let msg = null;
    try { msg = JSON.parse(raw.toString('utf8')); } catch { msg = null; }
    if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
      observeAgentMessage(msg); // 先监控（看原始包装视图），再做 MCP 还原
      if (killed) return; // 本行触发了终止：不转发
      const restored = restoreMcpWrapping(msg);
      if (msg.error && msg.id !== undefined && msg.result === undefined) {
        const merged = injectCindyErrorMeta(msg);
        if (merged) {
          writeAcp(Buffer.from(JSON.stringify(merged) + '\n', 'utf8'));
          return;
        }
      }
      if (restored) {
        writeAcp(Buffer.from(JSON.stringify(msg) + '\n', 'utf8'));
        return;
      }
    }
    writeAcp(Buffer.concat([raw, NL])); // 原字节透传
  }

  function writeAcp(buf) {
    try { process.stdout.write(buf); } catch {}
  }

  // 远程模式兜底监控（真机探测证实的精确判定）：_meta.qoder.toolName 不是
  // mcp_list/mcp_get/mcp_call 元工具之一的 tool_call 一律视为内置/未知工具——
  // 若 --tools flag 在未来 CLI 版本失效，立即终止任务，避免在错误电脑上读写文件。
  function observeAgentMessage(msg) {
    if (!remoteMode) return;
    if (msg.method !== 'session/update' || !msg.params || typeof msg.params !== 'object') return;
    const update = msg.params.update;
    if (!update || typeof update !== 'object' || update.sessionUpdate !== 'tool_call') return;
    if (isMcpToolCall(update)) return; // MCP 工具放行（Cindy 传入的 server 提供）
    const toolName = declaredToolName(update) || '(unknown)';
    const label = BUILTIN_TOOL_NAMES.includes(toolName) ? '内置工具' : '未知工具';
    forceKill(`remote workspace 模式下检测到${label}调用：toolName=${toolName} kind=${update.kind} toolCallId=${update.toolCallId} —— --tools 禁用疑似失效，立即终止任务（避免读写错误电脑上的文件）`);
  }

  function forceKill(reason) {
    if (killed) return;
    killed = true;
    log('FATAL:', reason);
    forcedExitCode = 1;
    try { process.stdin.destroy(); } catch {}
    try { if (agent.stdin) agent.stdin.destroy(); } catch {}
    try { agent.kill(); } catch {}
    // 兜底：agent 若迟迟不退，3s 后直接退出（退出码 1）
    setTimeout(() => process.exit(1), 3000);
  }

  // 退出时序：agent 退出后必须先等 stdout 完全排空再退出，否则最后一条 ACP 消息会丢
  let agentExitCode = null; // null = agent 尚未退出
  let stdoutDrained = false;
  let finished = false;

  const flushPartialStdout = () => {
    if (outBuf.length) {
      writeAcp(outBuf);
      outBuf = Buffer.alloc(0);
    }
  };

  function finish() {
    if (finished || agentExitCode === null || !stdoutDrained) return;
    finished = true;
    if (remoteCwd) rmRfRetrySync(remoteCwd);
    // 末尾数据可能还在写往 process.stdout 的管道里（Windows 管道写入是异步的），
    // 留出短暂宽限再 process.exit，避免截断最后一条消息
    setTimeout(() => process.exit(agentExitCode), STDOUT_FLUSH_GRACE_MS);
  }

  const markDrained = () => {
    stdoutDrained = true;
    finish();
  };
  agent.stdout.on('end', () => {
    flushPartialStdout(); // 先补发不完整的尾行，再标记排空
    markDrained();
  });
  agent.stdout.on('close', markDrained);

  agent.on('exit', (code) => {
    agentExitCode = forcedExitCode !== null ? forcedExitCode : (code === null ? 1 : code);
    finish();
    // 兜底：stdout 的 end 迟迟不到时也要退出（正常情况下 end 会先到）
    setTimeout(() => {
      stdoutDrained = true;
      finish();
    }, STDOUT_DRAIN_FALLBACK_MS);
  });

  agent.on('error', (err) => {
    log('failed to start Qoder CLI:', (err && err.stack) || err);
    process.exit(1);
  });

  // 转发路径上的 EPIPE 等流错误不应当成未捕获异常打崩进程；退出由上面的时序负责
  const swallowStreamError = (err) => {
    log('stream error:', (err && err.message) || err);
  };
  process.stdin.on('error', swallowStreamError);
  process.stdout.on('error', swallowStreamError);
  agent.stdin.on('error', swallowStreamError);
  agent.stdout.on('error', swallowStreamError);

  // 进程退出兜底：远程模式的临时空目录尽力清理（句柄释放晚于 exit 事件时可能残留）
  process.on('exit', () => {
    if (remoteCwd) {
      try { fs.rmSync(remoteCwd, { recursive: true, force: true }); } catch {}
    }
  });
}

main();
