const { app, BrowserWindow, ipcMain: rawIpcMain, dialog, session } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { pathToFileURL, fileURLToPath } = require('url');
const { shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const { createOutfitStore, decodeThumbnail } = require('./outfit-store');
const { createConversionController } = require('./conversion-backend');

// Every page (home, settings, avatar, credits, convert) is loaded into this
// one window by in-place navigation -- there are no separate page windows.
let win = null;

// --------------------
// The launcher's own pages. Windows may only ever show these (see the
// will-navigate guard below), and every IPC handler only answers them.
// --------------------
const APP_PAGES = ['index.html', 'settings.html', 'avatar.html', 'credits.html', 'convert.html'];

// Returns the app page name for a file:// URL inside the app folder, else null.
function appPageFor(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') return null;
    const filePath = fileURLToPath(parsed);
    const page = APP_PAGES.find(name => path.relative(path.join(__dirname, name), filePath) === '');
    if (page) return page;
    // Dev-only "devPage" (userData.json) is allowed too, never when packaged.
    const devPage = getDevPage();
    return devPage && path.relative(path.resolve(__dirname, devPage), filePath) === '' ? devPage : null;
  } catch {
    return null;
  }
}

// True when an IPC message comes from the top-level frame of one of our pages.
function fromAppPage(event) {
  const frame = event?.senderFrame;
  const top = event?.sender?.mainFrame;
  if (!frame || !top || frame.processId !== top.processId || frame.routingId !== top.routingId) return false;
  return !!appPageFor(frame.url);
}

// Every handler in this file (and conversion-backend.js) is registered through
// this wrapper, so a page that isn't ours -- e.g. a stray local .html file the
// window was somehow navigated to -- can't launch games, change the File Path,
// write files or trigger updates, even though the preload is attached to it.
const ipcMain = {
  handle(channel, listener) {
    rawIpcMain.handle(channel, (event, ...args) => {
      if (!fromAppPage(event)) {
        console.warn(`[IPC] Denied "${channel}" from`, event.senderFrame?.url);
        throw new Error('Request denied.');
      }
      return listener(event, ...args);
    });
  },
  on(channel, listener) {
    rawIpcMain.on(channel, (event, ...args) => {
      if (!fromAppPage(event)) {
        console.warn(`[IPC] Denied "${channel}" from`, event.senderFrame?.url);
        event.returnValue = null; // never leave a sendSync caller hanging
        return;
      }
      listener(event, ...args);
    });
  },
  removeHandler: channel => rawIpcMain.removeHandler(channel)
};

const clientLaunch = createConversionController({ app, BrowserWindow, ipcMain, getParent: () => win });

// --------------------
// Sender check shared by every privileged IPC handler: the request must
// come from the launcher's own main window, from its top-level frame (not
// an iframe), and that frame must currently be showing one of `pages`.
// Returns the owning BrowserWindow, or null if the request is not allowed.
// --------------------
function localPageRequest(event, pages) {
  try {
    if (!event.sender || !Number.isInteger(event.sender.id)) return null;
    const owner = (win && !win.isDestroyed() && win.webContents.id === event.sender.id) ? win : null;
    if (!owner) return null;

    const frame = event.senderFrame;
    const mainFrame = owner.webContents.mainFrame;
    // Compare stable frame IDs rather than JavaScript wrapper identity.
    if (!frame || !mainFrame || !Number.isInteger(mainFrame.processId) ||
        !Number.isInteger(mainFrame.routingId) || frame.processId !== mainFrame.processId ||
        frame.routingId !== mainFrame.routingId) return null;

    const page = new URL(frame.url);
    if (page.protocol !== 'file:') return null;
    const pagePath = fileURLToPath(page);
    return pages.some(name => path.relative(path.join(__dirname, name), pagePath) === '') ? owner : null;
  } catch {
    return null;
  }
}

// Send to every open window (see engineering note: never rely on tracked
// window variables for broadcasts).
function broadcast(channel, payload) {
  BrowserWindow.getAllWindows().forEach(w => {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  });
}

// Path to save user data
const userDataPath = path.join(app.getPath('userData'), 'userData.json');

// Path to save general app settings (theme, folder paths, etc.)
const settingsPath = path.join(app.getPath('userData'), 'settings.json');

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;
// Set to true only while testing updates from an unpackaged dev build,
// and pair it with a dev-app-update.yml in your project root.
// autoUpdater.forceDevUpdateConfig = true;

// --------------------
// Where the launcher's external data folders (Clients, Maps, Creators,
// PlayerData, Themes) live, relative to the *running app*, not __dirname.
// __dirname breaks once packaged because it resolves inside app.asar, a
// virtual archive that isn't a real folder next to your installed .exe.
// --------------------
function getDataRoot() {
  return app.isPackaged
    ? path.dirname(app.getPath('exe'))  // folder containing the installed/portable .exe
    : __dirname;                        // dev: main.js sits directly beside Characters/content/etc.
}

const DEFAULT_SETTINGS = {
  activeTheme: null, // null = default styles.css, no overlay
  filePath: getDataRoot(),
  defaultCreator: '',
  enableAmbientOcclusion: false,
  sortItems: 'glb-first',
  showItemFormat: 'all',
  autoGenerateAvatarOnLeave: true,
  disableHeadshotGenerating: false,
  extendAccessoryLimit: false,
  characterModel: 'Default'
};

// --------------------
// Where Clients/Maps/Creators/PlayerData actually live. Defaults to
// getDataRoot() (folder beside the exe), but if the user picked a custom
// location via Settings > File Path (e.g. D:\PolyLauncherFiles), that
// takes priority. Previously "filePath" was saved to settings.json but
// nothing ever read it back -- get-clients/get-maps/get-creators and the
// avatar page's catalog scanning all called getDataRoot() directly, so
// the Settings field was cosmetic only. This function is the fix.
//
// NOTE: this reads the settings file directly rather than going through
// readSettings(), because readSettings() itself needs to call this
// function (to compute the dynamic Themes path) -- going through
// readSettings() here would be circular.
// --------------------
// Parsed settings.json, re-read only when the file's mtime/size changes
// (getFilesRoot() and friends call this many times per operation).
let rawSettingsCache = null;

function readRawSettings() {
  let stat;
  try { stat = fs.statSync(settingsPath); }
  catch { rawSettingsCache = null; return {}; }

  const key = `${stat.mtimeMs}:${stat.size}`;
  if (rawSettingsCache && rawSettingsCache.key === key) return { ...rawSettingsCache.data };

  let data = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  } catch (err) {
    // Keep a copy of the unreadable file before the next save replaces it,
    // so a corrupted settings.json isn't lost without a trace.
    console.error('[Settings] settings.json is unreadable, using defaults:', err.message);
    const backup = settingsPath.replace(/\.json$/, '.corrupt.json');
    try { if (!fs.existsSync(backup)) fs.copyFileSync(settingsPath, backup); } catch {}
  }
  rawSettingsCache = { key, data };
  return { ...data };
}

function getFilesRoot() {
  const raw = readRawSettings();
  const filePath = raw.filePath || DEFAULT_SETTINGS.filePath;
  if (filePath && fs.existsSync(filePath)) {
    return filePath;
  }
  return getDataRoot();
}

// --------------------
// Same idea as getFilesRoot(), but for anything that WRITES to disk
// (avatar downloads, catalog thumbnails, the Themes folder). Unlike
// getFilesRoot() -- which is safe to fall back to getDataRoot() for
// read-only lookups (Clients/Maps/Creators) -- write paths must never
// silently fall back to the app's own folder. Returns null unless the
// user has explicitly picked a real, currently-existing folder via
// Settings > File Path; every write-side handler below must treat null
// as "nothing configured" and create/write nothing at all.
// --------------------
function getConfiguredFilesRoot() {
  const raw = readRawSettings();
  return (raw.filePath && fs.existsSync(raw.filePath)) ? raw.filePath : null;
}

// Open external web links in the default browser. Only http(s) URLs are
// handed to the OS -- file:, ms-settings:, custom protocol handlers etc.
// are dropped, since shell.openExternal() would happily run/open them.
function isWebUrl(url) {
  try { return ['https:', 'http:'].includes(new URL(url).protocol); }
  catch { return false; }
}

