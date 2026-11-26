// Runs in a sandboxed renderer (webPreferences.sandbox: true). Under the
// sandbox, require() only loads Electron's renderer modules -- no fs, path,
// Buffer or child_process. Every file operation goes through a narrow IPC
// handler in main.js that validates the sender page and the arguments.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcherAPI', {
  getClients: () => ipcRenderer.invoke('get-clients'),
  getMaps: () => ipcRenderer.invoke('get-maps'),
  getCreators: () => ipcRenderer.invoke('get-creators'),
  launchGame: (client, map, username, mode, ip, port) => ipcRenderer.send('launch-game', { client, map, username, mode, ip, port }),
  setAvatarUsername: (username) => ipcRenderer.invoke('set-avatar-username', username),
  launchCreator: (creator, map) => ipcRenderer.invoke('launch-creator', { creator, map }),
  // Every page lives in the one main window, so these work on any page.
  closeApp: () => ipcRenderer.send('window-close'),
  minimizeApp: () => ipcRenderer.send('window-minimize'),
  saveAvatarPng: (dataUrl) => ipcRenderer.invoke('save-avatar-png', dataUrl),
  listOutfits: () => ipcRenderer.invoke('list-outfits'),
  saveOutfit: (appearance, dataUrl) => ipcRenderer.invoke('save-outfit', appearance, dataUrl),
  applyOutfit: (id) => ipcRenderer.invoke('apply-outfit', id),
  deleteOutfit: (id) => ipcRenderer.invoke('delete-outfit', id),
  saveHeadshot: (dataUrl) => ipcRenderer.invoke('save-headshot', dataUrl),
  saveCatalogThumbnail: (folderPath, dataUrl) => ipcRenderer.invoke('save-catalog-thumbnail', folderPath, dataUrl),
  getLatestAvatar: () => ipcRenderer.invoke('get-latest-avatar'),
  getVersion: () => ipcRenderer.invoke('get-version'),
  checkDataPath: () => ipcRenderer.invoke('check-data-path'),

  // --------------------
  // Player data (replaces the old raw launcherFS bridge)
  // --------------------
  // Read-only listing of PlayerData/catalog; used by js/catalog-fs.js.
  getCatalogSnapshotSync: () => ipcRenderer.sendSync('catalog-snapshot-sync'),
  readAvatarSync: () => ipcRenderer.sendSync('read-avatar-sync'),
  readAvatar: () => ipcRenderer.invoke('read-avatar'),
  writeAvatar: (data) => ipcRenderer.invoke('write-avatar', data),
  saveFullAvatar: (dataUrl) => ipcRenderer.invoke('save-full-avatar', dataUrl),
  getFullAvatar: () => ipcRenderer.invoke('get-full-avatar'),
  isDirectory: (folder) => ipcRenderer.invoke('is-directory', folder),

  // --------------------
  // Settings (general)
  // --------------------
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (partialSettings) => ipcRenderer.invoke('save-settings', partialSettings),
  onSettingsChange: (callback) => ipcRenderer.on('settings-changed', (event, settings) => callback(settings)),
  getCatalogMetadata: (category, ids) => ipcRenderer.invoke('get-catalog-metadata', category, ids),
  recordCatalogEquip: (category, id) => ipcRenderer.invoke('record-catalog-equip', category, id),
  browseFolder: (options) => ipcRenderer.invoke('browse-folder', options),

  // --------------------
  // Custom folder-based themes
  // --------------------
  getThemes: () => ipcRenderer.invoke('get-themes'),
  getActiveTheme: () => ipcRenderer.invoke('get-active-theme'),
  setActiveTheme: (themeId) => ipcRenderer.invoke('set-active-theme', themeId),

  // --------------------
  // Character models (Characters/<Name> folders)
  // --------------------
  getCharacterModels: () => ipcRenderer.invoke('get-character-models'),
  onCustomThemeChange: (callback) => ipcRenderer.on('apply-custom-theme', (event, themeData) => callback(themeData)),
  onCharacterModelChange: (callback) => ipcRenderer.on('apply-character-model', (event, name) => callback(name)),

  // --------------------
  // Updates (electron-updater + GitHub Releases) / Uninstall
  // --------------------
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  onUpdateStatus: (callback) => ipcRenderer.on('update-status', (event, data) => callback(data)),
  installUpdate: () => ipcRenderer.send('install-update'),
  uninstallApp: () => ipcRenderer.invoke('uninstall-app'),
});
