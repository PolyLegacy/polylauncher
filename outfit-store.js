const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const OUTFIT_ID = /^Outfit-[A-Z0-9]{6}$/;
const BODY_PARTS = ['head', 'torso', 'leftarm', 'rightarm', 'leftleg', 'rightleg'];
const HAT_SLOTS = Array.from({ length: 10 }, (_, index) => 'hat' + (index + 1));
const WEARABLE_SLOTS = [...HAT_SLOTS, 'tool', 'face', 'shirt', 'pants', 'head', 'tshirt'];
const MAX_JSON_BYTES = 8192;
const MAX_PNG_BYTES = 2 * 1024 * 1024;

function appearanceFrom(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid outfit data.');
  const BodyColors = {};
  const Wearables = {};
  for (const part of BODY_PARTS) {
    const color = data.BodyColors && data.BodyColors[part];
    if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('Invalid body color: ' + part);
    BodyColors[part] = color.toUpperCase();
  }
  for (const slot of WEARABLE_SLOTS) {
    const name = data.Wearables && data.Wearables[slot] != null ? data.Wearables[slot] : '';
    if (typeof name !== 'string' || name.length > 256 || /[\x00-\x1f]/.test(name)) throw new Error('Invalid wearable: ' + slot);
    Wearables[slot] = name;
  }
  return { BodyColors, Wearables };
}

function decodeThumbnail(dataUrl) {
  const prefix = 'data:image/png;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix) || dataUrl.length > MAX_PNG_BYTES * 1.4) throw new Error('Invalid outfit thumbnail.');
  const encoded = dataUrl.slice(prefix.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4) throw new Error('Invalid PNG encoding.');
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length < 33 || buffer.length > MAX_PNG_BYTES || buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || buffer.toString('ascii', 12, 16) !== 'IHDR') throw new Error('Invalid PNG image.');
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
  if (!width || !height || width > 1024 || height > 1024) throw new Error('Thumbnail dimensions are too large.');
  return buffer;
}

