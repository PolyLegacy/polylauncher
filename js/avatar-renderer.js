// Avatar page: Three.js avatar renderer (AvatarRenderer3D, ThumbnailRenderer,
// catalog model helpers). Loaded as an ES module from avatar.html.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { SSAOPass } from 'three/addons/postprocessing/SSAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { TGALoader } from 'three/addons/loaders/TGALoader.js';

const RENDER_HAT_SLOTS = Array.from({ length: 10 }, (_, index) => 'hat' + (index + 1));
const emptyHatSlots = value => Object.fromEntries(RENDER_HAT_SLOTS.map(slot => [slot, value]));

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

// ── Inlined from avatar-framing.js ──
// Higher padding means a smaller avatar with more space around it.
// These are independent: preview changes never resize the downloaded avatar.
const AVATAR_FRAMING = {
  previewPadding: 1.5,
  previewToolPadding: 1.05,      // tools need a small edge margin, not the full body margin
  downloadPadding: 1.12,
  downloadFraming: 'classic',   // preserve the original PNG avatar scale; 'fit' fits every visible mesh
  downloadSize: 512,
  downloadView: 'current',       // 'current' or '2d' (normal angle even in 3D)
  downloadTransparent: false,   // false keeps the current background behavior
};

function resolveFramingOptions(options = {}) {
  const positive = (key, min, max) => {
    const value = options[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? THREE.MathUtils.clamp(value, min, max) : AVATAR_FRAMING[key];
  };
  return {
    previewPadding: positive('previewPadding', 1, 4),
    previewToolPadding: positive('previewToolPadding', 1, 4),
    downloadPadding: positive('downloadPadding', 1, 4),
    downloadFraming: ['classic', 'fit'].includes(options.downloadFraming) ? options.downloadFraming : AVATAR_FRAMING.downloadFraming,
    downloadSize: Math.round(positive('downloadSize', 128, 2048)),
    downloadView: ['current', '2d'].includes(options.downloadView) ? options.downloadView : AVATAR_FRAMING.downloadView,
    downloadTransparent: typeof options.downloadTransparent === 'boolean' ? options.downloadTransparent : AVATAR_FRAMING.downloadTransparent,
  };
}

// Include only rendered avatar meshes, not hidden meshes or the scene's world
// background. Geometry stays in place: only the camera moves to fit it.
function avatarBounds(model, hats = []) {
  const bounds = new THREE.Box3();
  for (const root of new Set([model, ...hats].filter(Boolean))) {
    root.updateWorldMatrix(true, true);
    root.traverseVisible(node => {
      if (!node.isMesh || !node.geometry?.attributes.position) return;
      if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
      bounds.union(node.geometry.boundingBox.clone().applyMatrix4(node.matrixWorld));
    });
  }
  return bounds;
}

// Fit all eight bounding-box corners in the camera's own rotated frame.
// Accounting for depth and asymmetric tools avoids the old edge clipping.
function fitAvatarCamera(source, bounds, target, padding = 1.12) {
  if (bounds.isEmpty()) throw new Error('The avatar is not ready for framing.');
  const camera = source.clone();
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
  const backward = new THREE.Vector3(0, 0, 1).applyQuaternion(camera.quaternion);
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom;
  const tanH = tanV * camera.aspect;
  if (!(tanV > 0 && tanH > 0)) throw new Error('Invalid avatar camera projection.');
  let distance = camera.near * 2;
  let maxDepth = 0;
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        const offset = new THREE.Vector3(x, y, z).sub(target);
        const depth = offset.dot(backward);
        maxDepth = Math.max(maxDepth, Math.abs(depth));
        distance = Math.max(distance,
          Math.abs(offset.dot(right)) * padding / tanH + depth,
          Math.abs(offset.dot(up)) * padding / tanV + depth,
          depth + camera.near * 2);
      }
    }
  }
  camera.position.copy(target).addScaledVector(backward, distance);
  camera.far = Math.max(camera.far, distance + maxDepth + camera.near * 2);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return { camera, distance };
}

// These framing helpers were referenced by the viewer but missing from the
// former framing module. Keep their definitions beside the other camera code.
function avatarMeshSamples(model, hats = [], originals = []) {
  const restingBounds = new THREE.Box3();
  const bodyBounds = new THREE.Box3();
  const toolBounds = new THREE.Box3();
  const bodyPoints = [], toolPoints = [];
  const originalGeometry = new Map(originals.map(state => [state.mesh, state.geometry]));
  for (const root of new Set([model, ...hats].filter(Boolean))) {
    root.updateWorldMatrix(true, true);
    root.traverseVisible(node => {
      if (!node.isMesh || !node.geometry?.attributes.position) return;
      const geometry = node.geometry;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const bounds = geometry.boundingBox.clone().applyMatrix4(node.matrixWorld);
      // Fit the visible mesh itself. A box around an angled arm or long tool
      // includes empty corners that otherwise push the camera too far back.
      const points = node.userData.isToolMesh ? toolPoints : bodyPoints;
      for (let i = 0; i < geometry.attributes.position.count; i++) {
        const point = new THREE.Vector3();
        node.getVertexPosition(i, point);
        points.push(point.applyMatrix4(node.matrixWorld));
      }
      if (node.userData.isToolMesh) {
        toolBounds.union(bounds);
        return;
      }
      bodyBounds.union(bounds);
      const restingGeometry = originalGeometry.get(node) || geometry;
      if (!restingGeometry.boundingBox) restingGeometry.computeBoundingBox();
      restingBounds.union(restingGeometry.boundingBox.clone().applyMatrix4(node.matrixWorld));
    });
  }
  if (restingBounds.isEmpty()) restingBounds.copy(bodyBounds).union(toolBounds);
  return { restingBounds, bodyBounds, toolBounds, bodyPoints, toolPoints };
}

function fitMeshPreview(camera, samples, anchor, padding, minimumDistance, toolPadding = padding) {
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
  const backward = new THREE.Vector3(0, 0, 1).applyQuaternion(camera.quaternion);
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom;
  const tanH = tanV * camera.aspect;
  if (!(tanV > 0 && tanH > 0)) throw new Error('Invalid avatar camera projection.');
  const projected = [];
  let minimum = Math.max(minimumDistance, camera.near * 2);
  let distance = minimum;
  for (const [points, margin] of [[samples.bodyPoints, padding], [samples.toolPoints, toolPadding]]) {
    for (const point of points) {
      const offset = point.clone().sub(anchor);
      const x = offset.dot(right), y = offset.dot(up), depth = offset.dot(backward);
      const slope = tanH / margin;
      projected.push({ x, depth, slope });
      minimum = Math.max(minimum, Math.abs(y) * margin / tanV + depth, depth + camera.near * 2);
      distance = Math.max(distance, Math.abs(x) / slope + depth, minimum);
    }
  }
  const horizontalRange = distance => {
    let left = -Infinity, right = Infinity;
    for (const point of projected) {
      const halfWidth = (distance - point.depth) * point.slope;
      left = Math.max(left, point.x - halfWidth);
      right = Math.min(right, point.x + halfWidth);
    }
    return { left, right };
  };
  // Let an off-center tool use the space beside the avatar before zooming
  // out. Keep the body's vertical aim and the camera's viewing angle intact.
  let lower = minimum, upper = distance;
  for (let i = 0; i < 24; i++) {
    const middle = (lower + upper) / 2;
    const range = horizontalRange(middle);
    if (range.left <= range.right) upper = middle;
    else lower = middle;
  }
  const range = horizontalRange(upper);
  const shift = THREE.MathUtils.clamp(0, range.left, range.right);
  return { target: anchor.clone().addScaledVector(right, shift), distance: upper };
}

function classicFrameDistance(camera, bounds) {
  // Preserve the original export sizing formula (unused/avatar -1.html).
  const size = bounds.getSize(new THREE.Vector3());
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const tanH = tanV * camera.aspect;
  return Math.max(size.y / (2 * tanV), size.x / (2 * tanH)) * 1.25;
}


function resolveGlbPath(name = "avatar") {
return `./content/gltf/${name}.glb`;
}

// ── External character models (Characters/<Name>/avatar.glb + face.png +
// Thumbnail.png), scanned by main.js and picked in Settings > Character
// Model. Kept separate from resolveGlbPath() above, which stays pointed at
// the bundled ./content/gltf models used for ThumbnailRenderer and as the
// instant placeholder shown while this list is still loading. ──────────────
let externalCharacterModels = [];

async function loadExternalCharacterModels() {
if (window.launcherAPI && window.launcherAPI.getCharacterModels) {
  try {
    externalCharacterModels = await window.launcherAPI.getCharacterModels();
  } catch (e) {
    console.warn('[AvatarRenderer] Failed to load character models:', e);
    externalCharacterModels = [];
  }
}
return externalCharacterModels;
}

// Resolves a Settings > Character Model selection to a { glbUrl, faceUrl,
// thumbnailUrl } record. Falls back to the bundled ./content/gltf/avatar.glb
// for "Default" if no real Characters/Default folder exists yet (fresh
// install), and to ./content/gltf/<name>.glb for anything else unmatched --
// same behavior resolveGlbPath() always had.
function resolveCharacterModel(name = "Default") {
  const found = externalCharacterModels.find(m => m.id === name);
  if (found && found.glbUrl) return found;
  const bundledName = name === 'Default' ? 'avatar' : name;
  return {
    id: name,
    glbUrl: `./content/gltf/${bundledName}.glb`,
    faceUrl: (found && found.faceUrl) || null,
    thumbnailUrl: (found && found.thumbnailUrl) || null,
    renderUrl: (found && found.renderUrl) || null // Ensure JSON URL passes through!
  };
}

// ── AVATAR VIEWER TUNING ────────────────────────────────────────────────────
const AVATAR_VIEWER_CONFIG = {

  material: {
    roughness: 1.0,
    metalness: 0.0,
  },
  lighting: {

    ambient:  { intensity: 1 },
    key:      { intensity: 2.0, position: [2, 4, 3] },
    fill:     { intensity: 0.7, position: [-2, 2, -2] },
  },
  camera: {
    defaultAngle:  Math.PI / 9,
    defaultRadius: 4.0,
    defaultY:      2.5,
    targetY:       1.2,
    thumbnailRadius: 3.5,
  },
  // GLB files keep node rotations as quaternions. This detector measures the
  // head node so accessories can inherit its rotation without rotating the
  // head itself. A character's render.json can override these values with a
  // `headRotation` block, for example:
  // { "headRotation": { "matchAccessories": true } }
  headRotation: {
    enabled: true,
    matchAccessories: true,
    reference: 'model', // 'model' or 'parent'
    nodeName: '',       // optional exact GLB node/bone name
  },
};

// ── Body-part mesh name mapping ───────────────────────────────────────────────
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

