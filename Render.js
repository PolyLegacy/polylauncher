// render.js -- headshot renderer for the Home screen (index.html).
//
// Exposes window.renderHeadshot(): loads the selected character model, applies
// PlayerData/avatar.json (body colors, face, shirt, pants, hats), frames the
// head, renders a 300x300 transparent PNG offscreen and saves it as
// PlayerData/Headshot.png through launcherAPI.saveHeadshot().
//
// Never throws -- always resolves to { success, ... } so a failed render can't
// block the Play button.
//
// Needs in index.html (before this script):
//   <script type="importmap"> ...three + three/addons/... </script>
//   <script type="module" src="render.js"></script>

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { TGALoader } from 'three/addons/loaders/TGALoader.js';

// Keep head/tool support inline, like avatar.html: no separate helper files required.
// ── Inlined from head-replacement.js ──
// Replace only the visual geometry. Keeping the GLB's head node preserves its
// transform, bone/hat attachments and the exact original geometry for unequip.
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

async function loadCatalogGltf(folder, file, toUrl) {
  if (!file || catalogModelFormat(file) === 'obj') throw new Error('No GLB/glTF model selected.');
  const base = toUrl(folder).replace(/\/?$/, '/');
  const manager = new THREE.LoadingManager();
  const failures = [];
  manager.onError = url => failures.push(url);
  manager.setURLModifier(url => {
    if (/^(blob:|data:)/i.test(url)) return url; // GLB embedded buffers/images.
    try {
      const resolved = new URL(url, base);
      const decoded = decodeURIComponent(resolved.pathname).replace(/\\/g, '/');
      if (!resolved.href.startsWith(base) || decoded.split('/').some(part => part === '..')) {
        throw new Error('GLB/glTF resource is outside its catalog folder.');
      }
      return resolved.href;
    } catch (error) { failures.push(url); throw error; }
  });
  const gltf = await new GLTFLoader(manager).loadAsync(base + encodeURIComponent(file));
  const object = gltf.scene;
  try {
    if (failures.length) throw new Error('A GLB/glTF resource could not be loaded: ' + failures[0]);
    let meshes = 0;
    object.traverse(node => {
      if (!node.isMesh) return;
      const position = node.geometry?.attributes.position;
      if (!position || !position.count) throw new Error('GLB/glTF contains an empty mesh.');
      for (let i = 0; i < position.count; i++) {
        if (![position.getX(i), position.getY(i), position.getZ(i)].every(Number.isFinite)) throw new Error('Invalid GLB/glTF geometry.');
      }
      // Keep GLTFLoader's maps, UV channels, color spaces and physical settings.
      // In particular, never apply the character's roughness/metalness defaults.
      node.userData.catalogPbr = true;
      node.userData.catalogFormat = catalogModelFormat(file);
      meshes++;
    });
    if (!meshes) throw new Error('GLB/glTF contains no mesh.');
    return object;
  } catch (error) {
    disposeObject(object);
    throw error;
  }
}

function flattenCatalogHead(object) {
  const parts = [], materials = [];
  object.updateMatrixWorld(true);
  try {
    object.traverse(node => {
      if (!node.isMesh) return;
      if (node.isSkinnedMesh || node.isInstancedMesh || Object.keys(node.geometry.morphAttributes).length) {
        throw new Error('Export catalog heads as static meshes.');
      }
      const source = node.geometry.index ? node.geometry.toNonIndexed() : node.geometry.clone();
      try {
        if (!source.attributes.normal) source.computeVertexNormals();
        if (!source.attributes.uv) source.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(source.attributes.position.count * 2), 2));
        source.applyMatrix4(node.matrixWorld);
        const sourceMaterials = Array.isArray(node.material) ? node.material : [node.material];
        const groups = Array.isArray(node.material) && source.groups.length ? source.groups :
          [{ start: 0, count: source.attributes.position.count, materialIndex: 0 }];
        for (const group of groups) {
          const end = Math.min(source.attributes.position.count, group.start + group.count);
          if (end <= group.start || (end - group.start) % 3) throw new Error('Invalid catalog head primitive.');
          const part = new THREE.BufferGeometry();
          for (const [name, attribute] of Object.entries(source.attributes)) {
            if (!/^(position|normal|uv\d*|tangent|color)$/.test(name)) continue;
            const values = new Float32Array((end - group.start) * attribute.itemSize);
            for (let i = group.start; i < end; i++) for (let c = 0; c < attribute.itemSize; c++) {
              values[(i - group.start) * attribute.itemSize + c] = attribute[['getX','getY','getZ','getW'][c]](i);
            }
            part.setAttribute(name, new THREE.BufferAttribute(values, attribute.itemSize));
          }
          if (node.matrixWorld.determinant() < 0) {
            for (const attribute of Object.values(part.attributes)) {
              const a = attribute.array, size = attribute.itemSize;
              for (let i = 0; i < attribute.count; i += 3) for (let c = 0; c < size; c++) {
                const first = (i + 1) * size + c, second = (i + 2) * size + c;
                [a[first], a[second]] = [a[second], a[first]];
              }
            }
            const tangent = part.attributes.tangent;
            if (tangent) for (let i = 0; i < tangent.count; i++) tangent.setW(i, -tangent.getW(i));
          }
          parts.push(part);
          const material = sourceMaterials[group.materialIndex || 0];
          if (!material) throw new Error('Catalog head primitive has no material.');
          materials.push(material);
        }
      } finally { source.dispose(); }
    });
    if (!parts.length) throw new Error('Head GLB/glTF contains no geometry.');
    // Some primitives may omit UV sets or vertex colors. Preserve the union;
    // use derivative tangents if any primitive does not provide tangents.
    const schema = new Map();
    for (const part of parts) for (const [name, attribute] of Object.entries(part.attributes)) {
      const size = name === 'color' ? 4 : attribute.itemSize;
      if (schema.has(name) && schema.get(name) !== size) throw new Error('Incompatible head vertex attributes.');
      schema.set(name, size);
    }
    if (!parts.every(part => part.hasAttribute('tangent'))) {
      schema.delete('tangent');
      parts.forEach(part => part.deleteAttribute('tangent'));
    }
    for (const part of parts) for (const [name, size] of schema) {
      const old = part.getAttribute(name);
      if (old && old.itemSize === size) continue;
      const values = new Float32Array(part.attributes.position.count * size);
      for (let i = 0; i < part.attributes.position.count; i++) for (let c = 0; c < size; c++) {
        const source = old || (/^uv\d+$/.test(name) ? part.attributes.uv : null);
        values[i * size + c] = source && c < source.itemSize ? source[['getX','getY','getZ','getW'][c]](i) : name === 'color' ? 1 : 0;
      }
      part.setAttribute(name, new THREE.BufferAttribute(values, size));
    }
    const geometry = mergeGeometries(parts, true);
    if (!geometry) throw new Error('Could not combine head GLB/glTF primitives.');
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return { geometry, materials };
  } finally { parts.forEach(part => part.dispose()); }
}

