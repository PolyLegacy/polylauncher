// Avatar page: catalog / inventory / skin editor / outfits UI.
// Classic script (not a module): runs in page order, after avatar-window.js.
(() => {
function catalogModelFile(names) {
  const files = names.filter(name => typeof name === 'string' && name && !/[\\/:*?"<>|\x00-\x1f]/.test(name));
  return [/\.glb$/i, /\.(gltf|gtlf)$/i, /\.obj$/i]
    .map(pattern => files.filter(name => pattern.test(name)).sort((a, b) => a.localeCompare(b, 'en'))[0])
    .find(Boolean) || null;
}

function catalogModelFormat(file) {
  const format = String(file || '').split('.').pop().toLowerCase();
  return format === 'gtlf' ? 'gltf' : ['obj', 'glb', 'gltf'].includes(format) ? format : '';
}

function catalogEntryNames(entries, directories = false) {
  return (entries || []).filter(entry => entry && (typeof entry === 'string' ||
    !entry.isDirectory || (directories ? entry.isDirectory() : !entry.isDirectory())))
    .map(entry => typeof entry === 'string' ? entry : entry.name)
    .filter(name => typeof name === 'string' && name && name === name.trim() &&
      !name.endsWith('.') && !/[\\/:*?"<>|\x00-\x1f]/.test(name));
}

function catalogModelRoots(base, readDir) {
  let entries;
  try { entries = readDir(base); } catch { entries = []; }
  const folders = catalogEntryNames(entries, true);
  // Resolve format folders consistently across previews and saved references.
  return ['glb', 'gltf', 'gtlf', 'obj'].map(format =>
    folders.find(name => name.toLowerCase() === format))
    .filter(Boolean).map(name => base + '/' + name).concat(base);
}

function catalogModelAt(folder, name, readDir) {
  let entries;
  try { entries = readDir(folder); } catch { return null; }
  const files = catalogEntryNames(entries);
  const modelFile = catalogModelFile(files);
  return modelFile ? { name, folder, files, modelFile, format: catalogModelFormat(modelFile) } : null;
}

function parseCatalogReference(reference) {
  if (typeof reference !== 'string') return null;
  const parts = reference.split('/');
  if (parts.length > 2 || !catalogEntryNames([parts[parts.length - 1]]).length) return null;
  if (parts.length === 1) return { bucket: '', name: reference };
  const bucket = parts[0].toLowerCase();
  return /^(obj|glb|gltf|gtlf|legacy)$/.test(bucket) ? { bucket, name: parts[1] } : null;
}

function resolveCatalogModel(base, reference, readDir) {
  const parsed = parseCatalogReference(reference);
  if (!parsed) return null;
  const roots = catalogModelRoots(base, readDir);
  if (parsed.bucket) {
    const root = parsed.bucket === 'legacy' ? base :
      roots.find(root => root !== base && root.slice(base.length + 1).toLowerCase() === parsed.bucket);
    return root ? catalogModelAt(root + '/' + parsed.name, parsed.name, readDir) : null;
  }
  // Old outfits used a bare name; retain their deterministic fallback.
  for (const root of roots) {
    const item = catalogModelAt(root + '/' + parsed.name, parsed.name, readDir);
    if (item) return item;
  }
  return null;
}

function scanCatalogModels(base, readDir) {
  const items = [];
  for (const root of catalogModelRoots(base, readDir)) {
    let entries;
    try { entries = readDir(root); } catch { continue; }
    for (const name of catalogEntryNames(entries, true)) {
      if (root === base && /^(obj|glb|gltf|gtlf)$/i.test(name)) continue;
      const item = catalogModelAt(root + '/' + name, name, readDir);
      const bucket = root === base ? 'legacy' : root.slice(base.length + 1).toLowerCase();
      if (item) items.push({ ...item, id: bucket + '/' + name });
    }
  }
  return items.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true }));
}

const CATEGORIES = [
  { id: 'hats', label: 'Hats', group: 'accessories', folder: 'Hats', type: 'mixed' },
  { id: 'tools', label: 'Tools', group: 'accessories', folder: 'Tools', type: 'folders' },
  { id: 'shirts', label: 'Shirts', group: 'clothing', folder: 'Shirts', type: 'folders' },
  { id: 't-shirts', label: 'T-Shirts', group: 'clothing', folder: 'TShirt', type: 'files' },
  { id: 'pants', label: 'Pants', group: 'clothing', folder: 'Pants', type: 'folders' },
  { id: 'heads', label: 'Heads', group: 'body', folder: 'Heads', type: 'folders' },
  { id: 'faces', label: 'Faces', group: 'body', folder: 'Faces', type: 'files' },
  { id: 'skin', label: 'Skin Color', group: 'body', type: 'skin' },
  { id: 'outfits', label: 'Outfits', group: 'outfits', type: 'outfits' }
];

const itemsGrid            = document.querySelector('.ItemsGrid');
const itemCount            = document.getElementById('avatarItemCount');
const primaryButtons       = document.querySelectorAll('.AvatarButtons .itemBtn');
const categoryButtons      = document.querySelectorAll('.SubCategoryButtons .itemBtn');
const primaryRow           = document.querySelector('.AvatarButtons');
const subcategoryRow       = document.querySelector('.SubCategoryButtons');
const searchInput          = document.querySelector('.searchLabel');
const searchField          = document.querySelector('.SearchInput.avatar');
const inventoryGradient    = document.querySelector('.AvatarGradient');
const skinEditor           = document.getElementById('skinEditor');
const skinColorButtonsCont = document.getElementById('skinColorButtons');
const avatarDiv            = document.getElementById('avatarPreviewDiv');

const PLACEHOLDER_IMG = 'img/avatar-page/HatPlaceholder.png';
const FS = window.CatalogFS;

function appRoot() {
  try { return window.CatalogFS.getRoot(); } catch { return ''; }
}
function join(...parts) { return (FS && FS.join) ? FS.join(...parts) : parts.join('/'); }
function fileUrl(path) {
  if (!path) return PLACEHOLDER_IMG;
  const p = String(path).replace(/\\/g, '/');
  const encoded = p.split('/').map((seg, i) => {
    if (seg === '' || (i === 0 && /^[A-Za-z]:$/.test(seg))) return seg;
    return encodeURIComponent(seg);
  }).join('/');
  if (encoded.startsWith('file:')) return encoded;
  return 'file:///' + encoded.replace(/^\/+/, '');
}

let playerData = null, currentCategory = 'hats', catalogCache = {}, selectedPart = 'head';
let catalogPreferences = { sortItems: 'glb-first', showItemFormat: 'all' };
const ALL_HAT_SLOTS = Array.from({ length: 10 }, (_, index) => 'hat' + (index + 1));
let hatLimit = 3;
function activeHatSlots() { return ALL_HAT_SLOTS.slice(0, hatLimit); }
const catalogMetadataLoads = new Map();

function formatBadgeVisible(format) {
  return !!format && (catalogPreferences.showItemFormat === 'all' || catalogPreferences.showItemFormat === format);
}

function sortCatalogItems(items) {
  const mode = catalogPreferences.sortItems;
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true });
  const worn = new Set();
  if (playerData?.Wearables) {
    for (const slot of CATEGORY_SLOTS[currentCategory] || []) {
      const reference = playerData.Wearables[slot];
      if (reference) worn.add(findCatalogItem(currentCategory, reference)?.id || reference);
    }
  }
  return [...items].sort((a, b) => {
    const equippedFirst = Number(worn.has(b.id || b.name)) - Number(worn.has(a.id || a.name));
    if (equippedFirst) return equippedFirst;
    if (mode === 'file-size') return (b.fileSize || 0) - (a.fileSize || 0) || byName(a, b);
    if (mode === 'recently-equipped') return (b.lastEquippedAt || 0) - (a.lastEquippedAt || 0) || byName(a, b);
    if (mode === 'glb-first' || mode === 'obj-first') {
      const format = mode === 'glb-first' ? 'glb' : 'obj';
      return Number(b.format === format) - Number(a.format === format) || byName(a, b);
    }
    return byName(a, b);
  });
}

function ensureCatalogMetadata(catId) {
  if (!window.launcherAPI?.getCatalogMetadata) return;
  if (catalogMetadataLoads.has(catId)) return catalogMetadataLoads.get(catId);
  const items = ensureCatalogCached(catId);
  const pending = window.launcherAPI.getCatalogMetadata(catId, items.map(item => item.id || item.name))
    .then(result => {
      if (!result?.success) throw new Error(result?.error || 'Catalog metadata unavailable.');
      for (const item of items) {
        const info = result.items?.[item.id || item.name];
        if (!info) continue;
        item.fileSize = info.fileSize;
        item.lastEquippedAt = Math.max(item.lastEquippedAt || 0, info.lastEquippedAt || 0);
      }
      if (currentCategory === catId && ['file-size', 'recently-equipped'].includes(catalogPreferences.sortItems))
        refreshEquippedStyles();
    }).catch(error => console.warn('[Catalog]', error.message));
  catalogMetadataLoads.set(catId, pending);
  return pending;
}

function recordCatalogEquip(item) {
  if (!item) return;
  item.lastEquippedAt = Date.now();
  const refreshRecent = () => {
    if (currentCategory === item.type && catalogPreferences.sortItems === 'recently-equipped')
      refreshEquippedStyles();
  };
  refreshRecent();
  if (window.launcherAPI?.recordCatalogEquip) {
    window.launcherAPI.recordCatalogEquip(item.type, item.id || item.name).then(result => {
      if (result?.success) {
        item.lastEquippedAt = Math.max(item.lastEquippedAt, result.equippedAt);
        refreshRecent();
      } else console.warn('[Catalog] Equip history was not saved:', result?.error);
    }).catch(error => console.warn('[Catalog] Equip history was not saved:', error.message));
  }
}

function trackAppearanceEquips(previous, current) {
  for (const [category, slots] of Object.entries(CATEGORY_SLOTS)) {
    for (const slot of slots) if (current[slot] && previous[slot] !== current[slot])
      recordCatalogEquip(findCatalogItem(category, current[slot]));
  }
}

function applyCatalogPreferences(settings = {}) {
  const next = {
    sortItems: ['name-asc', 'file-size', 'recently-equipped', 'glb-first', 'obj-first'].includes(settings.sortItems) ? settings.sortItems : 'glb-first',
    showItemFormat: ['all', 'obj', 'glb', 'none'].includes(settings.showItemFormat) ? settings.showItemFormat : 'all'
  };
  const sortChanged = next.sortItems !== catalogPreferences.sortItems;
  const nextHatLimit = settings.extendAccessoryLimit === true ? 10 : 3;
  const hatLimitChanged = nextHatLimit !== hatLimit;
  hatLimit = nextHatLimit;
  catalogPreferences = next;
  itemsGrid.querySelectorAll('.formatIcon').forEach(badge => {
    badge.hidden = !formatBadgeVisible(badge.dataset.format);
  });
  if (sortChanged && playerData && isInventory(categoryInfo())) populateInventory(searchInput.value);
  else if (hatLimitChanged && playerData) refreshEquippedStyles();
  if (hatLimitChanged && playerData) renderEquippedViewports();
}

if (window.launcherAPI?.onSettingsChange) window.launcherAPI.onSettingsChange(applyCatalogPreferences);
const catalogSettingsReady = window.launcherAPI?.getSettings
  ? window.launcherAPI.getSettings().then(applyCatalogPreferences).catch(error => console.warn('[Catalog] Settings unavailable:', error))
  : Promise.resolve();
const selectedByGroup = { accessories: 'hats', clothing: 'shirts', body: 'heads', outfits: 'outfits' };
function categoryInfo(id = currentCategory) { return CATEGORIES.find(category => category.id === id); }
function isInventory(category) { return !!category && !!category.folder; }

const outfitStatus = document.getElementById('outfitStatus');
let savedOutfits = [];
let outfitBusy = false;
let outfitViewVersion = 0;

function currentAppearance() {
  normalizeCatalogWearables();
  return JSON.parse(JSON.stringify({ BodyColors: playerData.BodyColors, Wearables: playerData.Wearables }));
}

function setOutfitStatus(message, error = false) {
  outfitStatus.textContent = error ? message : '';
  outfitStatus.hidden = currentCategory !== 'outfits' || !error || !message;
  outfitStatus.classList.toggle('error', error);
}

function setOutfitBusy(busy) {
  outfitBusy = busy;
  if (currentCategory === 'outfits') {
    itemsGrid.setAttribute('aria-busy', String(busy));
    itemsGrid.querySelectorAll('button').forEach(button => { button.disabled = busy; });
  }
}

function requireOutfitResult(result) {
  if (!result || !result.success) throw new Error(result && result.error || 'Outfit operation failed.');
  return result;
}

function renderOutfits() {
  if (currentCategory !== 'outfits') return;
  itemsGrid.classList.remove('EmptyInventory');
  itemsGrid.replaceChildren();
  const add = document.getElementById('outfitAddTemplate').content.firstElementChild.cloneNode(true);
  add.addEventListener('click', saveCurrentOutfit);
  itemsGrid.appendChild(add);

  for (const outfit of savedOutfits) {
    const card = document.getElementById('outfitTemplate').content.firstElementChild.cloneNode(true);
    card.dataset.outfitId = outfit.id;
    const image = card.querySelector('img');
    image.src = outfit.thumbnailUrl || 'content/img/Characters/Blocky.png';
    image.addEventListener('error', () => { image.src = 'content/img/Characters/Blocky.png'; }, { once: true });
    card.querySelector('.OutfitApply').addEventListener('click', () => wearOutfit(outfit.id));
    card.querySelector('[data-outfit-action="delete"]').addEventListener('click', event => {
      event.stopPropagation();
      deleteOutfit(outfit.id);
    });
    itemsGrid.appendChild(card);
  }
  setOutfitBusy(outfitBusy);
}

async function refreshOutfits(message = '') {
  const version = ++outfitViewVersion;
  renderOutfits();
  try {
    if (!window.launcherAPI || !window.launcherAPI.listOutfits) throw new Error('Restart the launcher to enable outfit saving.');
    const result = requireOutfitResult(await window.launcherAPI.listOutfits());
    if (version !== outfitViewVersion || currentCategory !== 'outfits') return;
    savedOutfits = result.outfits;
    renderOutfits();
    setOutfitStatus(message || (result.skipped ? 'Some damaged outfit files could not be loaded.' : ''));
  } catch (error) {
    if (version === outfitViewVersion && currentCategory === 'outfits') setOutfitStatus(error.message, true);
  }
}

async function saveCurrentOutfit() {
  if (outfitBusy) return;
  setOutfitBusy(true);
  setOutfitStatus('Rendering outfit…');
  try {
    const snapshot = currentAppearance();
    const renderer = window.avatarRenderer3D;
    if (!renderer || !renderer.captureOutfitPNG) throw new Error('Avatar preview is not ready yet.');
    const thumbnail = await renderer.captureOutfitPNG(512);
    if (JSON.stringify(snapshot) !== JSON.stringify(currentAppearance())) throw new Error('Your avatar changed while rendering. Please save again.');
    const result = requireOutfitResult(await window.launcherAPI.saveOutfit(snapshot, thumbnail));
    savedOutfits = [result.outfit, ...savedOutfits];
    await refreshOutfits('Outfit saved.');
  } catch (error) {
    setOutfitStatus(error.message, true);
  } finally {
    setOutfitBusy(false);
  }
}

async function wearOutfit(id) {
  if (outfitBusy) return;
  const previousWearables = { ...playerData.Wearables };
  setOutfitBusy(true);
  setOutfitStatus('Applying outfit…');
  try {
    const result = requireOutfitResult(await window.launcherAPI.applyOutfit(id));
    playerData = result.avatar;
    trackAppearanceEquips(previousWearables, playerData.Wearables);
    if (window.avatarRenderer3D) {
      window.avatarRenderer3D._focusSlot = null;
      window.avatarRenderer3D._holdFocus = false;
    }
    applyBodyColorsToPreview();
    renderEquippedViewports();
    refreshEquippedStyles();
    setOutfitStatus('Outfit applied.');
  } catch (error) {
    setOutfitStatus(error.message, true);
  } finally {
    setOutfitBusy(false);
  }
}

async function deleteOutfit(id) {
  if (outfitBusy) return;
  setOutfitBusy(true);
  try {
    const result = requireOutfitResult(await window.launcherAPI.deleteOutfit(id));
    if (result.canceled) { setOutfitStatus(''); return; }
    savedOutfits = savedOutfits.filter(outfit => outfit.id !== id);
    await refreshOutfits('Outfit deleted from your device.');
  } catch (error) {
    setOutfitStatus(error.message, true);
  } finally {
    setOutfitBusy(false);
  }
}

// ── Auto thumbnail generation (Shirts/Pants only) ─────────────────────────
// scanCategory() enqueues a job here whenever a shirt/pants item is missing
// Thumbnail.png. Jobs are drained one at a time by processThumbnailQueue(),
// with a cooldown between renders so we're not hammering the GPU rendering
// an entire catalog's worth of thumbnails back-to-back.
const pendingThumbnailQueue = [];
let thumbnailQueueRunning = false;
const THUMBNAIL_COOLDOWN_MS = 200;

async function processThumbnailQueue() {
  if (thumbnailQueueRunning) return;
  thumbnailQueueRunning = true;
  while (pendingThumbnailQueue.length) {
    const job = pendingThumbnailQueue.shift();
    try {
      if (!window.generateCatalogThumbnail || !window.launcherAPI || !window.launcherAPI.saveCatalogThumbnail) break;
      const dataUrl = await window.generateCatalogThumbnail(job.slotKey, job.itemName);
      if (dataUrl) {
        const result = await window.launcherAPI.saveCatalogThumbnail(job.folderPath, dataUrl);
        if (result && result.success) {
          const cached = catalogCache[job.catId];
          const entry = cached && cached.find(i => i.name === job.itemName);
          if (entry) entry.thumbnail = fileUrl(result.filePath) + '?t=' + Date.now();
          if (currentCategory === job.catId) populateInventory(searchInput.value);
        } else if (result) {
          console.warn('[Thumbnail] Save failed for', job.itemName, result.error);
        }
      }
    } catch (e) {
      console.warn('[Thumbnail] Generation failed for', job.itemName, e);
    }
    await new Promise(r => setTimeout(r, THUMBNAIL_COOLDOWN_MS));
  }
  thumbnailQueueRunning = false;
}

function loadPlayerData() {
  let saved = null;
  try { saved = window.launcherAPI.readAvatarSync(); }
  catch (e) { console.warn('[Avatar] Could not read avatar.json:', e); }
  if (saved) {
    playerData = saved;
    playerData.BodyColors = playerData.BodyColors || {};
    playerData.Wearables = playerData.Wearables || {};
  } else {
    playerData = {
      // Same defaults as DEFAULT_AVATAR_JSON in main.js.
      BodyColors: { head:'#FDEA8D', torso:'#4B974B', leftarm:'#FDEA8D', rightarm:'#FDEA8D', leftleg:'#6E99CA', rightleg:'#6E99CA' },
      Wearables:  { hat1:'', hat2:'', hat3:'', tool:'', head:'', face:'', shirt:'', pants:'', tshirt:'' }
    };
  }
}

// avatar.json is only written when the user has picked a storage folder
// (Settings > File Path) -- never into the install-folder fallback.
let writableDataRoot = null;
let warnedNoDataRoot = false;
function updateWritableDataRoot(settings) { writableDataRoot = settings?.filePathExplicit || null; }
window.launcherAPI?.onSettingsChange?.(updateWritableDataRoot);
window.launcherAPI?.getSettings?.().then(updateWritableDataRoot).catch(() => {});

function savePlayerData() {
  normalizeCatalogWearables();
  if (!writableDataRoot) {
    console.warn('[Avatar] Not saving avatar.json: no storage folder set in Settings > File Path.');
    if (!warnedNoDataRoot) {
      warnedNoDataRoot = true;
      alert('Your avatar changes will not be saved until you choose a storage folder in Settings > File Path.');
    }
  } else {
    // Main validates and writes atomically; saves are handled in order.
    window.launcherAPI.writeAvatar({ BodyColors: playerData.BodyColors, Wearables: playerData.Wearables })
      .then(result => {
        if (result && result.success === false) {
          console.error('[Avatar] Saving avatar.json failed:', result.error);
          alert('Could not save avatar.json:\n\n' + result.error);
        }
      })
      .catch(error => console.error('[Avatar] Saving avatar.json failed:', error));
  }
  if (window.avatarRenderer3D) window.avatarRenderer3D.applyPlayerData(playerData);
  renderEquippedViewports();
}

function catalogFormatAt(folder) {
  try {
    const entries = FS?.readDir ? FS.readDir(folder) : [];
    const names = (entries || []).filter(entry => typeof entry === 'string' || !entry.isDirectory || !entry.isDirectory())
      .map(entry => typeof entry === 'string' ? entry : entry.name);
    return catalogModelFormat(catalogModelFile(names));
  } catch { return ''; }
}

function scanCategory(cat) {
  if (!isInventory(cat)) return [];
  const basePath = join(appRoot(), 'PlayerData', 'catalog', cat.folder);
  if (!FS || !FS.exists || !FS.exists(basePath)) {
    console.warn('[Catalog] "' + cat.id + '" folder not found at: ' + basePath);
    return [];
  }
  if (['hats', 'tools', 'heads'].includes(cat.id)) {
    return scanCatalogModels(basePath, folder => FS.readDir ? FS.readDir(folder) : []).map(item => {
      const thumb = join(item.folder, 'Thumbnail.png');
      return {
        id: item.id, name: item.name, type: cat.id, sourcePath: item.folder,
        thumbnail: fileUrl(FS.exists(thumb) ? thumb : null), format: item.format
      };
    });
  }
  // FS.readDir (preload.js) swallows its own errors and returns null rather
  // than throwing, so this null-check matters -- without it, entries.forEach
  // below throws, and since ensureCatalogCached() used to call this with no
  // try/catch, that exception could abort init()'s CATEGORIES.forEach loop
  // partway through, silently skipping every category after the one that failed.
  const entries = FS.readDir ? FS.readDir(basePath) : [];
  if (!entries) {
    console.warn('[Catalog] Failed to read "' + cat.id + '" folder: ' + basePath);
    return [];
  }
  const items = [];
  entries.forEach(entry => {
    const name = typeof entry === 'string' ? entry : (entry.name || '');
    if (!name) return;
    const full = join(basePath, name);
    if (cat.type === 'mixed') {
      if (!name.toLowerCase().endsWith('.png')) {
        const thumb = join(full, 'Thumbnail.png');
        items.push({ id:name, name, type:'hats', thumbnail: fileUrl(FS.exists && FS.exists(thumb) ? thumb : null), sourcePath:full, format:catalogFormatAt(full) });
      }
      return;
    }
    if (cat.type === 'folders') {
      const thumb = join(full, 'Thumbnail.png');
      const hasThumb = FS.exists && FS.exists(thumb);
      items.push({ id:name, name, type:cat.id, thumbnail: fileUrl(hasThumb ? thumb : PLACEHOLDER_IMG), sourcePath:full,
        format:['tools','heads'].includes(cat.id) ? catalogFormatAt(full) : '' });
      // Only shirts/pants get auto-generated thumbnails -- hats keep the
      // placeholder-until-manually-added behavior it's always had.
      if (!hasThumb && (cat.id === 'shirts' || cat.id === 'pants')) {
        pendingThumbnailQueue.push({
          catId: cat.id,
          slotKey: cat.id === 'shirts' ? 'shirt' : 'pants',
          itemName: name,
          folderPath: full
        });
      }
    } else if (cat.type === 'files') {
      if (name.toLowerCase().endsWith('.png')) {
        const itemName = name.replace(/\.png$/i, '');
        items.push({ id:itemName, name:itemName, type:cat.id, thumbnail:fileUrl(full), sourcePath:full });
      } else if (cat.id === 't-shirts') {
        // Artwork only: no mannequin thumbnail or auto-render queue.
        const files = (FS.readDir ? FS.readDir(full) : []) || [];
        const names = files.map(file => typeof file === 'string' ? file : file.name);
        const image = names.find(file => file && file.toLowerCase() === 'image.png') ||
          names.find(file => file && file.toLowerCase() === (name + '.png').toLowerCase());
        if (!image) return;
        const sourcePath = join(full, image);
        items.push({ id:name, name, type:cat.id, thumbnail:fileUrl(sourcePath), sourcePath });
      }
    }
  });
  return items;
}

function ensureCatalogCached(catId) {
  if (catalogCache[catId]) return catalogCache[catId];
  const cat = CATEGORIES.find(c => c.id === catId);
  try {
    catalogCache[catId] = cat ? scanCategory(cat) : [];
  } catch (e) {
    console.error('[Catalog] Failed to scan category "' + catId + '":', e);
    catalogCache[catId] = [];
  }
  return catalogCache[catId];
}

const equippedItemsPanel = document.getElementById('equippedItemsPanel');
// Maps a catalog category id to the Wearables slot(s) it covers.
const CATEGORY_SLOTS = {
  tools:  ['tool'],
  heads:  ['head'],
  get hats() { return activeHatSlots(); },
  faces:  ['face'],
  shirts: ['shirt'],
  't-shirts': ['tshirt'],
  pants:  ['pants']
};

function findCatalogItem(catId, itemName) {
  if (!itemName) return null;
  const items = ensureCatalogCached(catId);
  if (!['hats', 'tools', 'heads'].includes(catId)) return items.find(i => i.name === itemName) || null;
  const parsed = parseCatalogReference(itemName);
  if (!parsed) return null;
  return parsed.bucket
    ? items.find(i => i.id === parsed.bucket + '/' + parsed.name) || null
    : items.find(i => i.name === parsed.name) || null;
}

function normalizeCatalogWearables() {
  const w = playerData?.Wearables;
  if (!w) return;
  for (const [cat, slots] of [['hats', ALL_HAT_SLOTS], ['tools', ['tool']], ['heads', ['head']]]) {
    for (const slot of slots) {
      if (!w[slot] || parseCatalogReference(w[slot])?.bucket) continue;
      const item = findCatalogItem(cat, w[slot]);
      if (item) w[slot] = item.id;
    }
  }
}

function unequipSlot(catId, slot) {
  if (outfitBusy) return;
  playerData.Wearables[slot] = '';
  savePlayerData();
  if (currentCategory === catId) refreshEquippedStyles();
}

function makeEquippedViewport(catId, slot, itemName) {
  const item = findCatalogItem(catId, itemName);
  const box = document.getElementById('avatarEquippedItemTemplate').content.firstElementChild.cloneNode(true);
  box.dataset.slot = slot;
  const img = box.querySelector('img');
  img.src = (item && item.thumbnail) || PLACEHOLDER_IMG;
  img.onerror = () => { img.src = PLACEHOLDER_IMG; };
  img.alt = item?.name || parseCatalogReference(itemName)?.name || itemName;
  box.addEventListener('click', () => unequipSlot(catId, slot));
  return box;
}

// Shows only the equipped item(s) for whichever category tab is currently
// open — e.g. Hats tab open + 2 hats equipped shows 2 boxes; switch to the
// Faces tab and it shows just the equipped face. Click a box to unequip.
// Call whenever the tab changes (showCategory) or Wearables changes
// (savePlayerData).
function renderEquippedViewports() {
  if (!equippedItemsPanel || !playerData) return;
  equippedItemsPanel.innerHTML = '';
  const slots = CATEGORY_SLOTS[currentCategory];
  if (!slots) return; // e.g. the Skin tab has nothing to show here
  const w = playerData.Wearables || {};
  slots.filter(slot => w[slot]).forEach(slot => {
    equippedItemsPanel.appendChild(makeEquippedViewport(currentCategory, slot, w[slot]));
  });
}

function isEquipped(itemName, catId) {
  const w = playerData.Wearables;
  if (['hats', 'tools', 'heads'].includes(catId)) {
    const canonical = reference => findCatalogItem(catId, reference)?.id || reference;
    return CATEGORY_SLOTS[catId].some(slot => w[slot] && canonical(w[slot]) === canonical(itemName));
  }
  if (catId === 'faces')  return w.face===itemName;
  if (catId === 'shirts') return w.shirt===itemName;
  if (catId === 't-shirts') return w.tshirt===itemName;
  if (catId === 'pants')  return w.pants===itemName;
  return false;
}

function createItemElement(item) {
  const templateId = currentCategory === 'faces' ? 'avatarFaceItemTemplate' : 'avatarItemTemplate';
  const el = document.getElementById(templateId).content.firstElementChild.cloneNode(true);
  el.dataset.itemName = item.id || item.name;
  const badge = el.querySelector('.formatIcon');
  if (badge) {
    badge.hidden = !formatBadgeVisible(item.format);
    badge.textContent = item.format ? '.' + item.format : '';
    badge.dataset.format = item.format || '';
  }
  el.setAttribute('aria-label', item.name);
  el.setAttribute('aria-pressed', String(isEquipped(item.id || item.name, currentCategory)));
  if (isEquipped(item.id || item.name, currentCategory)) { el.classList.add('equipped'); el.style.outline = '1px solid #03D45D'; }
  const img = el.querySelector(currentCategory === 'faces' ? '.face-overlay' : '.ItemCardImg img');
  img.src = item.thumbnail || PLACEHOLDER_IMG;
  img.onerror = () => { img.src = PLACEHOLDER_IMG; };
  if (currentCategory !== 'faces') img.alt = item.name;
  el.querySelector('p').textContent = item.name;
  el.addEventListener('click', () => handleItemClick(item));
  el.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); el.click(); }
  });
  return el;
}