app.on('web-contents-created', (event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) shell.openExternal(url);
    else console.warn('[Links] Blocked window.open for non-web URL:', url);
    return { action: 'deny' };
  });

  // Windows may only move between the launcher's own pages. Web links open in
  // the default browser; anything else (another local .html file, a dropped
  // file, data:/javascript: URLs...) is blocked, so a foreign page can never
  // end up in a window that has the launcher's preload attached.
  contents.on('will-navigate', (event, url) => {
    if (isWebUrl(url)) {
      event.preventDefault();
      shell.openExternal(url);
    } else if (!appPageFor(url)) {
      event.preventDefault();
      console.warn('[Navigation] Blocked:', url);
    }
  });
  contents.on('will-redirect', (event, url) => {
    if (!appPageFor(url)) {
      event.preventDefault();
      console.warn('[Navigation] Blocked redirect:', url);
    }
  });
  contents.on('will-attach-webview', event => event.preventDefault());
});

// --------------------
// Helpers: read/write
// --------------------
function readUserData() {
  if (!fs.existsSync(userDataPath)) return {};
  try { return JSON.parse(fs.readFileSync(userDataPath, 'utf8')); }
  catch { return {}; }
}

// Write JSON via temp file + rename so a crash or power cut mid-write can
// never leave a half-written (and then silently reset) settings file.
function writeJsonAtomic(filePath, data) {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2));
}

// Dev-only: "devPage" in userData.json opens a different page at startup.
// Ignored in packaged builds so a stray/edited userData.json can't make the
// installed launcher load an arbitrary file with the full preload.
function getDevPage() {
  if (app.isPackaged) return null;
  const data = readUserData();
  return typeof data.devPage === 'string' && data.devPage ? data.devPage : null;
}

// --------------------
// Settings (active theme, file paths, default creator...)
// --------------------
function readSettings() {
  const raw = readRawSettings();
  const merged = { ...DEFAULT_SETTINGS, ...raw };
  if (!['name-asc', 'file-size', 'recently-equipped', 'glb-first', 'obj-first'].includes(merged.sortItems)) merged.sortItems = DEFAULT_SETTINGS.sortItems;
  if (!['all', 'obj', 'glb', 'none'].includes(merged.showItemFormat)) merged.showItemFormat = DEFAULT_SETTINGS.showItemFormat;
  if (typeof merged.autoGenerateAvatarOnLeave !== 'boolean') merged.autoGenerateAvatarOnLeave = true;
  if (typeof merged.extendAccessoryLimit !== 'boolean') merged.extendAccessoryLimit = false;
  if (typeof merged.activeTheme === 'string' && !merged.activeTheme.startsWith('builtin:') &&
      /^[^\\/:*?"<>|]+$/.test(merged.activeTheme) && merged.activeTheme !== '.' && merged.activeTheme !== '..' &&
      fs.existsSync(path.join(getBuiltinThemesDir(), merged.activeTheme))) {
    merged.activeTheme = 'builtin:' + merged.activeTheme;
  }
  if (typeof merged.enableAmbientOcclusion !== 'boolean') merged.enableAmbientOcclusion = false;
  delete merged.disableLoadingScreen;
  // Themes are always resolved from the configured File Path. Remove legacy
  // themeDir values from the returned settings object so they cannot affect
  // theme loading globally.
  delete merged.themeDir;
  delete merged.themeDirExplicit;
  merged.filePathExplicit = (raw.filePath && fs.existsSync(raw.filePath)) ? raw.filePath : null;

  return merged;
}

function writeSettings(partial) {
  // Merge against the RAW saved file, not the fully-resolved readSettings()
  // output -- otherwise a computed Themes path could be persisted
  // would get permanently baked into settings.json the next time ANY
  // setting is saved, freezing it at whatever filesRoot happened to be
  // at that moment instead of continuing to track it.
  const raw = readRawSettings();
  const merged = { ...raw, ...partial };
  delete merged.disableLoadingScreen;
  writeJsonAtomic(settingsPath, merged);
  rawSettingsCache = null;
  return readSettings();
}

// --------------------
// Catalog size and equip-history metadata.
// --------------------
// Catalog metadata stays outside avatar.json so client profiles remain small.
const CATALOG_FOLDERS = { hats: 'Hats', tools: 'Tools', heads: 'Heads', shirts: 'Shirts', pants: 'Pants', faces: 'Faces', 't-shirts': 'TShirt' };
const catalogHistoryPath = path.join(app.getPath('userData'), 'catalog-history.json');
const MAX_CATALOG_HISTORY = 1000;

function catalogLeaf(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !value.endsWith('.') && !/[\\/:*?"<>|\x00-\x1f]/.test(value);
}

function catalogHistoryRoot() {
  return path.resolve(getFilesRoot()).toLowerCase();
}

function readCatalogHistory() {
  try {
    if (fs.statSync(catalogHistoryPath).size > 512 * 1024) return [];
    const records = JSON.parse(fs.readFileSync(catalogHistoryPath, 'utf8'));
    if (!Array.isArray(records)) return [];
    return records.filter(record => record && typeof record.root === 'string' &&
      Object.hasOwn(CATALOG_FOLDERS, record.category) && typeof record.id === 'string' &&
      record.id.length <= 300 && Number.isFinite(record.equippedAt) && record.equippedAt > 0)
      .slice(0, MAX_CATALOG_HISTORY);
  } catch { return []; }
}

function catalogMetadataFile(category, id) {
  if (!Object.hasOwn(CATALOG_FOLDERS, category) || typeof id !== 'string') return null;
  const base = path.join(getFilesRoot(), 'PlayerData', 'catalog', CATALOG_FOLDERS[category]);
  const models = ['hats', 'tools', 'heads'].includes(category);
  let leaf = id, segments = [];
  if (models) {
    const parts = id.split('/');
    if (parts.length !== 2 || !/^(obj|glb|gltf|gtlf|legacy)$/.test(parts[0])) return null;
    leaf = parts[1];
    segments = parts[0] === 'legacy' ? [leaf] : [parts[0], leaf];
  } else segments = [leaf];
  if (!catalogLeaf(leaf)) return null;

  const directory = pieces => {
    let folder = base;
    for (const piece of pieces) {
      folder = path.join(folder, piece);
      const stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    }
    return folder;
  };
  const regular = file => {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() ? { fileSize: stat.size } : null;
  };
  try {
    if (category === 'faces') return regular(path.join(base, leaf + '.png'));
    if (category === 't-shirts') {
      const loose = path.join(base, leaf + '.png');
      if (fs.existsSync(loose)) return regular(loose);
    }
    const folder = directory(segments);
    if (!folder) return null;
    const files = fs.readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.isSymbolicLink()).map(entry => entry.name);
    let selected;
    if (models) {
      selected = [/\.glb$/i, /\.(gltf|gtlf)$/i, /\.obj$/i]
        .map(pattern => files.filter(name => pattern.test(name)).sort((a, b) => a.localeCompare(b, 'en'))[0])
        .find(Boolean);
    } else {
      selected = files.find(name => name.toLowerCase() === 'image.png') ||
        files.find(name => name.toLowerCase() === (leaf + '.png').toLowerCase());
    }
    return selected ? regular(path.join(folder, selected)) : null;
  } catch { return null; }
}

ipcMain.handle('get-catalog-metadata', (event, category, ids) => {
  if (!outfitRequestAllowed(event)) return { success: false, error: 'Catalog request denied.' };
  if (!Object.hasOwn(CATALOG_FOLDERS, category) || !Array.isArray(ids) || ids.length > 5000)
    return { success: false, error: 'Invalid catalog metadata request.' };
  const root = catalogHistoryRoot();
  const history = new Map(readCatalogHistory().filter(record => record.root === root && record.category === category)
    .map(record => [record.id, record.equippedAt]));
  const items = Object.create(null);
  for (const id of ids) {
    const info = catalogMetadataFile(category, id);
    if (info) items[id] = { ...info, lastEquippedAt: history.get(id) || 0 };
  }
  return { success: true, items };
});

ipcMain.handle('record-catalog-equip', (event, category, id) => {
  if (!outfitRequestAllowed(event)) return { success: false, error: 'Catalog request denied.' };
  if (!catalogMetadataFile(category, id)) return { success: false, error: 'Catalog item not found.' };
  try {
    const root = catalogHistoryRoot();
    const records = readCatalogHistory();
    const previous = records.find(record => record.root === root && record.category === category && record.id === id);
    const equippedAt = Math.max(Date.now(), (previous?.equippedAt || 0) + 1);
    const next = [{ root, category, id, equippedAt }, ...records.filter(record =>
      record.root !== root || record.category !== category || record.id !== id)].slice(0, MAX_CATALOG_HISTORY);
    fs.writeFileSync(catalogHistoryPath, JSON.stringify(next));
    return { success: true, equippedAt };
  } catch (error) { return { success: false, error: error.message }; }
});

// Themes directory under the configured File Path. Created up front so scanThemes()
// always has a real folder to read instead of silently returning [].
function ensureThemeDir() {
  // Only create the Themes folder when the user has explicitly selected a
  // File Path. The legacy standalone Theme Directory setting is ignored.
  if (!getConfiguredFilesRoot()) return;

  const themeDir = path.join(getFilesRoot(), 'Themes');
  try {
    if (!fs.existsSync(themeDir)) fs.mkdirSync(themeDir, { recursive: true });
  } catch (err) {
    console.error('Could not create Themes directory:', err);
  }
}
// --------------------
// Full launcher folder structure (Clients, Creators, Maps, PlayerData/*).
// Creates whatever's missing under `root` and leaves anything that
// already exists untouched -- safe to call repeatedly (first pick,
// every launch as a self-heal check, etc). Only ever called against a
// folder the user explicitly chose via Settings > File Path -- never
// against getDataRoot()'s fallback.
// --------------------
const CATALOG_SUBFOLDERS = ['Faces', 'Hats', 'Heads', 'Pants', 'Shirts', 'Tools', 'TShirt'];

// 3D categories also get format folders (Hats/glb, Hats/gltf, Hats/obj, ...) so users know where
// to drop models. Items placed directly in Hats/, Heads/ or Tools/ still work too.
const CATALOG_MODEL_FOLDERS = { Hats: ['glb', 'gltf', 'obj'], Heads: ['glb', 'gltf', 'obj'], Tools: ['glb', 'gltf', 'obj'] };

// Keep in sync with the fallback in avatar.html (loadPlayerData) and the
// slot list in outfit-store.js (WEARABLE_SLOTS).
const DEFAULT_AVATAR_JSON = {
  Username: '',
  BodyColors: {
    head: '#FDEA8D',
    torso: '#4B974B',
    leftarm: '#FDEA8D',
    rightarm: '#FDEA8D',
    leftleg: '#6E99CA',
    rightleg: '#6E99CA'
  },
  Wearables: {
    hat1: '', hat2: '', hat3: '',
    tool: '', head: '', face: '', shirt: '', pants: '', tshirt: ''
  }
};

function ensureLauncherFolders(root) {
  if (!root || !fs.existsSync(root)) return;

  const playerDataDir = path.join(root, 'PlayerData');
  const catalogDir = path.join(playerDataDir, 'catalog');

  const dirs = [
    path.join(root, 'Clients'),
    path.join(root, 'Creators'),
    path.join(root, 'Maps'),
    playerDataDir,
    path.join(playerDataDir, 'Avatars'),
    catalogDir,
    ...CATALOG_SUBFOLDERS.map(f => path.join(catalogDir, f)),
    ...Object.entries(CATALOG_MODEL_FOLDERS).flatMap(([category, formats]) =>
      formats.map(format => path.join(catalogDir, category, format)))
  ];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const avatarJsonPath = path.join(playerDataDir, 'avatar.json');
  if (!fs.existsSync(avatarJsonPath)) {
    fs.writeFileSync(avatarJsonPath, JSON.stringify(DEFAULT_AVATAR_JSON, null, 2));
  }
}

// --------------------
// Character models (Characters/<Name>/avatar.glb, face.png, Thumbnail.png)
// Acts like content/ -- resolved relative to the app itself via
// getDataRoot(), NOT getFilesRoot(). Does NOT move with Settings > File
// Path: Characters ships bundled beside the app (dev: next to main.js,
// packaged: next to the installed exe), same as content/.
// --------------------
function getCharactersDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'Characters')
    : path.join(__dirname, 'Characters');
}