class HeadReplacement {
  constructor({ meshes, getRoot, readDir, toFileUrl }) {
    this.originals = (meshes || []).map(mesh => ({ mesh, geometry: mesh.geometry, visible: mesh.visible }));
    this.getRoot = getRoot;
    this.readDir = readDir;
    this.toFileUrl = toFileUrl;
    this.cache = new Map();
    this.activeName = '';
    this.requestedName = '';
    this.version = 0;
    this.activeGeometry = null;
    this.gltfAssets = new Map();
    this.originalMaterial = null;
    this.activeMaterials = [];
    this.disposed = false;
    this.pending = null;
  }

  loadGeometry(name) {
    if (!parseCatalogReference(name)) {
      return Promise.reject(new Error('Invalid head name.'));
    }
    if (this.cache.has(name)) return this.cache.get(name);
    const promise = (async () => {
      const base = this.getRoot().replace(/\\/g, '/') + '/PlayerData/catalog/Heads';
      const item = resolveCatalogModel(base, name, this.readDir);
      if (!item) throw new Error('No OBJ/GLB/glTF found for head: ' + name);
      const { folder, modelFile: file } = item;
      if (catalogModelFormat(file) !== 'obj') {
        const object = await loadCatalogGltf(folder, file, this.toFileUrl);
        try {
          const asset = flattenCatalogHead(object);
          this.gltfAssets.set(name, { object, materials: asset.materials });
          return asset.geometry;
        } catch (error) { disposeObject(object); throw error; }
      }
      const response = await fetch(this.toFileUrl(folder + '/' + file));
      if (!response.ok) throw new Error('Could not load head: ' + name);
      const object = new OBJLoader().parse((await response.text()).replace(/^l\s+.*$/gm, ''));
      object.updateMatrixWorld(true);
      const geometries = [];
      object.traverse(node => {
        if (!node.isMesh || !node.geometry.attributes.position) return;
        let geometry = node.geometry.clone();
        if (geometry.index) { const expanded = geometry.toNonIndexed(); geometry.dispose(); geometry = expanded; }
        for (const attribute of Object.keys(geometry.attributes)) {
          if (!['position', 'normal', 'uv'].includes(attribute)) geometry.deleteAttribute(attribute);
        }
        if (!geometry.attributes.normal) geometry.computeVertexNormals();
        if (!geometry.attributes.uv) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(geometry.attributes.position.count * 2), 2));
        // Face textures in both renderers use glTF's top-left UV convention.
        // OBJ UVs use bottom-left, so convert here rather than flipping shared textures.
        const uv = geometry.attributes.uv;
        for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
        geometry.applyMatrix4(node.matrixWorld);
        geometry.clearGroups();
        geometries.push(geometry);
      });
      // OBJLoader materials are not head textures; Thumbnail.png is UI-only.
      object.traverse(node => {
        if (node.geometry) node.geometry.dispose();
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        materials.forEach(material => { if (material) material.dispose(); });
      });
      if (!geometries.length) throw new Error('Head OBJ contains no mesh: ' + name);
      const geometry = mergeGeometries(geometries, false);
      geometries.forEach(part => part.dispose());
      if (!geometry) throw new Error('Could not combine head mesh: ' + name);
      geometry.computeBoundingBox();
      if (geometry.boundingBox.isEmpty() || !Array.from(geometry.attributes.position.array).every(Number.isFinite)) {
        geometry.dispose();
        throw new Error('Invalid head geometry: ' + name);
      }
      return geometry;
    })();
    this.cache.set(name, promise);
    promise.catch(() => { if (this.cache.get(name) === promise) this.cache.delete(name); });
    return promise;
  }

  set(name = '') {
    if (this.disposed) return Promise.resolve(false);
    if (name === this.requestedName && this.pending) return this.pending;
    if (name === this.activeName && !this.pending) return Promise.resolve(true);
    const version = ++this.version;
    this.requestedName = name;
    if (!name) {
      this.restore();
      this.pending = null;
      return Promise.resolve(true);
    }
    const pending = (async () => {
      try {
        if (!this.originals.length) throw new Error('This avatar has no identifiable Head mesh.');
        // One common reference preserves the authored proportions and offsets of
        // Tiny/Enlarged/Headless heads instead of stretching every item to a cube.
        const referencePromise = this.loadGeometry('Block Head').catch(() => ({
          // Measured authoring bounds of the supplied reference, so removing
          // the Block Head catalog item does not break every other head.
          boundingBox: new THREE.Box3(new THREE.Vector3(-1.33784, 7.96216, -1.33784), new THREE.Vector3(1.33784, 10.63784, 1.33784))
        }));
        const [source, reference] = await Promise.all([this.loadGeometry(name), referencePromise]);
        if (this.disposed || version !== this.version) return false;
        const primary = this.originals[0];
        primary.geometry.computeBoundingBox();
        const originalBox = primary.geometry.boundingBox;
        const referenceSize = reference.boundingBox.getSize(new THREE.Vector3());
        const originalSize = originalBox.getSize(new THREE.Vector3());
        if (referenceSize.y <= 0 || originalSize.y <= 0) throw new Error('Cannot align this avatar head.');
        const geometry = source.clone();
        const center = reference.boundingBox.getCenter(new THREE.Vector3());
        const target = originalBox.getCenter(new THREE.Vector3());
        const scale = originalSize.y / referenceSize.y;
        geometry.translate(-center.x, -center.y, -center.z);
        geometry.scale(scale, scale, scale);
        geometry.translate(target.x, target.y, target.z);
        // Static heads inherit the original node's pose. For a skinned head,
        // retain its head-bone binding rather than altering the body skeleton.
        for (const name of ['skinIndex', 'skinWeight']) {
          const original = primary.geometry.getAttribute(name);
          if (!original) continue;
          const data = new original.array.constructor(geometry.attributes.position.count * original.itemSize);
          for (let i = 0; i < geometry.attributes.position.count; i++) {
            for (let j = 0; j < original.itemSize; j++) data[i * original.itemSize + j] = original.array[j];
          }
          geometry.setAttribute(name, new THREE.BufferAttribute(data, original.itemSize, original.normalized));
        }
        const gltfAsset = this.gltfAssets.get(name);
        if (!gltfAsset) {
          geometry.clearGroups();
          geometry.addGroup(0, geometry.attributes.position.count, 0);
        }
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        this.restore();
        if (gltfAsset) {
          this.originalMaterial = primary.mesh.material;
          this.activeMaterials = gltfAsset.materials.map(material => material.clone());
          primary.mesh.material = this.activeMaterials;
          primary.mesh.userData.catalogHeadPbr = true;
        }
        primary.mesh.geometry = geometry;
        this.originals.slice(1).forEach(({ mesh }) => { mesh.visible = false; });
        this.activeGeometry = geometry;
        this.activeName = name;
        this.requestedName = name;
        return true;
      } catch (error) {
        if (this.disposed || version !== this.version) return false;
        throw error;
      } finally {
        if (version === this.version) this.pending = null;
      }
    })();
    this.pending = pending;
    return pending;
  }

  restore() {
    if (this.originalMaterial) {
      this.originals[0].mesh.material = this.originalMaterial;
      delete this.originals[0].mesh.userData.catalogHeadPbr;
      this.originalMaterial = null;
    }
    this.activeMaterials.forEach(material => material.dispose());
    this.activeMaterials = [];
    for (const { mesh, geometry, visible } of this.originals) {
      mesh.geometry = geometry;
      mesh.visible = visible;
    }
    if (this.activeGeometry) this.activeGeometry.dispose();
    this.activeGeometry = null;
    this.activeName = '';
    this.requestedName = '';
  }

  baseHeadBox() {
    const box = new THREE.Box3();
    for (const { mesh, geometry } of this.originals) {
      mesh.updateWorldMatrix(true, false);
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      box.union(geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld));
    }
    return box;
  }

  updateBaseColor(color, matCfg) {
    if (!this.originalMaterial) return;
    const materials = Array.isArray(this.originalMaterial) ? this.originalMaterial : [this.originalMaterial];
    materials.forEach(material => {
      material.color?.copy(color);
      if (material.isMeshStandardMaterial) {
        material.roughness = matCfg.roughness;
        material.metalness = matCfg.metalness;
      }
      material.needsUpdate = true;
    });
  }

  dispose() {
    this.disposed = true;
    ++this.version;
    this.restore();
    for (const [name, promise] of this.cache) promise.then(geometry => {
      geometry.dispose();
      const asset = this.gltfAssets.get(name);
      if (asset) { disposeObject(asset.object); this.gltfAssets.delete(name); }
    }, () => {});
    this.cache.clear();
  }
}