// ── Windowed rendering ─────────────────────────────────────────────────
// With hundreds of items, building every <div>+<img> at once (and re-doing
// it on every keystroke in search) is what causes the lag. Instead we keep
// the full filtered list around and only materialize DOM nodes in batches,
// pulling in the next batch via IntersectionObserver as the user scrolls
// near the bottom of the grid (infinite-scroll style). This keeps the live
// DOM node count roughly constant regardless of catalog size.
const RENDER_BATCH_SIZE = 60;
let currentItemsList = [];
let renderedCount = 0;
let gridObserver = null;
let gridSentinel = null;

function ensureGridObserver() {
  if (gridObserver) return gridObserver;
  gridObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => { if (entry.isIntersecting) renderNextBatch(); });
  }, { root: itemsGrid, rootMargin: '240px' }); // follow the existing inventory scroll area
  return gridObserver;
}

function renderNextBatch() {
  if (renderedCount >= currentItemsList.length) return;
  const slice = currentItemsList.slice(renderedCount, renderedCount + RENDER_BATCH_SIZE);
  // Build off-DOM, then attach once -- avoids a reflow per item.
  const frag = document.createDocumentFragment();
  slice.forEach(item => frag.appendChild(createItemElement(item)));
  itemsGrid.insertBefore(frag, gridSentinel);
  renderedCount += slice.length;
  if (renderedCount >= currentItemsList.length && gridSentinel) {
    ensureGridObserver().unobserve(gridSentinel);
  }
}

