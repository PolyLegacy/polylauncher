// vendor-three.js -- copies the parts of three.js the launcher uses from
// node_modules into vendor/three/, keeping the same folder layout.
//
// Why: electron-builder always strips folders named "examples" (and "test",
// "docs", ...) from node_modules when packaging, so three/examples/jsm/
// (GLTFLoader, OrbitControls, ...) never reaches the built app and every
// page that imports 'three/addons/...' fails. vendor/ is a normal app folder,
// so it is packaged as-is.
//
// Runs automatically before `npm start` and `npm run build`.
// Only the addons in ENTRY (plus whatever they import) are copied.
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'node_modules', 'three');
const out = path.join(root, 'vendor', 'three');

const ENTRY = [
  'build/three.module.js',
  'examples/jsm/loaders/GLTFLoader.js',
  'examples/jsm/loaders/OBJLoader.js',
  'examples/jsm/loaders/MTLLoader.js',
  'examples/jsm/loaders/TGALoader.js',
  'examples/jsm/utils/BufferGeometryUtils.js',
  'examples/jsm/controls/OrbitControls.js',
  'examples/jsm/postprocessing/EffectComposer.js',
  'examples/jsm/postprocessing/RenderPass.js',
  'examples/jsm/postprocessing/OutputPass.js',
  'examples/jsm/postprocessing/SSAOPass.js',
];

if (!fs.existsSync(path.join(src, 'package.json'))) {
  console.error('[vendor-three] node_modules/three not found -- run "npm install" first.');
  process.exit(1);
}

fs.rmSync(out, { recursive: true, force: true });
const done = new Set();
const queue = [...ENTRY];
const importRe = /(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|import\s*['"](\.{1,2}\/[^'"]+)['"]/g;

while (queue.length) {
  const rel = queue.shift().split(path.sep).join('/');
  if (done.has(rel)) continue;
  done.add(rel);
  const from = path.join(src, rel);
  if (!fs.existsSync(from)) { console.error('[vendor-three] missing:', rel); process.exit(1); }
  const to = path.join(out, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  if (!rel.endsWith('.js')) continue;
  const code = fs.readFileSync(from, 'utf8');
  for (const m of code.matchAll(importRe)) {
    const spec = m[1] || m[2] || m[3];
    queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
  }
}
fs.copyFileSync(path.join(src, 'package.json'), path.join(out, 'package.json'));
// three.js is MIT-licensed: its license must ship with every copy.
fs.copyFileSync(path.join(src, 'LICENSE'), path.join(out, 'LICENSE'));
console.log(`[vendor-three] copied ${done.size} files to vendor/three`);