// Scan Characters/ for valid model folders. A folder only counts if it has
// an avatar.glb -- face.png and Thumbnail.png are optional. If there's no
// real "Default" folder (fresh install, or the user hasn't dropped files in
// yet), a synthetic built-in entry is added so the dropdown is never empty
// and the app keeps working with its bundled default body.
function scanCharacterModels(charactersDir) {
  const builtinDefault = {
    id: 'Default',
    name: 'Default',
    glbUrl: null,
    faceUrl: null,
    thumbnailUrl: null,
    renderUrl: null,
    gripUrl: null,
    isDefault: true
  };

  if (!charactersDir || !fs.existsSync(charactersDir)) return [builtinDefault];

  let entries;
  try {
    entries = fs.readdirSync(charactersDir, { withFileTypes: true }).filter(e => e.isDirectory());
  } catch (err) {
    console.error('Failed to read Characters directory:', err);
    return [builtinDefault];
  }

  console.log(`[Characters] Scanning "${charactersDir}" -- found ${entries.length} folder(s):`, entries.map(e => e.name));

  const models = [];
  let hasDefaultFolder = false;

  for (const entry of entries) {
    if (entry.name.toLowerCase() === 'archive') continue;
    const folder = path.join(charactersDir, entry.name);
    let files;
    try { files = fs.readdirSync(folder); } catch (err) {
      console.warn(`[Characters] Could not read "${folder}":`, err.message);
      continue;
    }

    console.log(`[Characters] "${entry.name}" contains:`, files);

    const glbFile = files.find(f => f.toLowerCase() === 'avatar.glb');
    if (!glbFile) {
      console.warn(`[Characters] Skipping "${entry.name}" -- no file named exactly "avatar.glb" found. Check for hidden extensions (e.g. "avatar.glb.glb") in Windows Explorer.`);
      continue; // not a valid character folder -- needs a body model
    }

    const faceFile  = files.find(f => f.toLowerCase() === 'face.png');
    const gripFile = files.find(f => /^grip\.(glb|gltf)$/i.test(f));
    const thumbFile = files.find(f => /^thumbnail\.(png|jpe?g|webp)$/i.test(f));
    const renderFile = files.find(f => f.toLowerCase() === 'render.json' || f.toLowerCase() === 'avatar_viewer_config.json');
    const isDefault = entry.name.toLowerCase() === 'default';
    if (isDefault) hasDefaultFolder = true;

    models.push({
      id: entry.name,
      name: entry.name,
      glbUrl: toFileUrl(path.join(folder, glbFile)),
      faceUrl: faceFile ? toFileUrl(path.join(folder, faceFile)) : null,
      gripUrl: gripFile ? toFileUrl(path.join(folder, gripFile)) : null,
      thumbnailUrl: thumbFile ? toFileUrl(path.join(folder, thumbFile)) : null,
      renderUrl: renderFile ? toFileUrl(path.join(folder, renderFile)) : null,
      isDefault
    });
  }

  if (!hasDefaultFolder) models.unshift(builtinDefault);

  // "Default" always first, everything else alphabetical after it.
  models.sort((a, b) => {
    if (a.isDefault && !b.isDefault) return -1;
    if (b.isDefault && !a.isDefault) return 1;
    return a.name.localeCompare(b.name);
  });

  return models;
}

// Convert a filesystem path to a file:// URL that Electron/Chromium can load
// (relative url()s inside the theme's CSS will resolve against this file's folder).
function toFileUrl(p) {
  return pathToFileURL(p).href;
}