function populateInventory(filterText = '') {
  const category = categoryInfo();
  if (!isInventory(category)) return;
  itemsGrid.classList.remove('EmptyInventory');
  if (gridObserver) gridObserver.disconnect();
  gridSentinel = null;
  itemsGrid.innerHTML = '';
  itemsGrid.scrollTop = 0;
  let items = ensureCatalogCached(currentCategory);
  const total = items.length;
  const label = total === 1 ? 'item' : 'items';

  itemCount.textContent = `${total} ${label}`;
  if (filterText) items = items.filter(i => i.name.toLowerCase().includes(filterText.toLowerCase()));
  currentItemsList = sortCatalogItems(items);
  if (['file-size', 'recently-equipped'].includes(catalogPreferences.sortItems)) ensureCatalogMetadata(currentCategory);
  renderedCount = 0;
  if (!currentItemsList.length) {
    showCategoryNotice('Nothing found!', 'Are you sure that exists?');
    return;
  }

  gridSentinel = document.getElementById('avatarGridSentinelTemplate').content.firstElementChild.cloneNode(true);
  itemsGrid.appendChild(gridSentinel);

  renderNextBatch(); // fill the first screenful immediately
  ensureGridObserver().observe(gridSentinel);
}

// Reuse rendered cards while moving current wearables first. Keep the search,
// virtualized batch size and scroll offset instead of rebuilding the inventory.
function refreshEquippedStyles() {
  if (isInventory(categoryInfo()) && gridSentinel && currentItemsList.length) {
    const sorted = sortCatalogItems(currentItemsList);
    const changed = sorted.some((item, index) =>
      (item.id || item.name) !== (currentItemsList[index].id || currentItemsList[index].name));
    currentItemsList = sorted;
    if (changed) {
      const scrollTop = itemsGrid.scrollTop;
      const focused = itemsGrid.contains(document.activeElement) ? document.activeElement : null;
      const cards = new Map(Array.from(itemsGrid.querySelectorAll('.ItemCard'))
        .map(card => [card.dataset.itemName, card]));
      const visible = new Set();
      currentItemsList.slice(0, renderedCount).forEach(item => {
        const id = item.id || item.name;
        visible.add(id);
        itemsGrid.insertBefore(cards.get(id) || createItemElement(item), gridSentinel);
      });
      cards.forEach((card, id) => { if (!visible.has(id)) card.remove(); });
      if (focused?.isConnected) focused.focus({ preventScroll: true });
      itemsGrid.scrollTop = scrollTop;
    }
  }
  itemsGrid.querySelectorAll('.ItemCard').forEach(el => {
    const equipped = isEquipped(el.dataset.itemName, currentCategory);
    el.classList.toggle('equipped', equipped);
    el.setAttribute('aria-pressed', String(equipped));
    el.style.outline = equipped ? '1px solid #03D45D' : '';
  });
}

