'use strict';

// qoder-harness 主 worker —— JSON-RPC over stdio（CommonJS，只用 node: 内置模块）。
// stdout 只写 JSON-RPC 行；日志一律走 stderr。
// 方法：detect / probeModels / usage / accountStatus / echo。

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const PKG_PATH = path.join('@qoder-ai', 'qodercli');
const CLI_REL = path.join('bundle', 'qodercli.js');

const FIND_TIMEOUT_MS = 10000;      // npm root -g 超时
const STATUS_TIMEOUT_MS = 15000;    // qodercli status 超时
const PROBE_TIMEOUT_MS = 30000;     // ACP 模型探测超时
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_MODELS = 200;
const MAX_TEXT = 200;
// qodercli 要求 Node >= 20.18.1；不能用 process.execPath（打包版 Cindy.exe 关了 RunAsNode）
const MIN_NODE = { major: 20, minor: 18 };

let activeProbeChild = null;
let activeProbeCwd = null;
let resolvedNodeBin;

function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try { process.stderr.write('[qoder-harness] ' + line + '\n'); } catch {}
}

function messageOf(e) {
  return String((e && e.message) || e);
}

function clampText(value, max = MAX_TEXT) {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// ---- 独立 node.exe 解析（不能用 process.execPath：打包版 Cindy.exe 关了 RunAsNode）----

function nodeSatisfies(bin) {
  try {
    const out = spawnSync(bin, ['-v'], {
      timeout: 5000,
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

function getNodeBinary() {
  if (resolvedNodeBin) return resolvedNodeBin;
  const candidates = [];
  if (process.env.QODER_NODE_PATH) candidates.push(process.env.QODER_NODE_PATH);
  if (process.platform === 'win32') {
    try {
      const out = spawnSync('where.exe', ['node'], {
        timeout: 5000,
        windowsHide: true,
        encoding: 'utf8',
      });
      for (const line of String(out.stdout || '').split(/\r?\n/)) {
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
  candidates.push(process.execPath); // 最后兜底
  for (const c of candidates) {
    if (c && nodeSatisfies(c)) {
      resolvedNodeBin = c;
      return c;
    }
  }
  return null;
}

// ---------------- CLI 定位 ----------------

function readPackageVersion(startDir) {
  let dir = startDir;
  for (let i = 0; i < 6 && dir; i++) {
    const pj = path.join(dir, 'package.json');
    if (isFile(pj)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
        if (pkg && typeof pkg.version === 'string' && pkg.version) return pkg.version;
      } catch {}
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function envCliCandidates() {
  const out = [];
  const raw = process.env.QODER_CLI_PATH;
  if (raw && raw.trim()) {
    const p = raw.trim();
    if (isFile(p)) {
      out.push(p);
    } else {
      out.push(path.join(p, CLI_REL));
      out.push(path.join(p, 'qodercli.js'));
      out.push(path.join(p, 'qodercli.exe'));
      out.push(path.join(p, 'qodercli'));
    }
  }
  return out;
}

function defaultCliCandidates() {
  const out = [];
  const appData = process.env.APPDATA;
  if (appData) out.push(path.join(appData, 'npm', 'node_modules', PKG_PATH, CLI_REL));
  return out;
}

// ---- CLI 形态 ----------------
// Qoder CLI 有两种发行形态：npm 包的 bundle/qodercli.js（'js'，需系统 Node）与
// 官方安装器的原生可执行文件（'bin'，如 ~/.qoder/bin/qodercli/qodercli-1.x.y，
// 经 ~/.local/bin/qodercli 暴露）。只认 js 会把官装用户判成「未安装」，所以两种都探。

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

function readMagicKind(p) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(8);
    const n = fs.readSync(fd, buf, 0, 8, 0);
    if (n < 4) return null;
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'bin'; // ELF
    if (buf[0] === 0x4d && buf[1] === 0x5a) return 'bin'; // PE
    const magic = buf.readUInt32BE(0);
    if (magic === 0xfeedface || magic === 0xfeedfacf || magic === 0xcefaedfe
      || magic === 0xcffaedfe || magic === 0xcafebabe || magic === 0xcafebabf) return 'bin'; // Mach-O
    if (buf[0] === 0x23 && buf[1] === 0x21) return 'script'; // #!
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

// 路径 → { cliPath, kind } 或 null；符号链接先解到真实文件
function classifyCliFile(p) {
  let real = p;
  try { real = fs.realpathSync(p); } catch {}
  if (!isFile(real)) return null;
  if (/\.js$/i.test(real)) return { cliPath: real, kind: 'js' };
  if (readMagicKind(real) === 'bin' && isExecutable(real)) return { cliPath: real, kind: 'bin' };
  return null;
}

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

function npmRootGlobal(timeoutMs) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? (process.env.ComSpec || 'cmd.exe') : 'npm';
    const args = isWin ? ['/d', '/s', '/c', 'npm root -g'] : ['root', '-g'];
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      log('npm root -g 启动失败:', messageOf(e));
      resolve(null);
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve(null);
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      log('npm root -g 失败:', messageOf(e));
      resolve(null);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) {
        if (stderr.trim()) log('npm root -g stderr:', stderr.trim().slice(0, 200));
        resolve(null);
        return;
      }
      const line = stdout.split(/\r?\n/).map((x) => x.trim()).find(Boolean);
      resolve(line || null);
    });
  });
}

async function findCli() {
  const candidates = [...envCliCandidates(), ...pathCliCandidates(), ...defaultCliCandidates(), ...nativeFixedCandidates()];
  for (const candidate of candidates) {
    const found = classifyCliFile(candidate);
    if (found) {
      return {
        cliPath: found.cliPath,
        kind: found.kind,
        version: found.kind === 'js' ? readPackageVersion(path.dirname(found.cliPath)) : undefined,
      };
    }
  }
  const root = await npmRootGlobal(FIND_TIMEOUT_MS);
  if (root) {
    const cliJs = path.join(root, PKG_PATH, CLI_REL);
    if (isFile(cliJs)) return { cliPath: cliJs, kind: 'js', version: readPackageVersion(path.dirname(cliJs)) };
  }
  return null;
}

// ---------------- qodercli status ----------------

function parseStatusObject(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch {}
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  return null;
}

// env: 传 process.env 或其副本；不修改调用方的 env
function runStatus(cli, env, timeoutMs) {
  return new Promise((resolve) => {
    let cmd;
    let args;
    if (cli.kind === 'js') {
      const nodeBin = getNodeBinary();
      if (!nodeBin) {
        log('no usable Node.js >= 20.18 found for qodercli status');
        resolve(null);
        return;
      }
      cmd = nodeBin;
      args = [cli.cliPath, 'status', '-o', 'json'];
    } else {
      cmd = cli.cliPath;
      args = ['status', '-o', 'json'];
    }
    let child;
    try {
      child = spawn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });
    } catch (e) {
      log('status 启动失败:', messageOf(e));
      resolve(null);
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve(null);
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      log('status 进程错误:', messageOf(e));
      resolve(null);
    });
    child.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const parsed = parseStatusObject(stdout);
      if (parsed) { resolve(parsed); return; }
      if (stderr.trim()) log('status stderr:', stderr.trim().slice(0, 300));
      resolve(null);
    });
  });
}