// ── Which `this.meshes` part-keys the 3D camera focuses on per wearable slot ──
// Used by _computeFocusBox() to re-aim the orbit target at the relevant
// body region right after an equip (face -> head, shirt -> torso, pants ->
// legs). Hats aren't listed here -- their focus box comes straight from the
// loaded hat model itself (see _computeFocusBox).
const FOCUS_PART_KEYS = {
  tool:  ['rightarm', 'righthand'],
  head:  ['head'],
  face:  ['head'],
  shirt: ['torso', 'leftarm', 'rightarm'],
  tshirt: ['torso'],
  pants: ['leftleg', 'rightleg'],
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

// ── Auto-frame constants ──────────────────────────────────────────────────────
// Preview/download padding and PNG options are in AVATAR_FRAMING above.
const AUTO_FRAME_MIN_DIST  = 2.0;
const AUTO_FRAME_LERP      = 0.06;
const AUTO_FRAME_EPS       = 0.0005; // snap once this close so the lerp stops "changing" forever

// Default camera position (used when returning from 3D mode) — see
// AVATAR_VIEWER_CONFIG.camera near the top of this file to change these.
const DEFAULT_CAM_ANGLE  = AVATAR_VIEWER_CONFIG.camera.defaultAngle;
const DEFAULT_CAM_RADIUS = AVATAR_VIEWER_CONFIG.camera.defaultRadius;
const DEFAULT_CAM_Y      = AVATAR_VIEWER_CONFIG.camera.defaultY;
const DEFAULT_TARGET_Y   = AVATAR_VIEWER_CONFIG.camera.targetY;

// Catalog thumbnails use a tighter crop than the live viewer's default reset
// distance (DEFAULT_CAM_RADIUS) — closer to how a "profile picture" style
// shot should look, matching the reference thumbnail Vadim provided.
// This is an estimate based on that reference image, not a measured value —
// tune it if the crop is too tight/loose once you see real renders.
const THUMBNAIL_CAM_RADIUS = AVATAR_VIEWER_CONFIG.camera.thumbnailRadius;

// ── Shared path helpers (used by AvatarRenderer3D and ThumbnailRenderer) ───────
function toFileUrl(rawPath) {
const p = rawPath.replace(/\\/g, '/');
const encoded = p.split('/').map((seg, i) => {
  if (seg === '' || (i === 0 && /^[A-Za-z]:$/.test(seg))) return seg;
  return encodeURIComponent(seg);
}).join('/');
if (encoded.startsWith('file:')) return encoded;
return 'file:///' + encoded.replace(/^\/+/, '');
}

function catalogFilePath(subfolder, filename) {
if (window.CatalogFS) {
  try {
    const root = window.CatalogFS.getRoot();
    const base = root + '/PlayerData/catalog/' + subfolder + '/' + filename;
    return toFileUrl(base);
  } catch (e) {}
}
return '../PlayerData/catalog/' + subfolder + '/' + filename;
}

// Kills the white fringing/outline that shows up around UV islands on
// almost every catalog texture (body atlas, hat PNGs, clothing decals).
// Two separate causes, both fixed here:
//   1. Mipmapping: three.js's default trilinear filtering averages a UV
//      island's edge pixels together with whatever sits next to it in the
//      atlas (usually flat white padding), so anything more than a couple
//      units from the camera gets a pale halo baked into the mip level.
//      Disabling mipmaps entirely removes that averaging.
//   2. Alpha-cutout edges: overlay decals (face/shirt/pants) are drawn
//      against a white canvas in the source art, so the anti-aliased rim
//      pixels are semi-transparent *and* white. A low alphaTest lets those
//      half-transparent white pixels render, producing a light outline
//      around the decal. Raising alphaTest past that ramp cuts the edge
//      off cleanly instead of blending it in.
// Pass { mipmaps: true, renderer } for textures where fine interior detail
// (eyes, mouth, eyebrows) matters more than a perfectly crisp cutout edge —
// currently just the face. Disabling mipmaps entirely (the default path
// below) fixes the white fringe but forces the GPU to sample raw texels
// with no averaging when the mesh is smaller on screen than the texture,
// which reads as fine detail breaking up into a "pixelated"/shimmering
// mess. Mipmapped mode fixes the SAME fringe a different way — premultiplied
// alpha makes transparent, white-padded edge pixels contribute ~zero to the
// averaged mip color instead of a pale halo — so detail stays smooth at any
// distance instead of aliasing.
function fixTextureEdges(tex, { mipmaps = false, renderer } = {}) {
if (!tex) return tex;
tex.wrapS = THREE.ClampToEdgeWrapping;
tex.wrapT = THREE.ClampToEdgeWrapping;
if (mipmaps) {
  tex.generateMipmaps  = true;
  tex.minFilter        = THREE.LinearMipmapLinearFilter;
  tex.magFilter         = THREE.LinearFilter;
  tex.premultiplyAlpha = true;
  if (renderer) tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
} else {
  tex.generateMipmaps = false;
  tex.minFilter  = THREE.LinearFilter;
  tex.magFilter  = THREE.LinearFilter;
}
tex.needsUpdate = true;
return tex;
}
// alphaTest for cutout decals — see point 2 above. 0.01 (the old value)
// let the white-fringed anti-aliased rim through. A hard 0.5 cutoff removed
// the fringe, but alphaTest doesn't blend low-alpha pixels dimly — it
// discards them outright below the threshold. That silently broke any
// shirt/pants art with genuinely translucent parts (mesh fabric, glass,
// a sheer layer): those pixels just vanished instead of rendering
// see-through. Now that the fringe is handled via mipmaps + premultiplied
// alpha (see fixTextureEdges) instead of disabling mipmaps, both slots can
// use the same low cutoff — it only needs to catch fully-transparent
// padding, not partial transparency.
const BODY_DECAL_ALPHA_TEST = 0.01;
const FACE_ALPHA_TEST = 0.01;

// Scales a loaded GLB so its largest dimension is 2.4 units, centers it on
// X/Z, and drops it so its feet sit at y=0. Used by both the live avatar
// viewport (AvatarRenderer3D._fitModel) and ThumbnailRenderer, so a
// thumbnail's character is sized/positioned identically to the live one.
function fitModelToView(model) {
const box   = new THREE.Box3().setFromObject(model);
const size  = box.getSize(new THREE.Vector3());
const scale = 2.4 / Math.max(size.x, size.y, size.z);
model.scale.setScalar(scale);
box.setFromObject(model);
model.position.sub(box.getCenter(new THREE.Vector3()));
box.setFromObject(model);
model.position.y -= box.min.y;
return scale;
}

// ── Roblox-style viewer constants ──────────────────────────────────────────────
const ZOOM_STEP              = 0.35;   // distance change per wheel notch
const ZOOM_MIN_DIST          = 1.2;    // closest the user can zoom in
const ZOOM_MAX_DIST          = 9.0;    // furthest the user can zoom out
const ZOOM_OFFSET_MIN        = -3.5;   // clamp on the manual zoom offset itself
const ZOOM_OFFSET_MAX        = 5.0;
const AUTO_ROTATE_SPEED      = 2;    // OrbitControls autoRotateSpeed units
const AUTO_ROTATE_RESUME_MIN = 2000;   // ms — resumes spinning 2-3s after release
const AUTO_ROTATE_RESUME_MAX = 3000;
// Auto-spin means the camera is *always* genuinely moving, which means
// _animate() below always has something to redraw -- so as long as this is
// on, 3D mode never actually goes idle/resource-cheap. Off by default so 3D
// mode is fully static (and render-free) except while you're dragging it.
const ENABLE_AUTO_ROTATE     = true;

// ── Ambient occlusion (character viewport only — NOT used by ThumbnailRenderer) ──
// Screen-space AO via SSAOPass, composited through EffectComposer. This is a
// per-instance toggle (AvatarRenderer3D.setAOEnabled) rather than a global
// flag so it can be wired up to a settings.html checkbox later; defaults to
// on until that setting exists.
const AO_ENABLED_DEFAULT = false;
const AO_INTENSITY       = 1.5;   // bumped up from 1 for a more noticeable contact shadow; original 2 turned every box seam into a hard ink line, so stopping short of that
const AO_KERNEL_RADIUS   = 0.12;  // bumped up from 0.08 for slightly wider reach; original 0.22 was too large for a blocky low-poly model, sampling across whole limb widths instead of tight corners
const AO_MIN_DISTANCE    = 0.0008;
const AO_MAX_DISTANCE    = 0.026;  // bumped up from 0.02 to extend the darkening a bit further from seams, still short of the original 0.035 band effect
const AO_MSAA_SAMPLES    = 8;
const MAX_RENDER_PIXEL_RATIO = 2;

// ── Renderer ──────────────────────────────────────────────────────────────────
class AvatarRenderer3D {
constructor(containerEl) {
  this.container        = containerEl;
  this.meshes           = {};
  this.overlays         = {};
  this._tshirtMeshes    = [];
  this.hatModels        = [];
  // Which hat name is currently equipped in each slot, and a per-slot load
  // generation counter -- lets _applyWearables() leave an unchanged hat
  // slot completely alone instead of tearing it down and reloading it on
  // every wearable apply (see _applyWearables() for why that mattered).
  this._equippedHatSlots = emptyHatSlots('');
  this._hatSlotTokens    = emptyHatSlots(0);
  this._hatLimit         = 3;
  // Which slot (if any) the 3D orbit target should focus on next time
  // _computeFraming() runs -- 'face' | 'shirt' | 'pants' | 'hat1'..'hat10' |
  // null. Set by the UI right before an equip; cleared on unequip
  // or model swap so framing falls back to the whole-avatar midpoint.
  this._focusSlot        = null;
  // True after an unequip in 3D: keep the orbit point exactly where it is
  // instead of falling back to the whole-avatar center.
  this._holdFocus        = false;
  this.model            = null;
  this.texLoader        = new THREE.TextureLoader();
  this.gltfLoader       = new GLTFLoader();
  this._usingFallback   = false;
  this.defaultFacePath  = './content/img/face.png';
  this._pendingOverlays = null;
  this._loadRequestId   = 0; // guards against overlapping GLB loads — see _loadAvatar()
  this._modelLoading = false;
  this._outfitLoads = new Set();
  this._headReplacement = null;
  this._toolEquipment = null;

  // Auto-frame state
  this._targetCamDist   = 4.0;
  this._targetCamY      = 1.2;
  this._currentCamDist  = 4.0;
  this._currentCamY     = 1.2;

  // 3D viewer
  this._userZoomOffset       = 0;    // manual zoom added on top of auto-frame distance
  this._autoRotateResumeTimer = null;

  // 2D/3D mode state
  this._is3D            = false;
  this._renderPending   = false;

  // Background state
  this._bgMode          = 'image'; // 'glb' | 'image'
  this._bgImageTexture  = null;
  this._bgModel         = null;
  this._bgImageName    = null;

  // Ambient occlusion — see setAOEnabled(); off/on only affects this live
  // character viewport, catalog thumbnails never run AO.
  // Effective on/off is an AND of two independent flags:
  //   _aoSettingsEnabled — the user's global settings.html toggle
  //   _aoConfigEnabled   — this character's render.json "ao.enabled"
  // Either one being off means AO stays off, regardless of the other or
  // of load order (setAOEnabled() and _applyConfig() can fire in either
  // sequence and must never stomp on each other's flag).
  this._aoSettingsEnabled = AO_ENABLED_DEFAULT;
  this._aoConfigEnabled   = true; // no config loaded yet — don't restrict
  this._aoEnabled        = this._aoSettingsEnabled && this._aoConfigEnabled;
  this._aoIntensity      = AO_INTENSITY;
  // Per-character overrides for these three land via render.json's "ao"
  // block (see _getAOConfig/_applyConfig); msaaSamples/pixel ratio stay
  // global consts since the composer target is built in _initScene(),
  // before activeConfig has even been fetched.
  this._aoKernelRadius   = AO_KERNEL_RADIUS;
  this._aoMinDistance    = AO_MIN_DISTANCE;
  this._aoMaxDistance    = AO_MAX_DISTANCE;
  // Incremented every time applyPlayerData() kicks off a new wearable load.
  // Lets an in-flight load detect it's been superseded and avoid stomping
  // on a newer one when it finally resolves.
  this._loadToken = 0;

  this.activeConfig = null;
  this.headRotationInfo = null;

  this._initScene();
  this._loadAvatar();
  this._animate();
}

_initScene() {
  const w = this.container.clientWidth  || 150;
  const h = this.container.clientHeight || 220;

  this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  this.renderer.setPixelRatio(this._getRenderPixelRatio());
  this.renderer.setSize(w, h);
  this.renderer.outputColorSpace  = THREE.SRGBColorSpace;
  this.renderer.shadowMap.enabled = false; // disabled in 2D mode by default
  this.renderer.shadowMap.type    = THREE.PCFSoftShadowMap;
  this.container.appendChild(this.renderer.domElement);

  this.scene  = new THREE.Scene();
  this.scene.background = null;
  this.camera = new THREE.PerspectiveCamera(40, w / h, 0.01, 200);

  const LIT = AVATAR_VIEWER_CONFIG.lighting;
  
  // Track lights individually so _applyConfig can edit their intensity directly
  this._ambientLight = new THREE.AmbientLight(0xffffff, LIT.ambient.intensity);
  this.scene.add(this._ambientLight);

  // Key light — casts shadows (only active in 3D mode)
  this._keyLight = new THREE.DirectionalLight(0xffffff, LIT.key.intensity);
  this._keyLight.position.set(...LIT.key.position);
  this._keyLight.castShadow              = true;
  this._keyLight.shadow.mapSize.width    = 256;
  this._keyLight.shadow.mapSize.height   = 256;
  this._keyLight.shadow.camera.near      = 0.5;
  this._keyLight.shadow.camera.far       = 20;
  this._keyLight.shadow.camera.left      = -3;
  this._keyLight.shadow.camera.right     = 3;
  this._keyLight.shadow.camera.top       = 5;
  this._keyLight.shadow.camera.bottom    = -1;
  this._keyLight.shadow.bias             = -0.001;
  this.scene.add(this._keyLight);

  this._fillLight = new THREE.DirectionalLight(0xffffff, LIT.fill.intensity);
  this._fillLight.position.set(...LIT.fill.position);
  this.scene.add(this._fillLight);

  // ── Post-processing (AO) ───────────────────────────────────────────────
  // Composer always runs; when AO is toggled off we just skip the SSAO
  // pass (composer.render() with a disabled pass ≈ a plain render), so
  // there's one render path instead of branching every frame.
  this.composerTarget = new THREE.WebGLRenderTarget(w, h, {
    samples: AO_MSAA_SAMPLES,
  });
  this.composer   = new EffectComposer(this.renderer, this.composerTarget);
  this.composer.setPixelRatio(this._getRenderPixelRatio());
  this.renderPass = new RenderPass(this.scene, this.camera);
  this.composer.addPass(this.renderPass);

  this.ssaoPass = new SSAOPass(this.scene, this.camera, w, h);
  this.ssaoPass.output       = SSAOPass.OUTPUT.Default;
  this.ssaoPass.enabled      = this._aoEnabled;
  this._applyAOSettings();
  this.composer.addPass(this.ssaoPass);

  // Restores correct sRGB/tone-mapping output after the composer's
  // intermediate (linear) render targets — required since three r152+.
  this.outputPass = new OutputPass();
  this.composer.addPass(this.outputPass);

  // ── Transparent shadow-catcher plane ──────────────────────────────────
  const planeGeo = new THREE.PlaneGeometry(6, 6);
  const planeMat = new THREE.ShadowMaterial({ opacity: 0.35, transparent: true });
  this._shadowPlane            = new THREE.Mesh(planeGeo, planeMat);
  this._shadowPlane.rotation.x = -Math.PI / 2;
  this._shadowPlane.position.y = 0;
  this._shadowPlane.receiveShadow = false; // off in 2D by default
  this.scene.add(this._shadowPlane);

  this.controls = new OrbitControls(this.camera, this.renderer.domElement);

  // Widened so the user's manual zoom (ZOOM_MIN_DIST/MAX_DIST) isn't clamped
  // back down by OrbitControls' own internal distance clamp on every update().
  this.controls.minDistance   = ZOOM_MIN_DIST;
  this.controls.maxDistance   = ZOOM_MAX_DIST;
  this.controls.minPolarAngle = Math.PI * 0.15;
  this.controls.maxPolarAngle = Math.PI * 0.80;
  this.controls.target.set(0, DEFAULT_TARGET_Y, 0);

  this.characterRotation = true;
  this.cameraSlide       = true;

  this.controls.mouseButtons = {
    LEFT:   THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.ROTATE,
    RIGHT:  THREE.MOUSE.PAN,
  };
  this.controls.enableZoom   = false; // zoom handled manually (see wheel listener below)
  this.controls.enablePan    = false; // pan handled manually (right-mouse slide below)
  this.controls.enableRotate = false; // locked in 2D mode by default

  // Roblox-style auto-spin — OrbitControls only applies this when the user
  // isn't actively dragging (state === NONE), so it naturally pauses during
  // a manual rotate and we layer the 2-3s resume delay on top of that.
  this.controls.autoRotate      = false;
  this.controls.autoRotateSpeed = AUTO_ROTATE_SPEED;

  this.controls.addEventListener('start', () => this._onOrbitInteractionStart());
  this.controls.addEventListener('end',   () => this._onOrbitInteractionEnd());
  // Covers manual dragging/orbiting in 3D mode -- anything OrbitControls
  // itself moves (not just our own auto-frame lerp) needs to mark a render
  // as pending too, now that 3D mode no longer renders unconditionally.
  this.controls.addEventListener('change', () => { this._renderPending = true; });

  // Prevent browser context menu on right-click
  this.renderer.domElement.addEventListener('contextmenu', e => e.preventDefault());

  // ── Scroll-wheel zoom (only active in 3D mode) ─────────────────────────
  this.renderer.domElement.addEventListener('wheel', e => {
    if (!this._is3D) return;
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    this._userZoomOffset = THREE.MathUtils.clamp(
      this._userZoomOffset + dir * ZOOM_STEP,
      ZOOM_OFFSET_MIN,
      ZOOM_OFFSET_MAX
    );
  }, { passive: false });

  // ── Custom right-mouse slide (only active in 3D mode) ─────────────────
  let _rightDragging = false;
  let _rightPrevX = 0, _rightPrevY = 0;
  const PAN_SPEED = 0.004;

  this.renderer.domElement.addEventListener('mousedown', e => {
    if (e.button !== 2 || !this.cameraSlide || !this._is3D) return;
    _rightDragging = true;
    _rightPrevX = e.clientX;
    _rightPrevY = e.clientY;
    this._onOrbitInteractionStart();
  });

  window.addEventListener('mousemove', e => {
    if (!_rightDragging) return;
    const dx = e.clientX - _rightPrevX;
    const dy = e.clientY - _rightPrevY;
    _rightPrevX = e.clientX;
    _rightPrevY = e.clientY;

    const right = new THREE.Vector3();
    right.crossVectors(
      this.camera.getWorldDirection(new THREE.Vector3()),
      new THREE.Vector3(0, 1, 0)
    ).normalize();

    const dist   = this.camera.position.distanceTo(this.controls.target);
    const scale  = dist * PAN_SPEED;
    const offset = new THREE.Vector3();
    offset.addScaledVector(right, -dx * scale);
    offset.y += dy * scale;

    this.camera.position.add(offset);
    this.controls.target.add(offset);
    // Keep the fitted horizontal target in sync too, so auto-framing does
    // not pull a manual right-drag back to its previous X/Z position.
    if (this._previewFrameTarget) this._previewFrameTarget.add(offset);
    this._renderPending = true;

    // Keep the auto-frame Y baseline in sync with the manual pan, otherwise
    // _updateAutoFrame() lerps controls.target.y back toward the old
    // item-height framing every frame and vertical panning never sticks.
    this._currentCamY += offset.y;
    this._targetCamY  += offset.y;
  });

  window.addEventListener('mouseup', e => {
    if (e.button === 2) {
      if (_rightDragging) this._onOrbitInteractionEnd();
      _rightDragging = false;
    }
  });

  this._resetCamera();
  this.controls.update();
}

_getMaterialConfig() {
  const defaultMat = AVATAR_VIEWER_CONFIG.material;
  if (this.activeConfig && this.activeConfig.material) {
    return {
      roughness: this.activeConfig.material.roughness !== undefined ? this.activeConfig.material.roughness : defaultMat.roughness,
      metalness: this.activeConfig.material.metalness !== undefined ? this.activeConfig.material.metalness : defaultMat.metalness
    };
  }
  return defaultMat;
}

_getAOConfig() {
  const ao = (this.activeConfig && this.activeConfig.ao) || {};
  return {
    enabled:      ao.enabled      !== undefined ? ao.enabled      : AO_ENABLED_DEFAULT,
    intensity:    ao.intensity    !== undefined ? ao.intensity    : AO_INTENSITY,
    kernelRadius: ao.kernelRadius !== undefined ? ao.kernelRadius : AO_KERNEL_RADIUS,
    minDistance:  ao.minDistance  !== undefined ? ao.minDistance  : AO_MIN_DISTANCE,
    maxDistance:  ao.maxDistance  !== undefined ? ao.maxDistance  : AO_MAX_DISTANCE,
  };
}

_getAOConfig() {
  const ao = (this.activeConfig && this.activeConfig.ao) || {};
  return {
    // Default true (not AO_ENABLED_DEFAULT): a character with no "ao" block,
    // or no "enabled" key, should not restrict anything — it just defers to
    // the user's settings toggle. Only an *explicit* false in the JSON should
    // force AO off for that character.
    enabled:      ao.enabled      !== undefined ? ao.enabled      : true,
    intensity:    ao.intensity    !== undefined ? ao.intensity    : AO_INTENSITY,
    kernelRadius: ao.kernelRadius !== undefined ? ao.kernelRadius : AO_KERNEL_RADIUS,
    minDistance:  ao.minDistance  !== undefined ? ao.minDistance  : AO_MIN_DISTANCE,
    maxDistance:  ao.maxDistance  !== undefined ? ao.maxDistance  : AO_MAX_DISTANCE,
  };
}

// Recomputes the effective on/off state from the two independent flags
// and pushes it to the SSAO pass. Call this after either flag changes.
_updateEffectiveAOEnabled() {
  this._aoEnabled = this._aoSettingsEnabled && this._aoConfigEnabled;
  if (this.ssaoPass) {
    this.ssaoPass.enabled = this._aoEnabled;
    this._applyAOSettings();
  }
  this._renderPending = true;
}

_applyConfig() {
  const cfg = this.activeConfig || {};
  const LIT = cfg.lighting || AVATAR_VIEWER_CONFIG.lighting;

  const aoCfg = this._getAOConfig();
  this._aoConfigEnabled = aoCfg.enabled;
  this._aoIntensity     = aoCfg.intensity;
  this._aoKernelRadius  = aoCfg.kernelRadius;
  this._aoMinDistance   = aoCfg.minDistance;
  this._aoMaxDistance   = aoCfg.maxDistance;
  this._updateEffectiveAOEnabled(); // combines with _aoSettingsEnabled, applies

  // Apply custom lighting configurations securely over default parameters
  if (this._ambientLight) {
    this._ambientLight.intensity = LIT.ambient ? LIT.ambient.intensity : AVATAR_VIEWER_CONFIG.lighting.ambient.intensity;
    if (LIT.ambient && LIT.ambient.color) this._ambientLight.color.set(LIT.ambient.color);
    else this._ambientLight.color.set(0xffffff);
  }
  if (this._keyLight) {
    this._keyLight.intensity = LIT.key ? LIT.key.intensity : AVATAR_VIEWER_CONFIG.lighting.key.intensity;
    const keyPos = LIT.key && LIT.key.position ? LIT.key.position : AVATAR_VIEWER_CONFIG.lighting.key.position;
    this._keyLight.position.set(...keyPos);
    if (LIT.key && LIT.key.color) this._keyLight.color.set(LIT.key.color);
    else this._keyLight.color.set(0xffffff);
  }
  if (this._fillLight) {
    this._fillLight.intensity = LIT.fill ? LIT.fill.intensity : AVATAR_VIEWER_CONFIG.lighting.fill.intensity;
    const fillPos = LIT.fill && LIT.fill.position ? LIT.fill.position : AVATAR_VIEWER_CONFIG.lighting.fill.position;
    this._fillLight.position.set(...fillPos);
    if (LIT.fill && LIT.fill.color) this._fillLight.color.set(LIT.fill.color);
    else this._fillLight.color.set(0xffffff);
  }

  if (this.model) {
    const matCfg = this._getMaterialConfig();
    this.model.traverse(node => {
      if (node.userData.catalogPbr || node.userData.catalogHeadPbr) return;
      if (node.isMesh && node.material) {
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        mats.forEach(m => {
          if (m.isMeshStandardMaterial) {
            m.roughness = matCfg.roughness;
            m.metalness = matCfg.metalness;
            m.needsUpdate = true;
          }
        });
      }
    });

    this.hatModels.forEach(hat => {
      hat.traverse(node => {
        if (node.userData.catalogPbr) return;
        if (node.isMesh && node.material) {
          const mats = Array.isArray(node.material) ? node.material : [node.material];
          mats.forEach(m => {
            if (m.isMeshStandardMaterial) {
              m.roughness = matCfg.roughness;
              m.metalness = matCfg.metalness;
              m.needsUpdate = true;
            }
          });
        }
      });
    });
  }

  this._resetCamera();
  this._syncDownloadTooltip();
}

// ── Pause/resume auto-spin around user interaction ───────────────────────
_onOrbitInteractionStart() {
  if (!this._is3D) return;
  if (this._autoRotateResumeTimer) {
    clearTimeout(this._autoRotateResumeTimer);
    this._autoRotateResumeTimer = null;
  }
  this.controls.autoRotate = false;
}

_onOrbitInteractionEnd() {
  if (!this._is3D) return;
  if (this._autoRotateResumeTimer) clearTimeout(this._autoRotateResumeTimer);
  if (!ENABLE_AUTO_ROTATE) return; // stay idle/static instead of scheduling a resume-spin
  const delay = AUTO_ROTATE_RESUME_MIN + Math.random() * (AUTO_ROTATE_RESUME_MAX - AUTO_ROTATE_RESUME_MIN);
  this._autoRotateResumeTimer = setTimeout(() => {
    this._autoRotateResumeTimer = null;
    if (this._is3D) this.controls.autoRotate = true;
  }, delay);
}

// ── Reset camera to default position ─────────────────────────────────────
_resetCamera() {
  this._previewFrameTarget = null;
  this._classicFrame = null;
  // Ensure default polar limits are reset 
  this.controls.minPolarAngle = Math.PI * 0.15;
  this.controls.maxPolarAngle = Math.PI * 0.80;

  const camConfig = (this.activeConfig && this.activeConfig.camera) ? this.activeConfig.camera : {};
  
  const targetFov = camConfig.fov !== undefined ? camConfig.fov : 40;
  const targetZoom = camConfig.zoomIn !== undefined ? camConfig.zoomIn : 1.0;

  if (this.camera.fov !== targetFov || this.camera.zoom !== targetZoom) {
      this.camera.fov = targetFov;
      this.camera.zoom = targetZoom;
      this.camera.updateProjectionMatrix();
  }

  // Set the camera up using JSON vectors, respecting absolute vectors if provided
  if (camConfig.position) {
      const pos = camConfig.position;
      const rot = camConfig.rotation;
      const tgt = camConfig.target;
      const zoom = camConfig.zoom || 1.0; 

      if (pos) {
          this.camera.position.set(pos.x, pos.y, pos.z);
          
          if (rot) {
              this.camera.rotation.set(rot.x * Math.PI/180, rot.y * Math.PI/180, rot.z * Math.PI/180);
          }

          if (tgt) {
              this.controls.target.set(tgt.x, tgt.y, tgt.z);
              this.camera.lookAt(this.controls.target);
          } else if (rot) {
              const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
              this.controls.target.copy(this.camera.position).add(forward.multiplyScalar(5));
          } else {
              this.controls.target.set(0, DEFAULT_TARGET_Y, 0);
              this.camera.lookAt(this.controls.target);
          }

          this._currentCamDist = this.camera.position.distanceTo(this.controls.target) / zoom;
          this._currentCamY = this.controls.target.y;
          this._targetCamDist = this._currentCamDist;
          this._targetCamY = this._currentCamY;
          this._userZoomOffset = 0;
          
          const dir = this.camera.position.clone().sub(this.controls.target).normalize();
          this.camera.position.copy(this.controls.target.clone().add(dir.multiplyScalar(this._currentCamDist)));

          this.controls.update();
          this._twoDCamera = this.camera.clone();
          this._twoDTarget = this.controls.target.clone();
          return;
      }
  }

  // --- NEW OFFSET LOGIC ---
  const tOff = camConfig.targetOffset || {x: 0, y: 0, z: 0};
  const cOff = camConfig.cameraOffset || {x: 0, y: 0, z: 0};

  this.controls.target.set(
    (tOff.x || 0), 
    DEFAULT_TARGET_Y + (tOff.y || 0), 
    (tOff.z || 0)
  );

  this.camera.position.set(
    (Math.sin(DEFAULT_CAM_ANGLE) * DEFAULT_CAM_RADIUS) + (cOff.x || 0),
    DEFAULT_CAM_Y + (cOff.y || 0),
    (Math.cos(DEFAULT_CAM_ANGLE) * DEFAULT_CAM_RADIUS) + (cOff.z || 0)
  );

  this._currentCamDist = this.camera.position.distanceTo(this.controls.target);
  this._currentCamY    = this.controls.target.y;
  this._targetCamDist  = this._currentCamDist;
  this._targetCamY     = this._currentCamY;
  this._userZoomOffset = 0;
  this.controls.update();
  this._twoDCamera = this.camera.clone();
  this._twoDTarget = this.controls.target.clone();
}

loadBackground(name = "background") {
  const path = `./content/gltf/${name}.glb`;

  // Don't reload if this background is already loaded
  if (this._bgModel && this._bgModelName === name) {
    this._bgMode = 'glb';
    this.scene.background = null;
    this._bgModel.visible = this._is3D;
    return;
  }

  if (this._bgModel) {
    this.scene.remove(this._bgModel);
    this._bgModel = null;
  }

  this.gltfLoader.load(path,
    (gltf) => {
      this._bgModel = gltf.scene;
      this._bgModelName = name;

      this._bgModel.traverse(node => {
        if (!node.isMesh) return;
        node.castShadow = false;
        node.receiveShadow = true;
      });

      const bgScale = this._avatarScale || 1;
      this._bgModel.scale.setScalar(bgScale);

      this._bgModel.visible = this._is3D;
      this.scene.add(this._bgModel);
      this._bgModel.renderOrder = -1;

      // Only show it if GLB mode is currently selected
      if (this._bgMode === 'glb') {
        this.scene.background = null;
        this._bgModel.visible = this._is3D;
      }
    },
    undefined,
    (err) => console.warn('[AvatarRenderer] Background GLB failed:', err)
  );
}

  loadBackgroundImage(name = "background") {
  const path = `./content/img/${name}.png`;

  // Already loaded
  if (this._bgImageTexture && this._bgImageName === name) {
    this._bgMode = 'image';
    if (this._bgModel) this._bgModel.visible = false;
    this.scene.background = this._is3D ? this._bgImageTexture : null;
    return;
  }

  this.texLoader.load(path,
    (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;

      this._bgImageTexture = tex;
      this._bgImageName = name;
      this._bgMode = 'image';

      // Hide GLB background
      if (this._bgModel) {
        this._bgModel.visible = false;
      }

      // Only display background in 3D mode
      this.scene.background = this._is3D ? tex : null;

      this._renderPending = true;
    },
    undefined,
    (err) => {
      console.warn('[AvatarRenderer] Background image failed:', path, err);
    }
  );
}

setBackgroundMode(mode, name = "background") {
if (mode === 'glb') {
  this._bgMode = 'glb';

  // Remove image background
  this.scene.background = null;

  // Hide image isn't necessary because it's a scene background,
  // but make sure the GLB is visible instead.
  if (this._bgModel) {
    this._bgModel.visible = this._is3D;
  } else {
    this.loadBackground(name);
  }

  this._renderPending = true;
  return;
}

if (mode === 'image') {
  this._bgMode = 'image';

  // Hide GLB background
  if (this._bgModel) {
    this._bgModel.visible = false;
  }

  if (this._bgImageTexture && this._bgImageName === name) {
    this.scene.background = this._is3D
      ? this._bgImageTexture
      : null;

    this._renderPending = true;
  } else {
    this.loadBackgroundImage(name);
  }

  return;
}

console.warn('[AvatarRenderer] Unknown background mode:', mode);
}

// ── Bounding box for whichever body region a wearable slot corresponds to ──
// Returns null if the slot has nothing to focus on yet (e.g. a hat that
// hasn't finished loading, or an unrecognized slot).
_computeFocusBox(slot) {
  if (/^hat\d+$/.test(slot)) {
    const hat = this.hatModels.find(h => h.userData.hatSlot === slot);
    return hat ? new THREE.Box3().setFromObject(hat) : null;
  }
  const partKeys = FOCUS_PART_KEYS[slot];
  if (!partKeys) return null;
  const box = new THREE.Box3();
  let any = false;
  partKeys.forEach(key => {
    (this.meshes[key] || []).forEach(mesh => {
      any = true;
      box.union(new THREE.Box3().setFromObject(mesh));
    });
  });
  return any ? box : null;
}

// ── Compute auto-frame target distance & vertical center ─────────────────
_computeFraming() {
  if (!this.model) return;
  this._computeClassicFraming();
  const prevTargetY = this._targetCamY;
  this.scene.updateMatrixWorld(true);
  const box = avatarBounds(this.model, this.hatModels);
  if (box.isEmpty()) return;

  // Share the same mesh fit across modes so entering 3D does not undo the
  // closer preview framing. Configured camera distances remain a minimum.
  const camConfig = this.activeConfig?.camera || {};
  const options = this._getFramingOptions();
  const samples = avatarMeshSamples(this.model, this.hatModels, this._toolEquipment?.originals || []);
  const anchor = this._normalFrameTarget(samples.restingBounds);
  let minimumDistance = AUTO_FRAME_MIN_DIST;
  if (camConfig.position) {
    const position = new THREE.Vector3(camConfig.position.x, camConfig.position.y, camConfig.position.z);
    const target = camConfig.target
      ? new THREE.Vector3(camConfig.target.x, camConfig.target.y, camConfig.target.z)
      : new THREE.Vector3(0, DEFAULT_TARGET_Y, 0);
    minimumDistance = Math.max(minimumDistance, position.distanceTo(target) / (camConfig.zoom || 1));
  }
  const fitted = fitMeshPreview(this.camera, samples, anchor, options.previewPadding, minimumDistance, options.previewToolPadding);
  this._previewFrameTarget = fitted.target;
  this._targetCamDist = fitted.distance;
  this._targetCamY = fitted.target.y;
  if (!this._is3D || camConfig.position) return;

  // Preserve focus for clothing, heads and hats, but a tool should not pull
  // the orbit target down toward its posed arm when it is equipped.
  const offsetY = camConfig.targetOffset?.y || 0;
  let focused = false;
  if (this._focusSlot && this._focusSlot !== 'tool') {
    const focusBox = this._computeFocusBox(this._focusSlot);
    if (focusBox && !focusBox.isEmpty()) {
      this._targetCamY = focusBox.getCenter(new THREE.Vector3()).y + offsetY;
      focused = true;
    }
  }
  if (!focused && this._holdFocus) this._targetCamY = prevTargetY;
}

// ── Apply camera framing — snap in 2D, lerp in 3D ───────────────────────
// The item-height auto-frame distance (_targetCamDist) stays authoritative;
// the user's scroll-wheel zoom is layered on top as an offset so equipping
// a tall hat still pushes the camera back exactly like before.
_updateAutoFrame(snap = false) {
  const t = snap ? 1.0 : AUTO_FRAME_LERP;

  const desiredDist = THREE.MathUtils.clamp(
    this._targetCamDist + this._userZoomOffset,
    ZOOM_MIN_DIST,
    Math.max(ZOOM_MAX_DIST, this._targetCamDist)
  );
  // Long tools can legitimately need more room than the manual zoom limit.
  this.controls.maxDistance = Math.max(ZOOM_MAX_DIST, this._targetCamDist);

  const prevDist = this._currentCamDist;
  const prevY    = this._currentCamY;

  this._currentCamDist = THREE.MathUtils.lerp(this._currentCamDist, desiredDist,      t);
  this._currentCamY    = THREE.MathUtils.lerp(this._currentCamY,    this._targetCamY, t);

  // Snap fully once within a hair of the target, otherwise a lerp asymptotes
  // forever and never reports "unchanged" -- which would keep forcing a
  // render every frame indefinitely even once it's visually settled.
  if (Math.abs(this._currentCamDist - desiredDist)   < AUTO_FRAME_EPS) this._currentCamDist = desiredDist;
  if (Math.abs(this._currentCamY    - this._targetCamY) < AUTO_FRAME_EPS) this._currentCamY = this._targetCamY;

  const changed = snap || this._currentCamDist !== prevDist || this._currentCamY !== prevY;

  // Translate the camera by the same amount the target just moved
  // vertically (e.g. a tall hat raising the avatar's bounding-box
  // center) *before* re-deriving `dir`. Without this, `dir` is computed
  // from the old camera position relative to the NEW target, which
  // doesn't preserve the viewing angle -- it silently re-aims the
  // camera at a different pitch every time target.y changes, which is
  // what reads as the camera "tilting down" on hat equip. Shifting the
  // camera by deltaY first keeps (camera.position - target) geometrically
  // identical to last frame, so only position changes, never rotation.
  const deltaY = this._currentCamY - prevY;
  this.camera.position.y += deltaY;

  if (this._previewFrameTarget) {
    const deltaX = this._previewFrameTarget.x - this.controls.target.x;
    const deltaZ = this._previewFrameTarget.z - this.controls.target.z;
    this.camera.position.x += deltaX;
    this.camera.position.z += deltaZ;
    this.controls.target.x = this._previewFrameTarget.x;
    this.controls.target.z = this._previewFrameTarget.z;
  }

  this.controls.target.y = this._currentCamY;

  const dir = this.camera.position.clone().sub(this.controls.target).normalize();
  this.camera.position.copy(this.controls.target.clone().add(dir.multiplyScalar(this._currentCamDist)));

  // controls.update() also advances the auto-rotate angle (when enabled and
  // the user isn't currently dragging), so rotation and zoom stay in sync.
  this.controls.update();

  return changed;
}

_loadAvatar(name = "Default") {
  // Tag this call with an ever-increasing id. If loadCharacterModel() is
  // called again before this GLB finishes downloading/parsing, the older
  // call's async callback below will see that it's no longer the latest
  // request and bail out instead of adding its (stale) model into the
  // scene on top of whatever loaded after it. Without this, two loads
  // racing (e.g. the initial default-avatar load overlapping with a
  // saved-character load from Settings) can BOTH finish and BOTH get
  // added to the scene, which looks like one character stuck inside another.
  const requestId = ++this._loadRequestId;
  if (this._headReplacement) this._headReplacement.dispose();
  this._headReplacement = null;
  if (this._toolEquipment) this._toolEquipment.dispose();
  this._toolEquipment = null;
  this._modelLoading = true;

  const modelInfo = resolveCharacterModel(name);
  this._characterInfo = modelInfo;
  const path = modelInfo.glbUrl;
  console.log('[AvatarRenderer] Loading GLB from:', path);

  // FETCH JSON DYNAMICALLY based on the active character folder instead of root dir
  let configPromise = Promise.resolve(null);
  if (modelInfo.renderUrl) {
      configPromise = fetch(modelInfo.renderUrl + '?t=' + Date.now())
          .then(r => r.json())
          .catch(err => {
              console.warn('[AvatarRenderer] Failed to load character config json:', err);
              return null;
          });
  }

  this.gltfLoader.load(path,
    async (gltf) => {
      if (requestId !== this._loadRequestId) {
        console.log('[AvatarRenderer] Stale GLB load finished — discarding:', path);
        return;
      }

      // Remove the previous model here (right before adding the new one)
      // instead of synchronously at the top of _loadAvatar, so there's no
      // window where an in-flight older load can add itself after removal.
      if (this.model) {
        this.scene.remove(this.model);
        this.model = null;
      }

      // Await the fetch resolving to capture user JSON before building scene!
      this.activeConfig = await configPromise;
      this._baseIdeal = null; // Clear auto-framer baseline for new character!
      this._classicBaseIdeal = null;

      this.model = gltf.scene;
      this._usingFallback = false;
      this._fitModel(this.model);
      this.scene.add(this.model);
      this._indexMeshes();
      this.headRotationInfo = this.inspectHeadRotation();

      const matCfg = this._getMaterialConfig();
      this.model.traverse(node => {
        if (!node.isMesh) return;
        node.castShadow    = this._is3D;
        node.receiveShadow = false;
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        mats.forEach(m => {
          if (m.isMeshStandardMaterial) {
            m.roughness = matCfg.roughness;
            m.metalness = matCfg.metalness;
            if (m.map) fixTextureEdges(m.map);
            m.needsUpdate = true;
          } else if (m.isMeshPhongMaterial || m.isMeshLambertMaterial) {
            const std = new THREE.MeshStandardMaterial({
              color:     m.color    || new THREE.Color(0xffffff),
              map:       m.map      || null,
              roughness: matCfg.roughness,
              metalness: matCfg.metalness,
            });
            if (std.map) fixTextureEdges(std.map);
            node.material = std;
          }
        });
      });
      console.log('[AvatarRenderer] All mesh names in GLB:');
      this.model.traverse(n => { if (n.isMesh) console.log(' •', n.name); });
      // Swap in this model's own face.png (if its Characters/ folder has
      // one) as the "nothing equipped" face; otherwise fall back to the
      // bundled default. _applyWearables() reads this whenever w.face is
      // empty, so it has to be set before _applyQueued() below.
      this.defaultFacePath = modelInfo.faceUrl || './content/img/face.png';
      
      this._applyConfig(); // Triggers JSON light updates and camera resets
      this._modelLoading = false;
      this._applyQueued();
      this._computeFraming();
      this._renderPending = true;
    },
    undefined,
    async (err) => {
      if (requestId !== this._loadRequestId) {
        console.log('[AvatarRenderer] Stale GLB load errored — discarding:', path);
        return;
      }
      console.warn('[AvatarRenderer] GLB load failed — using fallback boxes.', err);

      this.activeConfig = await configPromise; 
      this._baseIdeal = null; // Clear auto-framer baseline for new character!
      this._classicBaseIdeal = null;

      if (this.model) {
        this.scene.remove(this.model);
        this.model = null;
      }
      this.defaultFacePath = './content/img/face.png';
      this._buildFallback();
      this._applyConfig();
      this._modelLoading = false;
      this._applyQueued();
      this._computeFraming();
      this._renderPending = true;
    }
  );
}

loadCharacterModel(name) {
  // The new model has none of the old overlays/hats attached, but Wearables
  // itself hasn't changed — so applyPlayerData()'s "did wearables change?"
  // check would skip re-applying them, leaving hats/face/shirt/pants missing
  // until the player equips/unequips something. Clearing this forces the
  // next applyPlayerData() (fired from _applyQueued() once the new model
  // loads) to rebuild all overlays on the fresh model.
  this._lastAppliedWearables = null;
  // The old model (and every hat parented to its head bone) is about to be
  // discarded, so the slot-diffing in _applyWearables() must not think
  // those hats are still equipped and skip reloading them onto the new
  // model.
  this.hatModels.forEach(hat => { hat.removeFromParent(); disposeObject(hat); });
  this.hatModels = [];
  this._equippedHatSlots = emptyHatSlots('');
  this._holdFocus = false;
  this._focusSlot = null; // old part meshes/hat models are gone -- back to whole-avatar framing
  // Bump the load token here too, not just in applyPlayerData(). Nothing
  // else invalidates it on a character switch, so if a face/shirt/pants
  // texture load from the character we're leaving is still in flight, its
  // token still matches this._loadToken when it eventually resolves — even
  // though this.model has since become the NEW character. It then sails
  // past the staleness check in _overlayWearable() and paints the OLD
  // character's face texture onto the NEW model. Bumping here invalidates
  // any such in-flight load immediately.
  ++this._loadToken;
  this._loadAvatar(name);
}

_fitModel(model) {
  this._avatarScale = fitModelToView(model);
  const box = new THREE.Box3().setFromObject(model);
  this.controls.target.set(0, (box.max.y + box.min.y) * 0.5, 0);
  this.controls.update();
}

// Finds the node that visually represents the head.  A named bone wins over
// a mesh because hats and other head-wear are parented to that bone later.
_findHeadRotationNode() {
  if (!this.model) return null;

  const cfg = this._getHeadRotationConfig();
  if (cfg.nodeName) {
    let named = null;
    this.model.traverse(node => {
      if (!named && node.name === cfg.nodeName) named = node;
    });
    if (named) return named;
  }

  let headBone = null;
  this.model.traverse(node => {
    if (!headBone && node.isBone && /head/i.test(node.name)) headBone = node;
  });
  if (headBone) return headBone;

  const headMeshes = this.meshes && this.meshes.head;
  if (headMeshes && headMeshes.length) return headMeshes[0];

  let headNode = null;
  this.model.traverse(node => {
    if (!headNode && /head/i.test(node.name) && (node.isMesh || node.isGroup)) headNode = node;
  });
  return headNode;
}

_getHeadRotationConfig() {
  const base = AVATAR_VIEWER_CONFIG.headRotation;
  const override = this.activeConfig && this.activeConfig.headRotation;
  return { ...base, ...(override || {}) };
}

_measureHeadRotation() {
  const cfg = this._getHeadRotationConfig();
  const node = this._findHeadRotationNode();
  if (!node) return null;

  this.model.updateWorldMatrix(true, true);
  node.updateWorldMatrix(true, false);

  const headWorld = node.getWorldQuaternion(new THREE.Quaternion());
  const modelWorld = this.model.getWorldQuaternion(new THREE.Quaternion());
  const parentWorld = node.parent
    ? node.parent.getWorldQuaternion(new THREE.Quaternion())
    : modelWorld.clone();
  const referenceWorld = cfg.reference === 'parent' ? parentWorld : modelWorld;
  const relative = referenceWorld.clone().invert().multiply(headWorld).normalize();
  const w = THREE.MathUtils.clamp(Math.abs(relative.w), -1, 1);
  const angleDeg = THREE.MathUtils.radToDeg(2 * Math.acos(w));
  const euler = new THREE.Euler().setFromQuaternion(relative, 'YXZ');

  return {
    node,
    nodeName: node.name || '(unnamed)',
    angleDeg,
    xDeg: THREE.MathUtils.radToDeg(euler.x),
    yDeg: THREE.MathUtils.radToDeg(euler.y),
    zDeg: THREE.MathUtils.radToDeg(euler.z),
    relativeQuaternion: relative.clone(),
    referenceWorld,
  };
}

// Useful from DevTools while comparing character packages:
// window.avatarRenderer3D.inspectHeadRotation()
inspectHeadRotation() {
  const info = this._measureHeadRotation();
  if (!info) {
    const result = { detected: false, reason: 'No head node or bone found' };
    console.info('[AvatarRenderer] Head rotation: no head node found');
    return result;
  }
  const result = {
    detected: true,
    corrected: false,
    nodeName: info.nodeName,
    angleDeg: Number(info.angleDeg.toFixed(3)),
    xDeg: Number(info.xDeg.toFixed(3)),
    yDeg: Number(info.yDeg.toFixed(3)),
    zDeg: Number(info.zDeg.toFixed(3)),
  };
  console.info('[AvatarRenderer] Current head rotation:', result);
  return result;
}

_indexMeshes() {
  this.meshes = {};
  this.model.traverse(node => {
    if (!node.isMesh || isTShirtMesh(node)) return;
    for (const [partKey, names] of Object.entries(PART_MESH_MAP)) {
      if (names.some(n => node.name === n || node.name.toLowerCase().includes(n.toLowerCase()))) {
        (this.meshes[partKey] = this.meshes[partKey] || []).push(node);
      }
    }
  });
  console.log('[AvatarRenderer] Mapped parts:', Object.fromEntries(
    Object.entries(this.meshes).map(([k,v]) => [k, v.map(m => m.name)])
  ));
  this._resetHeadReplacement();
  this._resetToolEquipment();
  this._resetTShirtLayer();
}

_resetTShirtLayer() {
  clearTShirtLayer(this._tshirtMeshes);
  this._tshirtMeshes = prepareTShirtLayer(this.model, this._getMaterialConfig());
}

_resetToolEquipment() {
  if (this._toolEquipment) this._toolEquipment.dispose();
  this._toolEquipment = new ToolEquipment({
    model: this.model,
    meshes: this.meshes,
    gripUrl: this._characterInfo?.gripUrl,
    getRoot: () => window.CatalogFS.getRoot(),
    readDir: folder => window.CatalogFS.readDir(folder),
    toFileUrl: path => this._toFileUrl(path),
    materialConfig: this._getMaterialConfig()
  });
}

_resetHeadReplacement() {
  if (this._headReplacement) this._headReplacement.dispose();
  this._headReplacement = new HeadReplacement({
    meshes: this.meshes.head,
    getRoot: () => window.CatalogFS.getRoot(),
    readDir: folder => window.CatalogFS.readDir(folder),
    toFileUrl: path => this._toFileUrl(path)
  });
  this._lastAppliedWearables = null;
}

_buildFallback() {
  this._usingFallback = true;
  const matCfg = this._getMaterialConfig();
  const mkMat = () => new THREE.MeshStandardMaterial({ color: 0xFDEA8C, roughness: matCfg.roughness, metalness: matCfg.metalness });
  const mkBox = (w, h, d, x, y) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w,h,d), mkMat()); m.position.set(x,y,0); return m; };
  const g = new THREE.Group();
  const head = mkBox(0.50,0.50,0.50, 0.00,1.75);
  const tors = mkBox(0.60,0.70,0.40, 0.00,1.10);
  const larm = mkBox(0.20,0.60,0.20,-0.42,1.10);
  const rarm = mkBox(0.20,0.60,0.20, 0.42,1.10);
  const lleg = mkBox(0.25,0.65,0.25,-0.17,0.42);
  const rleg = mkBox(0.25,0.65,0.25, 0.17,0.42);
  [head,tors,larm,rarm,lleg,rleg].forEach(m => g.add(m));
  this.scene.add(g);
  this.model = g;
  this.meshes = { head:[head], torso:[tors], leftarm:[larm], rightarm:[rarm], leftleg:[lleg], rightleg:[rleg] };
  this._resetHeadReplacement();
  this._resetToolEquipment();
  this._resetTShirtLayer();
}