// ── Inlined from tool-equipment.js ──
const partName = name => String(name || '').toLowerCase().replace(/[^a-z]/g, '');
const isPart = (node, part) => node.isMesh && [part, part === 'rightarm' ? 'armright' : 'handright'].includes(partName(node.name));
const safeName = name => typeof name === 'string' && name && name === name.trim()
  && name !== '.' && name !== '..' && !name.endsWith('.') && !/[\\/:*?"<>|\x00-\x1f]/.test(name);

function disposeObject(object) {
  const geometries = new Set(), materials = new Set(), textures = new Set();
  object?.traverse(node => {
    if (node.geometry) geometries.add(node.geometry);
    for (const material of (Array.isArray(node.material) ? node.material : [node.material])) {
      if (!material) continue;
      materials.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
    }
  });
  const bitmaps = new Set();
  textures.forEach(texture => {
    const image = texture.source?.data || texture.image;
    if (image && typeof image.close === 'function') bitmaps.add(image);
    texture.dispose();
  });
  bitmaps.forEach(image => image.close());
  materials.forEach(material => material.dispose());
  geometries.forEach(geometry => geometry.dispose());
}

// Grip.glb and tool models are already authored in avatar coordinates.
// Do not center, rotate, scale-to-fit or move either asset independently.
class ToolEquipment {
  constructor({ model, meshes, gripUrl, getRoot, readDir, toFileUrl, materialConfig = {} }) {
    Object.assign(this, { model, gripUrl, getRoot, readDir, toFileUrl, materialConfig });
    this.originals = ['rightarm', 'righthand'].flatMap(part =>
      (meshes[part] || []).map(mesh => ({ part, mesh, geometry: mesh.geometry, visible: mesh.visible })));
    this.grip = null;
    this.tool = null;
    this.activeName = '';
    this.requestedName = '';
    this.pending = null;
    this.version = 0;
    this.disposed = false;
  }

  async loadGrip() {
    if (!this.gripUrl) throw new Error('This character has no Grip.glb.');
    if (!this.originals.some(state => state.part === 'rightarm')) throw new Error('This character has no RightArm mesh.');
    if (!this.grip) {
      this.grip = new GLTFLoader().loadAsync(this.gripUrl).then(gltf => {
        const source = gltf.scene;
        const replacements = [];
        try {
          source.updateMatrixWorld(true);
          this.model.updateWorldMatrix(true, true);
          const inverseSource = source.matrixWorld.clone().invert();
          const inverseModel = this.model.matrixWorld.clone().invert();
          for (const state of this.originals) {
            const matches = [];
            source.traverse(node => { if (isPart(node, state.part)) matches.push(node); });
            const node = matches.find(node => partName(node.name) === partName(state.mesh.name)) || matches[0];
            if (!node) throw new Error('Grip.glb is missing ' + state.mesh.name + '.');
            if (state.mesh.isSkinnedMesh || node.isSkinnedMesh) throw new Error('Skinned grip arms need an explicit skeleton binding.');
            const localToModel = inverseModel.clone().multiply(state.mesh.matrixWorld);
            const sourceToModel = inverseSource.clone().multiply(node.matrixWorld);
            const geometry = node.geometry.clone();
            // Bake only the file's own transforms, then express them in the
            // retained arm node's local space (important for RoToria).
            geometry.applyMatrix4(localToModel.invert().multiply(sourceToModel));
            geometry.computeBoundingBox();
            geometry.computeBoundingSphere();
            if (!geometry.attributes.position || geometry.boundingBox.isEmpty()
              || !Array.from(geometry.attributes.position.array).every(Number.isFinite)) {
              geometry.dispose();
              throw new Error('Grip.glb contains invalid geometry.');
            }
            // Use the character's current skin material, not the export's color.
            geometry.clearGroups();
            geometry.addGroup(0, geometry.index ? geometry.index.count : geometry.attributes.position.count, 0);
            replacements.push({ ...state, replacement: geometry });
          }
          return replacements;
        } catch (error) {
          replacements.forEach(state => state.replacement.dispose());
          throw error;
        } finally {
          disposeObject(source);
        }
      });
      this.grip.catch(() => { if (!this.disposed) this.grip = null; });
    }
    return this.grip;
  }

  async loadTool(name) {
    if (!parseCatalogReference(name)) throw new Error('Invalid tool reference.');
    const catalogBase = this.getRoot().replace(/\\/g, '/') + '/PlayerData/catalog/Tools';
    const item = resolveCatalogModel(catalogBase, name, this.readDir);
    if (!item) throw new Error('No OBJ/GLB/glTF found for tool: ' + name);
    const { folder, files, modelFile: objFile } = item;
    if (catalogModelFormat(objFile) !== 'obj') {
      const object = await loadCatalogGltf(folder, objFile, this.toFileUrl);
      object.name = 'EquippedTool';
      object.userData.toolName = name;
      object.traverse(node => { if (node.isMesh) node.userData.isToolMesh = true; });
      return object; // Retain authored transforms and every glTF material map.
    }
    const base = this.toFileUrl(folder) + '/';
    const response = await fetch(base + encodeURIComponent(objFile));
    if (!response.ok) throw new Error('Could not load tool: ' + name);
    const text = (await response.text()).replace(/^l\s+.*$/gm, '');
    const stem = objFile.replace(/\.obj$/i, '');
    const declared = text.match(/^mtllib\s+(.+)$/m)?.[1].trim();
    const mtlFile = files.find(file => file === declared)
      || files.find(file => file.toLowerCase() === (stem + '.mtl').toLowerCase());
    let materials = null, object = null, texture = null;
    const assetWarnings = [];
    const manager = new THREE.LoadingManager();
    // Only allow texture paths inside this catalog item's folder. OBJ/MTL
    // references must not fetch remote URLs or other local files.
    manager.setURLModifier(url => {
      if (!url.startsWith(base)) throw new Error('Tool texture is outside its folder.');
      const relative = decodeURIComponent(url.slice(base.length));
      if (!safeName(relative) || !files.includes(relative)) throw new Error('Unknown tool texture.');
      return url;
    });
    try {
      if (mtlFile) {
        const response = await fetch(base + encodeURIComponent(mtlFile));
        if (response.ok) {
          const text = await response.text();
          // Wait for all MTL textures as part of equipping/outfit capture.
          let complete;
          const ready = new Promise(resolve => { complete = resolve; });
          let started = false, failedTexture = false;
          manager.onStart = () => { started = true; };
          manager.onLoad = complete;
          manager.onError = () => { failedTexture = true; };
          materials = new MTLLoader(manager).setResourcePath(base).parse(text, base);
          // Older MTLs retain exporter-machine paths and missing texture
          // references. Keep their Kd colors; never fetch those stale paths.
          for (const info of Object.values(materials.materialsInfo)) {
            for (const key of Object.keys(info)) {
              if (!/^(map_|bump$|norm$)/i.test(key)) continue;
              const basename = String(info[key]).split(/[\\/]/).pop();
              const local = files.find(file => file.toLowerCase() === basename.toLowerCase());
              if (local && safeName(local)) info[key] = local;
              else { assetWarnings.push('Missing material texture: ' + basename); delete info[key]; }
            }
          }
          materials.preload();
          if (started) await ready;
          if (failedTexture) assetWarnings.push('A material texture could not be decoded.');
        }
      }
      const loader = new OBJLoader();
      if (materials) loader.setMaterials(materials);
      object = loader.parse(text);
      const texFile = files.find(file => file.toLowerCase() === (stem + '.png').toLowerCase())
        || (!materials && files.find(file => /\.(png|jpe?g|webp)$/i.test(file) && !/^thumbnail\./i.test(file)));
      const hasMaterialMaps = materials && Object.values(materials.materials).some(material => material.map);
      if (texFile && /^vt\s/m.test(text) && !hasMaterialMaps) {
        const url = base + encodeURIComponent(texFile);
        try { texture = await new THREE.TextureLoader().loadAsync(url); }
        catch {
          // Some legacy catalogs contain uncompressed/RLE TGA data named
          // .png. Decode the actual format without rewriting the user's file.
          const response = await fetch(url);
          const buffer = await response.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          if (response.ok && bytes.length > 18 && [2, 10].includes(bytes[2]) && [24, 32].includes(bytes[16])) {
            const image = new TGALoader().parse(buffer);
            texture = new THREE.DataTexture(image.data, image.width, image.height, THREE.RGBAFormat);
          } else assetWarnings.push('Could not decode tool texture: ' + texFile);
        }
        if (texture) {
          texture.colorSpace = THREE.SRGBColorSpace;
          texture.flipY = true;
          texture.needsUpdate = true;
        }
      }
      let count = 0;
      const oldMaterials = new Set();
      object.traverse(node => {
        if (!node.isMesh || !node.geometry.attributes.position) return;
        if (!Array.from(node.geometry.attributes.position.array).every(Number.isFinite)) throw new Error('Invalid tool geometry.');
        count++;
        const convert = material => {
          if (material) oldMaterials.add(material);
          const map = material?.map || texture;
          if (map) map.colorSpace = THREE.SRGBColorSpace;
          return new THREE.MeshStandardMaterial({
            color: map ? 0xffffff : (material?.color || 0xcccccc),
            map,
            transparent: material?.transparent || false,
            opacity: material?.opacity ?? 1,
            side: THREE.DoubleSide,
            roughness: this.materialConfig.roughness ?? 1,
            metalness: this.materialConfig.metalness ?? 0
          });
        };
        node.material = Array.isArray(node.material) ? node.material.map(convert) : convert(node.material);
        node.userData.isToolMesh = true;
      });
      oldMaterials.forEach(material => material.dispose());
      if (!count) throw new Error('Tool OBJ contains no mesh.');
      object.name = 'EquippedTool';
      object.userData.toolName = name;
      object.userData.assetWarnings = assetWarnings;
      if (assetWarnings.length) console.warn('[Tools]', name, assetWarnings.join('; '));
      return object;
    } catch (error) {
      disposeObject(object);
      texture?.dispose();
      if (materials) for (const material of Object.values(materials.materials)) {
        for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
        material.dispose();
      }
      throw error;
    }
  }

  set(name = '') {
    if (this.disposed) return Promise.resolve(false);
    if (name === this.requestedName && this.pending) return this.pending;
    if (name === this.activeName && !this.pending) return Promise.resolve(true);
    const version = ++this.version;
    this.requestedName = name;
    if (!name) { this.restore(); this.pending = null; return Promise.resolve(true); }
    const pending = (async () => {
      let tool = null;
      try {
        const replacements = await this.loadGrip();
        if (this.disposed || version !== this.version) return false;
        tool = await this.loadTool(name);
        if (this.disposed || version !== this.version) { disposeObject(tool); return false; }
        this.restore();
        for (const state of replacements) state.mesh.geometry = state.replacement;
        this.model.add(tool);
        this.tool = tool;
        this.activeName = this.requestedName = name;
        return true;
      } catch (error) {
        if (this.disposed || version !== this.version) return false;
        this.restore();
        throw error;
      } finally {
        if (version === this.version) this.pending = null;
      }
    })();
    this.pending = pending;
    return pending;
  }

  restore() {
    for (const { mesh, geometry, visible } of this.originals) Object.assign(mesh, { geometry, visible });
    if (this.tool) { this.tool.removeFromParent(); disposeObject(this.tool); }
    this.tool = null;
    this.activeName = this.requestedName = '';
  }

  dispose() {
    this.disposed = true;
    ++this.version;
    this.restore();
    this.grip?.then(states => states.forEach(state => state.replacement.dispose()), () => {});
  }
}

// ── Tuning ───────────────────────────────────────────────────────────────────
const HEADSHOT = {
  size: 300,          // output is size x size px
  fov: 41,            // camera lens; lower = flatter/zoomed, higher = more perspective
  angleDeg: -14,      // horizontal camera angle (avatar viewer default is PI/9 = 20deg)
  pitchDeg: 6,        // camera height angle: + = camera above looking down, - = below looking up
  padding: 1.4,       // >1 = more empty space around the head, <1 = tighter crop
  hatInfluence: 0.1,      // hats NOT on the head (back items, wings, capes, floating things): 1 = fit fully in frame, 0 = ignore
  headHatInfluence: 0.85, // hats sitting ON the head: same scale. Raise for more of the hat in frame, lower to zoom in tighter
  onHeadTolerance: 0.15,  // how far above the top of the head a hat's bottom can be and still count as "on the head" (fraction of head height)
  onHeadMargin: 0.35,     // how much wider/deeper than the head a hat may be and still count as "on the head" (fraction of head size, per side)
  yOffset: 0,         // shifts the framing up (+) / down (-), as a fraction of head height
  xOffset: 0,         // moves the head right (+) / left (-) in the image, as a fraction of head width
};
// A character's render.json can override any of these with a "headshot" block:
//   { "headshot": { "padding": 1.4, "angleDeg": 0, "yOffset": 0.05 } }

const DEFAULT_LIGHTING = {
  ambient: { intensity: 1.45 },
  key:     { intensity: 1.75, position: [-1, 1.5, 3] },
  fill:    { intensity: 0, position: [-2, 0.5, -2] },
};
const DEFAULT_MATERIAL = { roughness: 1.0, metalness: 0.0 };

const DECAL_ALPHA_TEST = 0.01; // same value avatar.html uses for face/shirt/pants

// Same mesh-name mapping avatar.html uses.
const PART_MESH_MAP = {
  head:      ['Head', 'head', 'HeadMesh', 'headMesh'],
  torso:     ['Torso', 'torso', 'Body', 'body', 'Chest', 'chest', 'Body_Mesh'],
  leftarm:   ['LeftArm', 'leftArm', 'ArmLeft'],
  rightarm:  ['RightArm', 'rightArm', 'ArmRight'],
  lefthand:  ['LeftHand', 'leftHand', 'HandLeft'],
  righthand: ['RightHand', 'rightHand', 'HandRight'],
  leftleg:   ['LeftLeg', 'leftLeg', 'LegLeft'],
  rightleg:  ['RightLeg', 'rightLeg', 'LegRight'],
};
const WEARABLE_TARGET_MESHES = {
  face:  ['Head', 'head', 'Head_Mesh', 'headMesh'],
  shirt: ['Torso', 'torso', 'Body', 'body', 'Chest', 'chest', 'Body_Mesh',
          'LeftArm', 'leftArm', 'RightArm', 'rightArm'],
  pants: ['LeftLeg', 'leftLeg', 'RightLeg', 'rightLeg'],
};

// T-shirts use only the package's existing decal mesh and UVs.
function isTShirtMesh(node) {
  if (!node.isMesh || node.userData.isWearableOverlay) return false;
  for (let current = node; current; current = current.parent) {
    if (/^tshirt(?:[_.]\d+)?$/i.test(current.name || '')) return true;
  }
  return false;
}

function prepareTShirtLayer(model, matCfg) {
  const meshes = [];
  model.traverse(node => {
    if (!isTShirtMesh(node)) return;
    // Body/decal materials may be shared: never modify the GLB material.
    node.material = new THREE.MeshStandardMaterial({
      color: 0xffffff, transparent: true, opacity: 0, depthWrite: false,
      premultipliedAlpha: true, alphaTest: 0.01, side: THREE.DoubleSide,
      roughness: matCfg.roughness, metalness: matCfg.metalness,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
    });
    node.userData.isTShirtLayer = true;
    node.visible = false;
    node.castShadow = false;
    node.receiveShadow = false;
    node.renderOrder = 3;
    meshes.push(node);
  });
  return meshes;
}

function clearTShirtLayer(meshes = []) {
  const textures = new Set();
  for (const mesh of meshes) {
    if (mesh.material.map) textures.add(mesh.material.map);
    mesh.material.map = null;
    mesh.material.opacity = 0;
    mesh.material.needsUpdate = true;
    mesh.visible = false;
    mesh.castShadow = false;
  }
  textures.forEach(texture => texture.dispose());
}

function setTShirtTexture(meshes, texture) {
  for (const mesh of meshes) {
    mesh.material.map = texture;
    mesh.material.opacity = 1; // The image's alpha controls visibility.
    mesh.material.needsUpdate = true;
    mesh.visible = true;
    mesh.castShadow = false;
  }
}

function tShirtTextureCandidates(itemName, resolve) {
  if (typeof itemName !== 'string' || !itemName || itemName.length > 256 ||
      /[\\/\x00-\x1f]/.test(itemName) || itemName === '.' || itemName === '..') return [];
  const name = itemName.replace(/\.png$/i, '');
  if (!name || name === '.' || name === '..') return [];
  return [resolve('TShirt', `${name}/image.png`), resolve('TShirt', `${name}/${name}.png`), resolve('TShirt', `${name}.png`)];
}

// ── Path helpers ─────────────────────────────────────────────────────────────
// Read-only catalog view from js/catalog-fs.js (no raw fs in the page).
function getFS() {
  return window.CatalogFS || null;
}

function getRoot() {
  return window.CatalogFS ? window.CatalogFS.getRoot() : '';
}

function toFileUrl(rawPath) {
  const p = rawPath.replace(/\\/g, '/');
  const encoded = p.split('/').map((seg, i) => {
    if (seg === '' || (i === 0 && /^[A-Za-z]:$/.test(seg))) return seg;
    return encodeURIComponent(seg);
  }).join('/');
  if (encoded.startsWith('file:')) return encoded;
  return 'file:///' + encoded.replace(/^\/+/, '');
}

function catalogFileUrl(subfolder, filename) {
  return toFileUrl(`${getRoot()}/PlayerData/catalog/${subfolder}/${filename}`);
}

// ── Data loading ─────────────────────────────────────────────────────────────
async function readPlayerData() {
  try {
    const pd = await window.launcherAPI.readAvatar();
    if (pd) return { BodyColors: pd.BodyColors || {}, Wearables: pd.Wearables || {} };
  } catch (e) {
    console.warn('[Headshot] Could not read avatar.json:', e);
  }
  return { BodyColors: {}, Wearables: {} };
}

async function readHatLimit() {
  try {
    const settings = await window.launcherAPI.getSettings();
    return settings && settings.extendAccessoryLimit === true ? 10 : 3;
  } catch (e) {
    return 3;
  }
}

async function resolveCharacter() {
  const api = window.launcherAPI;
  let name = 'Default';
  try {
    const settings = await api.getSettings();
    name = (settings && settings.characterModel) || 'Default';
  } catch (e) { /* use Default */ }

  let models = [];
  try { models = (await api.getCharacterModels()) || []; } catch (e) { /* bundled fallback below */ }

  const found = models.find(m => m.id === name);
  if (found && found.glbUrl) return found;

  // Same fallback avatar.html uses: bundled model + bundled face.
  const bundled = name === 'Default' ? 'avatar' : name;
  return {
    id: name,
    glbUrl: `./content/gltf/${bundled}.glb`,
    faceUrl: (found && found.faceUrl) || null,
    renderUrl: (found && found.renderUrl) || null,
  };
}

async function loadCharacterConfig(renderUrl) {
  if (!renderUrl) return {};
  try {
    const r = await fetch(renderUrl + '?t=' + Date.now());
    return (await r.json()) || {};
  } catch (e) {
    console.warn('[Headshot] Failed to load character render.json:', e);
    return {};
  }
}

// ── Texture helpers ──────────────────────────────────────────────────────────
function loadTexture(loader, url) {
  return new Promise((resolve, reject) => loader.load(url, resolve, undefined, reject));
}

async function loadFirstTexture(loader, urls) {
  for (const url of urls) {
    try { return await loadTexture(loader, url); } catch (e) { /* try next */ }
  }
  return null;
}

// Mipmapped + premultiplied decal setup (same as fixTextureEdges({mipmaps:true}) in avatar.html)
function prepareDecalTexture(tex, renderer) {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = false;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.premultiplyAlpha = true;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  tex.needsUpdate = true;
  return tex;
}

// ── Model helpers ────────────────────────────────────────────────────────────
// Scales the model so its largest dimension is 2.4, centers X/Z, feet on y=0.
// (same as fitModelToView in avatar.html)
function fitModelToView(model) {
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  model.scale.setScalar(2.4 / Math.max(size.x, size.y, size.z));
  box.setFromObject(model);
  model.position.sub(box.getCenter(new THREE.Vector3()));
  box.setFromObject(model);
  model.position.y -= box.min.y;
}

function nameMatches(node, names) {
  return names.some(n => node.name === n || node.name.toLowerCase().includes(n.toLowerCase()));
}

function indexMeshes(model) {
  const meshes = {};
  model.traverse(node => {
    if (!node.isMesh || isTShirtMesh(node)) return;
    for (const [part, names] of Object.entries(PART_MESH_MAP)) {
      if (nameMatches(node, names)) (meshes[part] = meshes[part] || []).push(node);
    }
  });
  return meshes;
}

function normalizeMaterials(model, matCfg) {
  model.traverse(node => {
    if (!node.isMesh) return;
    const mats = Array.isArray(node.material) ? node.material : [node.material];
    mats.forEach(m => {
      if (m.isMeshStandardMaterial) {
        m.roughness = matCfg.roughness;
        m.metalness = matCfg.metalness;
        m.needsUpdate = true;
      }
    });
    // Convert Phong/Lambert to Standard, like the live viewer does.
    if (!Array.isArray(node.material) && (node.material.isMeshPhongMaterial || node.material.isMeshLambertMaterial)) {
      const m = node.material;
      node.material = new THREE.MeshStandardMaterial({
        color: m.color || new THREE.Color(0xffffff),
        map: m.map || null,
        roughness: matCfg.roughness,
        metalness: matCfg.metalness,
      });
    }
  });
}

function applyBodyColors(meshes, bc, matCfg) {
  const colors = Object.assign({}, bc);
  if (!colors.lefthand && colors.leftarm) colors.lefthand = colors.leftarm;
  if (!colors.righthand && colors.rightarm) colors.righthand = colors.rightarm;

  for (const [part, list] of Object.entries(meshes)) {
    const hex = colors[part];
    if (!hex || !list) continue;
    const color = new THREE.Color(hex);
    list.forEach(mesh => {
      // GLB materials can be shared between meshes -- clone before recoloring.
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map(m => m.clone())
        : mesh.material.clone();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      mats.forEach(m => {
        m.color.set(color);
        if (m.isMeshStandardMaterial) { m.roughness = matCfg.roughness; m.metalness = matCfg.metalness; }
        m.needsUpdate = true;
      });
    });
  }
}

// ── Face / shirt / pants overlays ────────────────────────────────────────────
async function overlayWearable({ slot, itemName, model, texLoader, renderer, matCfg }) {
  const subfolder = { face: 'Faces', shirt: 'Shirts', pants: 'Pants' }[slot];
  if (!subfolder || !itemName) return;

  const candidates = slot === 'face'
    ? (itemName.endsWith('.png') ? [itemName] : [catalogFileUrl(subfolder, itemName + '.png')])
    : [
        catalogFileUrl(subfolder, itemName + '/image.png'),
        catalogFileUrl(subfolder, itemName + '/' + itemName + '.png'),
        catalogFileUrl(subfolder, itemName + '.png'),
      ];

  const tex = await loadFirstTexture(texLoader, candidates);
  if (!tex) { console.warn('[Headshot] No texture found for', slot, itemName); return; }
  prepareDecalTexture(tex, renderer);

  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    transparent: true,
    premultipliedAlpha: true,
    alphaTest: DECAL_ALPHA_TEST,
    depthWrite: false,
    roughness: matCfg.roughness,
    metalness: matCfg.metalness,
  });

  const targets = WEARABLE_TARGET_MESHES[slot] || [];
  const toClone = [];
  model.traverse(node => {
    if (node.isMesh && !node.userData.isToolMesh && !node.userData.isWearableOverlay && !isTShirtMesh(node) && nameMatches(node, targets)) toClone.push(node);
  });
  toClone.forEach(node => {
    const clone = node.clone(false);
    clone.geometry = node.geometry.clone();
    clone.userData.isWearableOverlay = true;
    clone.material = mat;
    clone.renderOrder = 2;
    node.parent.add(clone);
  });
}

