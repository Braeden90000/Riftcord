// Webview preload. Runs before Discord's scripts. Two jobs:
//   1. Pre-seed localStorage.token so Discord auto-auths.
//   2. Inject the Riftcord webpack source-patcher into the page's main
//      world so we can rewrite Discord's own module source before it
//      executes — the same technique Vencord uses, but it's our code and
//      we add our own patches.

const { ipcRenderer } = require('electron');

function log(...args) {
  try { console.log('[riftcord]', ...args); } catch {}
  try {
    ipcRenderer.send('cc:debug', 'preload', ...args.map((a) =>
      typeof a === 'object' ? safeJson(a) : a
    ));
  } catch {}
}
function safeJson(o) { try { return JSON.stringify(o); } catch { return String(o); } }

log('preload started at', typeof location !== 'undefined' ? location.href : '(no location)');

// ---------------------------------------------------------------------------
// 1. Token auto-login
// ---------------------------------------------------------------------------
(async () => {
  try {
    const token = await ipcRenderer.invoke('token:for-sender');
    if (!token) return;
    try {
      window.localStorage.setItem('token', JSON.stringify(token));
      log('token pre-seeded');
    } catch (e) { log('preload setItem failed', String(e)); }
  } catch (e) { log('preload ipc failed', String(e)); }
})();

// ---------------------------------------------------------------------------
// 2. Main-world webpack source patcher
// ---------------------------------------------------------------------------
// Runs in page's main world via inline <script>. Installs a setter on
// Function.prototype.m — every WebpackRequire function gets ".m = modules"
// assigned during webpack bootstrap, and that setter fires our trap
// before any module factory runs. We then wrap each factory to rewrite
// its source (regex replace) and eval the new version.
//
// `\i` in Vencord-style patches is a placeholder for "any minified
// identifier". We write those out as explicit `\w+` patterns in the
// regex strings below.

