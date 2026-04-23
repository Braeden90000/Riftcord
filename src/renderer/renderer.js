const STORAGE_KEY = 'riftcord.accounts.v1';
const LAYOUT_KEY = 'riftcord.layout.v1';

// One-time migration from the old customcord.* localStorage keys so
// renaming doesn't wipe existing account state.
(function migrateStorage() {
  const pairs = [
    ['customcord.accounts.v1', STORAGE_KEY],
    ['customcord.layout.v1',   LAYOUT_KEY],
  ];
  for (const [oldK, newK] of pairs) {
    try {
      if (!localStorage.getItem(newK)) {
        const v = localStorage.getItem(oldK);
        if (v != null) localStorage.setItem(newK, v);
      }
      localStorage.removeItem(oldK);
    } catch {}
  }
})();
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const COLORS = ['#5865f2', '#eb459e', '#57f287', '#fee75c', '#ed4245', '#f0b232', '#00b0f4', '#9b59b6'];

const panesEl = document.getElementById('panes');
const countEl = document.getElementById('account-count');

let accounts = loadAccounts();
let layout = loadLayout();

// Each account gets exactly one slot, created lazily and never removed from
// the DOM except when the account itself is deleted. Electron's <webview>
// element has a known bug where any DOM reparenting (even appendChild
// between two existing parents) tears down and re-creates the underlying
// WebContents — which kills the logged-in session. Keeping the slot in a
// fixed position in #panes and toggling a .hidden CSS class sidesteps it
// entirely: layout changes become a pure CSS swap, no DOM mutation on the
// webview or its ancestors.
const slots = new Map();
const reinjectingIds = new Set();
let webviewPreloadUrl = null;

function loadAccounts() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    if (Array.isArray(stored) && stored.length) return stored;
  } catch {}
  return [{ id: cryptoId(), label: 'Account 1', color: COLORS[0] }];
}

function saveAccounts() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(accounts));
  countEl.textContent = `${accounts.length} account${accounts.length === 1 ? '' : 's'}`;
}

function loadLayout() {
  const v = parseInt(localStorage.getItem(LAYOUT_KEY) || '2', 10);
  return [1, 2, 3, 4].includes(v) ? v : 2;
}

function saveLayout() {
  localStorage.setItem(LAYOUT_KEY, String(layout));
  document.querySelectorAll('.layout-switch button').forEach((b) => {
    b.classList.toggle('active', parseInt(b.dataset.layout, 10) === layout);
  });
}

function cryptoId() {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}

// Discord's anti-theft code overrides window.localStorage, so a direct
// setItem('token', ...) is a no-op. The canonical bypass is to spawn a
// same-origin <iframe> and use iframe.contentWindow.localStorage — a fresh,
// untampered reference to the same discord.com origin storage. We write the
// token there, then hard-navigate to /app. Discord's bootstrap picks it up
// on the clean load and re-auths.
async function maybeReauth(acc, wv, url) {
  let u;
  try { u = new URL(url); } catch { return; }
  if (u.host !== 'discord.com') return;
  if (u.pathname.startsWith('/channels/')) return;            // already authed
  if (reinjectingIds.has(acc.id)) return;

  // Give Discord's own auth check a moment — if localStorage still has the
  // live token it'll redirect to /channels on its own and we can bow out.
  await new Promise((r) => setTimeout(r, 1500));

  let currentUrl;
  try { currentUrl = wv.getURL(); } catch { return; }
  let cu;
  try { cu = new URL(currentUrl); } catch { return; }
  if (cu.host !== 'discord.com') return;
  if (cu.pathname.startsWith('/channels/')) return;
  if (reinjectingIds.has(acc.id)) return;

  const saved = await riftcord.tokens.get(acc.id);
  if (!saved) { console.log('[reauth] no saved token for', acc.id); return; }

  reinjectingIds.add(acc.id);
  setTimeout(() => reinjectingIds.delete(acc.id), 8000);

  const tokenLiteral = JSON.stringify(JSON.stringify(saved)); // -> "\"mfa.xxx\""
  const script = `
    (function () {
      console.log('[Riftcord] token injection starting');
      var ok = false;
      try {
        var f = document.createElement('iframe');
        f.style.display = 'none';
        (document.body || document.documentElement).appendChild(f);
        f.contentWindow.localStorage.setItem('token', ${tokenLiteral});
        f.remove();
        ok = true;
        console.log('[Riftcord] iframe localStorage set');
      } catch (e) { console.error('[Riftcord] iframe failed', e); }
      if (!ok) {
        try { window.localStorage.setItem('token', ${tokenLiteral}); }
        catch (e) { console.error('[Riftcord] direct failed', e); }
      }
      setTimeout(function () { location.replace('https://discord.com/app'); }, 250);
    })();
  `;

  try {
    await wv.executeJavaScript(script, true);
    console.log('[reauth] injected for', acc.id, 'was at', cu.pathname);
  } catch (e) {
    console.error('[reauth] executeJavaScript failed', e);
    reinjectingIds.delete(acc.id);
  }
}