// ── Hats (format folders plus the original flat catalog layout) ────────────
async function loadHat({ hatName, model, meshes, texLoader, matCfg, headReplacement }) {
  if (!parseCatalogReference(hatName)) return null;
  const FS = getFS();
  if (!FS || !FS.readDir) return null;

  const item = resolveCatalogModel(`${getRoot()}/PlayerData/catalog/Hats`, hatName, folder => FS.readDir(folder));
  if (!item) return null;
  const { folder: basePath, files: names, modelFile } = item;
  const objFile = names.find(n => n.toLowerCase().endsWith('.obj'));
  const mtlFile = names.find(n => n.toLowerCase().endsWith('.mtl'));
  const texFile = names.find(n => n.toLowerCase().endsWith('.png') && n.toLowerCase() !== 'thumbnail.png');
  if (!modelFile) return null;

  let obj = null;
  try {
    const folderUrl = toFileUrl(basePath) + '/';
    if (catalogModelFormat(modelFile) !== 'obj') {
      obj = await loadCatalogGltf(basePath, modelFile, toFileUrl);
    } else {
    const objLoader = new OBJLoader();

    if (mtlFile) {
      const materials = await new Promise((res, rej) => {
        new MTLLoader().setPath(folderUrl).setResourcePath(folderUrl)
          .load(mtlFile, mats => { mats.preload(); res(mats); }, undefined, rej);
      });
      objLoader.setMaterials(materials);
    }

    // Strip stray "l " line elements -- they make OBJLoader treat the whole
    // object as a Line instead of a Mesh (same workaround as avatar.html).
    const objText = await fetch(folderUrl + encodeURIComponent(objFile)).then(r => r.text());
    const cleaned = objText.replace(/^l\s+.*$/gm, '');
    obj = objLoader.parse(cleaned);

    // Only use the folder PNG if the OBJ actually has UVs to map it with.
    let folderTex = null;
    if (texFile && /^vt\s/m.test(cleaned)) {
      try {
        folderTex = await loadTexture(texLoader, toFileUrl(basePath + '/' + texFile));
        folderTex.colorSpace = THREE.SRGBColorSpace;
        folderTex.flipY = true;
        folderTex.wrapS = folderTex.wrapT = THREE.ClampToEdgeWrapping;
        folderTex.generateMipmaps = false;
        folderTex.minFilter = folderTex.magFilter = THREE.LinearFilter;
        folderTex.needsUpdate = true;
      } catch (e) { console.warn('[Headshot] Hat texture failed:', texFile); }
    }

    let hasMesh = false;
    obj.traverse(node => {
      if (!node.isMesh) return;
      if (node.geometry && node.geometry.attributes.position) hasMesh = true;
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const fixed = mats.map(m => new THREE.MeshStandardMaterial({
        color: folderTex ? 0xffffff : ((m && m.color) ? m.color : 0xcccccc),
        map: folderTex || null,
        side: THREE.DoubleSide,
        roughness: matCfg.roughness,
        metalness: matCfg.metalness,
      }));
      node.material = Array.isArray(node.material) ? fixed : fixed[0];
    });
    if (!hasMesh) return null;
    }

    // Attach the same way the live viewer does: head bone > head mesh > model root.
    let headBone = null;
    model.traverse(n => { if (!headBone && n.isBone && n.name.toLowerCase().includes('head')) headBone = n; });

    if (headBone) {
      headBone.add(obj);
    } else if (meshes.head && meshes.head.length) {
      const headMesh = meshes.head[0];
      headMesh.parent.add(obj);
      const box = headReplacement ? headReplacement.baseHeadBox() : new THREE.Box3().setFromObject(headMesh);
      const center = box.getCenter(new THREE.Vector3());
      obj.position.set(center.x, 0, center.z);
    } else {
      model.add(obj);
    }
    return obj;
  } catch (e) {
    if (obj) disposeObject(obj);
    console.warn('[Headshot] Failed to load hat:', hatName, e);
    return null;
  }
}

