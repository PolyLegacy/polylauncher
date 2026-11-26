const { contextBridge, ipcRenderer } = require('electron');

function listen(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('conversionAPI', {
  getState: () => ipcRenderer.invoke('conversion-state'),
  onProgress: callback => listen('conversion-progress', callback),
  cancel: () => ipcRenderer.invoke('conversion-cancel'),
  presented: sequence => ipcRenderer.invoke('conversion-presented', sequence)
});
// themeLoader.js needs these two read-only theme hooks, not the full launcher API.
contextBridge.exposeInMainWorld('launcherAPI', {
  getActiveTheme: () => ipcRenderer.invoke('get-active-theme'),
  onCustomThemeChange: callback => listen('apply-custom-theme', callback)
});