// Fallback ShowHiddenChannels injector. The preload script is supposed to
// install this patch BEFORE Discord boots, but if for whatever reason the
// preload didn't attach (permissions, URL resolution, etc.) we also run
// the same patch from the renderer via executeJavaScript once the webview
// hits dom-ready. Guarded by window.__ccShowHiddenInstalled so running it
// twice is a no-op.
const SHOW_HIDDEN_SCRIPT = `
(function () {
  if (window.__ccShowHiddenInstalled) return 'already-installed';
  window.__ccShowHiddenInstalled = true;
  const VIEW_CHANNEL_BI = 1n << 10n;
  const VIEW_CHANNEL_NUM = 1024;
  const isView = (p) => (typeof p === 'bigint' && p === VIEW_CHANNEL_BI) || (typeof p === 'number' && p === VIEW_CHANNEL_NUM);
  function waitForWebpack(t) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tryGet = () => {
        const chunk = window.webpackChunkdiscord_app;
        if (chunk && Array.isArray(chunk) && chunk.length > 0 && typeof chunk.push === 'function') {
          try { chunk.push([[Symbol('cc')], {}, (req) => resolve(req)]); return; } catch {}
        }
        if (Date.now() - start > t) return resolve(null);
        setTimeout(tryGet, 100);
      };
      tryGet();
    });
  }
  return waitForWebpack(60000).then((req) => {
    if (!req) return 'no-webpack';
    const all = [];
    for (const id of Object.keys(req.c)) {
      const mod = req.c[id] && req.c[id].exports;
      if (!mod) continue;
      for (const c of [mod, mod.default, mod.Z, mod.ZP]) {
        if (c && (typeof c === 'object' || typeof c === 'function')) all.push(c);
      }
    }
    const withCan = all.filter((m) => typeof m.can === 'function');
    let patched = 0;
    for (const mod of withCan) {
      try {
        const orig = mod.can.bind(mod);
        mod.can = function (perm, ctx, ...rest) {
          if (ctx && typeof ctx.type === 'number' && ctx.guild_id && isView(perm)) return true;
          return orig(perm, ctx, ...rest);
        };
        patched++;
      } catch {}
    }
    for (const mod of all) {
      if (typeof mod.computePermissions === 'function') {
        try {
          const orig = mod.computePermissions.bind(mod);
          mod.computePermissions = function (...args) {
            const r = orig(...args);
            if (typeof r === 'bigint') return r | VIEW_CHANNEL_BI;
            if (typeof r === 'number') return r | VIEW_CHANNEL_NUM;
            return r;
          };
        } catch {}
      }
    }
    return 'installed patched=' + patched + ' withCan=' + withCan.length;
  });
})();
`;

async function injectShowHiddenChannels(wv) {
  try {
    const result = await wv.executeJavaScript(SHOW_HIDDEN_SCRIPT);
    console.log('[cc-renderer] ShowHidden inject →', result);
  } catch (e) {
    console.error('[cc-renderer] ShowHidden inject failed:', e);
  }
}

