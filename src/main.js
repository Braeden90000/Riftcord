const { app, BrowserWindow, ipcMain, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// One-time userData migration: old dev builds used the package-name
// "customcord" for their data directory. We rename to Riftcord so dev
// and packaged builds share one folder. Has to run BEFORE any
// app.getPath('userData') call anywhere in the file.
try {
  const appDataRoot = app.getPath('appData');
  const oldDir = path.join(appDataRoot, 'customcord');
  const newDir = path.join(appDataRoot, 'Riftcord');
  if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
    fs.renameSync(oldDir, newDir);
    console.log('[riftcord] migrated userData: customcord -> Riftcord');
  }
} catch (e) { console.warn('[riftcord] userData migration failed', e); }
app.setName('Riftcord');

let mainWindow;

const TOKEN_PATH = path.join(app.getPath('userData'), 'tokens.json');
const SETTINGS_PATH = path.join(app.getPath('userData'), 'settings.json');
const WEBVIEW_PRELOAD_URL = pathToFileURL(path.join(__dirname, 'webview-preload.js')).href;

function loadJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}
function writeJson(p, data) {
  try { fs.writeFileSync(p, JSON.stringify(data, null, 2)); } catch (e) { console.error('write failed', p, e); }
}

let tokens = loadJson(TOKEN_PATH, {});
const writeTokens = (obj) => writeJson(TOKEN_PATH, obj);

// Global feature flags. One setting applies to all accounts.
const SETTING_DEFAULTS = {
  showHidden: true,  // reveal hidden channels + lock badges
  copyLinks: false,  // left-click copies, middle-click opens in browser
};
let settings = loadJson(SETTINGS_PATH, {});
function getSetting(key) {
  return settings[key] === undefined ? SETTING_DEFAULTS[key] : settings[key];
}
function setSetting(key, value) {
  settings[key] = value;
  writeJson(SETTINGS_PATH, settings);
}
function getFullConfig() {
  const out = {};
  for (const k of Object.keys(SETTING_DEFAULTS)) out[k] = getSetting(k);
  return out;
}
function broadcastConfig() {
  const { webContents } = require('electron');
  const cfg = getFullConfig();
  for (const wc of webContents.getAllWebContents()) {
    try { wc.send('cc:config-changed', cfg); } catch {}
  }
}
const attachedSessions = new Set();
// Maps an Electron Session instance back to its account ID so the webview
// preload can ask for "my" token without knowing its own ID.
const sessionToAccountId = new Map();

function attachSession(accountId) {
  if (attachedSessions.has(accountId)) return;
  attachedSessions.add(accountId);

  const ses = session.fromPartition(`persist:acct-${accountId}`);
  sessionToAccountId.set(ses, accountId);

  // Sniff outgoing Discord API requests for the user token in the
  // Authorization header. User tokens come through raw (no prefix);
  // OAuth tokens use "Bearer ", bot tokens use "Bot ". We skip those.
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders || {};
    const auth = headers.Authorization || headers.authorization;
    if (
      typeof auth === 'string' &&
      auth.length > 20 &&
      !auth.startsWith('Bearer ') &&
      !auth.startsWith('Bot ') &&
      details.url.startsWith('https://discord.com/api/')
    ) {
      if (tokens[accountId] !== auth) {
        tokens[accountId] = auth;
        writeTokens(tokens);
        console.log(`[riftcord] captured token for ${accountId}`);
      }
    }
    callback({ requestHeaders: headers });
  });

  ses.setPermissionRequestHandler((_wc, permission, cb) => {
    const allowed = ['media', 'notifications', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write'];
    cb(allowed.includes(permission));
  });

  // Strip Discord's Content-Security-Policy from the main HTML document
  // response. Without this, any inline <script> we inject to patch Discord
  // runtime (show hidden channels, themes, etc.) is blocked by the CSP and
  // silently fails to execute. This is the same approach Vesktop, Vencord,
  // and BetterDiscord use. Scoped narrowly to discord.com HTML so we don't
  // affect API or asset requests.
  ses.webRequest.onHeadersReceived(
    { urls: ['https://discord.com/*', 'https://*.discord.com/*'] },
    (details, callback) => {
      const headers = details.responseHeaders || {};
      for (const key of Object.keys(headers)) {
        const lc = key.toLowerCase();
        if (
          lc.startsWith('content-security-policy') ||
          lc === 'x-frame-options'
        ) {
          delete headers[key];
        }
      }
      callback({ responseHeaders: headers });
    }
  );
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 800,
    minHeight: 500,
    frame: false,
    backgroundColor: '#0a0b0f',
    title: 'Riftcord',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('maximize', () => mainWindow.webContents.send('window:maximized', true));
  mainWindow.on('unmaximize', () => mainWindow.webContents.send('window:maximized', false));
}