// --------------------
// Avatar PNG export ("install as PNG" button on the avatar page).
// Saves into PlayerData/Avatars as Avatar-XXXXXX.png (respects the same
// Settings > File Path override as Clients/Maps/Creators via getFilesRoot()).
// --------------------
function generateAvatarCode(length = 6) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  for (let i = 0; i < length; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

// --------------------
// Username -> PlayerData/avatar.json
// Stores the launcher's username in avatar.json as a top-level "Username"
// key (BodyColors / Wearables are left exactly as they are). Same write
// rule as the other write handlers: nothing is created or written unless
// the user has picked a real folder in Settings > File Path.
// --------------------
// Usernames end up in avatar.json and on the client's command line
// (-username). No control characters, max 32 chars, and no leading '-' so a
// name can never be mistaken for another command-line flag by the client.
function cleanUsername(value) {
  return String(value == null ? '' : value)
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 32)
    .replace(/^-+/, '')
    .trim();
}

function writeAvatarUsername(username) {
  const filesRoot = getConfiguredFilesRoot();
  if (!filesRoot) return { success: false, error: 'No storage folder set.' };

  const clean = cleanUsername(username);
  const playerDataDir = path.join(filesRoot, 'PlayerData');
  const avatarJsonPath = path.join(playerDataDir, 'avatar.json');

  let existing = {};
  if (fs.existsSync(avatarJsonPath)) {
    try { existing = JSON.parse(fs.readFileSync(avatarJsonPath, 'utf8')) || {}; }
    catch (e) {
      // Don't overwrite a file we can't parse -- it might be mid-edit.
      return { success: false, error: 'avatar.json is not valid JSON' };
    }
  } else {
    existing = JSON.parse(JSON.stringify(DEFAULT_AVATAR_JSON));
  }

  if (existing.Username === clean) return { success: true, unchanged: true };

  // Username first, then everything else in its original order.
  const { Username: _old, ...rest } = existing;
  if (!fs.existsSync(playerDataDir)) fs.mkdirSync(playerDataDir, { recursive: true });
  fs.writeFileSync(avatarJsonPath, JSON.stringify({ Username: clean, ...rest }, null, 2));
  return { success: true };
}

ipcMain.handle('set-avatar-username', (event, username) => {
  try {
    return writeAvatarUsername(username);
  } catch (err) {
    console.error('Failed to write username to avatar.json:', err);
    return { success: false, error: err.message || 'Unknown error' };
  }
});

// Outfit/catalog handlers are only for the avatar page, and never a child frame.
function outfitRequestAllowed(event) {
  return localPageRequest(event, ['avatar.html']);
}

function registerOutfitHandler(channel, action) {
  ipcMain.handle(channel, async (event, ...args) => {
    const owner = outfitRequestAllowed(event);
    if (!owner) return { success: false, error: 'Outfit request denied.' };
    try {
      const store = createOutfitStore(getConfiguredFilesRoot());
      return { success: true, ...await action(store, owner, ...args) };
    } catch (error) {
      console.error('[Outfits]', channel, error);
      return { success: false, error: error.message || 'Outfit operation failed.' };
    }
  });
}

registerOutfitHandler('list-outfits', store => store.list());
registerOutfitHandler('save-outfit', (store, owner, appearance, dataUrl) => {
  const image = require('electron').nativeImage.createFromBuffer(decodeThumbnail(dataUrl));
  if (image.isEmpty()) throw new Error('The outfit thumbnail could not be decoded.');
  return { outfit: store.save(appearance, dataUrl) };
});
registerOutfitHandler('apply-outfit', (store, owner, id) => ({ avatar: store.apply(id) }));
registerOutfitHandler('delete-outfit', (store, owner, id) => {
  store.read(id);
  store.remove(id);
  return { deleted: true };
});

// Validates a renderer-supplied PNG data URL (real PNG header, <= 2 MB,
// <= 1024x1024) and returns its bytes, or null if it isn't acceptable.
function decodePngDataUrl(dataUrl) {
  try { return decodeThumbnail(dataUrl); }
  catch { return null; }
}

ipcMain.handle('save-avatar-png', (event, dataUrl) => {
  try {
    if (!localPageRequest(event, ['avatar.html'])) {
      return { success: false, error: 'Avatar save request denied.' };
    }
    const buffer = decodePngDataUrl(dataUrl);
    if (!buffer) {
      return { success: false, error: 'Invalid image data' };
    }

    // Refuse to write (and refuse to create PlayerData/Avatars) unless
    // the user has explicitly chosen a real storage folder in Settings
    // > File Path. Previously this fell back to getFilesRoot(), which
    // silently created PlayerData/Avatars beside the installed exe for
    // anyone who'd never touched that setting.
    const filesRoot = getConfiguredFilesRoot();
    if (!filesRoot) {
      return { success: false, error: 'No storage folder set. Choose one in Settings > File Path first.' };
    }

    const avatarsDir = path.join(filesRoot, 'PlayerData', 'Avatars');
    if (!fs.existsSync(avatarsDir)) {
      fs.mkdirSync(avatarsDir, { recursive: true });
    }

    // Keep rolling the code until we land on a filename that isn't taken.
    let fileName, filePath;
    do {
      fileName = `Avatar-${generateAvatarCode()}.png`;
      filePath = path.join(avatarsDir, fileName);
    } while (fs.existsSync(filePath));

    fs.writeFileSync(filePath, buffer);
    return { success: true, fileName, filePath };
  } catch (err) {
    console.error('Failed to save avatar PNG:', err);
    return { success: false, error: err.message || 'Unknown error saving avatar' };
  }
});

// --------------------
// Headshot export (rendered by render.js on the Home screen when Play is
// clicked). Always overwrites PlayerData/Headshot.png. Same write rule as the
// other handlers: nothing is written unless the user has picked a real folder
// in Settings > File Path.
// --------------------
ipcMain.handle('save-headshot', (event, dataUrl) => {
  try {
    if (!localPageRequest(event, ['index.html'])) {
      return { success: false, error: 'Headshot save request denied.' };
    }
    const buffer = decodePngDataUrl(dataUrl);
    if (!buffer) {
      return { success: false, error: 'Invalid image data' };
    }

    const filesRoot = getConfiguredFilesRoot();
    if (!filesRoot) {
      return { success: false, error: 'No storage folder set. Choose one in Settings > File Path first.' };
    }

    const playerDataDir = path.join(filesRoot, 'PlayerData');
    if (!fs.existsSync(playerDataDir)) {
      fs.mkdirSync(playerDataDir, { recursive: true });
    }

    const filePath = path.join(playerDataDir, 'Headshot.png');
    fs.writeFileSync(filePath, buffer);
    return { success: true, filePath };
  } catch (err) {
    console.error('Failed to save headshot:', err);
    return { success: false, error: err.message || 'Unknown error saving headshot' };
  }
});

// --------------------
// Home-page avatar preview. No separate cache folder, nothing gets deleted --
// the Home screen just shows whichever Avatar-XXXXXX.png in PlayerData/Avatars
// was written most recently. The only thing that ever updates what's shown
// here is the player clicking "Download avatar" on the avatar page (which
// calls save-avatar-png above); this handler just finds the newest file.
// --------------------
// --------------------
// Read-only catalog snapshot for the avatar editor / headshot renderer.
// Pages no longer get raw fs access; instead they receive one listing of
// PlayerData/catalog (names + dir/file flags, a few levels deep) and run
// their existing synchronous readDir()/exists() logic against it (see
// js/catalog-fs.js). Nothing outside the catalog folder is ever listed.
// --------------------
const CATALOG_SNAPSHOT_MAX_DEPTH = 5;
const CATALOG_SNAPSHOT_MAX_ENTRIES = 50000;

function snapshotCatalog() {
  const root = getFilesRoot();
  const catalog = path.join(root, 'PlayerData', 'catalog');
  const dirs = {};
  let count = 0;

  const walk = (abs, rel, depth) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    const list = [];
    dirs[rel] = list;
    for (const entry of entries) {
      if (++count > CATALOG_SNAPSHOT_MAX_ENTRIES) return;
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        // Links/junctions the user made inside their own catalog are followed;
        // the depth limit keeps a looping link from running away.
        try {
          const stat = fs.statSync(path.join(abs, entry.name));
          isDir = stat.isDirectory();
          isFile = stat.isFile();
        } catch { continue; }
      }
      if (!isDir && !isFile) continue;
      list.push([entry.name, isDir ? 1 : 0]);
      if (isDir && depth < CATALOG_SNAPSHOT_MAX_DEPTH) {
        walk(path.join(abs, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
      }
    }
  };

  walk(catalog, '', 1);
  return { root, catalog, dirs };
}