function ensureSlot(acc) {
  if (slots.has(acc.id)) return slots.get(acc.id);

  const root = document.createElement('div');
  root.className = 'wv-slot';
  root.dataset.id = acc.id;

  const header = document.createElement('div');
  header.className = 'pane-header';

  const title = document.createElement('div');
  title.className = 'pane-title';
  const dot = document.createElement('span');
  dot.className = 'pane-dot';
  dot.style.background = acc.color || COLORS[0];
  const label = document.createElement('span');
  label.className = 'pane-label';
  label.textContent = acc.label;
  title.append(dot, label);

  const actions = document.createElement('div');
  actions.className = 'pane-actions';
  const mk = (action, html, tip) => {
    const b = document.createElement('button');
    b.dataset.action = action;
    b.innerHTML = html;
    b.title = tip;
    return b;
  };
  const backBtn = mk('back', '&larr;', 'Back');
  const fwdBtn = mk('forward', '&rarr;', 'Forward');
  const reloadBtn = mk('reload', '&#x21BB;', 'Reload');
  const devBtn = mk('devtools', '&lt;/&gt;', 'DevTools');
  const renameBtn = mk('rename', '&#9998;', 'Rename');
  const removeBtn = mk('remove', '&#x2715;', 'Remove');
  actions.append(backBtn, fwdBtn, reloadBtn, devBtn, renameBtn, removeBtn);

  header.append(title, actions);

  const body = document.createElement('div');
  body.className = 'pane-body';

  const wv = document.createElement('webview');
  wv.src = 'https://discord.com/app';
  wv.setAttribute('partition', `persist:acct-${acc.id}`);
  wv.setAttribute('useragent', CHROME_UA);
  wv.setAttribute('allowpopups', '');
  // Preload runs before Discord's JS on every navigation and writes the
  // saved token into localStorage so Discord's bootstrap auto-auths.
  if (webviewPreloadUrl) {
    wv.setAttribute('preload', webviewPreloadUrl);
    console.log('[cc-renderer] attached preload:', webviewPreloadUrl);
  } else {
    console.warn('[cc-renderer] webview created WITHOUT preload — URL not ready');
  }

  wv.addEventListener('dom-ready', () => {
    wv.setZoomFactor(1.0);
    // Backup path: even if the preload script didn't run for some reason,
    // inject the ShowHiddenChannels patches directly into the webview's
    // main world via executeJavaScript.
    injectShowHiddenChannels(wv);
    // Send the current visibility state so the webview knows whether to
    // suppress notifications right away (instead of waiting for the next
    // layout change).
    const slot = slots.get(acc.id);
    if (slot) {
      const idx = accounts.findIndex((a) => a.id === acc.id);
      const visible = idx >= 0 && idx < layout;
      try { wv.send('cc:visible', visible); } catch {}
    }
  });
  wv.addEventListener('did-navigate', (e) => {
    console.log('[nav]', acc.id, e.url);
    maybeReauth(acc, wv, e.url);
  });
  wv.addEventListener('did-navigate-in-page', (e) => maybeReauth(acc, wv, e.url));
  wv.addEventListener('did-finish-load', () => maybeReauth(acc, wv, wv.getURL()));

  body.appendChild(wv);
  root.append(header, body);
  panesEl.appendChild(root);

  backBtn.onclick = () => wv.canGoBack() && wv.goBack();
  fwdBtn.onclick = () => wv.canGoForward() && wv.goForward();
  reloadBtn.onclick = () => wv.reload();
  devBtn.onclick = () => wv.openDevTools();
  renameBtn.onclick = () => startRename(acc, label);
  removeBtn.onclick = () => removeAccount(acc);

  header.addEventListener('pointerdown', (e) => onHeaderPointerDown(e, acc, header));

  const slot = { root, header, label, dot, body, webview: wv };
  slots.set(acc.id, slot);
  return slot;
}