// ── Framing ──────────────────────────────────────────────────────────────────
function frameHead({ camera, scene, model, meshes, hats, hs, headReplacement }) {
  scene.updateMatrixWorld(true);

  // Head-only box
  const headBox = new THREE.Box3();
  (meshes.head || []).forEach(m => headBox.expandByObject(m));
  // Headless is intentional geometry, but must not produce a zero-size camera.
  if (headReplacement && !headBox.isEmpty() && headBox.getSize(new THREE.Vector3()).y < 0.0001) {
    headBox.copy(headReplacement.baseHeadBox());
  }

  // No identifiable head mesh: fall back to the top quarter of the whole model.
  if (headBox.isEmpty()) {
    const all = new THREE.Box3().setFromObject(model);
    const h = all.max.y - all.min.y;
    headBox.copy(all);
    headBox.min.y = all.max.y - h * 0.25;
  }

  const headSize = headBox.getSize(new THREE.Vector3());
  const headCenter = headBox.getCenter(new THREE.Vector3());

  // Hats: each one grows the framing box by (influence x how far it sticks out
  // past the head box). Hats sitting on the head use headHatInfluence,
  // everything else (floating / far off-center) uses hatInfluence.
  const fitBox = headBox.clone();
  const tol = headSize.y * (hs.onHeadTolerance === undefined ? 0.15 : hs.onHeadTolerance);
  const hatLog = [];
  hats.forEach(hat => {
    const hb = new THREE.Box3().expandByObject(hat);
    if (hb.isEmpty()) return;
    const c = hb.getCenter(new THREE.Vector3());
    // "On the head" = the hat's whole box stays roughly within the head's
    // footprint (a margin allows brims / big hats), does not reach below the
    // bottom of the head (backpacks, capes, wings do), and its bottom is at
    // the top of the head or lower (not floating). Anything else is "off-head".
    const mx = headSize.x * (hs.onHeadMargin === undefined ? 0.35 : hs.onHeadMargin);
    const mz = headSize.z * (hs.onHeadMargin === undefined ? 0.35 : hs.onHeadMargin);
    let reason = 'ok';
    if (hb.min.x < headBox.min.x - mx || hb.max.x > headBox.max.x + mx) reason = 'too wide';
    else if (hb.min.z < headBox.min.z - mz || hb.max.z > headBox.max.z + mz) reason = 'sticks out front/back';
    else if (hb.min.y < headBox.min.y) reason = 'reaches below head';
    else if (hb.min.y > headBox.max.y + tol) reason = 'floating above head';
    const onHead = reason === 'ok';
    const raw = onHead ? hs.headHatInfluence : hs.hatInfluence;
    const k = THREE.MathUtils.clamp(raw === undefined ? 1 : raw, 0, 1);
    hatLog.push(`${onHead ? 'on-head' : 'off-head (' + reason + ')'}@${k}`);
    for (const axis of ['x', 'y', 'z']) {
      const lo = Math.min(hb.min[axis], headBox.min[axis]);
      const hi = Math.max(hb.max[axis], headBox.max[axis]);
      fitBox.min[axis] = Math.min(fitBox.min[axis], headBox.min[axis] + k * (lo - headBox.min[axis]));
      fitBox.max[axis] = Math.max(fitBox.max[axis], headBox.max[axis] + k * (hi - headBox.max[axis]));
    }
  });

  const center = fitBox.getCenter(new THREE.Vector3());
  center.y += headSize.y * hs.yOffset;

  // Camera sits on an arc around the head (angleDeg / pitchDeg).
  const angle = THREE.MathUtils.degToRad(hs.angleDeg);
  const pitch = THREE.MathUtils.degToRad(hs.pitchDeg || 0);
  const dir   = new THREE.Vector3(                                       // center -> camera
    Math.sin(angle) * Math.cos(pitch), Math.sin(pitch), Math.cos(angle) * Math.cos(pitch));
  const right = new THREE.Vector3(Math.cos(angle), 0, -Math.sin(angle));
  const up    = new THREE.Vector3().crossVectors(dir, right);            // camera's own up axis
  const t = Math.tan(THREE.MathUtils.degToRad(hs.fov) / 2) / hs.padding;

  // Smallest distance where ALL 8 corners of fitBox fit inside the frame,
  // using the camera's own axes.
  let dist = 0;
  const corner = new THREE.Vector3();
  for (const x of [fitBox.min.x, fitBox.max.x]) {
    for (const y of [fitBox.min.y, fitBox.max.y]) {
      for (const z of [fitBox.min.z, fitBox.max.z]) {
        corner.set(x, y, z).sub(center);
        const depth = corner.dot(dir); // how far toward the camera this corner sticks out
        dist = Math.max(dist, depth + Math.abs(corner.dot(right)) / t, depth + Math.abs(corner.dot(up)) / t);
      }
    }
  }

  console.log('[Headshot] head size', headSize.toArray().map(n => +n.toFixed(2)),
    '| hats', hatLog.length ? hatLog.join(', ') : 'none', '| distance', +dist.toFixed(2));

  // Pan sideways: moving camera + target opposite to `right` slides the head
  // right in the image, so + = head moves right, - = head moves left.
  center.addScaledVector(right, -headSize.x * (hs.xOffset || 0));

  camera.position.copy(center).addScaledVector(dir, dist);
  camera.lookAt(center);
  camera.updateProjectionMatrix();
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function doRender() {
  let renderer = null;
  let scene = null;
  let headReplacement = null;
  let toolEquipment = null;

  try {
    if (!window.launcherAPI || !window.launcherAPI.saveHeadshot) {
      return { success: false, error: 'launcherAPI.saveHeadshot is missing (add it to preload.js).' };
    }

    const [character, playerData] = await Promise.all([resolveCharacter(), readPlayerData()]);
    const cfg = await loadCharacterConfig(character.renderUrl);
    const hs = { ...HEADSHOT, ...(cfg.headshot || {}) };
    const LIT = cfg.lighting || DEFAULT_LIGHTING;
    const matCfg = {
      roughness: cfg.material && cfg.material.roughness !== undefined ? cfg.material.roughness : DEFAULT_MATERIAL.roughness,
      metalness: cfg.material && cfg.material.metalness !== undefined ? cfg.material.metalness : DEFAULT_MATERIAL.metalness,
    };

    // Offscreen renderer: fixed pixel ratio so the PNG is exactly size x size
    // regardless of the display's DPI scaling.
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(hs.size, hs.size, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0x000000, 0); // transparent background

    scene = new THREE.Scene();
    scene.background = null;
    const camera = new THREE.PerspectiveCamera(hs.fov, 1, 0.01, 200);

    const ambient = new THREE.AmbientLight(0xffffff, LIT.ambient ? LIT.ambient.intensity : DEFAULT_LIGHTING.ambient.intensity);
    if (LIT.ambient && LIT.ambient.color) ambient.color.set(LIT.ambient.color);
    const key = new THREE.DirectionalLight(0xffffff, LIT.key ? LIT.key.intensity : DEFAULT_LIGHTING.key.intensity);
    key.position.set(...((LIT.key && LIT.key.position) || DEFAULT_LIGHTING.key.position));
    if (LIT.key && LIT.key.color) key.color.set(LIT.key.color);
    const fill = new THREE.DirectionalLight(0xffffff, LIT.fill ? LIT.fill.intensity : DEFAULT_LIGHTING.fill.intensity);
    fill.position.set(...((LIT.fill && LIT.fill.position) || DEFAULT_LIGHTING.fill.position));
    if (LIT.fill && LIT.fill.color) fill.color.set(LIT.fill.color);
    scene.add(ambient, key, fill);

    // Model
    const gltf = await new GLTFLoader().loadAsync(character.glbUrl);
    const model = gltf.scene;
    const tshirtMeshes = prepareTShirtLayer(model, matCfg);
    fitModelToView(model);
    scene.add(model);

    const meshes = indexMeshes(model);
    normalizeMaterials(model, matCfg);
    applyBodyColors(meshes, playerData.BodyColors, matCfg);

    // Wearables
    const texLoader = new THREE.TextureLoader();
    const w = playerData.Wearables;
    headReplacement = new HeadReplacement({ meshes: meshes.head, getRoot, readDir: folder => getFS().readDir(folder), toFileUrl });
    try { await headReplacement.set(w.head || ''); }
    catch (error) { console.warn('[Headshot] Head could not be equipped:', error); }
    toolEquipment = new ToolEquipment({
      model, meshes, gripUrl: character.gripUrl, getRoot,
      readDir: folder => getFS().readDir(folder), toFileUrl, materialConfig: matCfg
    });
    try { await toolEquipment.set(w.tool || ''); }
    catch (error) { console.warn('[Headshot] Tool could not be equipped:', error); }
    const ctx = { model, meshes, texLoader, renderer, matCfg, headReplacement };
    const pending = [];

    const faceItem = w.face || character.faceUrl || './content/img/face.png';
    pending.push(overlayWearable({ ...ctx, slot: 'face', itemName: faceItem }));
    if (w.shirt) pending.push(overlayWearable({ ...ctx, slot: 'shirt', itemName: w.shirt }));
    if (w.pants) pending.push(overlayWearable({ ...ctx, slot: 'pants', itemName: w.pants }));
    if (w.tshirt && tshirtMeshes.length) pending.push((async () => {
      const tex = await loadFirstTexture(texLoader, tShirtTextureCandidates(w.tshirt, catalogFileUrl));
      if (tex) { prepareDecalTexture(tex, renderer); setTShirtTexture(tshirtMeshes, tex); }
    })());

    const hatLimit = await readHatLimit();
    const hatPromises = Array.from({ length: hatLimit }, (_, index) => 'hat' + (index + 1))
      .filter(slot => w[slot])
      .map(slot => loadHat({ ...ctx, hatName: w[slot] }));

    const [, hatResults] = await Promise.all([Promise.all(pending), Promise.all(hatPromises)]);
    const hats = hatResults.filter(Boolean);

    // Frame + render
    frameHead({ camera, scene, model, meshes, hats, hs, headReplacement });
    renderer.render(scene, camera);
    const dataUrl = renderer.domElement.toDataURL('image/png');

    const result = await window.launcherAPI.saveHeadshot(dataUrl);
    if (!result || !result.success) {
      return { success: false, error: (result && result.error) || 'Failed to save headshot' };
    }
    return { success: true, filePath: result.filePath };
  } catch (err) {
    console.error('[Headshot] Render failed:', err);
    return { success: false, error: (err && err.message) || String(err) };
  } finally {
    if (toolEquipment) toolEquipment.dispose();
    if (headReplacement) headReplacement.dispose();
    // Free the GL context -- Chromium caps how many can exist at once, and
    // this runs on every Play click.
    if (scene) disposeObject(scene); // Include every PBR texture, not just base color.
    if (renderer) {
      renderer.dispose();
      renderer.forceContextLoss();
    }
  }
}

let inFlight = null;
window.renderHeadshot = function renderHeadshot() {
  if (!inFlight) inFlight = doRender().finally(() => { inFlight = null; });
  return inFlight;
};