function handleItemClick(item) {
  if (outfitBusy) return;
  normalizeCatalogWearables();
  const itemId = item.id || item.name;
  const w = playerData.Wearables;
  // Which slot the 3D camera should focus on after this click -- stays
  // null (whole-avatar framing) for an unequip, gets set to the specific
  // slot for an equip. Read by _computeFraming() via _focusSlot.
  let focusSlot = null;
  if (item.type === 'hats') {
    const slots = activeHatSlots();
    const worn = slots.find(slot => w[slot] === itemId);
    const free = slots.find(slot => !w[slot]);
    if (worn) w[worn] = '';
    else if (free) {
      for (const slot of ALL_HAT_SLOTS.slice(hatLimit)) if (w[slot] === itemId) w[slot] = '';
      w[free] = itemId;
      focusSlot = free;
    }
  } else if (item.type==='tools') {
    const equipping = w.tool !== itemId;
    w.tool = equipping ? itemId : '';
    if (equipping) focusSlot = 'tool';
  } else if (item.type==='heads') {
    const equipping = w.head !== itemId;
    w.head = equipping ? itemId : '';
    if (equipping) focusSlot = 'head';
  } else if (item.type==='faces')  {
    const equipping = w.face !== item.name;
    w.face = equipping ? item.name : '';
    if (equipping) focusSlot = 'face';
  } else if (item.type==='shirts') {
    const equipping = w.shirt !== item.name;
    w.shirt = equipping ? item.name : '';
    if (equipping) focusSlot = 'shirt';
  } else if (item.type==='t-shirts') {
    const equipping = w.tshirt !== item.name;
    w.tshirt = equipping ? item.name : '';
    if (equipping) focusSlot = 'tshirt';
  } else if (item.type==='pants')  {
    const equipping = w.pants !== item.name;
    w.pants = equipping ? item.name : '';
    if (equipping) focusSlot = 'pants';
  }
  // Focus-on-equip only applies while actually in 3D. In 2D we leave it null so
  // switching to 3D later keeps the original orbit point instead of jumping.
  const r3d = window.avatarRenderer3D;
  if (r3d) {
    if (!r3d._is3D) {
      r3d._focusSlot = null;
      r3d._holdFocus = false;
    } else if (focusSlot) {          // equipped in 3D -> focus that slot
      r3d._focusSlot = focusSlot;
      r3d._holdFocus = false;
    } else {                         // unequipped in 3D -> keep camera where it is
      r3d._holdFocus = true;
    }
  }
  savePlayerData();
  if (isEquipped(itemId, item.type)) recordCatalogEquip(item);
  refreshEquippedStyles();
}

