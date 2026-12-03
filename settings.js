// qoder-harness 设置页逻辑（外挂脚本：CSP 不放行内联 <script>）。
// 通过 BroadcastChannel 请电子脑（main.js）执行 detect / accountStatus / 刷新发布。

const HARNESS_ID = 'qoder';
const PLUGIN_ID = 'qoder-harness';
const CHANNEL_NAME = 'qoder-harness';
const REQUEST_TIMEOUT_MS = 45000;
const RETRY_INTERVAL_MS = 1200;

const $ = (id) => document.getElementById(id);
const channel = new BroadcastChannel(CHANNEL_NAME);
let pending = null;

function setRefreshing(on) {
  const button = $('refresh');
  button.disabled = on;
  button.textContent = on ? '检测中…' : '刷新状态';
}

function clearPending() {
  if (!pending) return;
  clearInterval(pending.timer);
  clearTimeout(pending.deadline);
  pending = null;
  setRefreshing(false);
}

function requestStatus(action) {
  if (pending) return;
  const reqId = 'r' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  pending = { reqId, action };
  setRefreshing(true);
  const post = () => {
    if (!pending || pending.reqId !== reqId) return;
    try { channel.postMessage({ type: 'qoder-request', reqId, action }); } catch {}
  };
  post();
  pending.timer = setInterval(post, RETRY_INTERVAL_MS);
  pending.deadline = setTimeout(() => {
    clearPending();
    showLine('插件后台无响应，请稍后重试', true);
  }, REQUEST_TIMEOUT_MS);
}

channel.onmessage = (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'qoder-status' || !msg.data) return;
  if (pending && msg.reqId === pending.reqId) clearPending();
  render(msg.data);
};

function showLine(text, warn) {
  const el = $('statusLine');
  el.hidden = !text;
  el.textContent = text || '';
  el.classList.toggle('warn', !!warn);
}

function badge(text, ok) {
  const span = document.createElement('span');
  span.className = 'badge ' + (ok ? 'ok' : 'bad');
  span.textContent = text;
  return span;
}

function setInstall(state, version) {
  const el = $('install');
  el.textContent = '';
  if (state === 'ok') {
    el.appendChild(badge('已安装', true));
    el.appendChild(document.createTextNode(' '));
    if (version) {
      el.appendChild(document.createTextNode('版本 ' + version));
    } else {
      const m = document.createElement('span');
      m.className = 'muted';
      m.textContent = '版本未知';
      el.appendChild(m);
    }
    $('rowInstall').hidden = true;
  } else if (state === 'bad') {
    el.appendChild(badge('未安装', false));
    $('rowInstall').hidden = false;
  } else if (state === 'error') {
    el.appendChild(badge('检测失败', false));
    $('rowInstall').hidden = true;
  } else {
    const m = document.createElement('span');
    m.className = 'muted';
    m.textContent = '检测中…';
    el.appendChild(m);
    $('rowInstall').hidden = true;
  }
}

function render(data) {
  const detect = data.detect || null;
  const account = data.account || null;
  const models = Array.isArray(data.models) ? data.models : null;

  if (detect && detect.detectError) setInstall('error');
  else if (detect && detect.installed) setInstall('ok', detect.version);
  else if (detect) setInstall('bad');
  else setInstall('unknown');

  const showAccount = !!(detect && detect.installed && !detect.detectError);
  const rowAccount = $('rowAccount');
  const rowLogin = $('rowLogin');
  if (showAccount && account && account.state === 'signed-in') {
    const identity = account.identity || {};
    const who = [identity.name, identity.email].filter(Boolean).join(' · ') || '已登录';
    rowAccount.hidden = false;
    $('account').textContent = account.plan ? who + '（' + account.plan + '）' : who;
    rowLogin.hidden = true;
  } else if (showAccount && account && account.state === 'signed-out') {
    rowAccount.hidden = false;
    $('account').textContent = '未登录';
    rowLogin.hidden = false;
  } else if (showAccount) {
    rowAccount.hidden = false;
    $('account').textContent = '登录状态未知';
    rowLogin.hidden = true;
  } else {
    rowAccount.hidden = true;
    rowLogin.hidden = true;
  }

  if (showAccount && models) {
    $('rowModels').hidden = false;
    $('models').textContent = models.length ? models.length + ' 个' : '暂未获取到';
  } else {
    $('rowModels').hidden = true;
  }

  const parts = [];
  if (detect && detect.detectError) parts.push('检测失败：' + detect.detectError);
  if (data.error) parts.push('出错：' + data.error);
  if (data.updatedAt) parts.push('上次检测 ' + new Date(data.updatedAt).toLocaleTimeString());
  showLine(parts.join(' · '), !!(detect && detect.detectError) || !!data.error);
}

async function paintCached() {
  try {
    const res = await fetch('/harnesses');
    if (!res.ok) return;
    const body = await res.json();
    const list = body && Array.isArray(body.harnesses) ? body.harnesses : [];
    const entry = list.find((h) => h && h.id === HARNESS_ID);
    if (!entry) return;
    if (entry.available) setInstall('ok', entry.version);
    else setInstall('bad');
  } catch {}
}

async function probeOpenSettingsSupport() {
  try {
    const res = await fetch('/harnesses/open-settings');
    if (res.status === 404) $('openSettings').hidden = true; // 旧版/手机/远程：隐藏按钮，保留文字指引
  } catch {}
}

async function wakeBackend() {
  try { await fetch('cindy-ghost://' + PLUGIN_ID + '/wake'); } catch {}
}

$('refresh').addEventListener('click', () => { requestStatus('refresh'); });

$('openSettings').addEventListener('click', async () => {
  const hint = $('hint');
  try {
    const res = await fetch('/harnesses/open-settings', {
      method: 'POST',
      body: JSON.stringify({ id: HARNESS_ID }),
    });
    if (res.ok) {
      hint.classList.remove('warn');
      hint.textContent = '已在「设置 → 模型供应商」中打开 Qoder CLI。';
      return;
    }
  } catch {}
  hint.classList.add('warn');
  hint.textContent = '无法自动打开，请到 Cindy「设置 → 模型供应商」选择 Qoder CLI。';
});

(async () => {
  await paintCached();
  probeOpenSettingsSupport();
  await wakeBackend();
  requestStatus('status');
})();
