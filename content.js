/*
 * YouTube Ad Center Auto-Block — content script (top page of www.youtube.com)
 *
 * When a video ad starts (or when you press "Block current ad now" / Option+Shift+B):
 *   1. click the ad's "My Ad Center" (i) button
 *   2. click "Block" inside the My Ad Center panel
 *   3. click "Continue" on "Stop seeing this ad?"
 *   4. click the panel's "Close" (X) button
 *
 * Every attempt writes a step-by-step report: see the popup ("Last attempt") or the page console.
 */
(() => {
  'use strict';

  if (window.top !== window) return; // top page only

  const VERSION = '1.1.0';

  function extensionAlive() {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (_) { return false; }
  }

  // Don't run twice, but do take over from a copy left behind when the extension was reloaded.
  const prev = window.__adCenterBlocker;
  if (prev && typeof prev.alive === 'function' && prev.alive()) return;
  window.__adCenterBlocker = { alive: extensionAlive, version: VERSION };

  // ---------- tuning ----------
  const POLL_MS = 25;              // how often we look for the next button
  const TICK_MS = 100;             // backup check for "has an ad started?"
  const MAX_ATTEMPTS = 2;          // automatic tries per ad
  const RETRY_COOLDOWN_MS = 1500;
  const NO_BUTTON_REPORT_MS = 3000; // ad playing this long with no My Ad Center button -> report it

  // ---------- selectors ----------
  const AD_CENTER_BUTTON = [
    ['aria-label "My Ad Center"', 'button[aria-label="My Ad Center"]'],
    ['aria-label contains "Ad Center"', 'button[aria-label*="Ad Center" i]'],
    ['ad info button', '.ytp-ad-info-hover-text-button button'],
    ['ad info container', '.ytp-ad-player-overlay-layout__ad-info-container button.ytp-ad-button'],
    ['ad link button', 'button.ytp-ad-button.ytp-ad-button-link'],
    ['overlay info button', '.ytp-ad-overlay-ad-info-button-container button'],
  ];

  const TARGETS = {
    block: {
      css: ['[jsname="CDQEYe"]', '[role="button"][aria-label="Block"]', '[role="button"][aria-label="Block ad"]'],
      text: ['block', 'block ad', 'blokiraj', 'blokiraj oglas', 'блокирај', 'блокирај оглас'],
    },
    confirm: {
      css: ['button[jsname="uYM01c"]'],
      text: ['continue', 'nastavi', 'настави'],
    },
    close: {
      css: ['button[jsname="nJC9Vc"]', 'button[aria-label="Close"]', '[role="button"][aria-label="Close"]'],
      text: ['close', 'zatvori', 'затвори'],
    },
  };

  const FRAME_SEL = 'yt-about-this-ad-renderer iframe, ytd-about-this-ad-renderer iframe';
  const RENDERER_SEL = 'yt-about-this-ad-renderer, ytd-about-this-ad-renderer';

  // ---------- state ----------
  let enabled = true;
  let hidePanel = false;
  let showToasts = true;
  let busy = false;
  let cooldownUntil = 0;
  let observedPlayer = null;
  let playerObserver = null;
  let lastAdOn = false;
  let adStartedAt = 0;
  let noButtonReported = false;
  const attempts = new Map(); // ad signature -> attempts (Infinity = done)

  // ---------- helpers ----------
  const log = (...a) => console.log('%c[Ad Center Blocker]', 'color:#e53935;font-weight:bold', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const short = (s, n) => { s = (s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

  function store(obj) {
    if (!extensionAlive()) return;
    try { chrome.storage.local.set(obj); } catch (_) { /* extension reloaded */ }
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.getClientRects().length === 0) return false;
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    const cs = view ? view.getComputedStyle(el) : null;
    return !cs || (cs.visibility !== 'hidden' && cs.display !== 'none');
  }

  function findTargetHow(doc, spec) {
    if (!doc) return null;
    for (const sel of spec.css) {
      for (const el of doc.querySelectorAll(sel)) if (isVisible(el)) return { el, how: sel };
    }
    for (const el of doc.querySelectorAll('button, [role="button"]')) {
      if (!isVisible(el)) continue;
      const label = norm(el.getAttribute('aria-label'));
      const text = norm(el.innerText);
      if (spec.text.includes(label) || spec.text.includes(text)) return { el, how: `text "${label || text}"` };
    }
    return null;
  }
  const findTarget = (doc, spec) => { const r = findTargetHow(doc, spec); return r ? r.el : null; };

  async function waitFor(fn, timeoutMs) {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) {
      let v = null;
      try { v = fn(); } catch (_) { v = null; }
      if (v) return v;
      await sleep(POLL_MS);
    }
    return null;
  }

  const getPlayer = () =>
    document.querySelector('#movie_player.html5-video-player') || document.querySelector('.html5-video-player');

  const adShowing = (p) => !!p && p.classList.contains('ad-showing');

  function findAdCenterButton(player) {
    let fallback = null;
    for (const root of [player, document]) {
      if (!root) continue;
      for (const [how, sel] of AD_CENTER_BUTTON) {
        for (const el of root.querySelectorAll(sel)) {
          if (isVisible(el)) return { el, how };
          if (!fallback && el.isConnected) fallback = { el, how: how + ', hidden' };
        }
      }
    }
    return fallback;
  }

  function labelOf(el) {
    return short(el.getAttribute('aria-label') || el.innerText || el.textContent || '', 32) || '(no label)';
  }

  function describeAdButtons(player) {
    const root = (player && player.querySelector('.video-ads, .ytp-ad-module')) || player || document;
    const list = [...root.querySelectorAll('button, [role="button"]')].slice(0, 10).map((b) => {
      const cls = typeof b.className === 'string' ? b.className.split(' ')[0] : '';
      return `${labelOf(b)}${cls ? ` [.${cls}]` : ''}`;
    });
    return list.length ? list.join('; ') : 'none';
  }

  function describeButtons(doc) {
    if (!doc) return 'panel not readable';
    const list = [...doc.querySelectorAll('button, [role="button"]')].filter(isVisible).slice(0, 15).map(labelOf);
    return list.length ? list.join('; ') : 'no visible buttons';
  }

  function adSignature(player) {
    const txt = (sel) => norm((player.querySelector(sel) || {}).textContent).replace(/\d+:\d+/g, '');
    const v = player.querySelector('video');
    return [
      (v && (v.currentSrc || v.src)) || '',
      txt('.ytp-ad-pod-index'),
      txt('.ytp-ad-avatar-lockup-card__headline'),
      txt('.ytp-ad-avatar-lockup-card__description'),
      txt('.ytp-visit-advertiser-link'),
    ].join('|');
  }

  function advertiserName(player) {
    const pick = (sel) => ((player.querySelector(sel) || {}).textContent || '').trim();
    return pick('.ytp-ad-avatar-lockup-card__description') ||
           pick('.ytp-visit-advertiser-link') ||
           pick('.ytp-ad-avatar-lockup-card__headline') || 'Unknown advertiser';
  }

  const getFrame = () => document.querySelector(FRAME_SEL);
  function frameDoc(frame) {
    try { return frame ? frame.contentDocument : null; } catch (_) { return null; }
  }
  const curDoc = () => frameDoc(getFrame());

  function hostPath(href) {
    try { const u = new URL(href, location.href); return u.host + u.pathname; } catch (_) { return String(href); }
  }

  function getDialog() {
    const r = document.querySelector(RENDERER_SEL);
    return r ? r.closest('tp-yt-paper-dialog') : null;
  }

  function dialogOpen() {
    const d = getDialog();
    if (!d || !d.isConnected) return false;
    return d.getAttribute('aria-hidden') !== 'true' && getComputedStyle(d).display !== 'none';
  }

  function statusText(doc) {
    let t = '';
    for (const el of doc.querySelectorAll('[role="status"], [role="alert"]')) t += (el.innerText || '').trim();
    return t;
  }

  // The panel iframe's current page, with the time it started loading.
  function panelPage() {
    const f = getFrame();
    if (!f) return null;
    try {
      const w = f.contentWindow, d = f.contentDocument;
      if (!w || !d || !d.body || d.readyState === 'loading') return null;
      const href = w.location.href;
      if (!href || href === 'about:blank') return null;
      return { d, born: w.performance.timeOrigin };
    } catch (_) { return null; }
  }

  function fallbackClose() {
    const d = getDialog();
    const init = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
    if (d) d.dispatchEvent(new KeyboardEvent('keydown', init));
    document.dispatchEvent(new KeyboardEvent('keydown', init));
  }

  async function closePanel() {
    const btn = findTarget(curDoc(), TARGETS.close);
    if (btn) btn.click();
    let closed = await waitFor(() => !dialogOpen(), 800);
    if (!closed) {
      fallbackClose();
      closed = await waitFor(() => !dialogOpen(), 800);
    }
    return !!closed;
  }

  // ---------- on-page notice ----------
  function toast(text, ok) {
    let el = document.getElementById('acb-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'acb-toast';
      document.documentElement.appendChild(el);
    }
    el.textContent = 'Ad Center Blocker: ' + text;
    el.style.cssText = [
      'position:fixed', 'left:16px', 'bottom:16px', 'z-index:2147483647', 'max-width:440px',
      'padding:10px 14px', 'border-radius:8px', 'font:13px/1.35 system-ui,-apple-system,sans-serif',
      'color:#fff', 'box-shadow:0 4px 16px rgba(0,0,0,.35)', 'pointer-events:none', 'transition:opacity .3s',
      'opacity:1', 'background:' + (ok === true ? '#1e8e3e' : ok === false ? '#c5221f' : '#3c4043'),
    ].join(';');
    clearTimeout(el._acbTimer);
    el._acbTimer = setTimeout(() => { el.style.opacity = '0'; }, 5000);
  }

  // ---------- reports ----------
  function finishReport(rep) {
    const line = `${rep.ok ? '✓' : '✗'} ${rep.result}${rep.ms != null ? ` (${rep.ms} ms)` : ''} [${rep.trigger}]`;
    log(line);
    for (const s of rep.steps) log(`   ${s.ok === true ? '✓' : s.ok === false ? '✗' : '•'} ${s.text}  +${s.ms}ms`);
    store({ lastReport: rep });
    if (rep.trigger === 'manual' || showToasts) toast(rep.result + (rep.ms != null ? ` (${rep.ms} ms)` : ''), rep.ok);
  }

  function recordBlock(name) {
    if (!extensionAlive()) return;
    try {
      chrome.storage.local.get({ blockedCount: 0 }, (s) => {
        chrome.storage.local.set({ blockedCount: (s.blockedCount || 0) + 1, lastBlocked: { name, at: Date.now() } });
      });
    } catch (_) { /* extension reloaded */ }
  }

  // ---------- the click sequence ----------
  async function runSequence(trigger, sigFromTick) {
    const t0 = performance.now();
    const rep = { trigger, version: VERSION, at: Date.now(), url: location.href, steps: [], ok: false, result: '' };
    const step = (ok, text) => rep.steps.push({ ok, text, ms: Math.round(performance.now() - t0) });

    if (busy) {
      step(false, 'Already busy with an ad');
      rep.result = 'Busy — try again in a second';
      return rep; // not stored: the run in progress will report
    }
    busy = true;
    let opened = false;
    if (hidePanel) document.documentElement.classList.add('acb-hide');

    try {
      const player = getPlayer();
      if (!player) {
        step(false, 'No YouTube video player on this page');
        rep.result = 'No video player — open a video first';
        return rep;
      }
      const adOn = adShowing(player);
      step(adOn, adOn ? 'Ad detected (player has "ad-showing")' : 'No ad detected right now (player has no "ad-showing")');

      const found = findAdCenterButton(player);
      if (!found) {
        step(false, 'My Ad Center button not found. Buttons on the ad: ' + describeAdButtons(player));
        rep.result = adOn ? 'Ad is playing but the My Ad Center button was not found' : 'No ad is playing right now';
        return rep;
      }
      step(true, `My Ad Center button found (${found.how})`);

      const sig = sigFromTick || adSignature(player);
      const name = advertiserName(player);
      rep.advertiser = name;

      // 1) My Ad Center
      const clickedAt = performance.timeOrigin + performance.now();
      found.el.click();
      opened = true;
      step(true, 'Clicked My Ad Center');

      const frame = await waitFor(getFrame, 4000);
      if (!frame) {
        step(false, 'The My Ad Center panel did not open (no panel frame appeared)');
        rep.result = 'My Ad Center panel did not open';
        return rep;
      }

      const reach = await waitFor(() => {
        const f = getFrame();
        if (!f) return null;
        try {
          const h = f.contentWindow.location.href;
          return h && h !== 'about:blank' ? { ok: true, href: h } : null;
        } catch (_) {
          return { ok: false, src: f.src };
        }
      }, 6000);
      if (!reach) {
        step(false, 'The panel never loaded');
        rep.result = 'My Ad Center panel never loaded';
        return rep;
      }
      if (!reach.ok) {
        step(false, `The panel is on another site (${hostPath(reach.src)}), so the extension can't click inside it`);
        rep.result = 'Panel is on another site — needs an update';
        return rep;
      }
      step(true, 'Panel opened: ' + hostPath(reach.href));

      for (let round = 0; round < 3; round++) {
        // 2) Block — prefer a panel page that loaded after our click (YouTube reuses the iframe)
        const pick = await waitFor(() => {
          const pg = panelPage();
          if (!pg) return null;
          const fresh = pg.born >= clickedAt - 20;
          if (!fresh && performance.now() - t0 < 2500) return null;
          const b = findTargetHow(pg.d, TARGETS.block);
          if (b) return { d: pg.d, blockEl: b.el, how: b.how, fresh };
          if (fresh && statusText(pg.d) && findTarget(pg.d, TARGETS.close)) return { d: pg.d, already: true };
          return null;
        }, 8000);

        if (!pick) {
          step(false, '"Block" not found in the panel. Panel buttons: ' + describeButtons(curDoc()));
          rep.result = '"Block" button not found in My Ad Center';
          return rep;
        }
        if (pick.already) {
          step(true, 'Panel says this ad is already blocked');
          attempts.set(sig, Infinity);
          rep.ok = true;
          rep.result = `Already blocked: ${name}`;
          return rep;
        }

        const d = pick.d;
        const changed = () => curDoc() !== d; // the panel reloaded under us
        pick.blockEl.click();
        step(true, `Clicked Block (${pick.how}${pick.fresh ? '' : ', reused panel page'})`);

        // 3) Continue on "Stop seeing this ad?"
        const confirmEl = await waitFor(() => (changed() ? 'changed' : findTarget(d, TARGETS.confirm)), 4000);
        if (confirmEl === 'changed') { step(null, 'Panel reloaded — starting over'); continue; }
        if (confirmEl) {
          confirmEl.click();
          step(true, 'Clicked Continue');
        } else {
          step(null, 'No "Continue" confirmation appeared');
        }

        const blocked = await waitFor(() => {
          if (changed()) return 'changed';
          return !findTarget(d, TARGETS.block) && statusText(d) ? true : null;
        }, 3000);
        if (blocked === 'changed') { step(null, 'Panel reloaded — starting over'); continue; }
        if (!blocked) {
          step(false, 'Panel never said the ad was blocked. Panel buttons: ' + describeButtons(d));
          rep.result = 'Clicked Block, but YouTube did not confirm it';
          return rep;
        }
        step(true, `Panel confirmed: "${short(statusText(d), 70)}"`);

        attempts.set(sig, Infinity);
        recordBlock(name);
        rep.ok = true;
        rep.result = `Blocked ad from ${name}`;
        return rep;
      }
      step(false, 'Panel kept reloading');
      rep.result = 'My Ad Center kept reloading';
      return rep;
    } catch (err) {
      step(false, 'Error: ' + ((err && err.message) || err));
      rep.result = 'Unexpected error';
      return rep;
    } finally {
      // 4) Close (also after a failure, so the panel is never left open)
      if (opened && dialogOpen()) {
        const closed = await closePanel();
        step(closed, closed ? 'Closed the panel' : 'Panel would not close');
      }
      document.documentElement.classList.remove('acb-hide');
      busy = false;
      rep.ms = Math.round(performance.now() - t0);
      if (rep.result !== 'Busy — try again in a second') finishReport(rep);
    }
  }

  // ---------- detection ----------
  function tick() {
    if (!extensionAlive()) { stop(); return; }
    const player = getPlayer();
    watchPlayer(player);

    const adOn = adShowing(player);
    if (adOn !== lastAdOn) {
      lastAdOn = adOn;
      if (adOn) {
        adStartedAt = performance.now();
        noButtonReported = false;
        store({ lastAdSeen: Date.now() });
      }
    }

    if (!enabled || busy || performance.now() < cooldownUntil) return;
    if (!adOn) {
      if (attempts.size) attempts.clear();
      return;
    }

    const found = findAdCenterButton(player);
    if (!found) {
      if (!noButtonReported && performance.now() - adStartedAt > NO_BUTTON_REPORT_MS) {
        noButtonReported = true;
        finishReport({
          trigger: 'auto', version: VERSION, at: Date.now(), url: location.href, ok: false, ms: null,
          result: 'Ad is playing but the My Ad Center button was not found',
          steps: [
            { ok: true, text: 'Ad detected (player has "ad-showing")', ms: 0 },
            { ok: false, text: 'My Ad Center button not found. Buttons on the ad: ' + describeAdButtons(player), ms: 0 },
          ],
        });
      }
      return;
    }

    const sig = adSignature(player);
    const n = attempts.get(sig) || 0;
    if (n >= MAX_ATTEMPTS) return; // already blocked, or gave up on this ad
    attempts.set(sig, n + 1);
    runSequence('auto', sig).then((rep) => {
      if (!rep.ok) cooldownUntil = performance.now() + RETRY_COOLDOWN_MS;
    });
  }

  function watchPlayer(player) {
    if (!player || player === observedPlayer) return;
    if (playerObserver) playerObserver.disconnect();
    observedPlayer = player;
    playerObserver = new MutationObserver(() => tick());
    playerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
  }

  let intervalId = null;
  function stop() {
    if (intervalId) clearInterval(intervalId);
    if (playerObserver) playerObserver.disconnect();
    intervalId = null;
  }

  // ---------- messages from the popup / keyboard shortcut ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'acb-ping') {
      const p = getPlayer();
      sendResponse({
        alive: true, version: VERSION, enabled, busy,
        player: !!p, adShowing: adShowing(p), adCenterButton: !!(p && findAdCenterButton(p)),
      });
      return;
    }
    if (msg.type === 'acb-manual') {
      toast('Working…', null);
      runSequence('manual').then(sendResponse);
      return true; // async answer
    }
  });

  // ---------- settings ----------
  const style = document.createElement('style');
  style.textContent = `
    html.acb-hide tp-yt-paper-dialog:has(yt-about-this-ad-renderer),
    html.acb-hide tp-yt-paper-dialog:has(ytd-about-this-ad-renderer),
    html.acb-hide tp-yt-iron-overlay-backdrop { opacity: 0 !important; transition: none !important; }
  `;
  (document.head || document.documentElement).appendChild(style);

  chrome.storage.local.get({ enabled: true, hidePanel: false, showToasts: true }, (s) => {
    enabled = s.enabled !== false;
    hidePanel = !!s.hidePanel;
    showToasts = s.showToasts !== false;
    log(`v${VERSION} loaded — ${enabled ? 'ON, waiting for ads' : 'OFF (turn it on from the toolbar icon)'}`);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.enabled) {
      enabled = changes.enabled.newValue !== false;
      log(enabled ? 'Turned ON' : 'Turned OFF');
      if (enabled) attempts.clear();
    }
    if (changes.hidePanel) hidePanel = !!changes.hidePanel.newValue;
    if (changes.showToasts) showToasts = changes.showToasts.newValue !== false;
  });

  intervalId = setInterval(tick, TICK_MS);
  tick();
})();