function hexColor(color) {
  if (!color) return color;
  if (color.startsWith('#')) return color.toUpperCase();
  const m = color.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
  if (!m) return color;
  return '#' + [m[1],m[2],m[3]].map(n => parseInt(n).toString(16).padStart(2,'0')).join('').toUpperCase();
}

function applyBodyColorsToPreview() {
  if (!playerData || !playerData.BodyColors) return;
  const bc = playerData.BodyColors;
  avatarDiv.querySelector('.head').style.backgroundColor     = bc.head     || '#FDEA8D';
  avatarDiv.querySelector('.torso').style.backgroundColor    = bc.torso    || '#A3A2A4';
  avatarDiv.querySelector('.leftArm').style.backgroundColor  = bc.leftarm  || '#FDEA8D';
  avatarDiv.querySelector('.rightArm').style.backgroundColor = bc.rightarm || '#FDEA8D';
  avatarDiv.querySelector('.leftLeg').style.backgroundColor  = bc.leftleg  || '#80BBDB';
  avatarDiv.querySelector('.rightLeg').style.backgroundColor = bc.rightleg || '#80BBDB';
  if (window.avatarRenderer3D) window.avatarRenderer3D.applyPlayerData(playerData);
  else window._avatarPlayerData = playerData;
}

function initSkinButtons() {
  const btns = skinColorButtonsCont ? Array.from(skinColorButtonsCont.querySelectorAll('.skinColorBtn')) : [];
  btns.forEach(btn => {
    btn.addEventListener('click', () => {
      if (outfitBusy) return;
      const color = hexColor(btn.style.backgroundColor || btn.dataset.color);
      if (!color) return;
      playerData.BodyColors = playerData.BodyColors || {};
      if (selectedPart) playerData.BodyColors[selectedPart] = color;
      else Object.keys(playerData.BodyColors).forEach(k => { playerData.BodyColors[k] = color; });
      savePlayerData(); applyBodyColorsToPreview();
    });
  });
}

