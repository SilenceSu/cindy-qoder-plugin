#!/usr/bin/env node
// qoder-acp.cjs —— Qoder CLI 的 ACP 引擎入口（Cindy 每个任务直接启动一个进程）。
//
// 职责：定位本机安装的 qodercli → 用 Cindy 内置 Node 启动 `qodercli --acp`
//       → 在 stdin/stdout 之间原样转发 ACP JSON-RPC 字节流（不做任何解析/改写）。
//
// 约定：stdout 只允许出现 ACP 字节；任何日志一律写 stderr（Cindy 会截断后记入插件日志）。
// 依赖：仅 node: 内置模块，无 npm 依赖。

'use strict';

const { spawn, execSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CLI_RELATIVE = path.join('bundle', 'qodercli.js');
const PACKAGE_DIR = path.join('@qoder-ai', 'qodercli');
const NPM_ROOT_TIMEOUT_MS = 10000;
const STDOUT_FLUSH_GRACE_MS = 100;
const STDOUT_DRAIN_FALLBACK_MS = 3000;
const NODE_VERSION_TIMEOUT_MS = 5000;
// qodercli 要求 Node >= 20.18.1；打包版 Cindy.exe 已关 RunAsNode，不能用它跑外部 JS
const MIN_NODE = { major: 20, minor: 18 };

function log(...parts) {
  process.stderr.write('[qoder-acp] ' + parts.map(String).join(' ') + '\n');
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// 显式指定的值既可能是 qodercli.js 文件本身，也可能是包目录
function resolveFromExplicitValue(value) {
  const p = path.resolve(value);
  if (isFile(p)) return p;
  const inPackage = path.join(p, CLI_RELATIVE);
  if (isFile(inPackage)) return inPackage;
  return null;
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

// 检测顺序：QODER_CLI_PATH → %APPDATA%\npm\... → `npm root -g`
function locateCli() {
  const tried = [];

  const override = process.env.QODER_CLI_PATH;
  if (override) {
    const resolved = resolveFromExplicitValue(override);
    if (resolved) return { cliJs: resolved, source: 'QODER_CLI_PATH' };
    tried.push(`QODER_CLI_PATH=${override} (no qodercli.js there)`);
  }

  if (process.env.APPDATA) {
    const appDataCli = path.join(
      process.env.APPDATA, 'npm', 'node_modules', PACKAGE_DIR, CLI_RELATIVE
    );
    if (isFile(appDataCli)) return { cliJs: appDataCli, source: 'APPDATA default npm prefix' };
    tried.push(appDataCli);
  }

  const npmRoot = findNpmGlobalRoot();
  if (npmRoot) {
    const npmCli = path.join(npmRoot, PACKAGE_DIR, CLI_RELATIVE);
    if (isFile(npmCli)) return { cliJs: npmCli, source: 'npm root -g' };
    tried.push(npmCli);
  }

  return { cliJs: null, tried };
}

function parseArgs(argv) {
  const parsed = { accountDir: null, unsupported: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cindy-account-dir') {
      parsed.accountDir = argv[++i] ?? '';
    } else if (arg.startsWith('--cindy-account-dir=')) {
      parsed.accountDir = arg.slice('--cindy-account-dir='.length);
    } else if (arg === '--cindy-remote-workspace' || arg === '--cindy-guest-workspace') {
      parsed.unsupported = arg;
    }
  }
  return parsed;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.unsupported) {
    log(`${parsed.unsupported}: remote workspace not supported (planned M4)`);
    process.exit(1);
  }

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

  const located = locateCli();
  if (!located.cliJs) {
    log('Qoder CLI not found (qodercli.js). Tried:');
    for (const candidate of located.tried) log('  - ' + candidate);
    log('Install it with `npm install -g @qoder-ai/qodercli`, or set QODER_CLI_PATH to qodercli.js.');
    process.exit(1);
  }
  log(`using Qoder CLI: ${located.cliJs} (${located.source})`);

  const nodeBin = resolveNodeBinary();
  if (!nodeBin) {
    log('No usable Node.js >= 20.18 found to run the Qoder CLI.');
    log('Install Node.js from https://nodejs.org/ (or set QODER_NODE_PATH to node.exe).');
    process.exit(1);
  }
  log(`using node: ${nodeBin}`);

  const env = { ...process.env };
  if (accountDir) env.QODER_CONFIG_DIR = accountDir;

  // 参数全部是常量 + 定位到的安装路径，不拼接任何用户输入
  // 注意：用独立安装的 node.exe，不能用 process.execPath（Cindy 打包版已关 RunAsNode）
  const agent = spawn(nodeBin, [located.cliJs, '--acp'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env,
    windowsHide: true,
  });

  // 字节级原样转发：Cindy stdin → qodercli stdin；qodercli stdout → Cindy stdout
  process.stdin.pipe(agent.stdin);
  agent.stdout.pipe(process.stdout);

  // 退出时序：agent 退出后必须先等 stdout 完全排空再退出，否则最后一条 ACP 消息会丢
  let agentExitCode = null; // null = agent 尚未退出
  let stdoutDrained = false;
  let finished = false;

  function finish() {
    if (finished || agentExitCode === null || !stdoutDrained) return;
    finished = true;
    // 末尾数据可能还在写往 process.stdout 的管道里（Windows 管道写入是异步的），
    // 留出短暂宽限再 process.exit，避免截断最后一条消息
    setTimeout(() => process.exit(agentExitCode), STDOUT_FLUSH_GRACE_MS);
  }

  const markDrained = () => {
    stdoutDrained = true;
    finish();
  };
  agent.stdout.on('end', markDrained);
  agent.stdout.on('close', markDrained);

  agent.on('exit', (code) => {
    agentExitCode = code === null ? 1 : code;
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
  agent.stdin.on('error', swallowStreamError);
  agent.stdout.on('error', swallowStreamError);
}

main();