_applyQueued() {
  if (window._avatarPlayerData) this.applyPlayerData(window._avatarPlayerData);
  if (this._pendingOverlays) {
    const p = this._pendingOverlays; this._pendingOverlays = null;
    for (const [slot, name] of Object.entries(p)) this._overlayWearable(slot, name);
  }
}

// ── Public API ────────────────────────────────────────────────────────────
setHatLimit(limit) {
  const next = limit === 10 ? 10 : 3;
  if (next === this._hatLimit) return;
  this._hatLimit = next;
  this._lastAppliedWearables = null;
  if (window._avatarPlayerData) this.applyPlayerData(window._avatarPlayerData);
}

applyPlayerData(pd) {
  if (!pd) return;
  window._avatarPlayerData = pd;
  this._applyBodyColors(pd.BodyColors || {});

  const currentWearablesString = JSON.stringify(pd.Wearables || {});
  const wearablesChanged = currentWearablesString !== this._lastAppliedWearables;

  if (wearablesChanged) {
    this._lastAppliedWearables = currentWearablesString;

    // Guard against overlapping loads: if applyPlayerData() is called again
    // before this batch of wearables finishes loading, we want the OLDER
    // call's completion to be ignored rather than firing
    // a render while the newer load is still in flight.
    const loadToken = ++this._loadToken;

    // Keep export readiness tied to actual assets, without an overlay or delay.
    const assetsReady = this._applyWearables(pd.Wearables || {});
    this._outfitLoads.add(assetsReady);
    const finishOutfitLoad = () => {
      this._outfitLoads.delete(assetsReady);
      if (loadToken !== this._loadToken) return; // superseded by a newer load
      this._renderPending = true;
    };
    assetsReady.then(finishOutfitLoad, error => {
      finishOutfitLoad();
      console.warn('[AvatarRenderer] Wearables could not be loaded:', error);
    });
  } else {
    this._renderPending = true;
  }
}