function initBodyPartSelection() {
  avatarDiv.querySelectorAll('.part').forEach(p => {
    p.addEventListener('click', () => {
      avatarDiv.querySelectorAll('.part').forEach(x => x.classList.remove('selected'));
      p.classList.add('selected'); selectedPart = p.dataset.part;
    });
  });
}

document.querySelector(".windowbtn.settings").addEventListener("click", () => {
  window.location.href = "settings.html";
});

function showCategoryNotice(title, description) {
  itemsGrid.classList.add('EmptyInventory');
  const notice = document.getElementById('avatarCategoryNoticeTemplate').content.firstElementChild.cloneNode(true);
  notice.querySelector('h3').textContent = title;
  notice.querySelector('p').textContent = description;
  itemsGrid.replaceChildren(notice);
}

function updateTab(button, active) {
  button.classList.toggle('active', active);
  button.setAttribute('aria-selected', String(active));
  button.tabIndex = active ? 0 : -1;
}

function showCategory(catId) {
  const category = categoryInfo(catId);
  if (!category) return;
  itemsGrid.classList.remove('EmptyInventory');
  ++outfitViewVersion;
  itemsGrid.classList.toggle('OutfitsGrid', catId === 'outfits');
  itemsGrid.removeAttribute('aria-busy');
  outfitStatus.hidden = true;
  clearTimeout(searchDebounceTimer);
  if (gridObserver) gridObserver.disconnect();
  gridSentinel = null;
  currentItemsList = [];
  renderedCount = 0;
  currentCategory = catId;
  selectedByGroup[category.group] = catId;
  primaryButtons.forEach(button => updateTab(button, button.dataset.group === category.group));
  categoryButtons.forEach(button => {
    button.hidden = button.dataset.parent !== category.group;
    updateTab(button, button.dataset.target === catId);
  });
  subcategoryRow.hidden = category.group === 'outfits';
  subcategoryRow.setAttribute('aria-label', category.group + ' subcategories');
  const inventory = isInventory(category);
  itemCount.hidden = !inventory;
  searchField.style.display = inventory ? '' : 'none';
  if (inventoryGradient) inventoryGradient.style.display = inventory ? '' : 'none';
  searchInput.placeholder = 'Search...';
  searchInput.setAttribute('aria-label', 'Search items');
  itemsGrid.setAttribute('aria-label', category.label);
  skinEditor.style.display = category.type === 'skin' ? 'flex' : 'none';
  itemsGrid.style.display = category.type === 'skin' ? 'none' : 'grid';
  renderEquippedViewports();
  if (category.type === 'skin') applyBodyColorsToPreview();
  else if (inventory) populateInventory(searchInput.value);
  else if (catId === 'outfits') {
    refreshOutfits();
  }
  else showCategoryNotice(category.label, category.description);
}

