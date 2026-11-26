// Settings page (settings.html) logic.
document.querySelector(".windowbtn.close").addEventListener("click", () => {
window.launcherAPI.closeApp();
});

document.querySelector(".windowbtn.minimize").addEventListener("click", () => {
window.launcherAPI.minimizeApp();
});

// ------------------------
// Elements
// ------------------------
const themesContainer = document.getElementById('themesContainer');
const filePathInput = document.getElementById('filePathInput');
const defaultCreatorSelect = document.getElementById('defaultCreatorSelect');
const enableAmbientOcclusionInput = document.getElementById('enableAmbientOcclusionInput');
const sortItemsSelect = document.getElementById('sortItemsSelect');
const showItemFormatSelect = document.getElementById('showItemFormatSelect');
const autoGenerateAvatarOnLeave = document.getElementById('autoGenerateAvatarOnLeave');
const enableHeadshotRenderInput = document.getElementById('enableHeadshotRenderInput');
const extendAccessoryLimitInput = document.getElementById('extendAccessoryLimitInput');
const characterSelect = document.getElementById('characterSelect');
const characterButtons = characterSelect ? Array.from(characterSelect.querySelectorAll('.ItemViewport')) : [];
const charModelSelect = document.getElementById('char-model');
const avatarPreviewImg = document.getElementById('avatarPreviewTemplate');
const BLOCKY_PREVIEW = 'content/img/Characters/Blocky.png';

let currentSettings = {};
let characterModels = [];

// ------------------------
// Small helper: is this an existing folder on disk right now?
// Asks main (the page has no fs access). Falls back to false on any
// error, so we never accidentally treat an unverifiable path as "valid".
// ------------------------
async function pathExists(p) {
if (!p) return false;
try {
  return !!(await window.launcherAPI.isDirectory(p));
} catch (e) { /* fall through */ }
return false;
}

// ------------------------
// Load settings + themes on page open
// ------------------------
async function loadSettings() {
currentSettings = await window.launcherAPI.getSettings();

// Only put a value in the box if the user explicitly chose it. If they
// never set one, leave the box genuinely empty and show the computed
// default as a faint placeholder instead -- so it's visually obvious
// that nothing has actually been saved, rather than looking like the
// app silently wrote something you never asked for.

filePathInput.value = currentSettings.filePathExplicit || '';
filePathInput.placeholder = currentSettings.filePathExplicit ? ' ' : (currentSettings.filePath || ' ');

enableAmbientOcclusionInput.checked = !!currentSettings.enableAmbientOcclusion;
sortItemsSelect.value = currentSettings.sortItems || 'glb-first';
showItemFormatSelect.value = currentSettings.showItemFormat || 'all';
autoGenerateAvatarOnLeave.checked = currentSettings.autoGenerateAvatarOnLeave !== false;
enableHeadshotRenderInput.checked = currentSettings.disableHeadshotGenerating !== true;
extendAccessoryLimitInput.checked = currentSettings.extendAccessoryLimit === true;
setActiveCharacterButton(currentSettings.characterModel || 'Default');
await loadCharacterModels();
await loadCreators();
await loadThemes();
}

// ------------------------
// Character model switcher (legacy hardcoded buttons -- see the
// display:none note above #characterSelect in the HTML)
// ------------------------
function setActiveCharacterButton(name) {
characterButtons.forEach(btn => {
  btn.classList.toggle('active', btn.dataset.character === name);
});
}

characterButtons.forEach(btn => {
btn.addEventListener('click', async () => {
  const name = btn.dataset.character;
  if (btn.classList.contains('active')) return;
  setActiveCharacterButton(name);
  currentSettings.characterModel = name;
  await saveField('characterModel', name);
});
});

// ------------------------
// Character model select -- populated from the Characters/ folder
// (Characters/<Name>/avatar.glb, optionally face.png + Thumbnail.png).
// "Default" is always listed first (see scanCharacterModels in main.js).
// ------------------------
function updateAvatarPreview(modelId) {
if (!avatarPreviewImg) return;
const model = characterModels.find(m => m.id === modelId);
avatarPreviewImg.src = (model && model.thumbnailUrl) || BLOCKY_PREVIEW;
}