// Drag-to-reorder. We can't actually reparent the webview (doing so
// destroys the WebContents — the whole reason slots are permanent), so we
// instead change the CSS `order` of each slot, which CSS Grid honors for
// visual placement. On drop we mutate the accounts array and let
// applyLayout() recompute every slot's order.
let dragState = null;

function onHeaderPointerDown(e, acc, header) {
  if (e.button !== 0) return;
  if (e.target.closest('button, input')) return;

  dragState = {
    accId: acc.id,
    header,
    startX: e.clientX,
    startY: e.clientY,
    started: false,
    targetId: null,
  };
  // Capture means pointermove/up fire on this header even when the cursor
  // crosses a webview, which would otherwise swallow the events.
  try { header.setPointerCapture(e.pointerId); } catch {}
}

function onHeaderPointerMove(e) {
  if (!dragState) return;
  const dx = e.clientX - dragState.startX;
  const dy = e.clientY - dragState.startY;

  if (!dragState.started) {
    if (Math.hypot(dx, dy) < 6) return;
    dragState.started = true;
    document.body.classList.add('slot-dragging');
    slots.get(dragState.accId)?.root.classList.add('dragging');
  }

  const target = findSlotAtPoint(e.clientX, e.clientY, dragState.accId);
  for (const s of slots.values()) s.root.classList.remove('drop-target');
  if (target) {
    slots.get(target)?.root.classList.add('drop-target');
    dragState.targetId = target;
  } else {
    dragState.targetId = null;
  }
}

function onHeaderPointerUp(e) {
  if (!dragState) return;
  const { accId, targetId, started, header } = dragState;

  try { header.releasePointerCapture(e.pointerId); } catch {}

  if (started && targetId && targetId !== accId) {
    reorderAccounts(accId, targetId);
  }

  document.body.classList.remove('slot-dragging');
  for (const s of slots.values()) s.root.classList.remove('dragging', 'drop-target');
  dragState = null;
}

function findSlotAtPoint(x, y, excludeId) {
  for (const [id, slot] of slots) {
    if (id === excludeId) continue;
    if (slot.root.classList.contains('hidden')) continue;
    const r = slot.root.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return id;
  }
  return null;
}

function reorderAccounts(srcId, dstId) {
  const srcIdx = accounts.findIndex((a) => a.id === srcId);
  const dstIdx = accounts.findIndex((a) => a.id === dstId);
  if (srcIdx === -1 || dstIdx === -1) return;

  // Pull out the source and insert it at the destination. This gives intuitive
  // "drop here" behavior instead of a plain swap — useful when dragging across
  // many slots.
  const [moved] = accounts.splice(srcIdx, 1);
  accounts.splice(dstIdx, 0, moved);
  applyLayout();
  saveAccounts();
}