primaryRow.setAttribute('role', 'tablist');
primaryRow.setAttribute('aria-label', 'Avatar categories');
subcategoryRow.setAttribute('role', 'tablist');
itemsGrid.id = 'avatarInventoryItems';
skinEditor.id = 'skinEditor';
primaryButtons.forEach(button => {
  button.setAttribute('role', 'tab');
  button.addEventListener('click', () => showCategory(selectedByGroup[button.dataset.group]));
});
categoryButtons.forEach(button => {
  button.setAttribute('role', 'tab');
  button.setAttribute('aria-controls', button.dataset.target === 'skin' ? 'skinEditor' : 'avatarInventoryItems');
  button.addEventListener('click', () => showCategory(button.dataset.target));
});
function enableTabKeys(buttons) {
  buttons.forEach(button => button.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const visible = Array.from(buttons).filter(tab => !tab.hidden);
    const index = visible.indexOf(button);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 :
      (index + (event.key === 'ArrowRight' ? 1 : -1) + visible.length) % visible.length;
    event.preventDefault(); visible[next].click(); visible[next].focus();
  }));
}
enableTabKeys(primaryButtons);
enableTabKeys(categoryButtons);

let searchDebounceTimer = null;
if (searchInput) searchInput.addEventListener('input', () => {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => populateInventory(searchInput.value), 150);
});

async function init() {
  await catalogSettingsReady;
  loadPlayerData(); initSkinButtons(); initBodyPartSelection(); applyBodyColorsToPreview();
  CATEGORIES.forEach(c => {
    try { ensureCatalogCached(c.id); }
    catch (e) { console.error('[Catalog] init() failed for category "' + c.id + '":', e); }
  });
  try { showCategory('hats'); }
  catch (e) { console.error('[Avatar] showCategory("hats") failed:', e); }
  processThumbnailQueue();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
})();