function mapStatusToAccount(status) {
  if (!status || !status.logged_in) return { state: 'signed-out' };
  const identity = {};
  const email = clampText(status.email);
  const name = clampText(status.username);
  if (email) identity.email = email;
  if (name) identity.name = name;
  const out = { state: 'signed-in', identity };
  const plan = clampText(status.user_type);
  if (plan) out.plan = plan;
  return out;
}

// ---------------- 并发合并 ----------------

const inflight = new Map();
function dedupe(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => fn())().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// ---------------- RPC 方法 ----------------

async function handleDetect() {
  const cli = await findCli();
  if (!cli) return { installed: false };
  const status = await runStatus(cli, process.env, STATUS_TIMEOUT_MS);
  const account = status
    ? {
        loggedIn: !!status.logged_in,
        username: clampText(status.username),
        email: clampText(status.email),
        userType: clampText(status.user_type),
        orgId: clampText(status.org_id),
      }
    : null;
  const out = { installed: true, cliPath: cli.cliPath, cliKind: cli.kind };
  const version = cli.version || (status && clampText(status.version, 64));
  if (version) out.version = version;
  if (account) out.account = account;
  return out;
}

function probeWithCli(cli) {
  return new Promise((resolve, reject) => {
    let cwd;
    try {
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-probe-'));
    } catch (e) {
      reject(new Error('创建探测临时目录失败: ' + messageOf(e)));
      return;
    }

    const nodeBin = cli.kind === 'js' ? getNodeBinary() : null;
    if (cli.kind === 'js' && !nodeBin) {
      reject(new Error('未找到可用的 Node.js >= 20.18（运行 qodercli --acp 需要）'));
      return;
    }
    const spawnCmd = cli.kind === 'js' ? nodeBin : cli.cliPath;
    const spawnArgs = cli.kind === 'js' ? [cli.cliPath, '--acp'] : ['--acp'];
    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      rmRfRetry(cwd);
      reject(new Error('启动 qodercli --acp 失败: ' + messageOf(e)));
      return;
    }
    activeProbeChild = child;
    activeProbeCwd = cwd;

    let settled = false;
    let stderrTail = '';
    let nextId = 1;
    const pending = new Map();
    const overallTimer = setTimeout(() => finish(new Error('探测超时（30s）')), PROBE_TIMEOUT_MS);

    // Windows 上子进程被 TerminateProcess 后 cwd 句柄稍晚才释放，同步重试几轮，
    // 失败再交异步重试兜底；worker 被立即停掉时也能尽量不留临时目录。
    function rmRfRetry(dir) {
      for (let i = 0; i < 10; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch { break; }
      }
      let tries = 0;
      const step = () => {
        try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
        if (++tries < 8) setTimeout(step, 250);
      };
      setTimeout(step, 500);
    }

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      try { if (child.stdin) child.stdin.destroy(); } catch {}
      try { child.kill(); } catch {}
      activeProbeChild = null;
      activeProbeCwd = null;
      rmRfRetry(cwd);
      if (err) {
        if (stderrTail.trim()) log('probe stderr:', stderrTail.trim().slice(-600));
        reject(err);
      } else {
        resolve(result);
      }
    }

    child.stderr.on('data', (d) => { stderrTail = (stderrTail + String(d)).slice(-2000); });
    child.on('error', (e) => finish(new Error('qodercli --acp 进程错误: ' + messageOf(e))));

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (raw) => {
      const line = String(raw).trim();
      if (!line) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(messageOf(msg.error.message) || ('error ' + msg.error.code)));
        else entry.resolve(msg.result);
      }
      // 通知与 agent→client 请求一律忽略（探测不发 prompt）
    });

    function request(method, params, timeoutMs) {
      return new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          if (pending.has(id)) { pending.delete(id); rej(new Error('超时: ' + method)); }
        }, timeoutMs);
        pending.set(id, { resolve: res, reject: rej, timer });
        const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
        try { child.stdin.write(payload + '\n'); }
        catch (e) {
          clearTimeout(timer);
          pending.delete(id);
          rej(new Error('写入失败: ' + messageOf(e)));
        }
      });
    }

    (async () => {
      try {
        await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        }, 10000);
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
        } catch {}
        const sn = await request('session/new', { cwd, mcpServers: [] }, 20000);
        const result = sn || {};
        const available = result.models && Array.isArray(result.models.availableModels)
          ? result.models.availableModels
          : [];
        const availableModes = result.modes && Array.isArray(result.modes.availableModes)
          ? result.modes.availableModes
          : [];

        const models = [];
        const seen = new Set();
        for (const m of available) {
          if (!m || typeof m.modelId !== 'string' || !m.modelId) continue;
          if (seen.has(m.modelId)) continue;
          seen.add(m.modelId);
          models.push({
            id: m.modelId.slice(0, 256),
            name: clampText(m.name) || m.modelId.slice(0, 256),
            description: clampText(m.description),
          });
          if (models.length >= MAX_MODELS) break;
        }
        const modes = availableModes
          .map((m) => {
            if (typeof m === 'string') return m;
            if (m && typeof m.id === 'string' && m.id) return m.id;
            return null;
          })
          .filter(Boolean)
          .slice(0, 50);

        if (result.sessionId) {
          try { await request('session/close', { sessionId: result.sessionId }, 3000); } catch {}
        }
        finish(null, { models, modes });
      } catch (e) {
        finish(new Error('模型探测失败: ' + messageOf(e)));
      }
    })();
  });
}