// Replaces prompt() which is disabled in Electron.
function startRename(acc, labelEl) {
  const old = acc.label;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'rename-input';
  input.value = old;
  labelEl.replaceChildren(input);
  input.focus();
  input.select();

  let settled = false;
  const finish = (save) => {
    if (settled) return;
    settled = true;
    const next = save ? input.value.trim() : old;
    acc.label = next || old;
    labelEl.textContent = acc.label;
    saveAccounts();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

async function removeAccount(acc, opts) {
  opts = opts || {};
  if (!opts.skipConfirm && !confirm(`Remove "${acc.label}"? The saved login token will be wiped.`)) return;
  await riftcord.tokens.clear(acc.id);
  try { await riftcord.session.clear(`persist:acct-${acc.id}`); } catch {}
  const slot = slots.get(acc.id);
  if (slot) { slot.root.remove(); slots.delete(acc.id); }
  accounts = accounts.filter((a) => a.id !== acc.id);
  if (!accounts.length) {
    const fresh = { id: cryptoId(), label: 'Account 1', color: COLORS[0] };
    await riftcord.session.attach(fresh.id);
    accounts.push(fresh);
    ensureSlot(fresh);
  }
  applyLayout();
  saveAccounts();
}

function buildEmptyCell() {
  const cell = document.createElement('div');
  cell.className = 'empty-cell';
  cell.innerHTML = `
    <div class="empty-inner">
      <div class="empty-title">Empty slot</div>
      <div class="empty-sub">Add an account to fill this pane</div>
      <button class="empty-add">+ Add account</button>
    </div>`;
  cell.querySelector('.empty-add').onclick = addAccount;
  return cell;
}

function applyLayout() {
  panesEl.dataset.layout = String(layout);

  // Empty cells are ephemeral (no webview inside), so it's safe to wipe and
  // re-create them each time.
  panesEl.querySelectorAll('.empty-cell').forEach((e) => e.remove());

  // Flip the .hidden class on each slot based on whether it fits in the
  // current layout and set CSS order so the visible grid follows the
  // logical account order — that's how drag-to-reorder works without ever
  // reparenting the webview.
  accounts.forEach((acc, i) => {
    const slot = slots.get(acc.id);
    if (!slot) return;
    const hidden = i >= layout;
    slot.root.classList.toggle('hidden', hidden);
    slot.root.style.order = String(i);
    // Notify the webview of its current visibility so it can suppress
    // notifications for hidden accounts.
    try { slot.webview.send('cc:visible', !hidden); } catch {}
  });

  const shortfall = Math.max(0, layout - accounts.length);
  for (let i = 0; i < shortfall; i++) {
    const cell = buildEmptyCell();
    cell.style.order = String(accounts.length + i);
    panesEl.appendChild(cell);
  }
}

async function addAccount() {
  const n = accounts.length + 1;
  const acc = {
    id: cryptoId(),
    label: `Account ${n}`,
    color: COLORS[(n - 1) % COLORS.length],
  };
  await riftcord.session.attach(acc.id);
  accounts.push(acc);
  ensureSlot(acc);
  if (accounts.length > layout && layout < 4) {
    layout = Math.min(4, accounts.length);
    saveLayout();
  }
  applyLayout();
  saveAccounts();
}

// Global pointer listeners for drag — we need these on the document so we
// still receive movement outside the header that initiated the drag.
document.addEventListener('pointermove', onHeaderPointerMove);
document.addEventListener('pointerup', onHeaderPointerUp);
document.addEventListener('pointercancel', onHeaderPointerUp);

document.getElementById('add-account').addEventListener('click', addAccount);
document.getElementById('manage-accounts').addEventListener('click', (e) => {
  e.stopPropagation();
  openManageDropdown(e.currentTarget);
});

// Floating accounts dropdown — works regardless of the current layout so
// you can remove the hidden extras.
let manageDropdown = null;
function openManageDropdown(anchor) {
  if (manageDropdown) { closeManageDropdown(); return; }

  manageDropdown = document.createElement('div');
  manageDropdown.id = 'manage-dropdown';
  manageDropdown.className = 'manage-panel';

  const hdr = document.createElement('div');
  hdr.className = 'manage-head';
  hdr.textContent = `Accounts (${accounts.length})`;
  manageDropdown.appendChild(hdr);

  for (const acc of accounts) {
    const row = document.createElement('div');
    row.className = 'manage-row';
    const dot = document.createElement('span');
    dot.className = 'manage-dot';
    dot.style.background = acc.color || '#5865f2';
    const name = document.createElement('span');
    name.className = 'manage-name';
    name.textContent = acc.label;
    const rm = document.createElement('button');
    rm.className = 'manage-remove';
    rm.innerHTML = '&#x2715;';
    rm.title = 'Remove this account';
    rm.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Remove "${acc.label}"? Saved token + session data will be wiped.`)) return;
      await removeAccount(acc, { skipConfirm: true });
      closeManageDropdown();
      // Refresh the dropdown to show the updated list (if any remain).
      if (accounts.length > 1) openManageDropdown(document.getElementById('manage-accounts'));
    };
    row.append(dot, name, rm);
    manageDropdown.appendChild(row);
  }

  document.body.appendChild(manageDropdown);
  const rect = anchor.getBoundingClientRect();
  manageDropdown.style.top = (rect.bottom + 6) + 'px';
  manageDropdown.style.left = rect.left + 'px';

  setTimeout(() => {
    document.addEventListener('mousedown', onOutsideClick, true);
    document.addEventListener('keydown', onEscKey);
  }, 0);
}
function closeManageDropdown() {
  if (!manageDropdown) return;
  manageDropdown.remove();
  manageDropdown = null;
  document.removeEventListener('mousedown', onOutsideClick, true);
  document.removeEventListener('keydown', onEscKey);
}
function onOutsideClick(e) {
  if (!manageDropdown) return;
  if (manageDropdown.contains(e.target)) return;
  if (e.target.closest('#manage-accounts')) return;
  closeManageDropdown();
}
function onEscKey(e) { if (e.key === 'Escape') closeManageDropdown(); }

// --------------- In-app console (captures all [cc:*] logs) ---------------
const ccLogs = [];
const CC_LOG_LIMIT = 2000;
riftcord.log.recent().then((arr) => { for (const e of arr) ccLogs.push(e); });
riftcord.log.subscribe((entry) => {
  ccLogs.push(entry);
  if (ccLogs.length > CC_LOG_LIMIT) ccLogs.splice(0, ccLogs.length - CC_LOG_LIMIT);
  if (consolePanel) appendConsoleRow(entry);
});

let consolePanel = null;
function openConsole() {
  if (consolePanel) { closeConsole(); return; }
  consolePanel = document.createElement('div');
  consolePanel.id = 'console-panel';
  consolePanel.className = 'console-panel';
  consolePanel.innerHTML =
    '<div class="console-head">' +
      '<span class="console-title">&gt; Console</span>' +
      '<div class="console-actions">' +
        '<button data-act="copy">Copy</button>' +
        '<button data-act="clear">Clear</button>' +
        '<button data-act="close">&#x2715;</button>' +
      '</div>' +
    '</div>' +
    '<div id="console-body" class="console-body"></div>';
  document.body.appendChild(consolePanel);

  for (const e of ccLogs) appendConsoleRow(e);
  scrollConsoleToBottom();

  consolePanel.querySelector('[data-act="copy"]').onclick = async () => {
    const text = ccLogs.map(e => new Date(e.t).toISOString().slice(11, 19) + ' [' + e.tag + '] ' + e.msg).join('\n');
    try { await navigator.clipboard.writeText(text); } catch {}
  };
  consolePanel.querySelector('[data-act="clear"]').onclick = () => {
    ccLogs.length = 0;
    consolePanel.querySelector('#console-body').innerHTML = '';
  };
  consolePanel.querySelector('[data-act="close"]').onclick = closeConsole;
}
function closeConsole() {
  if (!consolePanel) return;
  consolePanel.remove();
  consolePanel = null;
}
function appendConsoleRow(entry) {
  if (!consolePanel) return;
  const body = consolePanel.querySelector('#console-body');
  const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  const row = document.createElement('div');
  row.className = 'console-row console-tag-' + (entry.tag || 'unknown').replace(/[^a-z0-9]/gi, '_');
  const time = new Date(entry.t).toISOString().slice(11, 19);
  const timeEl = document.createElement('span'); timeEl.className = 'console-time'; timeEl.textContent = time;
  const tagEl  = document.createElement('span'); tagEl.className  = 'console-tag';  tagEl.textContent  = '[' + entry.tag + ']';
  const msgEl  = document.createElement('span'); msgEl.className  = 'console-msg';  msgEl.textContent  = entry.msg;
  row.append(timeEl, tagEl, msgEl);
  body.appendChild(row);
  if (atBottom) scrollConsoleToBottom();
}
function scrollConsoleToBottom() {
  if (!consolePanel) return;
  const body = consolePanel.querySelector('#console-body');
  body.scrollTop = body.scrollHeight;
}

document.getElementById('open-console').addEventListener('click', openConsole);

// --------------- Settings popup (global feature flags) ---------------
let settingsPopup = null;
async function openSettings(anchor) {
  if (settingsPopup) { closeSettings(); return; }
  const cfg = await riftcord.settings.getAll();

  settingsPopup = document.createElement('div');
  settingsPopup.className = 'settings-popup';
  settingsPopup.innerHTML =
    '<div class="settings-head">Settings <span class="settings-sub">applies to all accounts</span></div>' +
    '<label class="setting-row">' +
      '<div class="setting-text">' +
        '<div class="setting-title">Show hidden channels</div>' +
        '<div class="setting-desc">Reveal channels you can\'t normally view, mark them with a \u{1F512} HIDDEN badge, and show permission overwrites on click. Toggling reloads all panes.</div>' +
      '</div>' +
      '<input type="checkbox" class="toggle-switch" data-key="showHidden">' +
    '</label>' +
    '<label class="setting-row">' +
      '<div class="setting-text">' +
        '<div class="setting-title">Copy links on click</div>' +
        '<div class="setting-desc">Left-click a link in chat to copy it to your clipboard instead of opening it. Middle-click (scroll-wheel) to open in your browser. Off = normal Discord behavior.</div>' +
      '</div>' +
      '<input type="checkbox" class="toggle-switch" data-key="copyLinks">' +
    '</label>';

  settingsPopup.querySelector('[data-key="showHidden"]').checked = !!cfg.showHidden;
  settingsPopup.querySelector('[data-key="copyLinks"]').checked = !!cfg.copyLinks;

  settingsPopup.querySelectorAll('[data-key]').forEach((input) => {
    input.addEventListener('change', async () => {
      const key = input.dataset.key;
      const value = input.checked;
      await riftcord.settings.set(key, value);
      if (key === 'showHidden') {
        for (const slot of slots.values()) slot.webview.reload();
      }
      // copyLinks applies live via the cc:config-changed broadcast — no reload needed.
    });
  });

  document.body.appendChild(settingsPopup);
  const rect = anchor.getBoundingClientRect();
  settingsPopup.style.top = (rect.bottom + 6) + 'px';
  settingsPopup.style.right = (window.innerWidth - rect.right) + 'px';

  setTimeout(() => {
    document.addEventListener('mousedown', onSettingsOutside, true);
    document.addEventListener('keydown', onSettingsEsc);
  }, 0);
}
function closeSettings() {
  if (!settingsPopup) return;
  settingsPopup.remove();
  settingsPopup = null;
  document.removeEventListener('mousedown', onSettingsOutside, true);
  document.removeEventListener('keydown', onSettingsEsc);
}
function onSettingsOutside(e) {
  if (!settingsPopup) return;
  if (settingsPopup.contains(e.target)) return;
  if (e.target.closest('#open-settings')) return;
  closeSettings();
}
function onSettingsEsc(e) { if (e.key === 'Escape') closeSettings(); }
document.getElementById('open-settings').addEventListener('click', (e) => {
  e.stopPropagation();
  openSettings(e.currentTarget);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && consolePanel) closeConsole();
});

document.querySelectorAll('.layout-switch button').forEach((btn) => {
  btn.addEventListener('click', () => {
    layout = parseInt(btn.dataset.layout, 10);
    saveLayout();
    applyLayout();
  });
});

document.getElementById('min').addEventListener('click', () => riftcord.window.minimize());
document.getElementById('max').addEventListener('click', () => riftcord.window.maximize());
document.getElementById('close').addEventListener('click', () => riftcord.window.close());

document.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key === 't') { e.preventDefault(); addAccount(); }
  if (ctrl && e.key >= '1' && e.key <= '4') {
    e.preventDefault();
    layout = parseInt(e.key, 10);
    saveLayout();
    applyLayout();
  }
});

async function init() {
  // Fetch the preload URL and attach all sessions BEFORE creating any
  // webviews — otherwise early requests would miss the token sniffer and
  // the preload attribute wouldn't be set.
  webviewPreloadUrl = await riftcord.paths.webviewPreload();
  await Promise.all(accounts.map((a) => riftcord.session.attach(a.id)));
  for (const acc of accounts) ensureSlot(acc);
  saveLayout();
  applyLayout();
  saveAccounts();
}
init();