set3DMode(enabled) {
  this._is3D = enabled;
  this.controls.enableRotate = enabled && this.characterRotation;
  this.controls.enableZoom   = false;
  this.controls.enablePan    = false;

  // Hide the "save as PNG" button while in 3D — capture is meant for the
  // fixed 2D pose, not an arbitrary orbited 3D camera angle.
  const downloadBtn = document.getElementById('avatarDownloadBtn');
  if (downloadBtn) downloadBtn.style.display = enabled ? 'none' : '';

  // Toggle shadows globally
  this.renderer.shadowMap.enabled          = enabled;
  this._keyLight.castShadow                = enabled;
  this._shadowPlane.receiveShadow          = false;

  // Toggle background based on selected background mode
  if (this._bgMode === 'glb') {
    this.scene.background = null;

    if (this._bgModel) {
      this._bgModel.visible = enabled;
    }
  } else if (this._bgMode === 'image') {
    if (this._bgModel) {
      this._bgModel.visible = false;
    }

    this.scene.background = enabled
      ? this._bgImageTexture
      : null;
  }

  // ── CRITICAL: Force shadow plane material to recompile ──
  if (this._shadowPlane && this._shadowPlane.material) {
    this._shadowPlane.material.needsUpdate = true;
  }

  // ── CRITICAL: Force character meshes to recompile ──
  if (this.model) {
    this.model.traverse(node => {
      if (node.isMesh) {
        node.castShadow = enabled && !node.userData.isTShirtLayer;
        
        if (node.material) {
          if (Array.isArray(node.material)) {
            node.material.forEach(m => m.needsUpdate = true);
          } else {
            node.material.needsUpdate = true;
          }
        }
      }
    });
  }

  // ── CRITICAL: Force background meshes to recompile ──
  if (this._bgModel && enabled) { // Modified to only check if enabled/visible
    this._bgModel.traverse(node => {
      if (node.isMesh && node.material) {
        if (Array.isArray(node.material)) {
          node.material.forEach(m => m.needsUpdate = true);
        } else {
          node.material.needsUpdate = true;
        }
      }
    });
  }

  // Mark shadow map for refresh
  if (enabled) this._keyLight.shadow.needsUpdate = true;

  // Sync the button UI state directly
  const worldViewBtn = document.querySelector('.worldViewBtn');
  if (worldViewBtn) {
    worldViewBtn.classList.toggle('active', enabled);
  }

  // Any focus slot left over from before the mode switch must not move the
  // orbit point -- focus is only set by equips made while in 3D.
  this._focusSlot = null;
  this._holdFocus = false;

  if (enabled) {
    // Entering 3D — compute framing from current scene state and start spinning
    this._computeFraming();
    if (this._autoRotateResumeTimer) {
      clearTimeout(this._autoRotateResumeTimer);
      this._autoRotateResumeTimer = null;
    }
    this.controls.autoRotate = ENABLE_AUTO_ROTATE;
  } else {
    // Leaving 3D — snap camera back to default position, stop spinning, reset zoom
    this.controls.autoRotate = false;
    if (this._autoRotateResumeTimer) {
      clearTimeout(this._autoRotateResumeTimer);
      this._autoRotateResumeTimer = null;
    }
    this._userZoomOffset = 0;
    this._resetCamera();
    this._computeFraming();
    this._renderPending = true; // This will trigger a re-render to hide the BG
  }
}