let probeCache = null;
let probeInFlight = null;

function handleProbeModels() {
  if (probeCache && Date.now() - probeCache.at < PROBE_CACHE_TTL_MS) {
    return Promise.resolve(probeCache.result);
  }
  if (probeInFlight) return probeInFlight;
  probeInFlight = (async () => {
    const cli = await findCli();
    if (!cli) return { models: [], modes: [], notInstalled: true };
    return probeWithCli(cli);
  })().then((result) => {
    probeInFlight = null;
    if (result && result.notInstalled) {
      // 未安装：返回空列表但不缓存，装好后的下一次探测立即可用
      return { models: [], modes: [] };
    }
    probeCache = { at: Date.now(), result };
    return result;
  }, (e) => {
    probeInFlight = null;
    throw e;
  });
  return probeInFlight;
}

// ---------------- 账号用量 ----------------
//
// v1 产品决策：账号级配额接口暂不可用。CLI 的 bearer token 保存在 WASM 加密的凭据文件里，
// 我们不能读取或解密该文件；CLI 也没有 usage 子命令，因此当前拿不到任何数据。
// 下列接口全部需要 bearer token，禁止尝试解密 CLI 凭据 store：
//   GET /api/v2/quota/usage
//   GET /api/v2/user/plan
//   GET /sash/api/v2/me/usage
//
// 一旦有了数据源，probeAccountUsage(accountDir) 必须返回如下快照（无数据时返回 null）：
//   {
//     updatedAt: 1765400000000,                  // 快照时间（unix ms）
//     windows: [                                 // 用量窗口，可为空数组
//       {
//         label: 'Weekly',                       // 窗口名
//         remainingPercent: 80,                  // 剩余百分比 0-100
//         resetsAt: 1765400000000,               // 可选：重置时间（unix ms）
//         windowMinutes: 300,                    // 可选：窗口时长（分钟）
//         models: ['qwen3-coder', ...],          // 可选：适用的模型
//       },
//     ],
//     balances: [{ currency: 'CNY', amount: '12.30' }], // 金额用字符串，避免浮点误差
//   }
async function probeAccountUsage(accountDir) {
  return null; // v1：无可用数据源（原因见上），接入后按上述快照返回
}

