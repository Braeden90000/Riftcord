const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('riftcord', {
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onMaximizedChange: (cb) => ipcRenderer.on('window:maximized', (_e, v) => cb(v)),
  },
  session: {
    attach: (id) => ipcRenderer.invoke('session:attach', id),
    clear: (partition) => ipcRenderer.invoke('session:clear', partition),
  },
  tokens: {
    get: (id) => ipcRenderer.invoke('tokens:get', id),
    clear: (id) => ipcRenderer.invoke('tokens:clear', id),
  },
  paths: {
    webviewPreload: () => ipcRenderer.invoke('paths:webview-preload'),
  },
  settings: {
    get: (key) => ipcRenderer.invoke('settings:get', key),
    getAll: () => ipcRenderer.invoke('settings:getAll'),
    set: (key, value) => ipcRenderer.invoke('settings:set', key, value),
  },
  log: {
    recent: () => ipcRenderer.invoke('log:recent'),
    subscribe: (cb) => ipcRenderer.on('cc:log-entry', (_e, entry) => cb(entry)),
  },
});