_applyBodyColors(bc) {
  const effectiveColors = Object.assign({}, bc);
  if (!effectiveColors.lefthand  && effectiveColors.leftarm)  effectiveColors.lefthand  = effectiveColors.leftarm;
  if (!effectiveColors.righthand && effectiveColors.rightarm) effectiveColors.righthand = effectiveColors.rightarm;

  const matCfg = this._getMaterialConfig();

  for (const [partKey, meshList] of Object.entries(this.meshes)) {
    const hex = effectiveColors[partKey];
    if (!hex || !meshList) continue;
    const color = new THREE.Color(hex);

    meshList.forEach(mesh => {
      if (mesh.userData.catalogHeadPbr) {
        this._headReplacement?.updateBaseColor(color, matCfg);
        return;
      }
      if (!mesh._skinMatCloned) {
        mesh.material = Array.isArray(mesh.material)
          ? mesh.material.map(m => m.clone())
          : mesh.material.clone();
        mesh._skinMatCloned = true;
      }
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      mats.forEach(m => {
        m.color.set(color);
        if (m.isMeshStandardMaterial) { m.roughness = matCfg.roughness; m.metalness = matCfg.metalness; }
        m.needsUpdate = true;
      });
    });
  }
}

async _applyWearables(w) {
  // Clear before awaiting heads/tools so unequipping hides the decal immediately.
  clearTShirtLayer(this._tshirtMeshes);
  // Snapshot the current load generation. Hat/overlay loads are async
  // (file scans, fetches, OBJ/MTL parsing), so a slower click can still be
  // in flight when a newer click clears hatModels/overlays out from under
  // it. Every place below that eventually mutates the scene re-checks this
  // token first and bails out if a newer _applyWearables() has since run —
  // otherwise a stale hat/overlay attaches itself after the fact and is
  // never cleaned up, permanently inflating the auto-frame bounding box
  // (that's what was making the camera creep down under spam-clicking).
  const token = this._loadToken;

  // A face overlay must be built from the equipped head, not the old geometry.
  if (this._headReplacement) {
    try { await this._headReplacement.set(w.head || ''); }
    catch (error) {
      console.warn('[AvatarRenderer] Head could not be equipped:', error);
      if (token === this._loadToken && this._headReplacement) await this._headReplacement.set('');
    }
  }
  if (token !== this._loadToken) return;

  // ── Overlays ──
  for (const list of Object.values(this.overlays)) {
    list.forEach(m => {
      if (m.parent) m.parent.remove(m);
      m.geometry.dispose();
      if (m.material.map) m.material.map.dispose();
      m.material.dispose();
    });
  }
  this.overlays = {};

  // Replace both RightArm and RightHand before making shirt overlays, so
  // clothing follows the held pose instead of leaving a sleeve hanging down.
  if (this._toolEquipment) {
    try { await this._toolEquipment.set(w.tool || ''); }
    catch (error) { console.warn('[AvatarRenderer] Tool could not be equipped:', error); }
  }
  if (token !== this._loadToken) return;
  if (this._toolEquipment?.tool) this._toolEquipment.tool.traverse(node => {
    if (node.isMesh) node.castShadow = this._is3D;
  });

  const pending = [];

  if (w.tshirt) pending.push(this._applyTShirt(w.tshirt, token));

  if (!this._usingFallback) {
    const faceItem = w.face || this.defaultFacePath;
    if (faceItem) pending.push(this._overlayWearable('face', faceItem, token));
    if (w.shirt)  pending.push(this._overlayWearable('shirt', w.shirt, token));
    if (w.pants)  pending.push(this._overlayWearable('pants', w.pants, token));
  }

  // ── Hats ──
  // Only touch a slot whose equipped hat actually changed. The old code
  // unconditionally removed and re-loaded EVERY hat on every call here --
  // including calls triggered by an unrelated shirt/pants/face click. That
  // meant equipping a hat and then spam-clicking clothes repeatedly tore
  // the hat out and reloaded it from scratch on every single click: each
  // cycle, _computeFraming() ran once with the hat momentarily gone (box
  // shrinks, camera target drops) and again once the hat re-attached (box
  // grows, camera target rises back up). The 2D auto-frame's target-
  // tracking doesn't perfectly retrace its steps on a same-frame round
  // trip like that, so each cycle left a tiny residual downward offset --
  // invisible on one click, but compounding into a visible "sinking"
  // camera under spam-clicking. Bigger hat = bigger box jump each cycle =
  // faster drift, which matches exactly what was reported. Leaving
  // unchanged slots alone removes the round trip entirely.
  RENDER_HAT_SLOTS.forEach((slot, index) => {
    const desired = index < this._hatLimit ? (w[slot] || '') : '';
    if (desired === this._equippedHatSlots[slot]) return; // nothing changed in this slot

    const existing = this.hatModels.find(h => h.userData.hatSlot === slot);
    if (existing) {
      if (existing.parent) existing.parent.remove(existing);
      disposeObject(existing);
      this.hatModels = this.hatModels.filter(h => h !== existing);
    }

    this._equippedHatSlots[slot] = desired;
    const slotToken = ++this._hatSlotTokens[slot];
    if (desired) pending.push(this._loadHat(desired, slot, slotToken));
  });

  this._computeFraming();

  // Resolves once every overlay texture and every hat model has either
  // loaded or definitively failed — never rejects, so one bad asset can't
  // hang the whole batch.
  return Promise.all(pending);
}