ipcMain.handle('window:minimize', () => mainWindow?.minimize());
ipcMain.handle('window:maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.handle('window:close', () => mainWindow?.close());
ipcMain.handle('window:isMaximized', () => mainWindow?.isMaximized() ?? false);

ipcMain.handle('session:attach', (_e, id) => attachSession(id));
ipcMain.handle('session:clear', async (_e, partition) => {
  try {
    const ses = session.fromPartition(partition);
    await ses.clearStorageData();
    await ses.clearCache();
    attachedSessions.delete(partition.replace(/^persist:acct-/, ''));
  } catch (e) { console.error('[cc] session clear failed', e); }
});
ipcMain.handle('tokens:get', (_e, id) => tokens[id] || null);
ipcMain.handle('tokens:clear', (_e, id) => {
  if (!(id in tokens)) return;
  delete tokens[id];
  writeTokens(tokens);
});

// Called from the webview preload script. We identify the requester by the
// session it's running inside; no account ID has to travel through the page.
ipcMain.handle('token:for-sender', (event) => {
  const accountId = sessionToAccountId.get(event.sender.session);
  if (!accountId) return null;
  return tokens[accountId] || null;
});

ipcMain.handle('paths:webview-preload', () => WEBVIEW_PRELOAD_URL);

// Global settings. Used by the main-window renderer (settings panel).
ipcMain.handle('settings:get', (_e, key) => getSetting(key));
ipcMain.handle('settings:getAll', () => getFullConfig());
ipcMain.handle('settings:set', (_e, key, value) => {
  setSetting(key, value);
  broadcastConfig();
});

// Sync fetch used by the webview preload before it injects the main-world
// script — a race-free way to embed initial config.
ipcMain.on('settings:getSync', (event, key) => {
  event.returnValue = getSetting(key);
});

// Ring buffer of log entries so the in-app console can show everything
// from session start even if the panel is opened late.
const CC_LOG_MAX = 2000;
const ccLogBuffer = [];
function captureLog(tag, args) {
  const entry = {
    t: Date.now(),
    tag,
    msg: args.map((a) => (typeof a === 'object' ? safeStringify(a) : String(a))).join(' '),
  };
  ccLogBuffer.push(entry);
  if (ccLogBuffer.length > CC_LOG_MAX) ccLogBuffer.splice(0, ccLogBuffer.length - CC_LOG_MAX);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('cc:log-entry', entry); } catch {}
  }
}
function safeStringify(o) { try { return JSON.stringify(o); } catch { return String(o); } }

// Mirror main-process console output into our buffer so the in-app
// console shows EVERYTHING, even when no external terminal is attached
// (e.g. when the app is launched from a desktop shortcut).
const _origLog = console.log.bind(console);
const _origWarn = console.warn.bind(console);
const _origError = console.error.bind(console);
console.log = function () { const a = Array.from(arguments); _origLog(...a); captureLog('main', a); };
console.warn = function () { const a = Array.from(arguments); _origWarn(...a); captureLog('warn', a); };
console.error = function () { const a = Array.from(arguments); _origError(...a); captureLog('error', a); };

ipcMain.on('cc:debug', (_event, tag, ...rest) => {
  _origLog(`[cc:${tag}]`, ...rest);
  captureLog(tag, rest);
});
ipcMain.handle('log:recent', () => ccLogBuffer.slice());

app.on('web-contents-created', (_event, contents) => {
  // The copy-vs-open decision is made by the DOM-level handler in
  // webview-preload.js (it fires in CAPTURE phase before Discord's own
  // click logic). Middle-click ends up calling window.open, which lands
  // here — so this handler just opens externally no matter what.
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