const MAIN_WORLD_PATCHER = `
(function () {
  if (window.__ccPatcherInstalled) return;
  window.__ccPatcherInstalled = true;

  function log() {
    try { window.postMessage({ __cc: true, msg: Array.prototype.slice.call(arguments) }, '*'); } catch (e) {}
  }
  log('patcher bootstrapping');

  const define = Object.defineProperty;

  // --------------- Patch definitions -----------------------------------
  // Each patch targets a module by unique source substring, then applies
  // one or more regex replacements on that module's source. If a patch's
  // find string isn't in the module source the module is passed through
  // untouched. Keep patches SMALL and SPECIFIC — broad regexes over
  // minified code end in tears.
  const PATCHES = [
    {
      // ShowHiddenChannels record patch (lifted verbatim from Vencord).
      // The channel Record class drops the channel out of its own state
      // if you can't VIEW_CHANNEL. The whole inner block (opening {,
      // two statements, closing }}) has to go as one unit — otherwise
      // we unbalance the surrounding braces and the module fails to
      // parse. Vencord's regex is calibrated exactly to that span.
      name: 'ShowHidden/record',
      find: '"placeholder-channel-id"',
      // Original block (minified):
      //   if(!can(VIEW_CHANNEL,this.record)){
      //     if(this.id===n) return {renderLevel:4,threadIds:[]};
      //     else if(!isChannelGatedAndVisible(...)) return {renderLevel:1,threadIds:[]}
      //   }
      // Removing the entire block breaks Message Requests and other UIs
      // that depend on the renderLevel:4 placeholder return. We only want
      // to strip the else-if that hides otherwise-visible channels.
      replacements: [{
        match: /;else if\\(!\\w+\\.\\w+\\.isChannelGatedAndVisible.+?threadIds:\\[\\]\\}/,
        replace: ''
      }]
    }
  ];

  let modsSeen = 0, modsPatched = 0, modsFailed = 0;
  const patchHits = Object.create(null);
  // Stash each factory's original source at wrap time so we can source-search
  // for specific store names later — some real stores are only findable by
  // the string literals used during Flux registration.
  const factorySources = {};

  function wrapFactory(store, prop) {
    const original = store[prop];
    if (!original || original.__ccWrapped) return;
    modsSeen++;
    try { factorySources[prop] = String(original); } catch (e) {}

    const wrapper = function (module, exports, require) {
      let src;
      try { src = String(original); } catch (e) { return original.apply(this, arguments); }

      // Feature gate: if ShowHiddenChannels is disabled for this account
      // (set via the pane header toggle), run Discord's unmodified module.
      if (window.__ccConfig && window.__ccConfig.showHidden === false) {
        return original.apply(this, arguments);
      }

      let patched = src;
      const applied = [];
      for (const p of PATCHES) {
        const hit = typeof p.find === 'string' ? patched.indexOf(p.find) !== -1 : p.find.test(patched);
        if (!hit) continue;
        let anyChange = false;
        for (const r of p.replacements) {
          let matchedText = null;
          const next = patched.replace(r.match, function (m) {
            matchedText = m;
            return typeof r.replace === 'function' ? r.replace.apply(null, arguments) : r.replace;
          });
          if (next !== patched) {
            log('[' + p.name + '] match on mod ' + prop + ' (' + matchedText.length + ' chars): ' + matchedText.slice(0, 250));
            patched = next;
            anyChange = true;
          }
        }
        if (anyChange) {
          applied.push(p.name);
          patchHits[p.name] = (patchHits[p.name] || 0) + 1;
        }
      }

      if (patched !== src) {
        try {
          // Normalize before eval. Webpack modules come in several forms:
          //   function(a,b,c){...}     — anonymous function (old style)
          //   (a,b,c)=>{...}           — arrow function
          //   "32603"(a,b,c){...}      — object method shorthand (current)
          // Only the first two are valid as expressions; method-shorthand
          // needs us to strip the name and re-prefix with "function".
          const parenIdx = patched.indexOf('(');
          const isArrow = patched.startsWith('(') || patched.slice(0, parenIdx).includes('=>');
          const isAsync = patched.startsWith('async');
          const prefix = '0,' + (isAsync ? 'async ' : '') + (isArrow ? '' : 'function');
          const code = prefix + patched.slice(parenIdx);
          const fn = (0, eval)(code);
          modsPatched++;
          log('patched module ' + prop + ' [' + applied.join(',') + ']');
          return fn.apply(this, arguments);
        } catch (e) {
          modsFailed++;
          log('eval failed on module ' + prop + ': ' + String(e).slice(0, 200));
        }
      }
      return original.apply(this, arguments);
    };
    wrapper.__ccWrapped = true;
    store[prop] = wrapper;
  }

  // --- The core trap ---------------------------------------------------
  // Every webpack bundle eventually does something like:
  //   function wreq(id) { ... }
  //   wreq.m = { /* module factories */ };
  //   wreq.p = '/assets/';
  // Setting Function.prototype.m lets us fire on the ".m =" assignment.
  // We then wait for ".p" to be set to '/assets/' (Discord's bundle
  // path) before we consider this the real WebpackRequire.
  let trapActive = false;
  define(Function.prototype, 'm', {
    enumerable: false, configurable: true,
    set(modules) {
      define(this, 'm', { value: modules, writable: true, configurable: true });
      if (trapActive) return;

      // Filter: ignore sentry / libdiscore wrappers.
      const stack = (new Error()).stack || '';
      const fileMatch = stack.match(/\\/assets\\/(.+?\\.js)/);
      const fileName = fileMatch ? fileMatch[1] : '';
      if (/sentry|libdiscore/i.test(fileName)) return;

      const wreq = this;
      define(wreq, 'p', {
        enumerable: false, configurable: true,
        set(bundlePath) {
          define(wreq, 'p', { value: bundlePath, writable: true, configurable: true });
          if (bundlePath !== '/assets/' || trapActive) return;
          trapActive = true;
          window.__ccWreq = wreq;
          log('wreq captured from ' + fileName + ', bundlePath=' + bundlePath);

          // Wrap every factory already in the modules object.
          const ids = Object.keys(modules);
          for (const id of ids) wrapFactory(modules, id);
          log('wrapped ' + ids.length + ' existing factories');

          // Swap in a proxy so later assignments (lazy-loaded chunks)
          // also get wrapped as they arrive.
          const proxied = new Proxy(modules, {
            set(t, p, v) {
              t[p] = v;
              if (typeof v === 'function') wrapFactory(t, p);
              return true;
            }
          });
          define(wreq, 'm', { value: proxied, writable: true, configurable: true });
        }
      });
    }
  });

  setInterval(function () {
    log('patcher stats: seen=' + modsSeen + ' patched=' + modsPatched + ' failed=' + modsFailed +
        ' hits=' + JSON.stringify(patchHits));
  }, 10000);

  // Accept live config updates pushed from the isolated-world preload so
  // things like copyLinks can toggle without a webview reload. showHidden
  // changes still trigger a reload from the renderer because its webpack
  // patches are load-time only.
  window.__ccVisible = true; // safe default until the renderer tells us otherwise
  window.addEventListener('message', function (e) {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.__ccCfg && typeof d.__ccCfg === 'object') {
      window.__ccConfig = Object.assign(window.__ccConfig || {}, d.__ccCfg);
    }
    if ('__ccVisible' in d) {
      window.__ccVisible = !!d.__ccVisible;
    }
  });

  // Notification suppression for hidden accounts. Wrap the Notification
  // constructor so when this pane isn't visible (not in the current
  // layout) Discord can call "new Notification(...)" as usual but nothing
  // actually pops. We return a no-op stub so Discord's own bookkeeping
  // (.close(), event listeners) doesn't error.
  (function wrapNotification() {
    if (typeof window.Notification !== 'function') return;
    const Orig = window.Notification;
    if (Orig.__ccWrapped) return;
    function Stub() { this.close = function () {}; }
    Stub.prototype.addEventListener = function () {};
    Stub.prototype.removeEventListener = function () {};
    Stub.prototype.close = function () {};
    function Wrapped(title, opts) {
      if (window.__ccVisible === false) return new Stub();
      return new Orig(title, opts);
    }
    try {
      Object.defineProperty(Wrapped, 'permission', {
        configurable: true,
        get: function () { return Orig.permission; }
      });
    } catch (e) {}
    try { Wrapped.requestPermission = Orig.requestPermission.bind(Orig); } catch (e) {}
    Wrapped.__ccWrapped = true;
    try {
      Object.defineProperty(window, 'Notification', {
        configurable: true, writable: true, value: Wrapped
      });
    } catch (e) { window.Notification = Wrapped; }
    log('Notification wrapped (pane-visibility gated)');
  })();

  // Same gate for notification chimes / any media playback. Discord plays
  // mention / role-ping sounds via HTMLAudioElement.play(); when this
  // account isn't in the current layout we return a resolved promise
  // instead of actually playing. Applied to HTMLMediaElement.prototype so
  // it covers both Audio and Video elements — call audio in an active
  // voice channel goes through WebRTC streams, not this path, so this
  // won't break calls on the visible pane.
  (function wrapMediaPlay() {
    const HME = window.HTMLMediaElement;
    if (!HME || !HME.prototype || typeof HME.prototype.play !== 'function') return;
    if (HME.prototype.play.__ccWrapped) return;
    const origPlay = HME.prototype.play;
    const wrapped = function () {
      if (window.__ccVisible === false) {
        try { this.pause(); } catch (e) {}
        try { this.currentTime = 0; } catch (e) {}
        return Promise.resolve();
      }
      return origPlay.apply(this, arguments);
    };
    wrapped.__ccWrapped = true;
    HME.prototype.play = wrapped;
    log('HTMLMediaElement.play wrapped (pane-visibility gated)');
  })();

  log('patcher installed, waiting for webpack');

  // =========================================================================
  // Hidden-channel UI: lock icon in sidebar + info panel when navigating
  // =========================================================================
  const VIEW_CHANNEL_BI   = 1n << 10n;
  const ADMINISTRATOR_BI  = 1n << 3n;

  // Discord's Administrator permission and server ownership both grant
  // implicit access to every channel, regardless of overwrites. This
  // check runs before the overwrite math so admins never see false
  // "hidden" markings.
  let adminDebugLogged = false;
  function userIsAdminInGuild(guildId, userId, userRoles) {
    if (!guildId || !realGuildStore) return false;
    let guild = null;
    try { guild = realGuildStore.getGuild(guildId); } catch (e) {}
    if (!guild) return false;
    const ownerId = guild.ownerId || guild.owner_id;
    if (ownerId && userId && ownerId === userId) return true;

    // Roles can live on guild.roles (dict keyed by roleId) in some
    // Discord builds and be fetched via getRole(guildId, roleId) in
    // others. Try the dict first, fall back to the method.
    const rolesDict = guild.roles && typeof guild.roles === 'object' ? guild.roles : null;
    function lookupRole(roleId) {
      if (rolesDict && rolesDict[roleId]) return rolesDict[roleId];
      if (typeof realGuildStore.getRole === 'function') {
        try { return realGuildStore.getRole(guildId, roleId); } catch (e) {}
      }
      if (realRoleStore && typeof realRoleStore.getRole === 'function') {
        try { return realRoleStore.getRole(guildId, roleId); } catch (e) {}
      }
      return null;
    }

    const roleIds = Array.isArray(userRoles) ? userRoles.slice() : [];
    roleIds.push(guildId); // @everyone

    let adminFound = false;
    const sampleRoles = [];
    for (const roleId of roleIds) {
      const role = lookupRole(roleId);
      if (!role) continue;
      const permsRaw = role.permissions;
      const perms = typeof permsRaw === 'bigint' ? permsRaw : BigInt(permsRaw || 0);
      if (sampleRoles.length < 3) {
        sampleRoles.push(roleId + ':' + (role.name || '?') + '=' + perms.toString(16));
      }
      if ((perms & ADMINISTRATOR_BI) !== 0n) { adminFound = true; break; }
    }

    if (!adminDebugLogged) {
      adminDebugLogged = true;
      try {
        window.postMessage({ __cc: true, msg: [
          'admin-check: guildName=' + (guild.name || '?') +
          ' ownerId=' + ownerId + ' userId=' + userId +
          ' rolesChecked=' + roleIds.length +
          ' rolesDict=' + !!rolesDict +
          ' hasGetRole=' + (typeof realGuildStore.getRole === 'function') +
          ' roleStore=' + !!realRoleStore +
          ' admin=' + adminFound +
          ' samples=' + sampleRoles.join(' | ')
        ] }, '*');
      } catch (e) {}
    }
    return adminFound;
  }

  // Heuristic that skips the whole PermissionStore hunt: a channel is
  // "hidden" when @everyone (role id == guild_id) has VIEW_CHANNEL set in
  // its DENY bitfield on that channel's overwrites. Technically a user
  // might still see it via a role-override that re-allows VIEW_CHANNEL,
  // so this is an upper-bound — but for the lock-icon use case, "everyone
  // is denied by default" is exactly what we want to mark.
  function getEveryoneOverwrite(ch) {
    if (!ch || !ch.guild_id) return null;
    const ows = ch.permissionOverwrites || ch.permission_overwrites;
    if (!ows) return null;
    if (Array.isArray(ows)) {
      return ows.find(function (o) { return o.id === ch.guild_id; }) || null;
    }
    if (typeof ows === 'object') {
      return ows[ch.guild_id] || null;
    }
    return null;
  }
  // Full role-aware permission check. Mirrors Discord's exact overwrite
  // precedence so role-based denies (entry channels, verified-only, etc.)
  // also surface correctly:
  //   default  ->  apply @everyone channel overwrite  ->  apply combined
  //   role overwrites (all user's role denies OR'd, then all role allows
  //   OR'd)  ->  apply user-specific overwrite
  function isChannelHidden(ch) {
    if (!ch) return false;
    if (ch.type === 1 || ch.type === 3) return false; // DMs
    const ows = ch.permissionOverwrites || ch.permission_overwrites;
    if (!ows) return false;
    const arr = Array.isArray(ows) ? ows : Object.values(ows);

    const toBig = function (v) { return typeof v === 'bigint' ? v : BigInt(v || 0); };
    const owOf = function (id) { return arr.find(function (o) { return o.id === id; }); };

    const currentUserId = currentUser && currentUser.id;
    const member = (realMemberStore && currentUserId && ch.guild_id)
      ? realMemberStore.getMember(ch.guild_id, currentUserId)
      : null;
    const userRoles = (member && member.roles) || [];

    // Admin / guild owner sees everything — no overwrite applies.
    if (userIsAdminInGuild(ch.guild_id, currentUserId, userRoles)) return false;

    // Start with the assumption that the user *can* view — @everyone role's
    // guild-level base permissions normally include VIEW_CHANNEL, so absent
    // any overwrite the channel is visible.
    let canView = true;

    // 1) @everyone channel overwrite
    const everyoneOw = owOf(ch.guild_id);
    if (everyoneOw) {
      if ((toBig(everyoneOw.deny)  & VIEW_CHANNEL_BI) !== 0n) canView = false;
      if ((toBig(everyoneOw.allow) & VIEW_CHANNEL_BI) !== 0n) canView = true;
    }

    // 2) Combined role overwrites: Discord OR-combines all the user's role
    //    denies, then OR-combines all their role allows, and applies in
    //    that order.
    let roleDeny = false, roleAllow = false;
    for (const roleId of userRoles) {
      const roleOw = owOf(roleId);
      if (!roleOw) continue;
      if ((toBig(roleOw.deny)  & VIEW_CHANNEL_BI) !== 0n) roleDeny = true;
      if ((toBig(roleOw.allow) & VIEW_CHANNEL_BI) !== 0n) roleAllow = true;
    }
    if (roleDeny)  canView = false;
    if (roleAllow) canView = true;

    // 3) User-specific overwrite (deny then allow — allow wins)
    if (currentUserId) {
      const userOw = owOf(currentUserId);
      if (userOw) {
        if ((toBig(userOw.deny)  & VIEW_CHANNEL_BI) !== 0n) canView = false;
        if ((toBig(userOw.allow) & VIEW_CHANNEL_BI) !== 0n) canView = true;
      }
    }

    return !canView;
  }

  const CHANNEL_TYPE_NAMES = {
    0: 'Text', 1: 'DM', 2: 'Voice', 3: 'Group DM', 4: 'Category',
    5: 'Announcement', 10: 'News Thread', 11: 'Public Thread',
    12: 'Private Thread', 13: 'Stage', 15: 'Forum', 16: 'Media'
  };

  // Walk every module's exports (including .default/.Z/.ZP re-exports) and
  // run the predicate on each. First truthy match wins. Name-based
  // getName() lookups fail for many Discord stores because names are
  // minified, so shape-based fallback (checking for specific methods) is
  // what actually works.
  function walkExports(predicate) {
    const wreq = window.__ccWreq;
    if (!wreq || !wreq.c) return null;
    for (const id of Object.keys(wreq.c)) {
      const mod = wreq.c[id] && wreq.c[id].exports;
      if (!mod) continue;
      for (const c of [mod, mod.default, mod.Z, mod.ZP]) {
        try { if (c && predicate(c)) return c; } catch (e) {}
      }
    }
    return null;
  }

  const storeCache = Object.create(null);
  function cachedStore(key, predicate) {
    if (storeCache[key]) return storeCache[key];
    const found = walkExports(predicate);
    if (found) storeCache[key] = found;
    return found;
  }

  // Discord wraps their stores in webpack module re-export objects.
  // Introspection-based matching (checking typeof) isn't reliable because
  // many wrappers expose the same method names as getters/bindings. The
  // only way to tell if we have a real functioning store method is to
  // CALL it and check that its return value has the expected shape.
  function findStoreByName(name) {
    if (name === 'ChannelStore') {
      return cachedStore('cs', function (m) {
        if (typeof m.getChannel !== 'function') return false;
        if (typeof m.getMutableGuildChannelsForGuild !== 'function') return false;
        try {
          // Real ChannelStore: getChannel(null) returns null/undefined
          const r = m.getChannel(null);
          return r == null;
        } catch (e) { return false; }
      });
    }
    if (name === 'ChannelPermissionStore') {
      return cachedStore('cps', function (m) {
        if (typeof m.can !== 'function') return false;
        if (typeof m.getChannelPermissions !== 'function') return false;
        try {
          // Real permission can() returns boolean even on null channel
          const r = m.can(1n << 10n, null);
          return typeof r === 'boolean';
        } catch (e) { return false; }
      });
    }
    if (name === 'GuildStore') {
      return cachedStore('gs', function (m) {
        if (typeof m.getGuild !== 'function') return false;
        if (typeof m.getGuilds !== 'function') return false;
        try {
          const guilds = m.getGuilds();
          return guilds && typeof guilds === 'object';
        } catch (e) { return false; }
      });
    }
    if (name === 'UserStore') {
      return cachedStore('us', function (m) {
        if (typeof m.getUser !== 'function') return false;
        if (typeof m.getCurrentUser !== 'function') return false;
        try {
          const u = m.getUser(null);
          return u == null || (u && typeof u.id === 'string');
        } catch (e) { return false; }
      });
    }
    return null;
  }

  // --- Sidebar marker -----------------------------------------------------
  let markPending = false;
  function scheduleMark() {
    if (markPending) return;
    markPending = true;
    requestAnimationFrame(function () {
      markPending = false;
      markHidden();
    });
  }
  // Find the REAL ChannelStore and PermissionStore by calling each candidate
  // with a known channel ID and keeping only the one whose getChannel
  // returns a channel-shaped object. No shape-only heuristic works; many
  // modules happen to expose identically-named methods for unrelated data.
  let realCS = null;
  let realPS = null;
  let realUserStore = null;
  let realMemberStore = null;
  let currentUser = null;

  // Walk modules whose factory source contains a given store-name literal
  // (e.g. "UserStore"), check each export shape against the predicate,
  // return first match. Same pattern we established for ChannelStore.
  function findBySourceLiteral(literal, predicate) {
    const wreq = window.__ccWreq;
    if (!wreq || !wreq.c) return null;
    for (const id of Object.keys(factorySources)) {
      const src = factorySources[id];
      if (!src) continue;
      if (src.indexOf('"' + literal + '"') === -1 && src.indexOf("'" + literal + "'") === -1) continue;
      const entry = wreq.c[id];
      if (!entry || !entry.exports) continue;
      const toCheck = [entry.exports];
      try {
        for (const k of Object.keys(entry.exports)) {
          const v = entry.exports[k];
          if (v && (typeof v === 'object' || typeof v === 'function')) toCheck.push(v);
        }
      } catch (e) {}
      for (const c of toCheck) if (c && predicate(c)) return c;
    }
    return null;
  }

  let realGuildStore = null;
  let realRoleStore = null;
  // Force-refresh a store lookup by wiping the cached candidate first,
  // useful when earlier behavioral checks lacked a context (guildId).
  function findStoreSourceVerified(literal, predicate) {
    return findBySourceLiteral(literal, predicate);
  }
  function ensureUserAndMemberStores(contextGuildId) {
    if (!realUserStore) {
      realUserStore = findStoreSourceVerified('UserStore', function (m) {
        if (typeof m.getCurrentUser !== 'function' || typeof m.getUser !== 'function') return false;
        try {
          const u = m.getCurrentUser();
          return u && typeof u === 'object' && typeof u.id === 'string';
        } catch (e) { return false; }
      });
    }
    if (!realMemberStore) {
      realMemberStore = findStoreSourceVerified('GuildMemberStore', function (m) {
        return typeof m.getMember === 'function';
      });
    }
    // GuildStore: verify by actually calling getGuild and getRole with the
    // current guild's id. Many modules export a getRole function but only
    // the real GuildStore returns a role object with a .name property.
    if (!realGuildStore && contextGuildId) {
      const verifier = function (m) {
        if (typeof m.getGuild !== 'function') return false;
        try {
          const g = m.getGuild(contextGuildId);
          return !!(g && typeof g === 'object' && g.id === contextGuildId);
        } catch (e) { return false; }
      };
      realGuildStore = findStoreSourceVerified('GuildStore', verifier) ||
                       walkExports(verifier);
    }
    // Modern Discord moved roles into a separate store. Find it by
    // calling getRole(guildId, guildId) — the @everyone role's id is
    // always the same as the guild id, and a real role object has a
    // numeric/bigint/string permissions field.
    if (!realRoleStore && contextGuildId) {
      const roleVerifier = function (m) {
        if (typeof m.getRole !== 'function') return false;
        try {
          const r = m.getRole(contextGuildId, contextGuildId);
          if (!r || typeof r !== 'object') return false;
          if (r.id !== contextGuildId) return false;
          const p = r.permissions;
          return typeof p === 'bigint' || typeof p === 'string' || typeof p === 'number';
        } catch (e) { return false; }
      };
      realRoleStore =
        findStoreSourceVerified('GuildRoleStore', roleVerifier) ||
        findStoreSourceVerified('RoleStore', roleVerifier) ||
        walkExports(roleVerifier);
    }
    if (!currentUser && realUserStore) {
      try { currentUser = realUserStore.getCurrentUser(); } catch (e) {}
    }
  }
  let locateLoggedOnce = false;
  function locateStores(sampleChannelId) {
    if (realCS && realPS) return { CS: realCS, PS: realPS };
    const wreq = window.__ccWreq;
    if (!wreq || !wreq.c || !sampleChannelId) return { CS: null, PS: null };

    // The 39 modules we were finding were all i18n MessageFormat modules
    // that happen to export methods named getChannel — they have NO
    // hasChannel though, which is distinctive to the real ChannelStore.
    // Source search: find modules whose factory contains "ChannelStore" /
    // "ChannelPermissionStore" as string literals — these are the modules
    // that actually register the Flux store. Then dig into their exports
    // to find the actual store singleton.
    if (!realCS) {
      for (const id of Object.keys(factorySources)) {
        const src = factorySources[id];
        if (!src) continue;
        if (src.indexOf('"ChannelStore"') === -1 && src.indexOf("'ChannelStore'") === -1) continue;
        const entry = wreq.c[id];
        if (!entry || !entry.exports) continue;
        // Walk exports + any direct-child object props that might wrap the store
        const toCheck = [entry.exports];
        try {
          for (const k of Object.keys(entry.exports)) {
            const v = entry.exports[k];
            if (v && (typeof v === 'object' || typeof v === 'function')) toCheck.push(v);
          }
        } catch (e) {}
        for (const c of toCheck) {
          if (!c || typeof c.getChannel !== 'function') continue;
          try {
            const ch = c.getChannel(sampleChannelId);
            if (ch && typeof ch === 'object' && typeof ch.id === 'string' && typeof ch.type === 'number') {
              realCS = c;
              if (!locateLoggedOnce) log('locateStores: found CS by source at mod=' + id);
              break;
            }
          } catch (e) {}
        }
        if (realCS) break;
      }
    }

    if (!realPS) {
      for (const id of Object.keys(factorySources)) {
        const src = factorySources[id];
        if (!src) continue;
        if (src.indexOf('"ChannelPermissionStore"') === -1 && src.indexOf("'ChannelPermissionStore'") === -1) continue;
        const entry = wreq.c[id];
        if (!entry || !entry.exports) continue;
        const toCheck = [entry.exports];
        try {
          for (const k of Object.keys(entry.exports)) {
            const v = entry.exports[k];
            if (v && (typeof v === 'object' || typeof v === 'function')) toCheck.push(v);
          }
        } catch (e) {}
        const sampleCh = realCS ? realCS.getChannel(sampleChannelId) : null;
        for (const c of toCheck) {
          if (!c || typeof c.can !== 'function') continue;
          if (sampleCh) {
            try {
              const r = c.can(VIEW_CHANNEL_BI, sampleCh);
              if (typeof r === 'boolean') {
                realPS = c;
                if (!locateLoggedOnce) log('locateStores: found PS by source at mod=' + id);
                break;
              }
            } catch (e) {}
          }
        }
        if (realPS) break;
      }
    }

    // ChannelStore: distinguish from i18n aggregates with getDMFromUserId
    // — a true Flux-ChannelStore method that wrappers don't expose.
    if (!realCS) {
      for (const id of Object.keys(wreq.c)) {
        const mod = wreq.c[id] && wreq.c[id].exports;
        if (!mod) continue;
        for (const c of [mod, mod.default, mod.Z, mod.ZP]) {
          if (!c) continue;
          if (typeof c.getDMFromUserId !== 'function') continue;
          if (typeof c.getChannel !== 'function') continue;
          try {
            const ch = c.getChannel(sampleChannelId);
            if (ch && typeof ch === 'object' && typeof ch.id === 'string' && typeof ch.type === 'number') {
              realCS = c;
              if (!locateLoggedOnce) log('locateStores: found CS at mod=' + id);
              break;
            }
          } catch (e) {}
        }
        if (realCS) break;
      }
    }

    // PermissionStore: use getGuildPermissions — another distinctive method.
    if (!realPS) {
      const sampleCh = realCS ? realCS.getChannel(sampleChannelId) : null;
      for (const id of Object.keys(wreq.c)) {
        const mod = wreq.c[id] && wreq.c[id].exports;
        if (!mod) continue;
        for (const c of [mod, mod.default, mod.Z, mod.ZP]) {
          if (!c) continue;
          if (typeof c.getGuildPermissions !== 'function' && typeof c.getChannelPermissions !== 'function') continue;
          if (typeof c.can !== 'function') continue;
          if (typeof c.isRoleHigher !== 'function') continue;
          if (sampleCh) {
            try {
              const r = c.can(VIEW_CHANNEL_BI, sampleCh);
              if (typeof r === 'boolean') {
                realPS = c;
                if (!locateLoggedOnce) log('locateStores: found PS at mod=' + id);
                break;
              }
            } catch (e) {}
          }
        }
        if (realPS) break;
      }
    }

    if (!locateLoggedOnce) {
      locateLoggedOnce = true;
      log('locateStores result: CS=' + !!realCS + ' PS=' + !!realPS);
    }
    return { CS: realCS, PS: realPS };
  }

  let markLoggedOnce = false;
  let lastMissingLog = 0;
  let firstCallLogged = false;
  function markHidden() {
    if (window.__ccConfig && window.__ccConfig.showHidden === false) return;
    const items = document.querySelectorAll('[data-list-item-id*="channels___"]');

    // Grab a valid channel ID from the sidebar so we have something to
    // probe candidate stores with.
    let sampleId = null;
    const listIdSamples = [];
    for (const el of items) {
      const listId = el.getAttribute('data-list-item-id') || '';
      if (listIdSamples.length < 4) listIdSamples.push(listId);
      const afterPrefix = listId.replace(/^.*channels___/, '');
      if (/^\\d{10,}$/.test(afterPrefix)) { sampleId = afterPrefix; break; }
    }

    if (!firstCallLogged && items.length > 0) {
      firstCallLogged = true;
      log('markHidden first call: items=' + items.length + ' sampleId=' + sampleId +
          ' listIds=' + listIdSamples.join('|'));
    }

    if (items.length === 0) return;
    if (!sampleId) return;

    const { CS } = locateStores(sampleId);
    const sampleCh0 = CS ? CS.getChannel(sampleId) : null;
    ensureUserAndMemberStores(sampleCh0 && sampleCh0.guild_id);
    // isChannelHidden computes from raw permissionOverwrites, so we only
    // need CS to look up channels. PermissionStore was only used by the
    // earlier PS.can() approach which we've since replaced.
    if (!CS) {
      const now = Date.now();
      if (now - lastMissingLog > 10000) {
        lastMissingLog = now;
        log('markHidden: stores missing CS=' + !!CS + ' (sampleId=' + sampleId + ')');
      }
      return;
    }

    // One-time diagnostic: dump a sample channel's prototype methods so we
    // can see if Discord exposes something like isHidden() or canSee()
    // that does full role-aware permission checking for us.
    if (!markLoggedOnce) {
      try {
        const firstCh = CS.getChannel(sampleId);
        if (firstCh) {
          const proto = Object.getPrototypeOf(firstCh);
          const protoMethods = proto ? Object.getOwnPropertyNames(proto).filter(function (n) {
            try { return typeof proto[n] === 'function'; } catch { return false; }
          }).join(',') : 'none';
          log('channel prototype methods: ' + protoMethods);
        }
      } catch (e) {}
    }

    let marked = 0;
    let denyHits = 0, noOverwrite = 0, allowHits = 0;
    const hiddenSamples = [];
    for (const el of items) {
      const listId = el.getAttribute('data-list-item-id') || '';
      const afterPrefix = listId.replace(/^.*channels___/, '');
      if (!/^\\d{10,}$/.test(afterPrefix)) continue;
      const ch = CS.getChannel(afterPrefix);
      if (!ch) continue;
      const hidden = isChannelHidden(ch);
      if (hidden) denyHits++;
      else if (getEveryoneOverwrite(ch)) allowHits++;
      else noOverwrite++;
      if (hidden && hiddenSamples.length < 5) {
        hiddenSamples.push('id=' + ch.id + ' name=' + ch.name + ' type=' + ch.type);
      }
      if (hidden) { el.setAttribute('data-cc-hidden', '1'); marked++; }
      else el.removeAttribute('data-cc-hidden');
    }
    if (!markLoggedOnce) {
      markLoggedOnce = true;
      // Was the user detected as admin in this guild? Probe once using
      // the first channel's guild_id + the member roles we loaded.
      let isAdminHere = false;
      try {
        const firstCh = CS.getChannel(sampleId);
        const gid = firstCh && firstCh.guild_id;
        const uid = currentUser && currentUser.id;
        if (gid && uid && realMemberStore) {
          const m = realMemberStore.getMember(gid, uid);
          isAdminHere = userIsAdminInGuild(gid, uid, (m && m.roles) || []);
        }
      } catch (e) {}
      log('markHidden: items=' + items.length + ' marked=' + marked +
          ' deny=' + denyHits + ' allow=' + allowHits + ' noOw=' + noOverwrite +
          ' userStore=' + !!realUserStore +
          ' memberStore=' + !!realMemberStore +
          ' guildStore=' + !!realGuildStore +
          ' isAdminHere=' + isAdminHere +
          ' userId=' + (currentUser ? currentUser.id : '?'));
      for (const s of hiddenSamples) log('  hidden: ' + s);
    }
  }

  // --- Info panel on hidden channel navigation ---------------------------
  let infoPanel = null;

  function ensurePanel() {
    if (infoPanel) return infoPanel;
    infoPanel = document.createElement('div');
    infoPanel.id = '__cc_hidden_info';
    infoPanel.innerHTML =
      '<div class="cc-hp-head"><span class="cc-hp-lock">&#x1F512;</span><span class="cc-hp-name"></span></div>' +
      '<div class="cc-hp-meta">' +
        '<div>Type: <b class="cc-hp-type"></b></div>' +
        '<div>Last message: <b class="cc-hp-last"></b></div>' +
      '</div>' +
      '<div class="cc-hp-section-head">Who has VIEW_CHANNEL</div>' +
      '<div class="cc-hp-list"></div>';
    document.body.appendChild(infoPanel);
    return infoPanel;
  }

  function snowflakeToDate(id) {
    try { return new Date(Number((BigInt(id) >> 22n) + 1420070400000n)); }
    catch (e) { return null; }
  }
  function humanAgo(date) {
    const diff = Date.now() - date.getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    const days = Math.floor(hrs / 24);
    if (days < 30) return days + 'd ago';
    const months = Math.floor(days / 30);
    if (months < 12) return months + 'mo ago';
    return Math.floor(days / 365) + 'y ago';
  }

  function renderInfo(ch) {
    const panel = ensurePanel();
    panel.querySelector('.cc-hp-name').textContent = '#' + (ch.name || '(unnamed)');
    panel.querySelector('.cc-hp-type').textContent =
      CHANNEL_TYPE_NAMES[ch.type] || ('Unknown (' + ch.type + ')');

    // Last message time from snowflake on lastMessageId
    const lastEl = panel.querySelector('.cc-hp-last');
    const lmId = ch.lastMessageId;
    const lmDate = lmId ? snowflakeToDate(lmId) : null;
    lastEl.textContent = lmDate
      ? lmDate.toLocaleString() + ' (' + humanAgo(lmDate) + ')'
      : 'Never / unknown';

    // Permission overwrites — show who can/can't view
    const list = panel.querySelector('.cc-hp-list');
    list.textContent = '';

    ensureUserAndMemberStores(ch.guild_id);
    const GS = realGuildStore;
    const US = realUserStore;
    const raw = ch.permissionOverwrites || ch.permission_overwrites || {};
    const arr = Array.isArray(raw) ? raw : Object.values(raw);

    if (arr.length === 0) {
      const row = document.createElement('div');
      row.textContent = '(no per-role/user overwrites set on this channel)';
      row.style.opacity = '0.7';
      list.appendChild(row);
    }

    for (const ow of arr) {
      const allow = typeof ow.allow === 'bigint' ? ow.allow : BigInt(ow.allow || 0);
      const deny  = typeof ow.deny  === 'bigint' ? ow.deny  : BigInt(ow.deny  || 0);
      const viewAllowed = (allow & VIEW_CHANNEL_BI) !== 0n;
      const viewDenied  = (deny  & VIEW_CHANNEL_BI) !== 0n;

      // @everyone's id is the guild id. Resolve that specially so it
      // shows up as @everyone regardless of whether we have GuildStore.
      let label = null;
      if (ow.id === ch.guild_id) {
        label = '@everyone';
      } else if (ow.type === 0 || ow.type === 'role' || ow.type === undefined) {
        // Role overwrite
        if (GS) {
          try {
            const role = GS.getRole(ch.guild_id, ow.id);
            if (role && role.name) label = '@' + role.name;
          } catch (e) {}
        }
        if (!label) label = 'role ' + ow.id;
      } else {
        // Member overwrite (type === 1)
        if (US) {
          try {
            const u = US.getUser(ow.id);
            if (u) label = '@' + (u.globalName || u.username);
          } catch (e) {}
        }
        if (!label) label = 'user ' + ow.id;
      }

      const mark = viewAllowed ? '✅' : viewDenied ? '❌' : '➖';
      const row = document.createElement('div');
      row.textContent = mark + '  ' + label;
      list.appendChild(row);
    }

    panel.style.display = 'block';
  }

  function hideInfo() { if (infoPanel) infoPanel.style.display = 'none'; }

  let routeLoggedOnce = false;
  function checkHiddenRoute() {
    if (window.__ccConfig && window.__ccConfig.showHidden === false) return hideInfo();
    const m = /\\/channels\\/(?:\\d+|@me)\\/(\\d+)/.exec(location.pathname);
    if (!m) return hideInfo();
    const { CS } = locateStores(m[1]);
    if (!CS) {
      if (!routeLoggedOnce) { routeLoggedOnce = true; log('checkHiddenRoute: stores missing'); }
      return;
    }
    const ch = CS.getChannel(m[1]);
    if (!ch || ch.type === 1 || ch.type === 3) return hideInfo();
    ensureUserAndMemberStores(ch.guild_id);
    const isHidden = isChannelHidden(ch);
    if (!routeLoggedOnce) {
      routeLoggedOnce = true;
      log('checkHiddenRoute: on channel ' + m[1] + ' name=' + (ch.name||'?') + ' hidden=' + isHidden);
    }
    if (isHidden) renderInfo(ch);
    else hideInfo();
  }

  // Hook history navigation so we react to Discord's SPA route changes.
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  history.pushState = function () {
    origPush.apply(this, arguments);
    setTimeout(checkHiddenRoute, 120);
  };
  history.replaceState = function () {
    origReplace.apply(this, arguments);
    setTimeout(checkHiddenRoute, 120);
  };
  window.addEventListener('popstate', function () { setTimeout(checkHiddenRoute, 120); });

  // --- Styles -------------------------------------------------------------
  function installStyles() {
    const s = document.createElement('style');
    s.id = '__cc_styles';
    s.textContent =
      '[data-cc-hidden="1"]{opacity:0.55!important;position:relative!important;}' +
      '[data-cc-hidden="1"]::after{' +
        'content:"\u{1F512} HIDDEN";' +
        'position:absolute;right:6px;top:50%;transform:translateY(-50%);' +
        'font-size:9px;font-weight:700;letter-spacing:0.5px;' +
        'color:#fff;background:rgba(218,55,60,0.85);' +
        'padding:1px 5px;border-radius:4px;' +
        'box-shadow:0 0 0 1px rgba(255,255,255,0.1);' +
        'pointer-events:none;z-index:10;' +
      '}' +
      '#__cc_hidden_info{' +
        'position:fixed;top:60px;right:16px;width:340px;max-height:calc(100vh - 90px);overflow-y:auto;' +
        'background:rgba(30,31,34,0.96);backdrop-filter:blur(14px);' +
        'border:1px solid rgba(88,101,242,0.65);border-radius:10px;padding:14px 16px;' +
        'z-index:9999;color:#dbdee1;font:13px/1.4 system-ui,sans-serif;' +
        'box-shadow:0 20px 60px rgba(0,0,0,0.6);display:none;}' +
      '.cc-hp-head{display:flex;align-items:center;gap:10px;margin-bottom:12px;font-weight:600;font-size:15px;color:#f2f3f5;}' +
      '.cc-hp-meta{font-size:12px;color:#b5bac1;margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,0.08);}' +
      '.cc-hp-meta > div{margin-bottom:3px;}' +
      '.cc-hp-meta b{color:#f2f3f5;font-weight:500;}' +
      '.cc-hp-section-head{font-size:10px;font-weight:700;text-transform:uppercase;color:#949ba4;margin:4px 0 6px;letter-spacing:0.5px;}' +
      '.cc-hp-list{max-height:280px;overflow-y:auto;}' +
      '.cc-hp-list > div{padding:4px 0;font-size:12px;}';
    (document.head || document.documentElement).appendChild(s);
  }
  if (document.head) installStyles();
  else document.addEventListener('DOMContentLoaded', installStyles);

  // ONE-SHOT DEBUG: dump every export that looks like a Flux store so we
  // can see how Discord exposes ChannelStore / ChannelPermissionStore
  // right now. Fires after 5 seconds, once, and only if we haven't found
  // the stores via the predicates.
  setTimeout(function () {
    if (findStoreByName('ChannelStore') && findStoreByName('ChannelPermissionStore')) return;
    const wreq = window.__ccWreq;
    if (!wreq || !wreq.c) { log('debug-dump: no wreq'); return; }
    const dump = [];
    for (const id of Object.keys(wreq.c)) {
      const mod = wreq.c[id] && wreq.c[id].exports;
      if (!mod) continue;
      const candidates = [mod, mod.default, mod.Z, mod.ZP];
      for (const c of candidates) {
        if (!c) continue;
        try {
          // Anything with getChannel or getChannelPermissions is a candidate
          if (typeof c.getChannel !== 'function' && typeof c.getChannelPermissions !== 'function') continue;
          let label = '?';
          try { if (typeof c.getName === 'function') label = c.getName() || '?'; } catch {}
          const methods = Object.keys(c).filter(function (k) {
            try { return typeof c[k] === 'function'; } catch { return false; }
          }).join(',');
          const hasToken = typeof c._dispatchToken === 'string';
          dump.push('name=' + label + ' token=' + hasToken + ' methods=[' + methods + ']');
        } catch (e) {}
      }
    }
    log('debug-dump: ' + dump.length + ' candidates');
    for (const d of dump.slice(0, 20)) log('  ' + d);
  }, 5000);

  // Kick off watchers once Discord has had time to load a guild.
  setTimeout(function () {
    if (!document.body) { log('UI init: body missing!'); return; }
    log('UI init: installing sidebar observer + route check');
    new MutationObserver(scheduleMark).observe(document.body, { childList: true, subtree: true, attributes: false });
    scheduleMark();
    checkHiddenRoute();
  }, 1500);
  setInterval(checkHiddenRoute, 3000); // polling fallback for SPA transitions

  // =========================================================================
  // Link click interceptor: left-click copies, middle-click opens externally
  // =========================================================================
  // Discord's own handlers run on bubble phase, so we hook in CAPTURE phase
  // with preventDefault so neither Discord's "confirm external link" modal
  // nor its window.open fires.
  function findAnchor(node) {
    while (node && node.nodeType === 1) {
      if (node.tagName === 'A' && node.href) return node;
      node = node.parentNode;
    }
    return null;
  }
  function isExternalHttpLink(href) {
    try {
      const u = new URL(href, location.origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const h = u.host;
      // In-app navigation: channel jumps, invites, server settings.
      if (h === 'discord.com' || h.endsWith('.discord.com')) return false;
      // Attachments + proxied media. These MUST go to Discord's native
      // lightbox/gif-player, not our clipboard handler.
      if (h === 'cdn.discordapp.com') return false;
      if (h === 'media.discordapp.net' || h.endsWith('.discordapp.net')) return false;
      if (h === 'discordapp.com' || h.endsWith('.discordapp.com')) return false;
      return true;
    } catch (e) { return false; }
  }
  // Only treat the click as "media" when the actual click target (or one
  // of its ancestors up to the anchor) IS a media element. Don't bail
  // just because the anchor *contains* an image somewhere — embed cards
  // wrap title/description/thumbnail in one anchor, and we want clicks
  // on the title text to still copy.
  function isMediaClick(anchor, target) {
    const MEDIA = ['IMG', 'VIDEO', 'CANVAS', 'PICTURE', 'SOURCE', 'SVG'];
    let n = target;
    while (n && n.nodeType === 1 && n !== anchor) {
      if (MEDIA.indexOf(n.tagName) !== -1) return true;
      n = n.parentNode;
    }
    return false;
  }
  function ccToast(msg) {
    const t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText =
      'position:fixed;bottom:24px;right:24px;z-index:2147483647;' +
      'background:rgba(35,165,90,0.92);color:#fff;' +
      'padding:10px 14px;border-radius:8px;' +
      'font:12px/1.3 system-ui,sans-serif;max-width:380px;word-break:break-all;' +
      'box-shadow:0 8px 24px rgba(0,0,0,0.45);' +
      'opacity:0;transition:opacity .15s';
    (document.body || document.documentElement).appendChild(t);
    requestAnimationFrame(function () { t.style.opacity = '1'; });
    setTimeout(function () {
      t.style.opacity = '0';
      setTimeout(function () { t.remove(); }, 200);
    }, 2000);
  }

  function handleLinkLeft(e) {
    if (!window.__ccConfig || window.__ccConfig.copyLinks !== true) return;
    if (e.button !== 0) return;
    const a = findAnchor(e.target);
    if (!a || !isExternalHttpLink(a.href)) return;
    if (isMediaClick(a, e.target)) return; // let Discord handle image/video clicks
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const url = a.href;
    try { navigator.clipboard.writeText(url); }
    catch (err) {
      const ta = document.createElement('textarea');
      ta.value = url; document.body.appendChild(ta);
      ta.select(); try { document.execCommand('copy'); } catch (e2) {}
      ta.remove();
    }
    ccToast('\u{1F517} Copied: ' + url);
  }
  function handleLinkMiddle(e) {
    if (!window.__ccConfig || window.__ccConfig.copyLinks !== true) return;
    if (e.button !== 1) return;
    const a = findAnchor(e.target);
    if (!a || !isExternalHttpLink(a.href)) return;
    if (isMediaClick(a, e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    window.open(a.href, '_blank'); // routed through setWindowOpenHandler -> shell.openExternal
  }

  // Bind on both document and window in capture phase so we fire before any
  // Discord handler regardless of where they attach.
  ['mousedown', 'click', 'auxclick'].forEach(function (evt) {
    document.addEventListener(evt, function (e) {
      if (evt === 'mousedown' && e.button === 0) return; // let click do its thing
      if (e.button === 0) handleLinkLeft(e);
      else if (e.button === 1) handleLinkMiddle(e);
    }, true);
  });
})();
`;