// ── Path helpers ──────────────────────────────────────────────────────────
_hatFolderPath(hatName) {
  const FS = window.CatalogFS;
  if (!FS?.readDir) return null;
  let base = '../PlayerData/catalog/Hats';
  if (window.CatalogFS) {
    try {
      const root = window.CatalogFS.getRoot();
      base = root + '/PlayerData/catalog/Hats';
    } catch(e) {}
  }
  return resolveCatalogModel(base, hatName, folder => FS.readDir(folder))?.folder || null;
}

_toFileUrl(rawPath) {
  return toFileUrl(rawPath);
}

_catalogPath(subfolder, filename) {
  return catalogFilePath(subfolder, filename);
}

// ── Hat scanning ──────────────────────────────────────────────────────────
_scanHatFolder(hatName) {
  if (!parseCatalogReference(hatName)) return null;
  const FS = window.CatalogFS;
  if (!FS || !FS.readDir) return null;
  const basePath = this._hatFolderPath(hatName);
  if (!basePath) return null;
  let entries;
  try { entries = FS.readDir(basePath); }
  catch(e) { console.warn('[AvatarRenderer] Cannot read hat folder:', basePath, e); return null; }
  if (!entries || !entries.length) return null;
  const names = entries.filter(e => typeof e === 'string' || !e.isDirectory || !e.isDirectory())
    .map(e => typeof e === 'string' ? e : (e.name || '')).filter(Boolean);
  console.log('[AvatarRenderer] Hat folder contents for "' + hatName + '":', names);
  return {
    basePath,
    modelFile: catalogModelFile(names),
    objFile: names.find(n => n.toLowerCase().endsWith('.obj')) || null,
    mtlFile: names.find(n => n.toLowerCase().endsWith('.mtl')) || null,
    texFile: names.find(n => n.toLowerCase().endsWith('.png') && n.toLowerCase() !== 'thumbnail.png') || null,
  };
}

_loadHat(hatName, slot, token) {
  console.log('[AvatarRenderer] Loading hat:', hatName);
  const scan = this._scanHatFolder(hatName);
  if (scan?.modelFile && catalogModelFormat(scan.modelFile) !== 'obj') return this._loadGltfHat(scan, slot, token);
  if (scan && scan.objFile) return this._loadOBJHat(scan, slot, token);
  console.warn('[AvatarRenderer] No OBJ/GLB/glTF found for hat:', hatName);
  return Promise.resolve();
}

// Resolves once a texture's underlying image has actually finished
// loading (or failed) -- MTLLoader.preload() only *starts* the image
// loads, it doesn't wait for them, so materials handed back from it can
// have a .map whose image isn't ready yet.
_textureReady(tex) {
  if (!tex) return Promise.resolve();
  const img = tex.image || (tex.source && tex.source.data);
  if (!img) return Promise.resolve();
  if (img.complete || img.naturalWidth || img.width) return Promise.resolve();
  if (typeof img.addEventListener !== 'function') return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      img.removeEventListener('load', finish);
      img.removeEventListener('error', finish);
      resolve();
    };
    const timeout = setTimeout(finish, 5000);
    img.addEventListener('load', finish, { once: true });
    img.addEventListener('error', finish, { once: true });
  });
}

// ── Core hat loader ───────────────────────────────────────────────────────
// ── Core hat loader ───────────────────────────────────────────────────────
async _loadGltfHat(scan, slot, token) {
  const model = this.model, generation = this._loadRequestId;
  let hat;
  try {
    hat = await loadCatalogGltf(scan.basePath, scan.modelFile, path => this._toFileUrl(path));
    if (!this.model || model !== this.model || generation !== this._loadRequestId ||
        (token !== undefined && token !== this._hatSlotTokens[slot])) {
      disposeObject(hat); return;
    }
    hat.traverse(node => { if (node.isMesh) node.castShadow = this._is3D; });
    this._attachHat(hat, slot);
  } catch (error) {
    if (hat) disposeObject(hat);
    console.warn('[AvatarRenderer] Failed to load GLB/glTF hat:', error);
  }
}

async _loadOBJHat(scan, slot, token) {
  const { basePath, objFile, mtlFile, texFile } = scan;
  const matCfg = this._getMaterialConfig();

  try {
    let materials = null;
    if (mtlFile) {
      const materialPath = this._toFileUrl(basePath) + '/';
      materials = await new Promise((res, rej) => {
        new MTLLoader()
          .setPath(materialPath)
          .setResourcePath(materialPath)
          .load(mtlFile, (mats) => {
            mats.preload();
            res(mats);
          }, undefined, rej);
      });
    }

    const objLoader = new OBJLoader();
    if (materials) {
      objLoader.setMaterials(materials);
    }

    // Fetch the OBJ text ourselves instead of objLoader.load(), so we can
    // strip stray "l " (line) elements before parsing. Some Blender exports
    // leave loose edges in an otherwise normal mesh, and three.js's
    // OBJLoader misclassifies the WHOLE object as a Line (not a Mesh) if it
    // contains any line elements -- discarding all of its faces even though
    // they parsed fine. That silently breaks hats like this one, since
    // _attachHat only accepts objects with an isMesh node.
    const objUrl = this._toFileUrl(basePath) + '/' + objFile;
    const objText = await fetch(objUrl).then(r => r.text());
    const cleanedObjText = objText.replace(/^l\s+.*$/gm, '');
    const obj = objLoader.parse(cleanedObjText);

    if (!this.model) {
      console.warn('[AvatarRenderer] Model gone after OBJ load');
      return;
    }

    // Superseded by a newer equip/unequip of THIS SAME SLOT while this hat
    // was still loading (fetch + OBJ parse can easily outlast a quick
    // spam-click) — drop it instead of attaching, or it becomes an orphan
    // mesh nothing ever removes and permanently throws off the auto-frame
    // bounding box. Checked per-slot (not against the global load token)
    // so an unrelated clothing click in flight at the same time can't
    // falsely invalidate a hat load that's still perfectly valid.
    if (token !== undefined && token !== this._hatSlotTokens[slot]) return;

    // Only trust a folder PNG as a real texture if this OBJ actually has UV
    // coordinates to map it onto. Some hats (flat Kd-colored, like solid
    // color caps) have no `vt` data at all -- for those, any PNG sitting in
    // the folder (icon, leftover art, mis-cased thumbnail, etc.) would
    // otherwise get force-applied over every material and wipe out the
    // correct per-material Kd colors from the .mtl.
    const hasUVs = /^vt\s/m.test(cleanedObjText);

    // If the hat folder has any PNG besides Thumbnail.png, and this OBJ
    // actually has UVs to use it with, use that PNG as the hat texture.
    let folderTex = null;
    if (texFile && hasUVs) {
      try {
        folderTex = await new Promise((res, rej) =>
          this.texLoader.load(this._toFileUrl(basePath + '/' + texFile), res, undefined, rej)
        );
        folderTex.colorSpace = THREE.SRGBColorSpace;
        folderTex.flipY = true;
        fixTextureEdges(folderTex);
        console.log('[AvatarRenderer] Using folder PNG texture for hat:', texFile);
      } catch (e) {
        console.warn('[AvatarRenderer] Hat folder PNG texture failed:', texFile, e);
      }
    }

    obj.traverse(node => {
      if (!node.isMesh) return;
      node.castShadow = this._is3D;

      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const fixedMats = mats.map(m => {
        const mat = new THREE.MeshStandardMaterial({
          color: folderTex ? 0xffffff : ((m && m.color) ? m.color : 0xcccccc),
          map: folderTex || null,
          side: THREE.DoubleSide,
          roughness: matCfg.roughness,
          metalness: matCfg.metalness,
        });
        mat.depthWrite = true;
        mat.transparent = false;
        mat.alphaTest = 0;
        mat.side = THREE.DoubleSide;
        mat.needsUpdate = true;
        return mat;
      });

      node.material = Array.isArray(node.material) ? fixedMats : fixedMats[0];
    });

    // Re-check after the (also async) texture load above — same reasoning
    // as the check further up.
    if (token !== undefined && token !== this._hatSlotTokens[slot]) {
      obj.traverse(node => {
        if (!node.isMesh) return;
        if (node.geometry) node.geometry.dispose();
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        mats.forEach(m => { if (m) { if (m.map) m.map.dispose(); m.dispose(); } });
      });
      return;
    }

    this._attachHat(obj, slot);
  } catch (e) {
    console.warn('[AvatarRenderer] Failed to load OBJ/MTL hat:', e);
  }
}

// ── Hat attach ────────────────────────────────────────────────────────────
_attachHat(hat, slot) {
  try {
    if (!this.model) return;
    hat.userData.hatSlot = slot;
    let hasMesh = false;
    hat.traverse(n => { if (n.isMesh && n.geometry && n.geometry.attributes.position) hasMesh = true; });
    if (!hasMesh) { console.warn('[AvatarRenderer] Hat has no valid geometry — skipping'); return; }

    const matCfg = this._getMaterialConfig();

    hat.traverse(node => {
      if (!node.isMesh) return;
      if (!node.material) {
        node.material = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: matCfg.roughness, metalness: matCfg.metalness });
      }
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      mats.forEach(m => {
        if (m.map) m.map.needsUpdate = true;
        m.needsUpdate = true;
      });
    });

    const headNode = this._findHeadRotationNode();
    const headCfg = this._getHeadRotationConfig();

    if (headNode && headNode.isBone) {
      // Parenting to the head bone makes the accessory inherit the exact
      // rotation stored in the GLB. The head itself is never modified.
      headNode.add(hat);
      hat.userData.matchedHeadRotation = !!headCfg.matchAccessories;
    } else if (headNode) {
      // Mesh-only avatars do not expose a head bone. Keep the existing
      // placement behavior, but rotate the accessory by the head's relative
      // quaternion so a 20°-turned head carries its hat with it.
      const parent = headNode.parent || this.model;
      parent.add(hat);
      const box = this._headReplacement ? this._headReplacement.baseHeadBox() : new THREE.Box3().setFromObject(headNode);
      const center = box.getCenter(new THREE.Vector3());
      const localCenter = parent.worldToLocal(center.clone());
      localCenter.y = 0;
      hat.position.copy(localCenter);

      if (headCfg.enabled && headCfg.matchAccessories) {
        const headWorld = headNode.getWorldQuaternion(new THREE.Quaternion());
        const parentWorld = parent.getWorldQuaternion(new THREE.Quaternion());
        const headRelative = parentWorld.invert().multiply(headWorld);
        const accessoryRotation = hat.quaternion.clone();
        hat.quaternion.copy(headRelative.multiply(accessoryRotation));
        hat.userData.matchedHeadRotation = true;
      }
    } else {
      this.model.add(hat);
      hat.position.set(0, 0, 0);
      hat.userData.matchedHeadRotation = false;
    }

    this.hatModels.push(hat);
    console.log(
      '[AvatarRenderer] Hat attached. Total:',
      this.hatModels.length,
      'head rotation matched:', !!hat.userData.matchedHeadRotation
    );

    // Wait two frames so world matrices are fully updated before measuring
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this._computeFraming();
      this._renderPending = true;
    }));

  } catch(err) {
    console.warn('[AvatarRenderer] _attachHat error (hat skipped):', err);
  }
}

