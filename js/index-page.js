// Home page (index.html) logic. Moved out of the inline <script> so the
// page can run under a Content-Security-Policy without 'unsafe-inline'.
const clientSelect = document.getElementById("client");
const mapSelect = document.getElementById("map");
const userField = document.getElementById("username");
const ipField = document.getElementById("ip");
const portField = document.getElementById("port");

// ------------------------
// Populate clients (from old code)
// ------------------------
window.launcherAPI.getClients().then(clients => {
clients.forEach(c => {
  const option = document.createElement("option");
  option.value = c;
  option.text = c;
  clientSelect.appendChild(option);
});

const lastClient = localStorage.getItem('lastClient');
if (lastClient) clientSelect.value = lastClient;
});

// ------------------------
// Prefer the preview saved when leaving the avatar editor. Keep downloaded
// avatars and the bundled image as fallbacks until Full-Avatar.png exists.
// ------------------------
const avatarPreviewImg = document.getElementById('avatarPreviewImg');
if (avatarPreviewImg && window.launcherAPI) {
  (async () => {
    const placeholder = avatarPreviewImg.src;
    const loadDownloadedAvatar = async () => {
      const result = await window.launcherAPI.getLatestAvatar?.();
      if (result?.success && result.fileUrl) {
        avatarPreviewImg.onerror = () => {
          avatarPreviewImg.onerror = null;
          avatarPreviewImg.src = placeholder;
        };
        avatarPreviewImg.src = result.fileUrl + '?t=' + Date.now();
      } else {
        avatarPreviewImg.onerror = null;
        avatarPreviewImg.src = placeholder;
      }
    };
    try {
      const fullAvatar = await window.launcherAPI.getFullAvatar();
      if (fullAvatar?.success && fullAvatar.fileUrl) {
        avatarPreviewImg.onerror = () => {
          avatarPreviewImg.onerror = null;
          loadDownloadedAvatar().catch(error => console.warn('[AvatarPreview] Fallback failed:', error));
        };
        avatarPreviewImg.src = fullAvatar.fileUrl + '?t=' + Date.now();
        return;
      }
    } catch (error) {
      console.warn('[AvatarPreview] Failed to load Full-Avatar.png:', error);
    }
    await loadDownloadedAvatar();
  })().catch(error => console.warn('[AvatarPreview] Failed to load avatar:', error));
}

// ------------------------
// Populate maps
// ------------------------
window.launcherAPI.getMaps().then(maps => {
maps.forEach(m => {
  const option = document.createElement("option");
  option.value = m;
  option.text = m;
  mapSelect.appendChild(option);
});

const lastMap = localStorage.getItem('lastMap');
if (lastMap) mapSelect.value = lastMap;
});

// ------------------------
// Load saved values
// ------------------------
const lastUser = localStorage.getItem('lastUser');
if (lastUser) userField.value = lastUser;

// Write the username into PlayerData/avatar.json (top-level "Username" key).
function syncUsernameToJson() {
  if (window.launcherAPI && window.launcherAPI.setAvatarUsername) {
    window.launcherAPI.setAvatarUsername(userField.value)
      .catch(err => console.warn('[Username] Failed to write avatar.json:', err));
  }
}
if (lastUser) syncUsernameToJson();

const lastIP = localStorage.getItem('lastIP');
if (lastIP) ipField.value = lastIP;

const lastPort = localStorage.getItem('lastPort');
if (lastPort) portField.value = lastPort;

// ------------------------
// Save selection changes
// ------------------------
clientSelect.addEventListener('change', () => {
localStorage.setItem('lastClient', clientSelect.value);
});

mapSelect.addEventListener('change', () => {
localStorage.setItem('lastMap', mapSelect.value);
});

userField.addEventListener('change', () => {
localStorage.setItem('lastUser', userField.value);
syncUsernameToJson();
});

ipField.addEventListener('change', () => {
localStorage.setItem('lastIP', ipField.value);
});

portField.addEventListener('change', () => {
localStorage.setItem('lastPort', portField.value);
});