// Listen for postMessage logs from the main-world patcher so they end up
// in the main-process terminal alongside everything else.
window.addEventListener('message', (event) => {
  const data = event && event.data;
  if (data && data.__cc === true && Array.isArray(data.msg)) {
    log.apply(null, data.msg);
  }
});

// Pull per-account config synchronously so it's available BEFORE we inject
// the patcher (the patcher installs its Function.prototype.m trap
// immediately and the patches gate on window.__ccConfig).
function readConfig() {
  const cfg = { showHidden: true, copyLinks: false };
  try {
    const sh = ipcRenderer.sendSync('settings:getSync', 'showHidden');
    if (typeof sh === 'boolean') cfg.showHidden = sh;
  } catch (e) {}
  try {
    const cl = ipcRenderer.sendSync('settings:getSync', 'copyLinks');
    if (typeof cl === 'boolean') cfg.copyLinks = cl;
  } catch (e) {}
  return cfg;
}

// When a global setting changes in main, push the new config into the
// page's main-world via postMessage so the patcher/link-handler can react
// without needing a full reload (copyLinks applies live; showHidden still
// needs reload which the renderer triggers separately).
ipcRenderer.on('cc:config-changed', (_e, cfg) => {
  try { window.postMessage({ __ccCfg: cfg }, '*'); } catch {}
});

// Visibility signal from the main window renderer. Forwarded into the
// page's main world so the Notification wrapper (installed by the
// main-world script) can block popups when this account is off-screen.
ipcRenderer.on('cc:visible', (_e, visible) => {
  try { window.postMessage({ __ccVisible: !!visible }, '*'); } catch {}
});

function injectMainWorld() {
  try {
    const cfg = readConfig();
    const configJs = 'window.__ccConfig = ' + JSON.stringify(cfg) + ';\n';
    const script = document.createElement('script');
    script.textContent = configJs + MAIN_WORLD_PATCHER;
    const parent = document.documentElement;
    if (parent.firstChild) parent.insertBefore(script, parent.firstChild);
    else parent.appendChild(script);
    script.remove();
    log('patcher <script> injected, cfg=' + JSON.stringify(cfg));
  } catch (e) {
    log('inject failed: ' + String(e));
  }
}

if (document.documentElement) {
  injectMainWorld();
} else {
  new MutationObserver((_m, obs) => {
    if (document.documentElement) {
      obs.disconnect();
      injectMainWorld();
    }
  }).observe(document, { childList: true, subtree: true });
}