// ── Overlay wearables ─────────────────────────────────────────────────────
_applyTShirt(itemName, token) {
  const model = this.model;
  const meshes = this._tshirtMeshes;
  if (!meshes?.length) {
    console.warn('[AvatarRenderer] This character has no TShirt mesh; image skipped.');
    return Promise.resolve();
  }
  const candidates = tShirtTextureCandidates(itemName, (folder, file) => this._catalogPath(folder, file));
  return new Promise(resolve => {
    this._tryLoadTexture(candidates, 0, tex => {
      try {
        if (token !== this._loadToken || model !== this.model) { tex.dispose(); return; }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.flipY = false;
        fixTextureEdges(tex, { mipmaps: true, renderer: this.renderer });
        setTShirtTexture(meshes, tex);
      } catch (error) {
        tex.dispose();
        console.warn('[AvatarRenderer] T-shirt image failed:', error);
      } finally { resolve(); }
    }, resolve);
  });
}

_overlayWearable(slotKey, itemName, token) {
  const subfolderMap = { face: 'Faces', shirt: 'Shirts', pants: 'Pants' };
  const subfolder = subfolderMap[slotKey];
  if (!subfolder) return Promise.resolve();

  const candidates = slotKey === 'face'
    ? (itemName.endsWith('.png') ? [itemName] : [this._catalogPath(subfolder, itemName + '.png')])
    : [
        this._catalogPath(subfolder, itemName + '/image.png'),
        this._catalogPath(subfolder, itemName + '/' + itemName + '.png'),
        this._catalogPath(subfolder, itemName + '.png'),
      ];

  return new Promise((resolve) => {
    this._tryLoadTexture(candidates, 0, (tex) => {
      try {
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.flipY      = false;
        fixTextureEdges(tex, { mipmaps: true, renderer: this.renderer });

        // Same staleness guard as hats: a slower texture fetch can resolve
        // after a newer click already rebuilt this.overlays, in which case
        // creating/updating a clone here would either duplicate meshes or
        // paint the wrong texture onto the current overlay.
        if (token !== undefined && token !== this._loadToken) {
          tex.dispose();
          return;
        }

        if (!this.model) {
          this._pendingOverlays = this._pendingOverlays || {};
          this._pendingOverlays[slotKey] = itemName;
          return;
        }

        if (this.overlays[slotKey] && this.overlays[slotKey].length > 0) {
          this.overlays[slotKey].forEach(m => { m.material.map = tex; m.material.needsUpdate = true; });
          return;
        }

        const matCfg      = this._getMaterialConfig();
        const mat         = new THREE.MeshStandardMaterial({
          map: tex,
          transparent: true,
          premultipliedAlpha: true,
          alphaTest: slotKey === 'face' ? FACE_ALPHA_TEST : BODY_DECAL_ALPHA_TEST,
          depthWrite: false,
          roughness: matCfg.roughness,
          metalness: matCfg.metalness
        });
        const targetNames = WEARABLE_TARGET_MESHES[slotKey] || [];
        const created     = [];

        const targets = [];
        this.model.traverse(node => {
          if (!node.isMesh || node.userData.isToolMesh || node.userData.isWearableOverlay || isTShirtMesh(node)) return;
          if (!targetNames.some(n => node.name === n || node.name.toLowerCase().includes(n.toLowerCase()))) return;
          targets.push(node);
        });
        targets.forEach(node => {
          const clone = node.clone(false);
          clone.geometry = node.geometry.clone();
          clone.userData.isWearableOverlay = true;
          clone.material    = mat;
          clone.renderOrder = 2;
          node.parent.add(clone);
          created.push(clone);
        });

        if (!created.length) console.warn('[AvatarRenderer] No meshes matched for overlay slot:', slotKey);
        this.overlays[slotKey] = created;
      } catch(err) {
        console.warn('[AvatarRenderer] Overlay error for slot', slotKey, err);
      } finally {
        resolve();
      }
    }, () => resolve()); // exhausted all candidate paths — don't hang the batch
  });
}

_tryLoadTexture(urls, idx, cb, onFail) {
  if (idx >= urls.length) {
    console.warn('[AvatarRenderer] No texture loaded:', urls);
    if (onFail) onFail();
    return;
  }
  this.texLoader.load(urls[idx], cb, undefined, () => this._tryLoadTexture(urls, idx + 1, cb, onFail));
}

_animate() {
  requestAnimationFrame(() => this._animate());
  if (this._is3D) {
    // Only redraw while the camera is actually moving -- auto-rotate
    // spinning, the zoom/frame lerp still converging, or the user dragging
    // (which the 'change' listener above flags). Once everything settles,
    // skip the render entirely instead of redrawing an unchanged frame at
    // full refresh rate forever, which is what was burning GPU/CPU while
    // the avatar page just sat open and idle.
    const stillLerping = this._updateAutoFrame(false);
    if (stillLerping || this.controls.autoRotate) this._renderPending = true;
    if (this._renderPending) {
      this._renderPending = false;
      this._renderScene();
    }
  } else if (this._renderPending) {
    this._renderPending = false;
    this._updateAutoFrame(true); // instant snap in 2D
    this._renderScene();
  }
}

_getRenderPixelRatio() {
  return Math.min(window.devicePixelRatio || 1, MAX_RENDER_PIXEL_RATIO);
}

_renderScene() {
  if (this._aoEnabled && this.ssaoPass) {
    for (const material of [this.ssaoPass.ssaoMaterial, this.ssaoPass.depthRenderMaterial]) {
      material.uniforms.cameraNear.value = this.camera.near;
      material.uniforms.cameraFar.value = this.camera.far;
    }
    this.composer.render();
  } else {
    this.renderer.render(this.scene, this.camera);
  }
}

_applyAOSettings() {
  if (!this.ssaoPass) return;
  const amount = Math.max(0, this._aoIntensity);
  this.ssaoPass.kernelRadius = (this._aoKernelRadius ?? AO_KERNEL_RADIUS) * amount;
  this.ssaoPass.minDistance  = this._aoMinDistance ?? AO_MIN_DISTANCE;
  this.ssaoPass.maxDistance  = (this._aoMaxDistance ?? AO_MAX_DISTANCE) * amount;
  this.ssaoPass.enabled      = this._aoEnabled && amount > 0;
}

// Enables/disables screen-space ambient occlusion on the live character
// viewport only (catalog thumbnails are rendered by ThumbnailRenderer,
// which never gets a composer/SSAO pass). No-op-safe to call before the
// scene finishes initializing. Hook this up to a settings.html checkbox
// via window.avatarRenderer3D.setAOEnabled(bool).
// NOTE: this only sets the *settings* half of the on/off decision — the
// effective state is this flag ANDed with the current character's
// render.json ao.enabled (see _updateEffectiveAOEnabled). Turning this on
// won't show AO on a character whose JSON explicitly sets ao.enabled: false.
setAOEnabled(enabled) {
  this._aoSettingsEnabled = !!enabled;
  this._updateEffectiveAOEnabled();
}

// True effective state (settings AND config), not just the settings flag.
isAOEnabled() {
  return this._aoEnabled;
}

setAOIntensity(intensity = AO_INTENSITY) {
  this._aoIntensity = Math.max(0, Number(intensity) || 0);
  this._applyAOSettings();
  this._renderPending = true;
}

setAOSettings({ enabled = this._aoSettingsEnabled, intensity = this._aoIntensity } = {}) {
  this._aoSettingsEnabled = !!enabled;
  this._aoIntensity = Math.max(0, Number(intensity) || 0);
  this._updateEffectiveAOEnabled(); // also applies + re-renders
}

resize() {
  const w = this.container.clientWidth, h = this.container.clientHeight;
  this.camera.aspect = w / h;
  this.camera.updateProjectionMatrix();
  const pixelRatio = this._getRenderPixelRatio();
  this.renderer.setPixelRatio(pixelRatio);
  this.composer.setPixelRatio(pixelRatio);
  this.renderer.setSize(w, h);
  this.composer.setSize(w, h);
  this._computeFraming();
  this._renderPending = true;
}

// Renders the current view into an off-resolution square frame (default
// 512x512) and returns a PNG data URL, without disturbing the on-screen
// canvas. Reuses the live renderer/scene/camera rather than spinning up a
// second WebGL context, so it stays cheap.
async captureOutfitPNG(size = 512) {
  // Wait for actual assets before exporting.
  const deadline = Date.now() + 20000;
  while (this._modelLoading || this._outfitLoads.size || !this.model) {
    if (Date.now() >= deadline) throw new Error('Avatar is still loading. Please try saving again.');
    await new Promise(resolve => setTimeout(resolve, 40));
  }

  this.scene.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(this.model);
  this.hatModels.forEach(hat => bounds.union(new THREE.Box3().setFromObject(hat)));
  if (bounds.isEmpty()) throw new Error('The avatar is not ready for a thumbnail.');
  const center = bounds.getCenter(new THREE.Vector3());
  const direction = new THREE.Vector3(Math.sin(DEFAULT_CAM_ANGLE), 0.08, Math.cos(DEFAULT_CAM_ANGLE)).normalize();
  const right = new THREE.Vector3(0, 1, 0).cross(direction).normalize();
  const up = direction.clone().cross(right).normalize();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  const tangent = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  let distance = 0.1;
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        const offset = new THREE.Vector3(x, y, z).sub(center);
        const extent = Math.max(Math.abs(offset.dot(right)), Math.abs(offset.dot(up)));
        distance = Math.max(distance, extent / tangent + offset.dot(direction));
      }
    }
  }
  camera.position.copy(center).addScaledVector(direction, distance * 1.12);
  camera.lookAt(center);
  camera.updateProjectionMatrix();

  const previousSize = this.renderer.getSize(new THREE.Vector2());
  const previousRatio = this.renderer.getPixelRatio();
  const previousBackground = this.scene.background;
  const previousAlpha = this.renderer.getClearAlpha();
  const backgroundVisible = this._bgModel && this._bgModel.visible;
  try {
    this.scene.background = null;
    if (this._bgModel) this._bgModel.visible = false;
    this.renderer.setClearAlpha(0);
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(size, size, false);
    this.renderer.render(this.scene, camera);
    return this.renderer.domElement.toDataURL('image/png');
  } finally {
    this.scene.background = previousBackground;
    if (this._bgModel) this._bgModel.visible = backgroundVisible;
    this.renderer.setClearAlpha(previousAlpha);
    this.renderer.setPixelRatio(previousRatio);
    this.renderer.setSize(previousSize.x, previousSize.y, false);
    this._renderPending = true;
    this._renderScene();
  }
}

_getFramingOptions(overrides = {}) {
  return resolveFramingOptions({
    ...AVATAR_FRAMING,
    ...(this.activeConfig?.framing || {}),
    ...(this._framingOptions || {}),
    ...overrides
  });
}

setFramingOptions(options = {}) {
  this._framingOptions = this._getFramingOptions(options);
  this._baseIdeal = null;
  this._computeFraming();
  this._renderPending = true;
  this._syncDownloadTooltip();
}

_syncDownloadTooltip() {
  const button = document.getElementById('avatarDownloadBtn');
  if (!button) return;
  const size = this._getFramingOptions().downloadSize;
  button.dataset.tooltipDefault = `Save avatar as PNG (${size}x${size})`;
  if (!button.matches('.saving, .saved, .error')) button.dataset.tooltip = button.dataset.tooltipDefault;
}

_normalFrameTarget(bounds) {
  const cfg = this.activeConfig?.camera || {};
  const center = bounds.getCenter(new THREE.Vector3());
  if (cfg.position) {
    const target = cfg.target ? new THREE.Vector3(cfg.target.x, cfg.target.y, cfg.target.z) : new THREE.Vector3(0, DEFAULT_TARGET_Y, 0);
    target.y += center.y - 1.2;
    return target;
  }
  const offset = cfg.targetOffset || {};
  return new THREE.Vector3(offset.x || 0, center.y + (offset.y || 0), offset.z || 0);
}

_computeClassicFraming() {
  // Deliberately use the old bounds calculation, including hidden nodes.
  // Changing that here would change the size of previously exported avatars.
  this.scene.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(this.model);
  this.hatModels.forEach(hat => bounds.union(new THREE.Box3().setFromObject(hat)));
  if (bounds.isEmpty()) return;

  const ideal = classicFrameDistance(this.camera, bounds);
  const cfg = this.activeConfig?.camera || {};
  const target = this._normalFrameTarget(bounds);
  let distance = THREE.MathUtils.clamp(ideal, 2, 7);
  if (cfg.position) {
    if (this._classicBaseIdeal == null) this._classicBaseIdeal = ideal;
    const position = new THREE.Vector3(cfg.position.x, cfg.position.y, cfg.position.z);
    const configuredTarget = cfg.target
      ? new THREE.Vector3(cfg.target.x, cfg.target.y, cfg.target.z)
      : new THREE.Vector3(0, DEFAULT_TARGET_Y, 0);
    distance = (position.distanceTo(configuredTarget) + ideal - this._classicBaseIdeal) / (cfg.zoom || 1);
    // A rotation-only custom camera originally kept its own horizontal aim.
    if (this._twoDTarget) {
      target.x = this._twoDTarget.x;
      target.z = this._twoDTarget.z;
    }
  }
  this._classicFrame = { distance, target };
}

_classicExportCamera(source, useTwoDView) {
  const camera = source.clone();
  const frame = this._classicFrame;
  if (!frame) throw new Error('The avatar is not ready for framing.');
  const target = useTwoDView ? frame.target : this.controls.target;
  const distance = THREE.MathUtils.clamp(
    frame.distance + (useTwoDView && this._is3D ? 0 : this._userZoomOffset),
    ZOOM_MIN_DIST, ZOOM_MAX_DIST
  );
  const backward = new THREE.Vector3(0, 0, 1).applyQuaternion(camera.quaternion);
  camera.position.copy(target).addScaledVector(backward, distance);
  camera.aspect = 1;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return camera;
}

