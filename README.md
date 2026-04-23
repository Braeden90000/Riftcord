<div align="center">
  <img src="src/icon.png" alt="Riftcord" width="160" />

  <h1>Riftcord</h1>

  <p>A custom multi-account Discord client that shows the channels you're not supposed to see.</p>
</div>

---

## Features

- **Multi-account in one window** — up to four Discord sessions side-by-side in a split-view grid. Each pane is a fully independent login (separate cookies, separate gateway).
- **Show hidden channels** — reveal channels your role can't view, marked with a red `HIDDEN` badge. Click one to see its permission overwrites and last-message time. Role-aware, so admins and guild owners never see false positives.
- **Copy-link-on-click** — optional left-click-to-copy mode. Middle-click still opens the link in your browser. Image attachments go to Discord's native lightbox as usual.
- **Smart notifications** — only the visible pane pings you. Hidden panes stay silent (no popups, no chimes) until you switch to them.
- **Auto-login** — user tokens are sniffed from outgoing API requests and stashed locally, so every pane logs itself in on launch.
- **Drag-to-reorder panes** — grab a pane header, drop it somewhere else. Layouts from 1 to 2×2.
- **Manage accounts popup** — add, rename, and remove accounts from the titlebar regardless of which ones are currently visible.
- **In-app console** — every log line from the app and its webviews, viewable from the titlebar `>_` button. No need to keep a terminal open.
- **Frameless custom shell** — dark titlebar with window controls, settings gear, and account management.

## Install

### Windows — pre-built

1. Go to the [**Releases**](https://github.com/Braeden90000/Riftcord/releases) page.
2. Download `Riftcord-win32-x64.zip` from the latest release.
3. Extract it anywhere (e.g. `C:\Riftcord\`).
4. Double-click `Riftcord.exe` to launch.
5. *(Optional)* Right-click `Riftcord.exe` → **Send to** → **Desktop (create shortcut)**.

### Build from source

Requires **Node 18+** and **npm**. Tested on Node 22 / Windows 11.

```bash
git clone https://github.com/Braeden90000/Riftcord.git
cd Riftcord
npm install
npm run build
```

That produces `dist/Riftcord-win32-x64/Riftcord.exe` and automatically creates a `Riftcord.lnk` shortcut on your desktop.

For development (hot edits, no rebuild):

```bash
npm start
```

## Settings

Click the gear icon in the titlebar to toggle:

| Setting | Default | What it does |
|---|---|---|
| Show hidden channels | **ON** | Reveals channels gated by role/permission. Reloads all panes when toggled. |
| Copy links on click | **OFF** | Left-click a link to copy it; middle-click to open in browser. Off = normal Discord behavior. |

Both settings are global (apply to every account) and persist between launches.

## Architecture

```
src/
├── main.js               Electron main: windows, sessions, CSP strip,
│                         token capture, settings, IPC, log buffer
├── preload.js            Main-window preload (contextBridge API)
├── webview-preload.js    Runs in each Discord webview. Does three things:
│                         1. Pre-seeds localStorage.token for auto-login.
│                         2. Injects a webpack source-patcher into the
│                            page's main world (ShowHiddenChannels).
│                         3. Captures link clicks in capture phase for
│                            the copy-on-click feature.
├── icon.png
└── renderer/
    ├── index.html        Titlebar, pane grid, popups
    ├── renderer.js       Pane state, drag-to-reorder, settings +
    │                     manage-accounts popups, in-app console
    └── styles.css

scripts/
├── make-icon.js          prebuild: converts src/icon.png → build/icon.ico
└── make-shortcut.js      postbuild: creates a desktop .lnk to the exe
```

### How ShowHiddenChannels works

Discord's sidebar filter lives inside webpack module `32603` — a channel-record constructor that returns `renderLevel: 1` for channels you can't view, causing them to be dropped. Riftcord hooks `Function.prototype.m` to intercept webpack's module table before any factory runs, walks each factory source on load, regex-rewrites the `renderLevel: 1` branch to skip, and `eval`s the patched source. The channels then render like any other.

Whether a channel is actually hidden *for you* is computed client-side from the channel's `permissionOverwrites` plus your member roles (`GuildMemberStore`) plus the role permission bits (`GuildRoleStore`), mirroring Discord's overwrite precedence exactly. The `ADMINISTRATOR` permission and guild ownership short-circuit to "not hidden" so admins get no false positives.

### Why not just use Vencord?

Vencord is fantastic. Riftcord is narrower in scope: multi-account shell + specifically the show-hidden feature + a few ergonomic tweaks, all written from scratch so there's nothing to update independently. You get a stable `Riftcord.exe` that doesn't depend on fetching a bundle at runtime.

## Data

Everything stored under `%APPDATA%/Riftcord/`:

- `tokens.json` — one user token per account (captured from API headers)
- `settings.json` — global feature flags
- `Partitions/persist:acct-<id>/` — isolated Chromium storage per account (cookies, localStorage, IndexedDB)

Removing an account from the **Manage Accounts** dropdown wipes both the saved token and the account's full session partition.

## Caveats

Riftcord manipulates Discord's web client at runtime. Discord's Terms of Service don't love that and running unofficial clients can theoretically get an account actioned. Sessions authenticated through Riftcord look identical to regular web logins server-side, but use at your own risk.

The ShowHiddenChannels patch matches Discord's minified bundle with a regex. Discord occasionally rotates that exact code path; when that happens the feature temporarily stops working until the regex is updated. The rest of the app keeps running fine.

## License

MIT. Discord trademarks and assets are property of Discord Inc. This project is not affiliated with Discord Inc.