// 节流：活跃期短 TTL（5 分钟）+ 空闲期长冷却（60 分钟）。
// 宿主侧（桌面、菜单栏、小组件、手机）可能高频触发 usage，必须合并并发探测、尽量少启动进程。
const USAGE_ACTIVE_TTL_MS = 5 * 60 * 1000;      // 活跃期缓存有效期
const USAGE_IDLE_TTL_MS = 60 * 60 * 1000;       // 空闲期缓存有效期（长冷却）
const USAGE_ACTIVE_WINDOW_MS = 10 * 60 * 1000;  // 距上次调用不超过 10 分钟视为“活跃”
const USAGE_NULL_TTL_MS = USAGE_ACTIVE_TTL_MS;  // null 结果只按短 TTL 缓存，避免接入数据源后长时间不可见

// accountDir -> { lastAttemptAt, lastSuccessAt, lastActivityAt, cached }
const usageThrottle = new Map();

function usageStateFor(accountDir) {
  let st = usageThrottle.get(accountDir);
  if (!st) {
    st = { lastAttemptAt: 0, lastSuccessAt: 0, lastActivityAt: 0, cached: null };
    usageThrottle.set(accountDir, st);
  }
  return st;
}

async function handleUsage(params) {
  const p = params || {};
  // harnessId 从宽处理：v1 只有本 harness，不匹配时静默忽略、不报错
  const dir = typeof p.accountDir === 'string' ? p.accountDir.trim() : '';
  const st = usageStateFor(dir);
  const now = Date.now();
  // 用“上一次调用”的时间戳判断活跃：本次调用自身必然落在 10 分钟窗口内，不能先刷新再判断
  const wasActive = st.lastActivityAt > 0 && now - st.lastActivityAt <= USAGE_ACTIVE_WINDOW_MS;
  st.lastActivityAt = now; // 每次调用都刷新活跃时间戳

  if (st.cached) {
    const age = now - st.cached.at;
    const ttl = st.cached.short
      ? USAGE_NULL_TTL_MS
      : (wasActive ? USAGE_ACTIVE_TTL_MS : USAGE_IDLE_TTL_MS);
    if (age < ttl) return st.cached.result;
  }

  // 并发调用按 accountDir 合并；探测结果（含 null）写入缓存
  return dedupe('usage:' + dir, async () => {
    st.lastAttemptAt = Date.now();
    const result = await probeAccountUsage(dir);
    const empty = result === null || result === undefined;
    st.cached = { at: Date.now(), short: empty, result: empty ? null : result };
    if (!empty) st.lastSuccessAt = Date.now();
    return st.cached.result;
  });
}