async waitForAvatar() {
  const deadline = Date.now() + 20000;
  while (this._modelLoading || this._outfitLoads.size || !this.model) {
    if (Date.now() >= deadline) throw new Error('Avatar is still loading. Please try saving again.');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

// Home uses the original download framing and a fixed, square client image.
async capturePreviewPNG() {
  await this._settingsReady;
  await this.waitForAvatar();
  // Let pending accessory framing and container resizes finish first.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (!this._is3D) this._updateAutoFrame(true);
  return this.captureAvatarPNG(512, {
    downloadFraming: 'classic',
    downloadView: '2d',
    downloadTransparent: true
  });
}

captureAvatarPNG(size, overrides = {}) {
  if (this._modelLoading || this._outfitLoads.size || !this.model) throw new Error('Avatar is still loading. Please try saving again.');
  const options = this._getFramingOptions(size === undefined ? overrides : { ...overrides, downloadSize: size });
  const bounds = avatarBounds(this.model, this.hatModels);
  const savedCamera = this.camera.clone();
  const exportCamera = options.downloadView === '2d' && this._twoDCamera
    ? this._twoDCamera.clone() : savedCamera.clone();
  exportCamera.aspect = 1;
  // The preview can pan to fit a tool. Keep PNG composition independent of
  // that preview-only pan, just as it is independent of preview padding.
  const target = options.downloadView === '2d' || !this._is3D
    ? this._normalFrameTarget(bounds) : this.controls.target.clone();
  this._computeClassicFraming();
  const fitted = options.downloadFraming === 'classic'
    ? this._classicExportCamera(exportCamera, options.downloadView === '2d' || !this._is3D)
    : fitAvatarCamera(exportCamera, bounds, target, options.downloadPadding).camera;

  const previousSize = this.renderer.getSize(new THREE.Vector2());
  const previousRatio = this.renderer.getPixelRatio();
  // The app keeps composer and renderer ratios in sync (initialization/resize).
  const previousComposerRatio = previousRatio;
  const previousBackground = this.scene.background;
  const previousAlpha = this.renderer.getClearAlpha();
  const backgroundVisible = this._bgModel?.visible;
  try {
    // Retain the camera object used by RenderPass/SSAOPass. Copying the fitted
    // view into it keeps the exact existing lighting/AO pipeline for exports.
    this.camera.copy(fitted, false);
    if (options.downloadTransparent) {
      this.scene.background = null;
      if (this._bgModel) this._bgModel.visible = false;
      this.renderer.setClearAlpha(0);
    }
    this.renderer.setPixelRatio(1);
    this.composer.setPixelRatio(1);
    this.renderer.setSize(options.downloadSize, options.downloadSize, false);
    this.composer.setSize(options.downloadSize, options.downloadSize);
    this._renderScene();
    return this.renderer.domElement.toDataURL('image/png');
  } finally {
    this.camera.copy(savedCamera, false);
    this.scene.background = previousBackground;
    if (this._bgModel) this._bgModel.visible = backgroundVisible;
    this.renderer.setClearAlpha(previousAlpha);
    this.renderer.setPixelRatio(previousRatio);
    this.composer.setPixelRatio(previousComposerRatio);
    this.renderer.setSize(previousSize.x, previousSize.y, false);
    this.composer.setSize(previousSize.x, previousSize.y);
    this._renderPending = true;
    this._renderScene();
  }
}
}

// ── Offscreen thumbnail generator for shirt/pants catalog items ────────────
// Renders into its own tiny detached canvas/scene so it never touches the
// visible avatar viewport or steals its camera. Rate-limiting between items
// happens in the caller's queue (see the CATEGORIES script below) — this
// class just renders whatever single item it's asked for, one at a time.
class ThumbnailRenderer {
constructor(size = 256) {
  this.size = size;

  this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  this.renderer.setPixelRatio(1);
  this.renderer.setSize(size, size, false);
  this.renderer.outputColorSpace = THREE.SRGBColorSpace;

  this.scene = new THREE.Scene();
  this.scene.background = null;
  this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 200); // same FOV/near/far as the live viewer

  const LIT = AVATAR_VIEWER_CONFIG.lighting;
  this.scene.add(new THREE.AmbientLight(0xffffff, LIT.ambient.intensity));
  const key = new THREE.DirectionalLight(0xffffff, LIT.key.intensity);
  key.position.set(...LIT.key.position);
  this.scene.add(key);
  const fill = new THREE.DirectionalLight(0xffffff, LIT.fill.intensity);
  fill.position.set(...LIT.fill.position);
  this.scene.add(fill);

  // Tighter, catalog-style crop — see THUMBNAIL_CAM_RADIUS above. Same
  // angle/height as the live viewer's default, just pulled in closer.
  this.camera.position.set(
    Math.sin(DEFAULT_CAM_ANGLE) * THUMBNAIL_CAM_RADIUS,
    DEFAULT_CAM_Y,
    Math.cos(DEFAULT_CAM_ANGLE) * THUMBNAIL_CAM_RADIUS
  );
  this.camera.lookAt(0, DEFAULT_TARGET_Y, 0);
  this.camera.updateProjectionMatrix();

  this.texLoader   = new THREE.TextureLoader();
  this.gltfLoader  = new GLTFLoader();
  this.model       = null;
  this._modelReady = this._loadModel();
}

_loadModel() {
  return new Promise((resolve) => {
    this.gltfLoader.load(resolveGlbPath('avatar'), (gltf) => {
      this.model = gltf.scene;
      prepareTShirtLayer(this.model, AVATAR_VIEWER_CONFIG.material);
      fitModelToView(this.model); // same scale/centering as the live viewer's _fitModel
      this.scene.add(this.model);
      // Default face is applied once and stays on for every render —
      // catalog thumbnails should look like a normal character wearing
      // the item, not a bald headless mannequin.
      this._applyDefaultFace().finally(resolve);
    }, undefined, (err) => {
      console.warn('[ThumbnailRenderer] Failed to load base avatar model:', err);
      resolve();
    });
  });
}

async _applyDefaultFace() {
  if (!this.model) return;
  try {
    const tex = await new Promise((res, rej) => this.texLoader.load('./content/img/face.png', res, undefined, rej));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = false;
    fixTextureEdges(tex, { mipmaps: true, renderer: this.renderer });
    const mat = new THREE.MeshLambertMaterial({ map: tex, transparent: true, premultipliedAlpha: true, alphaTest: FACE_ALPHA_TEST, depthWrite: false });
    const targetNames = WEARABLE_TARGET_MESHES.face || [];
    this.model.traverse(node => {
      if (!node.isMesh) return;
      if (!targetNames.some(n => node.name === n || node.name.toLowerCase().includes(n.toLowerCase()))) return;
      const clone = node.clone();
      clone.material = mat;
      clone.renderOrder = 2;
      node.parent.add(clone);
    });
  } catch (e) {
    console.warn('[ThumbnailRenderer] Default face load failed:', e);
  }
}

// Renders the whole character wearing `itemName` (a Shirts/Pants catalog
// folder) and returns a 128x128 PNG data URL, or null if the texture
// couldn't be found/loaded.
async renderWearableThumbnail(slotKey, itemName) {
  await this._modelReady;
  if (!this.model) return null;

  const subfolderMap = { shirt: 'Shirts', pants: 'Pants' };
  const subfolder = subfolderMap[slotKey];
  if (!subfolder) return null;

  const candidates = [
    catalogFilePath(subfolder, itemName + '/image.png'),
    catalogFilePath(subfolder, itemName + '/' + itemName + '.png'),
    catalogFilePath(subfolder, itemName + '.png'),
  ];

  const tex = await this._loadFirstTexture(candidates);
  if (!tex) return null;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = false;
  fixTextureEdges(tex, { mipmaps: true, renderer: this.renderer });

  const mat = new THREE.MeshLambertMaterial({ map: tex, transparent: true, premultipliedAlpha: true, alphaTest: BODY_DECAL_ALPHA_TEST, depthWrite: false });
  const targetNames = WEARABLE_TARGET_MESHES[slotKey] || [];
  const clones = [];
  let found = false;

  // Clone (not move) the matching body meshes so the shared base model
  // stays intact for the next item's render — geometry is reused by
  // reference across clones, so we never dispose it here.
  this.model.traverse(node => {
    if (!node.isMesh) return;
    if (!targetNames.some(n => node.name === n || node.name.toLowerCase().includes(n.toLowerCase()))) return;
    const clone = node.clone();
    clone.material = mat;
    clone.renderOrder = 2;
    node.parent.add(clone);
    clones.push(clone);
    found = true;
  });

  if (!found) {
    mat.dispose();
    tex.dispose();
    return null;
  }

  // Camera is already fixed to the live viewer's default pose (set once
  // in the constructor), so we just render — no per-item framing math.
  this.renderer.render(this.scene, this.camera);
  const dataUrl = this.renderer.domElement.toDataURL('image/png');

  clones.forEach(c => { if (c.parent) c.parent.remove(c); });
  mat.dispose();
  tex.dispose();

  return dataUrl;
}

_loadFirstTexture(urls, idx = 0) {
  return new Promise((resolve) => {
    if (idx >= urls.length) { resolve(null); return; }
    this.texLoader.load(urls[idx], resolve, undefined, () => {
      this._loadFirstTexture(urls, idx + 1).then(resolve);
    });
  });
}
}

let _thumbnailRenderer = null;
// Exposed to the plain <script> block below (which has no `import`s of its
// own) so its queue can request one render at a time.
window.generateCatalogThumbnail = async function(slotKey, itemName) {
try {
  if (!_thumbnailRenderer) _thumbnailRenderer = new ThumbnailRenderer(256);
  return await _thumbnailRenderer.renderWearableThumbnail(slotKey, itemName);
} catch (e) {
  console.warn('[ThumbnailRenderer] generation error:', e);
  return null;
}
};

const container = document.getElementById('avatarCanvas3D');
if (container) {
window.avatarRenderer3D = new AvatarRenderer3D(container);

// Default background
window.avatarRenderer3D.setBackgroundMode('image', 'AvatarBackground');

if (window.launcherAPI && window.launcherAPI.getSettings) {
  window.avatarRenderer3D._settingsReady = Promise.all([
    window.launcherAPI.getSettings(),
    loadExternalCharacterModels()
  ]).then(([settings]) => {
    window.avatarRenderer3D.setAOEnabled(!!settings.enableAmbientOcclusion);
    window.avatarRenderer3D.setHatLimit(settings.extendAccessoryLimit === true ? 10 : 3);
    // Character model is chosen in Settings now (avatar.html's own
    // CharacterSelect UI is hidden). The constructor already loaded the
    // bundled placeholder body instantly; now that the real Characters/
    // list is in, swap to whichever one was actually picked (or Default).
    window.avatarRenderer3D.loadCharacterModel(settings.characterModel || 'Default');
  }).catch(err => console.warn('[AvatarRenderer] Failed to load render settings:', err));
}

// Live-apply if the model is changed from Settings while this window is open
if (window.launcherAPI?.onSettingsChange) {
  window.launcherAPI.onSettingsChange(settings => {
    window.avatarRenderer3D.setAOEnabled(settings.enableAmbientOcclusion === true);
    window.avatarRenderer3D.setHatLimit(settings.extendAccessoryLimit === true ? 10 : 3);
  });
}

if (window.launcherAPI && window.launcherAPI.onCharacterModelChange) {
  window.launcherAPI.onCharacterModelChange(name => {
    loadExternalCharacterModels().then(() => {
      window.avatarRenderer3D.loadCharacterModel(name || 'Default');
    });
  });
}

window.addEventListener('resize', () => {
  window.avatarRenderer3D.resize();
});

// The window can stay the same size while the canvas's own box still
// changes -- e.g. equipping items grows #equippedItemsPanel, which
// squeezes this container's height in the flex column. A plain window
// 'resize' listener never fires for that, so the renderer keeps using
// a stale aspect/size and the avatar visibly drifts (looks like the
// camera "sinking") every time the equipped-items row changes. Watch
// the container's actual box instead.
if (window.ResizeObserver) {
  let pendingResize = false;
  const ro = new ResizeObserver(() => {
    if (pendingResize) return;
    pendingResize = true;
    requestAnimationFrame(() => {
      pendingResize = false;
      window.avatarRenderer3D.resize();
    });
  });
  ro.observe(container);
}
}

document.querySelectorAll(".CharacterSelect .ItemViewport")
.forEach(btn => {
btn.addEventListener("click", () => {
  const character = btn.dataset.character;
  window.avatarRenderer3D.loadCharacterModel(character);
});
});

const worldViewBtn = document.querySelector('.worldViewBtn');
if (worldViewBtn) {
worldViewBtn.addEventListener('click', () => {
  const enabled = !window.avatarRenderer3D._is3D;
  window.avatarRenderer3D.set3DMode(enabled);
  worldViewBtn.classList.toggle('active', enabled);
});
}



// ── Save avatar as PNG (PlayerData/Avatars/Avatar-XXXXXX.png) ──────────────
const avatarDownloadBtn = document.getElementById('avatarDownloadBtn');
if (avatarDownloadBtn) {
let resetTimer = null;

const setBtnState = (state, title) => {
  avatarDownloadBtn.classList.remove('saving', 'saved', 'error');
  if (state) avatarDownloadBtn.classList.add(state);
  avatarDownloadBtn.dataset.tooltip = title || avatarDownloadBtn.dataset.tooltipDefault || 'Save avatar as PNG';
};

avatarDownloadBtn.addEventListener('click', async () => {
  if (!window.avatarRenderer3D || avatarDownloadBtn.disabled) return;
  clearTimeout(resetTimer);
  avatarDownloadBtn.disabled = true;
  setBtnState('saving', 'Saving…');

  try {
    await window.avatarRenderer3D.waitForAvatar();
    const dataUrl = window.avatarRenderer3D.captureAvatarPNG();
    const result = await window.launcherAPI.saveAvatarPng(dataUrl);
    if (result && result.success) {
      setBtnState('saved', `Saved as ${result.fileName}`);
    } else {
      setBtnState('error', (result && result.error) || 'Failed to save avatar');
    }
  } catch (err) {
    console.error('Failed to save avatar PNG', err);
    setBtnState('error', 'Failed to save avatar');
  } finally {
    resetTimer = setTimeout(() => {
      avatarDownloadBtn.disabled = false;
      setBtnState(null);
    }, 1800);
  }
});
}