async function loadCharacterModels() {
if (!charModelSelect || !window.launcherAPI || !window.launcherAPI.getCharacterModels) return;

try {
  characterModels = await window.launcherAPI.getCharacterModels();
} catch (err) {
  console.error('Failed to load character models:', err);
  characterModels = [];
}

charModelSelect.innerHTML = '';
characterModels.forEach(model => {
  const opt = document.createElement('option');
  opt.value = model.id;
  opt.textContent = model.name;
  charModelSelect.appendChild(opt);
});

const wanted = currentSettings.characterModel || 'Default';
const hasWanted = characterModels.some(m => m.id === wanted);
charModelSelect.value = hasWanted ? wanted : (characterModels[0] ? characterModels[0].id : '');

updateAvatarPreview(charModelSelect.value);
}

if (charModelSelect) {
charModelSelect.addEventListener('change', async () => {
  const name = charModelSelect.value;
  currentSettings.characterModel = name;
  updateAvatarPreview(name);
  setActiveCharacterButton(name);
  await saveField('characterModel', name);
});
}

// ------------------------
// Creator select -- populated from the Creators/ folder, already filtered
// by the whitelist in main.js (get-creators). Works like the Client list on
// the home page. Saved value is the creator's folder name.
// ------------------------
async function loadCreators() {
  if (!defaultCreatorSelect) return;

  let creators = [];
  try {
    creators = await window.launcherAPI.getCreators();
  } catch (err) {
    console.error('Failed to load creators:', err);
  }

  defaultCreatorSelect.innerHTML = '';

  if (!creators.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No creators found in Creators folder';
    defaultCreatorSelect.appendChild(opt);
    return;
  }

  creators.forEach(name => {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    defaultCreatorSelect.appendChild(opt);
  });

  // Saved value may be an old full folder path from the previous text box --
  // match on the last path segment so it still resolves.
  const saved = (currentSettings.defaultCreator || '').split(/[\\/]/).filter(Boolean).pop();
  const match = creators.find(c => c === saved);
  defaultCreatorSelect.value = match || creators[0];

  // Nothing valid saved yet -> persist the first one so the Creator button works immediately
  if (currentSettings.defaultCreator !== defaultCreatorSelect.value) {
    await saveField('defaultCreator', defaultCreatorSelect.value);
  }
}

async function loadThemes() {
const themes = await window.launcherAPI.getThemes();
const activeId = currentSettings.activeTheme || null;

themesContainer.innerHTML = '';

// "Default" entry = plain styles.css, no overlay
themesContainer.appendChild(
  buildThemeItem({ id: null, name: 'Default', previewUrl: null, accentColor: '#101010' }, activeId === null)
);

themes.forEach(theme => {
  themesContainer.appendChild(buildThemeItem(theme, theme.id === activeId));
});

}

function buildThemeItem(theme, isActive) {
const item = document.createElement('div');
item.className = 'ThemeItem' + (isActive ? ' active' : '');

const preview = document.createElement('div');
preview.className = 'ThemePreview LightTheme';
preview.style.backgroundColor = theme.accentColor || '#101010';

const img = document.createElement('img');
img.src = theme.previewUrl || 'content/img/Background.png';
img.alt = theme.name;
preview.appendChild(img);

const label = document.createElement('p');
label.textContent = theme.name;

item.appendChild(preview);
item.appendChild(label);

item.addEventListener('click', async () => {
  if (item.classList.contains('active')) return;
  document.querySelectorAll('.ThemeItem').forEach(el => el.classList.remove('active'));
  item.classList.add('active');
  currentSettings.activeTheme = theme.id;
  try {
    await window.launcherAPI.setActiveTheme(theme.id);
  } catch (err) {
    console.error('Failed to apply theme:', err);
  }
});

return item;
}

// ------------------------
// Persist a single field
// ------------------------
async function saveField(key, value) {
currentSettings = await window.launcherAPI.saveSettings({ [key]: value });
}

// ------------------------
// Data folder health check (Clients/Creators/Maps/PlayerData root).
// Shows the WarningFrame if the configured File Path no longer exists
// on disk (moved/renamed/disconnected drive) instead of silently
// falling back anywhere, or silently re-prompting for a new folder.
// The user has to explicitly click "Choose folder" to fix it.
// ------------------------
const dataPathWarning = document.getElementById('dataPathWarning');
const dataPathWarningText = document.getElementById('dataPathWarningText');
const fixDataPathBtn = document.getElementById('fixDataPathBtn');