// ------------------------
// Play / Launch buttons -- Host, Join and Play Solo are now three separate
// buttons (each tagged data-mode="host"|"join"|"solo") instead of one button
// plus a mode dropdown. They all share the same launch logic; only the mode
// passed to launchGame differs.
// ------------------------
const playButtons = document.querySelectorAll(".playBtn");

async function handlePlay(mode, clickedBtn) {
  const client = clientSelect.value;
  const map = mapSelect.value;
  const username = userField.value;

  // Render PlayerData/Headshot.png (300x300, see render.js) BEFORE launching so
  // the game finds an up-to-date file. Never blocks the launch on failure: the
  // game starts anyway after a 10s timeout or any error.
  // While HEADSHOT_DEBUG is true, a failure also pops up an alert with the reason.
  const HEADSHOT_DEBUG = false;
  playButtons.forEach(b => b.disabled = true);
  let headshotError = null;
  try {
    // Settings > "Disable headshot generating": skip the render entirely.
    // Read fresh on every click so a change in Settings applies immediately.
    let headshotDisabled = false;
    try {
      const settings = await window.launcherAPI.getSettings();
      headshotDisabled = !!(settings && settings.disableHeadshotGenerating);
    } catch (e) { /* if settings can't be read, generate as usual */ }

    if (headshotDisabled) {
      // nothing to do -- launch without touching PlayerData/Headshot.png
    } else if (!window.renderHeadshot) {
      headshotError = 'Render.js did not load (three.js CDN unreachable, or a script error in Render.js). Open DevTools > Console.';
    } else {
      const result = await Promise.race([
        window.renderHeadshot(),
        new Promise(resolve => setTimeout(() => resolve({ success: false, error: 'Timed out after 10s' }), 10000))
      ]);
      if (!result || !result.success) headshotError = (result && result.error) || 'Unknown error';
    }
  } catch (err) {
    headshotError = err && err.message ? err.message : String(err);
  } finally {
    playButtons.forEach(b => b.disabled = false);
  }
  if (headshotError) {
    console.warn('[Headshot] Not saved:', headshotError);
    if (HEADSHOT_DEBUG) alert('Headshot was not saved:\n\n' + headshotError);
  }

  window.launcherAPI.launchGame(client, map, username, mode, ipField.value, portField.value);
}

playButtons.forEach(btn => {
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    const mode = btn.dataset.mode || 'solo';
    handlePlay(mode, btn);
  });
});

// ------------------------
// Creator button -- reads the creator chosen in Settings > "Default Creator"
// straight from settings.json (same source Settings writes to). Previously
// this read localStorage 'lastCreator', which Settings only filled in when
// you used the Browse button, so a typed/saved creator was never seen here.
// ------------------------
document.querySelector(".editBtn").addEventListener("click", async () => {
  const map = mapSelect.value;

  let creator = '';
  try {
    const settings = await window.launcherAPI.getSettings();
    creator = (settings && settings.defaultCreator) || '';
  } catch (e) {
    console.warn('[Creator] Could not read settings:', e);
  }

  if (!creator) {
    alert("No creator selected! Please pick one in Settings.");
    return;
  }

  try {
    const result = await window.launcherAPI.launchCreator(creator, map);
    if (result && result.success === false) {
      alert("Could not launch creator:\n\n" + (result.error || 'Unknown error'));
    }
  } catch (err) {
    console.error('[Creator] launch failed:', err);
    alert("Could not launch creator:\n\n" + (err && err.message ? err.message : err));
  }
});

// ------------------------
// Close / Minimize buttons
// ------------------------
document.querySelector(".windowbtn.close").addEventListener("click", () => {
window.launcherAPI.closeApp();
});

document.querySelector(".windowbtn.minimize").addEventListener("click", () => {
window.launcherAPI.minimizeApp();
});
// ------------------------
// Avatar Customize button
// ------------------------
document.querySelector(".avatarBtn").addEventListener("click", () => {
window.location.href = "avatar.html";
});
// ------------------------
// Settings button
// ------------------------
document.querySelector(".windowbtn.settings").addEventListener("click", () => {
window.location.href = "settings.html";
});
