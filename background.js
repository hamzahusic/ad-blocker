// Background service worker: toolbar badge, keyboard shortcut, and loading the
// content script into YouTube tabs that were already open before install/reload.

const YT_MATCH = 'https://www.youtube.com/*';

function updateBadge(enabled) {
  chrome.action.setBadgeText({ text: enabled ? 'ON' : 'OFF' });
  chrome.action.setBadgeBackgroundColor({ color: enabled ? '#1e8e3e' : '#80868b' });
  chrome.action.setTitle({ title: `YouTube Ad Center Auto-Block — ${enabled ? 'ON' : 'OFF'}` });
}

function refreshBadge() {
  chrome.storage.local.get({ enabled: true }, (s) => updateBadge(s.enabled !== false));
}

async function injectInto(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch (_) {
    return false;
  }
}

async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: YT_MATCH });
  await Promise.all(tabs.map((t) => injectInto(t.id)));
}

async function manualBlock(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'acb-manual' });
  } catch (_) {
    // content script not in this tab yet (tab opened before install) -> load it and retry
    if (!(await injectInto(tabId))) return null;
    await new Promise((r) => setTimeout(r, 200));
    try { return await chrome.tabs.sendMessage(tabId, { type: 'acb-manual' }); } catch (_) { return null; }
  }
}

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await chrome.storage.local.set({ enabled: true, hidePanel: false, showToasts: true, blockedCount: 0 });
  }
  refreshBadge();
  injectIntoOpenTabs();
});

chrome.runtime.onStartup.addListener(refreshBadge);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.enabled) updateBadge(changes.enabled.newValue !== false);
});

// Option+Shift+B (Mac) / Alt+Shift+B (Windows): block the ad in the current tab now
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'block-now') return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !tab.url || !tab.url.startsWith('https://www.youtube.com/')) return;
  await manualBlock(tab.id);
});

refreshBadge();