async function checkDataPath() {
const result = await window.launcherAPI.checkDataPath();

if (result.status === 'missing') {
  dataPathWarningText.textContent =
    `Your storage folder ("${result.path}") couldn't be found. It may have been moved, renamed, or is on a disconnected drive.`;
  dataPathWarning.style.display = '';
} else {
  dataPathWarning.style.display = 'none';
}

return result;
}

fixDataPathBtn.addEventListener('click', async () => {
const folder = await window.launcherAPI.browseFolder({ title: 'Select Data Folder' });
if (folder) {
  filePathInput.value = folder;
  await saveField('filePath', folder); // triggers ensureLauncherFolders on the main side
  await checkDataPath();
}
});

// ------------------------
// Folder-path text inputs: only save if the typed value is a real,
// existing folder. An empty box or a typo just reverts to whatever was
// last known-good instead of silently overwriting settings.json with
// something invalid -- previously ANY change event saved unconditionally,
// which is what let an empty or invalid folder value break theme loading.
// ------------------------
function wireFolderInput(input, key, { onSaved } = {}) {
input.addEventListener('change', async () => {
  const typed = input.value.trim();

  // Intentional clear: this is a valid action -- save it as unset so
  // it falls back to the computed default, don't revert it.
  if (typed === '') {
    await saveField(key, '');
    input.placeholder = currentSettings[key] || ' ';
    if (onSaved) await onSaved();
    return;
  }

  if (!(await pathExists(typed))) {
    input.classList.add('invalid');
    input.parentElement.classList.add('invalid');
    // Only revert when they typed something that isn't empty and isn't
    // a real folder -- a genuine typo, not an intentional clear.
    input.value = currentSettings[`${key}Explicit`] || '';
    console.warn(`[settings] "${typed}" does not exist -- not saving ${key}, reverted.`);
    setTimeout(() => {
      input.classList.remove('invalid');
      input.parentElement.classList.remove('invalid');
    }, 1500);
    return;
  }

  await saveField(key, typed);
  input.placeholder = ' ';
  if (onSaved) await onSaved();
});
}

wireFolderInput(filePathInput, 'filePath');

defaultCreatorSelect.addEventListener('change', () => saveField('defaultCreator', defaultCreatorSelect.value));
enableAmbientOcclusionInput.addEventListener('change', () => saveField('enableAmbientOcclusion', enableAmbientOcclusionInput.checked));
sortItemsSelect.addEventListener('change', () => saveField('sortItems', sortItemsSelect.value));
showItemFormatSelect.addEventListener('change', () => saveField('showItemFormat', showItemFormatSelect.value));
autoGenerateAvatarOnLeave.addEventListener('change', () => saveField('autoGenerateAvatarOnLeave', autoGenerateAvatarOnLeave.checked));
enableHeadshotRenderInput.addEventListener('change', () => saveField('disableHeadshotGenerating', !enableHeadshotRenderInput.checked));
extendAccessoryLimitInput.addEventListener('change', () => saveField('extendAccessoryLimit', extendAccessoryLimitInput.checked));

// ------------------------
// Folder browse buttons
// ------------------------
document.getElementById('browseFilePath').addEventListener('click', async () => {
const folder = await window.launcherAPI.browseFolder({ title: 'Select Data Folder', defaultPath: filePathInput.value });
if (folder) {
  filePathInput.value = folder;
  await saveField('filePath', folder);
}
});

// ------------------------
// Check for updates
// ------------------------
// document.querySelector('.checkUpdatesBtn').addEventListener('click', async (e) => {
// const btn = e.currentTarget;
// btn.disabled = true;
// try {
//   const result = await window.launcherAPI.checkForUpdates();
//   if (!result.ok) {
//     alert('Could not check for updates: ' + result.error);
//   } else if (result.updateAvailable) {
//     alert(`Update available: v${result.latest} (you have v${result.current})`);
//   } else {
//     alert(`You're up to date (v${result.current}).`);
//   }
// } finally {
//   btn.disabled = false;
// }
// });

// ------------------------
// Uninstall
// ------------------------
document.querySelector('.uninstallBtn').addEventListener('click', async () => {
await window.launcherAPI.uninstallApp();
});

// ------------------------
// Kick things off
// ------------------------
loadSettings();
checkDataPath();

// ------------------------
// Resource buttons (were inline onclick= attributes, which the CSP blocks).
// http(s) links are opened in the default browser by main's will-navigate.
// ------------------------
document.querySelectorAll('button[data-href]').forEach(button => {
  button.addEventListener('click', () => { window.location.href = button.dataset.href; });
});