// Sync on purpose: the catalog code in avatar.html/Render.js is synchronous
// end-to-end. The page caches the result (js/catalog-fs.js), so this is one
// round trip per refresh instead of one per readdir.
ipcMain.on('catalog-snapshot-sync', (event) => {
  event.returnValue = localPageRequest(event, ['avatar.html', 'index.html'])
    ? snapshotCatalog()
    : { root: '', catalog: '', dirs: {} };
});

// --------------------
// PlayerData/avatar.json -- read by the avatar editor and the headshot
// renderer, written only by the avatar editor (and only BodyColors /
// Wearables; Username and any other keys already in the file are kept).
// --------------------
const AVATAR_JSON_MAX_BYTES = 1024 * 1024;

function readAvatarJson() {
  const file = path.join(getFilesRoot(), 'PlayerData', 'avatar.json');
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > AVATAR_JSON_MAX_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

// Keeps only simple "slot: string" pairs, e.g. { hat1: 'glb/Cap', face: '' }.
function cleanStringMap(value, maxLength) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, entry] of Object.entries(value).slice(0, 32)) {
    if (/^[A-Za-z0-9_]{1,24}$/.test(key) && typeof entry === 'string' &&
        entry.length <= maxLength && !/[\x00-\x1f]/.test(entry)) out[key] = entry;
  }
  return out;
}

// Temp file + rename: readers never see a half-written file.
function writeFileAtomic(filePath, contents) {
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, contents);
  try {
    fs.renameSync(temporary, filePath);
  } catch (err) {
    try { fs.unlinkSync(temporary); } catch {}
    throw err;
  }
}

ipcMain.on('read-avatar-sync', (event) => {
  event.returnValue = localPageRequest(event, ['avatar.html', 'index.html']) ? readAvatarJson() : null;
});

ipcMain.handle('read-avatar', (event) => {
  return localPageRequest(event, ['avatar.html', 'index.html']) ? readAvatarJson() : null;
});

ipcMain.handle('write-avatar', (event, data) => {
  try {
    if (!outfitRequestAllowed(event)) return { success: false, error: 'Avatar save request denied.' };
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { success: false, error: 'Invalid avatar data.' };

    const filesRoot = getConfiguredFilesRoot();
    if (!filesRoot) {
      return { success: false, error: 'No storage folder set. Choose one in Settings > File Path first.' };
    }

    const playerDataDir = path.join(filesRoot, 'PlayerData');
    fs.mkdirSync(playerDataDir, { recursive: true });
    const file = path.join(playerDataDir, 'avatar.json');

    // Start from what's on disk so Username (written by the launcher) and any
    // keys the game added survive an editor save. An unreadable file is
    // replaced, matching the old behaviour.
    let current = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
    } catch { /* missing or invalid -- start fresh */ }

    const next = {
      ...current,
      BodyColors: cleanStringMap(data.BodyColors, 32),
      Wearables: cleanStringMap(data.Wearables, 256)
    };
    writeFileAtomic(file, JSON.stringify(next, null, 2));
    return { success: true };
  } catch (err) {
    console.error('Failed to save avatar.json:', err);
    return { success: false, error: err.message || 'Unknown error saving avatar.json' };
  }
});

// --------------------
// PlayerData/Full-Avatar.png -- saved when leaving the avatar editor, shown
// as the Home screen preview. Replaces the old Worker-with-require('fs') hack.
// --------------------
ipcMain.handle('save-full-avatar', (event, dataUrl) => {
  try {
    if (!outfitRequestAllowed(event)) return { success: false, error: 'Avatar save request denied.' };
    const buffer = decodePngDataUrl(dataUrl);
    if (!buffer) return { success: false, error: 'Invalid avatar PNG.' };

    const filesRoot = getConfiguredFilesRoot();
    if (!filesRoot) {
      return { success: false, error: 'Choose a storage folder in Settings > File Path first.' };
    }
    const playerDataDir = path.join(filesRoot, 'PlayerData');
    fs.mkdirSync(playerDataDir, { recursive: true });
    const filePath = path.join(playerDataDir, 'Full-Avatar.png');
    writeFileAtomic(filePath, buffer);
    return { success: true, filePath };
  } catch (err) {
    console.error('Failed to save Full-Avatar.png:', err);
    return { success: false, error: err.message || 'Unknown error saving Full-Avatar.png' };
  }
});

ipcMain.handle('get-full-avatar', (event) => {
  if (!localPageRequest(event, ['index.html'])) return { success: false };
  const filePath = path.join(getFilesRoot(), 'PlayerData', 'Full-Avatar.png');
  try {
    if (!fs.statSync(filePath).isFile()) return { success: false };
  } catch {
    return { success: false };
  }
  return { success: true, fileUrl: toFileUrl(filePath) };
});

// Settings > File Path: "does this typed folder exist?" (replaces launcherFS.exists).
ipcMain.handle('is-directory', (event, folder) => {
  if (!localPageRequest(event, ['settings.html'])) return false;
  if (typeof folder !== 'string' || folder.length > 1024 || !path.isAbsolute(folder)) return false;
  try { return fs.statSync(folder).isDirectory(); } catch { return false; }
});

ipcMain.handle('get-latest-avatar', () => {
  try {
    const filesRoot = getConfiguredFilesRoot();
    if (!filesRoot) return { success: false };

    const avatarsDir = path.join(filesRoot, 'PlayerData', 'Avatars');
    if (!fs.existsSync(avatarsDir)) return { success: false };

    const entries = fs.readdirSync(avatarsDir).filter(f => /^Avatar-[A-Z0-9]+\.png$/i.test(f));
    if (!entries.length) return { success: false };

    const newest = entries
      .map(f => {
        const p = path.join(avatarsDir, f);
        return { p, mtime: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)[0];

    return { success: true, filePath: newest.p, fileUrl: toFileUrl(newest.p) };
  } catch (err) {
    console.error('Failed to read latest avatar:', err);
    return { success: false, error: err.message || 'Unknown error reading latest avatar' };
  }
});

// --------------------
// Catalog thumbnail export (auto-generated Thumbnail.png for shirts/pants
// that don't ship with one). Renderer sends the target item's folder path
// plus a 128x128 PNG data URL it rendered offscreen; we just write it.
//
// folderPath is only trusted after we confirm it actually lives inside
// PlayerData/catalog -- this handler is reachable from the avatar page, so
// we don't want to blindly fs.writeFileSync() to whatever path it's given.
// --------------------
ipcMain.handle('save-catalog-thumbnail', (event, folderPath, dataUrl) => {
  try {
    if (!outfitRequestAllowed(event)) {
      return { success: false, error: 'Thumbnail save request denied.' };
    }
    const buffer = decodePngDataUrl(dataUrl);
    if (!buffer) {
      return { success: false, error: 'Invalid image data' };
    }
    if (typeof folderPath !== 'string' || !folderPath) {
      return { success: false, error: 'Invalid folder path' };
    }

    // Same rule as save-avatar-png: no writes against a computed/fallback
    // location, only against a folder the user actually chose.
    const filesRoot = getConfiguredFilesRoot();
    if (!filesRoot) {
      return { success: false, error: 'No storage folder set. Choose one in Settings > File Path first.' };
    }

    const catalogRoot = path.resolve(filesRoot, 'PlayerData', 'catalog');
    const targetDir = path.resolve(folderPath);

    if (targetDir !== catalogRoot && !targetDir.startsWith(catalogRoot + path.sep)) {
      return { success: false, error: 'Refusing to write outside the catalog folder' };
    }
    if (!fs.existsSync(targetDir)) {
      return { success: false, error: 'Item folder does not exist' };
    }

    const filePath = path.join(targetDir, 'Thumbnail.png');
    fs.writeFileSync(filePath, buffer);

    return { success: true, filePath };
  } catch (err) {
    console.error('Failed to save catalog thumbnail:', err);
    return { success: false, error: err.message || 'Unknown error saving thumbnail' };
  }
});

// Recursively map every file under a theme's content/ folder to a flat
// { "img/Logo/FullLogo.svg": "file:///..." } lookup, keyed by its path
// relative to content/ so it matches how assets are referenced in the app
// (e.g. <img src="content/img/Logo/FullLogo.svg">).
function walkContentDir(dir, relBase = '') {
  const map = {};
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return map;
  }

  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(map, walkContentDir(abs, rel));
    } else if (entry.isFile()) {
      map[rel.replace(/\\/g, '/')] = toFileUrl(abs);
    }
  }

  return map;
}

