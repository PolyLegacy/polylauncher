// catalog-fs.js -- read-only view of PlayerData/catalog for the avatar editor
// and the Home-screen headshot renderer.
//
// Pages used to get raw fs access (launcherFS.readDir/exists) and the data
// root via a blocking IPC call on every lookup. Now main.js hands over one
// snapshot of the catalog folder ('catalog-snapshot-sync'), and this file
// answers the same synchronous readDir()/exists() questions from it, so the
// existing catalog code keeps working unchanged. The snapshot is refreshed
// at most every TTL_MS, so items added while a page is open still show up.
//
//   <script src="js/catalog-fs.js"></script>   (before any catalog code)
(function () {
  'use strict';

  const TTL_MS = 1500;
  const EMPTY = { root: '', catalog: '', dirs: new Map() };
  let snapshot = null;
  let fetchedAt = 0;

  // Forward slashes, no duplicate separators, '.' and '..' resolved.
  // Keeps a leading '//' for UNC paths (\\server\share).
  function normalize(p) {
    const s = String(p == null ? '' : p).replace(/\\/g, '/');
    const lead = s.startsWith('//') ? '//' : (s.startsWith('/') ? '/' : '');
    const parts = [];
    for (const segment of s.slice(lead.length).split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') parts.pop();
      else parts.push(segment);
    }
    return lead + parts.join('/');
  }

  // Windows paths are case-insensitive.
  function keyOf(p) {
    return normalize(p).toLowerCase();
  }

  function load(force) {
    const now = Date.now();
    if (!force && snapshot && now - fetchedAt < TTL_MS) return snapshot;
    try {
      const raw = window.launcherAPI.getCatalogSnapshotSync();
      const catalog = normalize(raw.catalog);
      const dirs = new Map();
      for (const [rel, list] of Object.entries(raw.dirs || {})) {
        dirs.set(keyOf(rel ? catalog + '/' + rel : catalog), list);
      }
      snapshot = { root: normalize(raw.root), catalog, dirs };
    } catch (error) {
      console.error('[CatalogFS] Could not load the catalog snapshot:', error);
      snapshot = snapshot || EMPTY;
    }
    fetchedAt = now;
    return snapshot;
  }

  function makeEntry(name, isDir) {
    return { name, isDirectory: () => isDir, isFile: () => !isDir };
  }

  // Same contract as the old launcherFS.readDir: entries with name /
  // isDirectory() / isFile(), or null if the folder isn't known.
  function readDir(folder) {
    const list = load().dirs.get(keyOf(folder));
    return list ? list.map(([name, isDir]) => makeEntry(name, !!isDir)) : null;
  }

  function exists(p) {
    const snap = load();
    const normalized = normalize(p);
    if (snap.dirs.has(normalized.toLowerCase())) return true;
    const slash = normalized.lastIndexOf('/');
    if (slash < 0) return false;
    const list = snap.dirs.get(normalized.slice(0, slash).toLowerCase());
    const leaf = normalized.slice(slash + 1).toLowerCase();
    return !!list && list.some(([name]) => name.toLowerCase() === leaf);
  }

  function join(...parts) {
    return normalize(parts.filter(part => part != null && part !== '').join('/'));
  }

  window.CatalogFS = Object.freeze({
    // Folder that holds Clients/Maps/Creators/PlayerData (forward slashes).
    getRoot: () => load().root,
    readDir,
    exists,
    join,
    refresh: () => { load(true); }
  });
})();
