const $ = (id) => document.getElementById(id);
const VERSION = chrome.runtime.getManifest().version;
let shownReport = null;

function timeAgo(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

// ---------- settings + stats ----------
function renderSettings(s) {
  const on = s.enabled !== false;
  $('enabled').checked = on;
  $('status').textContent = on ? 'On — blocking ads as they start' : 'Off — ads are left alone';
  $('status').classList.toggle('on', on);
  $('hidePanel').checked = !!s.hidePanel;
  $('showToasts').checked = s.showToasts !== false;
  $('count').textContent = s.blockedCount || 0;
  $('last').textContent = s.lastBlocked ? `${timeAgo(s.lastBlocked.at)} · ${s.lastBlocked.name}` : '—';
  $('last').title = s.lastBlocked ? s.lastBlocked.name : '';
  $('lastSeen').textContent = s.lastAdSeen ? timeAgo(s.lastAdSeen) : 'not yet';
  if (s.lastReport) renderReport(s.lastReport);
}

function load() {
  chrome.storage.local.get(
    { enabled: true, hidePanel: false, showToasts: true, blockedCount: 0, lastBlocked: null, lastAdSeen: null, lastReport: null },
    renderSettings,
  );
}

// ---------- report ----------
function renderReport(rep) {
  shownReport = rep;
  $('reportTitle').textContent = `Last attempt · ${rep.trigger === 'manual' ? 'button' : 'automatic'} · ${timeAgo(rep.at)}`;
  const res = $('reportResult');
  res.textContent = `${rep.ok ? '✓' : '✗'} ${rep.result}${rep.ms != null ? ` (${rep.ms} ms)` : ''}`;
  res.className = 'result ' + (rep.ok ? 'ok' : 'bad');
  const ol = $('reportSteps');
  ol.textContent = '';
  for (const s of rep.steps || []) {
    const li = document.createElement('li');
    li.className = s.ok === true ? 'ok' : s.ok === false ? 'bad' : 'info';
    const ic = document.createElement('span');
    ic.className = 'ic';
    ic.textContent = s.ok === true ? '✓' : s.ok === false ? '✗' : '•';
    const tx = document.createElement('span');
    tx.textContent = s.text;
    const ms = document.createElement('span');
    ms.className = 'ms';
    ms.textContent = `${s.ms}ms`;
    li.append(ic, tx, ms);
    ol.append(li);
  }
}

function reportText(rep) {
  const lines = [
    `YouTube Ad Center Auto-Block v${rep.version || VERSION} — ${rep.trigger} — ${new Date(rep.at).toLocaleString()}`,
    `Page: ${rep.url || '?'}`,
    `Result: ${rep.ok ? 'OK' : 'FAILED'} — ${rep.result}${rep.ms != null ? ` (${rep.ms} ms)` : ''}`,
    ...(rep.steps || []).map((s) => `  ${s.ok === true ? '✓' : s.ok === false ? '✗' : '•'} ${s.text} (+${s.ms}ms)`),
    `Browser: ${navigator.userAgent}`,
  ];
  return lines.join('\n');
}

// ---------- this tab ----------
async function activeTab() {
  const forced = Number(new URLSearchParams(location.search).get('tab')); // popup.html?tab=ID (testing)
  if (forced) return chrome.tabs.get(forced);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}
const isYouTube = (t) => !!(t && t.url && t.url.startsWith('https://www.youtube.com/'));

async function ping(tabId) {
  try { return await chrome.tabs.sendMessage(tabId, { type: 'acb-ping' }); } catch (_) { return null; }
}

async function ensureContentScript(tabId) {
  let r = await ping(tabId);
  if (r) return r;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch (_) {
    return null;
  }
  await new Promise((res) => setTimeout(res, 200));
  return ping(tabId);
}

function setTabStatus(text, kind) {
  const el = $('tabStatus');
  el.textContent = text;
  el.className = 'tabstatus' + (kind ? ' ' + kind : '');
}

async function refreshTabStatus() {
  const tab = await activeTab();
  if (!isYouTube(tab)) {
    setTabStatus('This tab is not YouTube. Open a YouTube video here to use the button.', 'warn');
    $('blockNow').disabled = true;
    return null;
  }
  $('blockNow').disabled = false;
  const st = await ensureContentScript(tab.id);
  if (!st) {
    setTabStatus('⚠ The extension could not start in this tab. Refresh the YouTube tab and try again.', 'warn');
    return null;
  }
  const parts = ['✓ Running in this tab'];
  if (!st.player) parts.push('no video player on this page');
  else parts.push(st.adShowing ? 'ad playing now' : 'no ad playing right now');
  if (st.adShowing) parts.push(st.adCenterButton ? 'My Ad Center button found' : 'My Ad Center button NOT found');
  setTabStatus(parts.join(' · '), st.adShowing && !st.adCenterButton ? 'warn' : 'ok');
  return tab;
}

// ---------- events ----------
$('enabled').addEventListener('change', (e) => chrome.storage.local.set({ enabled: e.target.checked }));
$('hidePanel').addEventListener('change', (e) => chrome.storage.local.set({ hidePanel: e.target.checked }));
$('showToasts').addEventListener('change', (e) => chrome.storage.local.set({ showToasts: e.target.checked }));
$('reset').addEventListener('click', () => chrome.storage.local.set({ blockedCount: 0, lastBlocked: null }));

$('blockNow').addEventListener('click', async () => {
  const btn = $('blockNow');
  btn.disabled = true;
  btn.textContent = 'Working…';
  try {
    const tab = await activeTab();
    if (!isYouTube(tab)) {
      setTabStatus('This tab is not YouTube.', 'warn');
      return;
    }
    if (!(await ensureContentScript(tab.id))) {
      setTabStatus('⚠ The extension could not start in this tab. Refresh the YouTube tab and try again.', 'warn');
      return;
    }
    let rep;
    try {
      rep = await chrome.tabs.sendMessage(tab.id, { type: 'acb-manual' });
    } catch (e) {
      rep = null;
    }
    if (!rep) {
      rep = { trigger: 'manual', at: Date.now(), ok: false, result: 'No answer from the YouTube tab — refresh it and try again', steps: [] };
    }
    renderReport(rep);
  } finally {
    btn.textContent = 'Block current ad now';
    refreshTabStatus();
  }
});

$('copy').addEventListener('click', async () => {
  if (!shownReport) return;
  try {
    await navigator.clipboard.writeText(reportText(shownReport));
    $('copy').textContent = 'Copied ✓';
  } catch (_) {
    $('copy').textContent = 'Copy failed';
  }
  setTimeout(() => { $('copy').textContent = 'Copy report'; }, 1500);
});

chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local') load(); });

$('version').textContent = 'v' + VERSION;
load();
refreshTabStatus();