async function handleAccountStatus(params) {
  const p = params || {};
  const cli = await findCli();
  if (!cli) return { state: 'signed-out' };
  let env = process.env;
  const accountDir = typeof p.accountDir === 'string' ? p.accountDir.trim() : '';
  if (accountDir) {
    env = Object.assign({}, process.env);
    env.QODER_CONFIG_DIR = accountDir;
  }
  const status = await runStatus(cli, env, STATUS_TIMEOUT_MS);
  return mapStatusToAccount(status);
}

function handleEcho(params) {
  return { text: String((params && params.text) || '') };
}

const METHODS = {
  detect: (params) => dedupe('detect', () => handleDetect(params)),
  probeModels: () => handleProbeModels(),
  usage: (params) => handleUsage(params),
  accountStatus: (params) => {
    const dir = params && typeof params.accountDir === 'string' ? params.accountDir.trim() : '';
    return dedupe('accountStatus:' + dir, () => handleAccountStatus(params));
  },
  echo: (params) => handleEcho(params),
};

// ---------------- JSON-RPC stdio 服务 ----------------

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function hasId(req) {
  return req && req.id !== undefined;
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const s = String(line).trim();
  if (!s) return;
  let req;
  try {
    req = JSON.parse(s);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
    if (hasId(req)) reply({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  const handler = METHODS[req.method];
  if (!handler) {
    if (hasId(req)) reply({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found: ' + req.method } });
    return;
  }
  Promise.resolve()
    .then(() => handler(req.params && typeof req.params === 'object' ? req.params : {}))
    .then((result) => {
      if (hasId(req)) reply({ jsonrpc: '2.0', id: req.id, result });
    })
    .catch((e) => {
      log('RPC', req.method, 'failed:', messageOf(e));
      if (hasId(req)) {
        reply({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: messageOf(e) } });
      }
    });
});

process.on('unhandledRejection', (e) => log('unhandledRejection:', messageOf(e)));
process.on('uncaughtException', (e) => {
  log('uncaughtException:', messageOf(e));
  process.exit(1);
});
process.on('exit', () => {
  try { if (activeProbeChild) activeProbeChild.kill(); } catch {}
  try { if (activeProbeCwd) fs.rmSync(activeProbeCwd, { recursive: true, force: true }); } catch {}
});