// Rewrite relative url(...) references inside a theme's CSS to absolute
// file:// paths, resolved against the theme folder. Needed because
// relative url()s inside CSS custom properties resolve against wherever
// var() is eventually consumed (the app's own stylesheet), not against
// the theme file that declared them -- so without this, a theme's own
// background-image/font url()s silently 404.
function rewriteRelativeCssUrls(cssText, baseDir) {
  return cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (match, quote, rawUrl) => {
    const trimmed = rawUrl.trim();
    if (/^(https?:)?\/\//.test(trimmed) || /^data:/.test(trimmed) || /^file:/.test(trimmed)) {
      return match; // already absolute / data URI -- leave as-is
    }
    const abs = path.resolve(baseDir, trimmed);
    return `url(${quote}${toFileUrl(abs)}${quote})`;
  });
}

// Scan the configured theme directory for valid theme folders.
function getBuiltinThemesDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'BuiltinThemes')
    : path.join(__dirname, 'BuiltinThemes');
}

const BUILTIN_THEME_PREFIX = 'builtin:';

function scanThemes(themeDir, idPrefix = '') {
  if (!themeDir || !fs.existsSync(themeDir)) return [];

  let entries;
  try {
    entries = fs.readdirSync(themeDir, { withFileTypes: true }).filter(e => e.isDirectory());
  } catch (err) {
    console.error('Failed to read theme directory:', err);
    return [];
  }

  const themes = [];

  for (const entry of entries) {
    const folder = path.join(themeDir, entry.name);
    let files;
    try { files = fs.readdirSync(folder); } catch { continue; }

    const cssFile = files.find(f => f.toLowerCase() === 'theme.css') ||
                    files.find(f => f.toLowerCase().endsWith('.css'));
    if (!cssFile) continue; // not a valid theme folder - no stylesheet

    let meta = {};
    const metaPath = path.join(folder, 'theme.json');
    if (fs.existsSync(metaPath)) {
      try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { /* ignore bad json */ }
    }

    const previewFile = files.find(f => /^preview\.(png|jpe?g|webp|gif)$/i.test(f));
    const contentDir = path.join(folder, 'content');
    const contentOverrides = fs.existsSync(contentDir) ? walkContentDir(contentDir) : {};

    // Read the CSS content directly and hand the renderer actual text to
    // inject via <style>, instead of a file:// URL for a <link> tag to
    // fetch itself. This sidesteps any Electron/Chromium quirk around
    // loading a resource from an arbitrary disk location (e.g. a
    // different drive than the packaged app) into a page whose own
    // origin is inside app.asar -- a plain string over IPC always works
    // the same in dev and in the exported build.
    let cssText = '';
    try {
      const raw = fs.readFileSync(path.join(folder, cssFile), 'utf8');
      cssText = rewriteRelativeCssUrls(raw, folder);
    } catch (err) {
      console.error(`Failed to read theme CSS for "${entry.name}":`, err);
    }

    themes.push({
      id: idPrefix + entry.name,
      builtin: idPrefix === BUILTIN_THEME_PREFIX,
      name: meta.displayName || entry.name,
      accentColor: meta.accentColor || null,
      cssText,
      previewUrl: previewFile ? toFileUrl(path.join(folder, previewFile)) : null,
      contentOverrides
    });
  }

  return themes;
}

function listThemes() {
  const builtin = scanThemes(getBuiltinThemesDir(), BUILTIN_THEME_PREFIX);
  const builtinNames = new Set(builtin.map(t => t.id.slice(BUILTIN_THEME_PREFIX.length).toLowerCase()));
  const user = scanThemes(path.join(getFilesRoot(), 'Themes'))
    .filter(t => !builtinNames.has(t.id.toLowerCase()));
  return [...builtin, ...user];
}

function getActiveThemeData() {
  const settings = readSettings();
  if (!settings.activeTheme) return { id: null, cssText: '', contentOverrides: {} };

  const theme = listThemes().find(t => t.id === settings.activeTheme);
  if (!theme) return { id: settings.activeTheme, cssText: '', contentOverrides: {} };

  return { id: theme.id, cssText: theme.cssText || '', contentOverrides: theme.contentOverrides || {} };
}

function broadcastCustomTheme(themeData) {
  // Send to every currently open window directly, rather than relying on
  // the manually-tracked win/settingsWin/avatarWin variables. Confirmed
  // by testing that the settings window receiving the click was NOT one
  // of those three tracked references (possible if it was reached via an
  // in-page navigation, a direct dev-page startup, or some other path
  // that doesn't populate one of those variables) -- so the broadcast
  // was silently going nowhere. getAllWindows() can't miss a window that
  // actually exists.
  BrowserWindow.getAllWindows().forEach(w => w.webContents.send('apply-custom-theme', themeData));
}

// --------------------
// Create window
// --------------------
function createWindow(fileName = 'index.html') {
  win = new BrowserWindow({
    width: 755, // 650
    height: 450, // 400
    frame: false,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    icon: path.join(__dirname, 'icon.ico'), // taskbar/window icon (built from content/img/app-icon.png)
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,        // keep false for security
      contextIsolation: true,        // important
      sandbox: true,                 // pages get no Node.js; all file access goes through IPC below
      devTools: !app.isPackaged      // no "paste this into the console" tricks on installed copies
    }
  });

  win.setMenuBarVisibility(false);
  win.loadFile(fileName);
  win.on('closed', () => { win = null; });
}

// --------------------
// App start logic
// --------------------
app.whenReady().then(() => {
  // The launcher needs no camera, mic, location, notifications, etc. Deny every
  // web permission request instead of Electron's default of granting them.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  ensureThemeDir();

  // Top up the folder structure (incl. Hats/Heads/Tools glb|gltf|obj) on every
  // launch, not only when the Settings page is opened. Only touches a folder
  // the user explicitly picked -- never getDataRoot()'s fallback.
  const configuredRoot = getConfiguredFilesRoot();
  if (configuredRoot) {
    try { ensureLauncherFolders(configuredRoot); }
    catch (err) { console.error('Could not create launcher folders:', err); }
  }

  const devPage = getDevPage();
  if (devPage) {
    createWindow(devPage);
    console.log(`Dev mode: opening ${devPage}`);
  } else {
    createWindow('index.html');
  }

  // Silent background check a few seconds after launch (no-op in dev
  // unless autoUpdater.forceDevUpdateConfig is enabled above).
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(err => console.error('Startup update check failed:', err));
  }, 5000);
});

// --------------------
// Window controls (frameless window)
// --------------------
ipcMain.on('window-close', () => win?.close());
ipcMain.on('window-minimize', () => win?.minimize());

// --------------------
// Clients/Creators/Maps detection / version / launching
// --------------------
// Lists sub-folders of basePath (plus files matching filterRegex). An entry
// that can't be stat'ed -- dangling junction, permission error, file locked
// mid-copy -- is skipped instead of failing the whole list.
function getDirs(basePath, filterRegex) {
  let names;
  try { names = fs.readdirSync(basePath); }
  catch { return []; }
  return names.filter(f => {
    try {
      return fs.statSync(path.join(basePath, f)).isDirectory() || (!!filterRegex && filterRegex.test(f));
    } catch {
      return false;
    }
  });
}

ipcMain.handle('get-clients', () => getDirs(path.join(getFilesRoot(), 'Clients')));
// --------------------
// Creator whitelist. A folder in Creators/ is only listed/launchable if it
// contains one of these executables. Add new editors here and nowhere else.
// --------------------
const CREATOR_EXES = [
  'Polytoria Creator.exe',
  'Polytoria Constructor.exe',
  'Superium Creator.exe',
  'Superium Constructor.exe'
];

