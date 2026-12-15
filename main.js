// qoder-harness 电子脑（浏览器沙箱）：
// - 启动时与收到 harnesses-refresh-requested 时检测 CLI、探测模型并 PUT /harnesses 发布引擎状态；
// - 通过 BroadcastChannel 给设置页提供状态查询与刷新；
// - 保留脚手架的 node_echo 工具处理。

const HARNESS_ID = 'qoder';
const MODES = ['default', 'acceptEdits', 'auto'];
const INSTALL_CMD = 'npm install -g @qoder-ai/qodercli（或使用 Qoder 官方 CLI 安装器）';
const CHANNEL_NAME = 'qoder-harness';

const channel = new BroadcastChannel(CHANNEL_NAME);
const handledReqIds = new Set();
let refreshInFlight = null;

function log(...args) {
  console.log('[qoder-harness]', ...args);
}

function messageOf(e) {
  return String((e && e.message) || e);
}

async function rpc(method, params, timeoutMs) {
  const response = await cindy.node.request({ method, params, timeoutMs });
  if (!response.ok) throw new Error(response.message || (method + ' failed'));
  return response.result;
}

async function runDetect() {
  try {
    return await rpc('detect', {}, 30000);
  } catch (e) {
    log('detect failed:', messageOf(e));
    return { installed: false, detectError: messageOf(e) };
  }
}

async function fetchAccount() {
  try {
    return await rpc('accountStatus', { harnessId: HARNESS_ID }, 30000);
  } catch (e) {
    log('accountStatus failed:', messageOf(e));
    return null;
  }
}

// 用量查询：worker 侧带节流缓存，失败一律降级为 null，绝不抛错
async function fetchUsage() {
  try {
    return await rpc('usage', { harnessId: HARNESS_ID }, 10000);
  } catch (e) {
    log('usage failed:', messageOf(e));
    return null;
  }
}

function buildEntry(detect, models) {
  const installed = !!(detect && detect.installed && !detect.detectError);
  const entry = { id: HARNESS_ID, available: installed, modes: MODES.slice(), accounts: { methods: [] } };
  if (installed) {
    if (detect.version) entry.version = String(detect.version).slice(0, 64);
    entry.models = Array.isArray(models) ? models : [];
    // M4：支持同账号远程工作区（远程任务里入口会关掉 qodercli 自带工具，改用 Cindy 的 MCP 工具）
    entry.remoteWorkspace = true;
  } else {
    entry.reason = 'not-installed';
    entry.message = INSTALL_CMD;
  }
  return entry;
}

async function putHarnesses(entry) {
  try {
    const res = await fetch('/harnesses', { method: 'PUT', body: JSON.stringify({ harnesses: [entry] }) });
    if (res.status === 404 || res.status === 403) return; // 旧版 Cindy / 清单未声明：静默忽略
    if (!res.ok) log('PUT /harnesses -> HTTP', res.status);
  } catch (e) {
    log('PUT /harnesses failed:', messageOf(e));
  }
}

function broadcastStatus(data) {
  try { channel.postMessage({ type: 'qoder-status', data }); } catch {}
}

// 完整刷新：detect + probeModels + usage + PUT /harnesses（models 为空也照常发布 available）
async function refresh() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const detect = await runDetect();
      const installed = !!(detect && detect.installed && !detect.detectError);
      let models = [];
      if (installed) {
        try {
          const probe = await rpc('probeModels', {}, 60000);
          models = (probe && Array.isArray(probe.models)) ? probe.models : [];
        } catch (e) {
          log('probeModels failed:', messageOf(e));
        }
      }
      if (!detect || !detect.detectError) {
        await putHarnesses(buildEntry(detect, models));
      }
      const account = installed ? await fetchAccount() : null;
      const usage = await fetchUsage();
      const data = { detect, account, usage, models, updatedAt: Date.now() };
      broadcastStatus(data);
      return data;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

// 轻量状态：detect + accountStatus + usage（不探测模型、不发布）
async function statusOnly() {
  const detect = await runDetect();
  const installed = !!(detect && detect.installed && !detect.detectError);
  let account = null;
  if (installed) {
    account = await fetchAccount();
    if (!account && detect.account) {
      account = {
        state: detect.account.loggedIn ? 'signed-in' : 'signed-out',
        identity: detect.account.loggedIn
          ? { email: detect.account.email, name: detect.account.username }
          : undefined,
        plan: detect.account.userType,
      };
      if (!account.identity) delete account.identity;
    }
  }
  const usage = await fetchUsage();
  return { detect, account, usage, updatedAt: Date.now() };
}

channel.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'qoder-request') {
    const reqId = String(msg.reqId || '');
    if (!reqId || handledReqIds.has(reqId)) return;
    handledReqIds.add(reqId);
    if (handledReqIds.size > 200) {
      let n = 0;
      for (const key of handledReqIds) {
        handledReqIds.delete(key);
        if (++n >= 100) break;
      }
    }
    const run = msg.action === 'refresh' ? refresh : statusOnly;
    run()
      .then((data) => { channel.postMessage({ type: 'qoder-status', reqId, data }); })
      .catch((e) => { channel.postMessage({ type: 'qoder-status', reqId, data: { error: messageOf(e) } }); });
  }
};

cindy.onHostMessage(async function (msg) {
  if (msg.type === 'tool-call' && msg.tool === 'node_echo') {
    const response = await cindy.node.request({
      method: 'echo',
      params: { text: String(msg.args.text || '') }
    });
    if (!response.ok) {
      await cindy.send({
        type: 'tool-result', callId: msg.callId, ok: false,
        errorCode: 'NODE_REQUEST_FAILED', message: response.message
      });
      return;
    }
    await cindy.send({
      type: 'tool-result', callId: msg.callId, ok: true,
      result: response.result
    });
    return;
  }
  if (msg.type === 'harnesses-refresh-requested') {
    refresh().catch((e) => log('refresh failed:', messageOf(e)));
  }
});

refresh().catch((e) => log('initial refresh failed:', messageOf(e)));