// Paths are derived from the configured root, never from renderer-supplied paths.
function createOutfitStore(configuredRoot) {
  function root() {
    if (typeof configuredRoot !== 'string' || !path.isAbsolute(configuredRoot) || !fs.existsSync(configuredRoot)) throw new Error('Choose an existing storage folder in Settings > File Path first.');
    const real = fs.realpathSync(configuredRoot);
    if (!fs.statSync(real).isDirectory()) throw new Error('Storage path is not a folder.');
    return real;
  }

  function childDirectory(parent, name, create = false) {
    const target = path.resolve(parent, name);
    if (path.dirname(target) !== parent) throw new Error('Invalid outfit directory.');
    if (!fs.existsSync(target)) {
      // Also reject dangling links, which existsSync reports as missing.
      try { fs.lstatSync(target); throw new Error('Unsafe outfit directory.'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!create) return null;
      fs.mkdirSync(target);
    }
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Outfit storage cannot use linked folders.');
    return target;
  }

  function outfitsDirectory(create = false) {
    const playerData = childDirectory(root(), 'PlayerData', create);
    return playerData ? childDirectory(playerData, 'Outfits', create) : null;
  }

  function outfitDirectory(id) {
    if (typeof id !== 'string' || !OUTFIT_ID.test(id)) throw new Error('Invalid outfit ID.');
    const parent = outfitsDirectory();
    const folder = parent && childDirectory(parent, id);
    if (!folder) throw new Error('This outfit no longer exists.');
    return folder;
  }

  function regularFile(folder, name, maxBytes) {
    const file = path.join(folder, name);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) throw new Error('Invalid outfit file: ' + name);
    return file;
  }

  function read(id) {
    const folder = outfitDirectory(id);
    const stored = JSON.parse(fs.readFileSync(regularFile(folder, 'outfit.json', MAX_JSON_BYTES), 'utf8'));
    if (stored.version !== 1) throw new Error('Unsupported outfit version.');
    return { ...appearanceFrom(stored), createdAt: typeof stored.createdAt === 'string' ? stored.createdAt : '' };
  }

  function list() {
    const parent = outfitsDirectory();
    if (!parent) return { outfits: [], skipped: 0 };
    const outfits = [];
    let skipped = 0;
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!OUTFIT_ID.test(entry.name)) continue;
      try {
        const data = read(entry.name);
        const folder = outfitDirectory(entry.name);
        let thumbnailUrl = null;
        try { thumbnailUrl = pathToFileURL(regularFile(folder, 'Thumbnail.png', MAX_PNG_BYTES)).href; }
        catch { /* A missing preview does not hide a usable outfit. */ }
        outfits.push({ id: entry.name, createdAt: data.createdAt, thumbnailUrl });
      } catch { skipped++; }
    }
    outfits.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    return { outfits, skipped };
  }

  function save(appearance, dataUrl) {
    const stored = { version: 1, createdAt: new Date().toISOString(), ...appearanceFrom(appearance) };
    const json = JSON.stringify(stored, null, 2);
    if (Buffer.byteLength(json, 'utf8') > MAX_JSON_BYTES) throw new Error('Outfit JSON exceeds 8 KB.');
    const png = decodeThumbnail(dataUrl);
    const parent = outfitsDirectory(true);
    let id, folder;
    for (let attempt = 0; attempt < 20; attempt++) {
      id = 'Outfit-' + Array.from({ length: 6 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[crypto.randomInt(36)]).join('');
      folder = path.join(parent, id);
      try { fs.mkdirSync(folder); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; folder = null; }
    }
    if (!folder) throw new Error('Could not allocate a unique outfit ID.');
    const written = [];
    try {
      for (const [name, contents] of [['Thumbnail.png', png], ['outfit.json', json]]) {
        const file = path.join(folder, name);
        const descriptor = fs.openSync(file, 'wx');
        written.push(file);
        try { fs.writeFileSync(descriptor, contents); }
        finally { fs.closeSync(descriptor); }
      }
    } catch (error) {
      for (const file of written) { try { fs.unlinkSync(file); } catch {} }
      try { fs.rmdirSync(folder); } catch {}
      throw error;
    }
    return { id, createdAt: stored.createdAt, thumbnailUrl: pathToFileURL(path.join(folder, 'Thumbnail.png')).href };
  }

  function apply(id) {
    const appearance = appearanceFrom(read(id));
    const playerData = childDirectory(root(), 'PlayerData', true);
    const avatarPath = path.join(playerData, 'avatar.json');
    // No avatar.json yet (fresh folder, or deleted by hand): the outfit simply
    // becomes the new avatar instead of failing with a raw ENOENT.
    let current = {};
    try {
      current = JSON.parse(fs.readFileSync(regularFile(playerData, 'avatar.json', 1024 * 1024), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(error instanceof SyntaxError ? 'avatar.json is not valid JSON.' : error.message);
      }
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error('Invalid avatar.json.');
    const avatar = { ...current, BodyColors: { ...current.BodyColors, ...appearance.BodyColors }, Wearables: { ...current.Wearables, ...appearance.Wearables } };
    const temporary = path.join(playerData, '.avatar-outfit-' + crypto.randomUUID() + '.tmp');
    let temporaryCreated = false;
    try {
      const descriptor = fs.openSync(temporary, 'wx');
      temporaryCreated = true;
      try { fs.writeFileSync(descriptor, JSON.stringify(avatar, null, 2)); }
      finally { fs.closeSync(descriptor); }
      fs.renameSync(temporary, avatarPath);
    } finally {
      if (temporaryCreated) {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    return avatar;
  }

  function remove(id) {
    const folder = outfitDirectory(id);
    const names = fs.readdirSync(folder);
    if (names.some(name => !['outfit.json', 'Thumbnail.png'].includes(name))) throw new Error('This outfit folder contains extra files. Move them out before deleting the outfit.');
    const files = names.map(name => regularFile(folder, name, Infinity));
    // Never recursively delete: remove only the known files, then their empty folder.
    for (const file of files) fs.unlinkSync(file);
    fs.rmdirSync(folder);
  }

  return { list, read, save, apply, remove };
}

module.exports = { createOutfitStore, appearanceFrom, decodeThumbnail };