function findCreatorExe(creatorDir) {
  try {
    const files = fs.readdirSync(creatorDir);
    // case-insensitive match, returns the real on-disk filename
    for (const wanted of CREATOR_EXES) {
      const hit = files.find(f => f.toLowerCase() === wanted.toLowerCase());
      if (hit) return path.join(creatorDir, hit);
    }
  } catch (e) { /* folder missing/unreadable */ }
  return null;
}

ipcMain.handle('get-creators', () => {
  const base = path.join(getFilesRoot(), 'Creators');
  return getDirs(base).filter(name => findCreatorExe(path.join(base, name)));
});
ipcMain.handle('get-maps', () => getDirs(path.join(getFilesRoot(), 'Maps'), /\.(spm|ptm|poly|spw|btw)$/i));
ipcMain.handle('get-version', () => app.getVersion());


// Keep only the newest launcher-created client logs (client-<mode>-<time>-<id>.log)
// so Clients/<name>/Logs doesn't grow forever. Other files are never touched.
const MAX_CLIENT_LOGS = 20;
function pruneClientLogs(logsDir) {
  try {
    const logs = fs.readdirSync(logsDir, { withFileTypes: true })
      .filter(e => e.isFile() && /^client-(solo|host|join)-\d+-[0-9a-f]+\.log$/.test(e.name))
      .map(e => {
        const file = path.join(logsDir, e.name);
        try { return { file, mtime: fs.statSync(file).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    // MAX - 1 so there's room for the log this launch is about to create.
    for (const { file } of logs.slice(MAX_CLIENT_LOGS - 1)) {
      try { fs.unlinkSync(file); } catch { /* still open by a running client */ }
    }
  } catch (err) {
    console.warn('[Launch] Could not prune client logs:', err.message);
  }
}

// Client capabilities are discovered from the build, never from a folder name.
const assemblyScanCache = new Map();
function detectLocalMultiplayer(exePath) {
  const dataDir = path.join(path.dirname(exePath), path.basename(exePath, path.extname(exePath)) + '_Data');
  const manifest = path.join(dataDir, 'StreamingAssets', 'polylauncher-client.json');
  try {
    if (fs.existsSync(manifest) && fs.statSync(manifest).size <= 4096) {
      const info = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (info.protocol === 'polylauncher-mirror-v1') {
        const maxHats = Number.isInteger(info.maxHats) ? Math.min(Math.max(info.maxHats, 1), 10) : 3;
        return { profiles: true, joinWithoutMap: info.joinWithoutMap === true, maxHats };
      }
    }
    // Compatibility with the first patched builds, which did not ship a manifest.
    // The scan result is cached per DLL (path + size + mtime) so the up-to-32 MB
    // synchronous read only happens the first time, or after the client changes.
    const assembly = path.join(dataDir, 'Managed', 'Assembly-CSharp.dll');
    const stat = fs.existsSync(assembly) ? fs.statSync(assembly) : null;
    if (stat && stat.size <= 32 * 1024 * 1024) {
      const key = `${assembly}|${stat.size}|${stat.mtimeMs}`;
      if (!assemblyScanCache.has(key)) {
        const bytes = fs.readFileSync(assembly);
        assemblyScanCache.set(key, bytes.includes(Buffer.from('LocalMultiplayerSession')) &&
          bytes.includes(Buffer.from('LocalLaunchOptions')));
      }
      if (assemblyScanCache.get(key)) return { profiles: true, joinWithoutMap: false, maxHats: 3 };
    }
  } catch (error) { console.warn('[Launch] Capability check failed:', error.message); }
  return { profiles: false, joinWithoutMap: false, maxHats: 3 };
}

ipcMain.on('launch-game', async (event, { client, map, username, mode, ip, port }) => {
  const root = getFilesRoot();
  const clientName = String(client || '');
  if (!clientName || path.basename(clientName) !== clientName) {
    dialog.showErrorBox('Launch failed', 'Select a client folder.'); return;
  }
  const clientDir = path.join(root, 'Clients', clientName);
  const exePaths = ['Superium.exe', 'Polytoria.exe','Bloxtopia.exe', 'Polytoria Client.exe'].map(name => path.join(clientDir, name));
  const exePath = exePaths.find(p => fs.existsSync(p));
  if (!exePath) { dialog.showErrorBox('Launch failed', 'Client executable not found.'); return; }
  const capabilities = detectLocalMultiplayer(exePath);
  const nativeConversion = clientLaunch.supports(exePath);
  const launchMode = mode || 'solo';
  if (nativeConversion && launchMode !== 'solo') {
    dialog.showErrorBox('Solo only', 'This Bloxtopia patch currently supports Solo only.'); return;
  }
  const cleanIp = String(ip || '').trim();
  const cleanPort = String(port || '').trim();
  const ipLooksValid = net.isIP(cleanIp) !== 0 || /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(cleanIp);
  const portLooksValid = /^\d{1,5}$/.test(cleanPort) && Number(cleanPort) > 0 && Number(cleanPort) <= 65535;
  if (!['solo', 'host', 'join'].includes(launchMode) ||
      (launchMode !== 'solo' && !portLooksValid) ||
      (launchMode === 'join' && !ipLooksValid)) {
    dialog.showErrorBox('Launch failed', 'Host/Join requires a valid port (1-65535). Join also needs the host IP/hostname, without http://. No Solo fallback was launched.');
    return;
  }
  const mapName = String(map || '');
  const needsMap = launchMode !== 'join' || !capabilities.joinWithoutMap;
  if (needsMap && !mapName) { dialog.showErrorBox('Launch failed', 'Select a map for this client.'); return; }
  const mapPath = mapName ? path.join(root, 'Maps', path.basename(mapName)) : null;
  const args = launchMode === 'host' ? ['-host', mapPath, cleanPort]
    : launchMode === 'join' ? (capabilities.joinWithoutMap
      ? ['-connect', cleanIp, cleanPort] : ['-connect', mapPath, cleanIp, cleanPort])
    : ['-solo', mapPath];

  const cleanName = cleanUsername(username);
  if (cleanName) {
    try {
      const result = writeAvatarUsername(cleanName);
      if (result && result.success === false) console.warn('[Launch] Username sync:', result.error);
    } catch (error) { console.warn('[Launch] Username sync:', error.message); }
  }
  if (capabilities.profiles || nativeConversion) {
    // Only hand the client a PlayerData folder the user actually chose --
    // never the fallback beside the launcher exe.
    const configuredRoot = getConfiguredFilesRoot();
    if (nativeConversion && !configuredRoot) {
      dialog.showErrorBox('Conversion needs a data folder', 'Choose your File Path in Settings first.'); return;
    }
    if (configuredRoot) args.push('-playerdata', path.join(configuredRoot, 'PlayerData'));
    else console.warn('[Launch] No File Path set; launching without -playerdata.');
    if (cleanName) args.push('-username', cleanName);
    if (capabilities.maxHats > 3) args.push('-maxhats', String(readSettings().extendAccessoryLimit === true ? capabilities.maxHats : 3));
  }
  let clientLogPath = null;
  try {
    const logsDir = path.join(clientDir, 'Logs');
    fs.mkdirSync(logsDir, { recursive: true });
    pruneClientLogs(logsDir);
    const filename = 'client-' + launchMode + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 10) + '.log';
    clientLogPath = path.join(logsDir, filename);
    args.push('-logFile', clientLogPath);
  } catch (error) { console.warn('[Launch] Cannot create client Logs folder; using Unity default log:', error.message); }

  console.log('[Launch] Mode:', launchMode, 'Executable:', exePath, 'Arguments:', args);
  const result = await clientLaunch.launch(exePath, args, {
    conversion: nativeConversion, logPath: clientLogPath
  });
  if (result.busy) dialog.showErrorBox('Launch in progress', 'Please finish or dismiss the current launch panel first.');
  else if (result.error && !result.displayed) dialog.showErrorBox('Launch failed', result.error);
});

ipcMain.handle('launch-creator', (event, { creator, map }) => {
  const root = getFilesRoot();

  // Settings used to store a full folder path here, but this expects just the
  // folder name inside Creators/. basename handles both (and blocks ../ tricks).
  const creatorName = path.basename(String(creator || ''));
  if (!creatorName) return { success: false, error: 'No creator selected.' };

  const exePath = findCreatorExe(path.join(root, 'Creators', creatorName));
  if (!exePath) {
    return { success: false, error: `No whitelisted creator executable found in Creators/${creatorName}.\nExpected one of: ${CREATOR_EXES.join(', ')}` };
  }

  // The map must exist directly inside Maps/ (get-maps lists both map files
  // and folders). Arguments go straight to the exe (no shell), so quotes,
  // &, %VAR% etc. in a name are inert.
  const args = [];
  if (map) {
    const mapName = path.basename(String(map));
    const mapPath = path.join(root, 'Maps', mapName);
    if (!mapName || !fs.existsSync(mapPath)) return { success: false, error: `Map not found: Maps/${mapName}` };
    args.push('-f', mapPath);
  }

  try {
    const child = spawn(exePath, args, {
      cwd: path.dirname(exePath),
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false
    });
    child.on('error', err => console.error('[Creator] Launch failed:', err));
    child.unref();
  } catch (err) {
    return { success: false, error: err.message || 'Could not start the creator.' };
  }
  return { success: true };
});

// --------------------
// Settings IPC (general fields: theme dir, file path, default creator...)
// --------------------
ipcMain.handle('get-settings', () => readSettings());

ipcMain.handle('save-settings', (event, partial) => {
  if (!partial || typeof partial !== 'object') return readSettings();

  // Never let arbitrary keys pollute settings.json
  const allowedKeys = ['activeTheme', 'filePath', 'defaultCreator', 'enableAmbientOcclusion', 'disableHeadshotGenerating', 'characterModel', 'sortItems', 'showItemFormat', 'autoGenerateAvatarOnLeave', 'extendAccessoryLimit'];
  const clean = {};
  for (const key of allowedKeys) {
    if (!Object.hasOwn(partial, key)) continue;
    const value = partial[key];
    if (key === 'sortItems' && !['name-asc', 'file-size', 'recently-equipped', 'glb-first', 'obj-first'].includes(value)) continue;
    if (key === 'showItemFormat' && !['all', 'obj', 'glb', 'none'].includes(value)) continue;
    if (['enableAmbientOcclusion', 'autoGenerateAvatarOnLeave', 'disableHeadshotGenerating', 'extendAccessoryLimit'].includes(key) && typeof value !== 'boolean') continue;
    // File Path: '' (unset) or an absolute path. Name-like fields: short strings.
    if (key === 'filePath' && (typeof value !== 'string' || value.length > 1024 || (value && !path.isAbsolute(value)))) continue;
    if (['defaultCreator', 'characterModel'].includes(key) && (typeof value !== 'string' || value.length > 256)) continue;
    if (key === 'activeTheme' && value !== null && (typeof value !== 'string' || value.length > 256)) continue;
    clean[key] = value;
  }

  const merged = writeSettings(clean);

  // The moment a real folder is chosen for File Path, make sure the
  // full Clients/Creators/Maps/PlayerData structure exists inside it.
  // Only runs against a path that actually exists on disk -- never
  // creates anything at a typed-but-invalid path.
  if ('filePath' in clean && clean.filePath && fs.existsSync(clean.filePath)) {
    try {
      ensureLauncherFolders(clean.filePath);
    } catch (err) {
      console.error('Could not create launcher folders:', err);
    }
  }

  if ('characterModel' in clean) {
    // Live-update the avatar viewport if it happens to be open while
    // settings changes the character model.
    broadcast('apply-character-model', clean.characterModel);
  }

  broadcast('settings-changed', merged);
  return merged;
});

// --------------------
// Called by the renderer on startup (index.html and settings.html both)
// to confirm the configured File Path still points at a real folder
// before anything else runs. If it doesn't -- drive unplugged, folder
// renamed/deleted/moved -- this reports it so the UI can show an error
// and let the user explicitly pick a new folder, instead of silently
// falling back to getDataRoot() or silently re-prompting.
// --------------------
ipcMain.handle('check-data-path', () => {
  const raw = readRawSettings();
  const configured = raw.filePath || null;

  if (!configured) {
    return { status: 'unset' }; // never configured -- first run
  }
  if (!fs.existsSync(configured)) {
    return { status: 'missing', path: configured };
  }

  // Self-heal: folder itself is fine, but top up anything missing
  // inside it (e.g. someone deleted PlayerData by hand).
  ensureLauncherFolders(configured);
  return { status: 'ok', path: configured };
});

ipcMain.handle('browse-folder', async (event, options) => {
  const parentWin = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(parentWin, {
    title: typeof options?.title === 'string' ? options.title.slice(0, 200) : 'Select Folder',
    defaultPath: typeof options?.defaultPath === 'string' && fs.existsSync(options.defaultPath) ? options.defaultPath : undefined,
    properties: ['openDirectory']
  });

  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// --------------------
// Custom folder-based themes
// --------------------
ipcMain.handle('get-themes', () => {
  return listThemes();
});

ipcMain.handle('get-active-theme', () => {
  return getActiveThemeData();
});

// --------------------
// Character models (Settings > "Character Model" select + avatar.html)
// --------------------
ipcMain.handle('get-character-models', () => {
  return scanCharacterModels(getCharactersDir());
});

ipcMain.handle('set-active-theme', (event, themeId) => {
  const id = typeof themeId === 'string' && themeId.length <= 256 ? themeId : null;
  writeSettings({ activeTheme: id || null });
  const themeData = getActiveThemeData();
  broadcastCustomTheme(themeData);
  return themeData;
});

// --------------------
// Auto-update via electron-updater + GitHub Releases
// Requires: the app was built/published with electron-builder using the
// "build.publish" GitHub provider in package.json (PolyLegacy/polylegacy-launcher),
// and the GitHub repo is public (or GH_TOKEN is set at publish time).
// This is a no-op in dev unless autoUpdater.forceDevUpdateConfig is set above.
// --------------------
function sendUpdateStatus(status, payload = {}) {
  broadcast('update-status', { status, ...payload });
}

autoUpdater.on('checking-for-update', () => sendUpdateStatus('checking'));
autoUpdater.on('update-available', (info) => sendUpdateStatus('available', { version: info.version }));
autoUpdater.on('update-not-available', () => sendUpdateStatus('not-available', { version: app.getVersion() }));
autoUpdater.on('error', (err) => sendUpdateStatus('error', { message: err?.message || String(err) }));
autoUpdater.on('download-progress', (progress) => sendUpdateStatus('downloading', { percent: Math.round(progress.percent) }));
autoUpdater.on('update-downloaded', (info) => sendUpdateStatus('downloaded', { version: info.version }));

ipcMain.handle('check-for-updates', async () => {
  try {
    await autoUpdater.checkForUpdates();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

// Renderer calls this once the user confirms they want to restart & install
// a downloaded update (triggered from the 'update-downloaded' status).
ipcMain.on('install-update', () => {
  autoUpdater.quitAndInstall();
});

// --------------------
// Uninstall
// --------------------
ipcMain.handle('uninstall-app', async (event) => {
  const parentWin = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(parentWin, {
    type: 'warning',
    buttons: ['Cancel', 'Uninstall'],
    defaultId: 0,
    cancelId: 0,
    title: 'Uninstall PolyLauncher',
    message: 'Are you sure you want to uninstall PolyLauncher?',
    detail: 'This clears your saved launcher settings, then closes the app. Your Clients, Maps and Creators folders are left untouched.'
  });

  if (response !== 1) return { cancelled: true };

  try {
    if (process.platform === 'win32') {
      const uninstallerPath = path.join(path.dirname(app.getPath('exe')), 'Uninstall PolyLauncher.exe');
      if (fs.existsSync(uninstallerPath)) {
        // ShellExecute (not a shell command line) -- also shows the UAC prompt if needed.
        const openError = await shell.openPath(uninstallerPath);
        if (openError) throw new Error(openError);
        app.quit();
        return { cancelled: false, launchedUninstaller: true };
      }
    }

    if (fs.existsSync(settingsPath)) fs.unlinkSync(settingsPath);
    if (fs.existsSync(userDataPath)) fs.unlinkSync(userDataPath);
  } catch (err) {
    console.error('Uninstall cleanup error:', err);
  }

  app.quit();
  return { cancelled: false, launchedUninstaller: false };
});
