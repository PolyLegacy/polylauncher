// Avatar page: window controls + saving Full-Avatar.png when leaving.
// Kept independent from the Three.js avatar startup.
(() => {
  const closeButton = document.querySelector('.windowbtn.close');
  const minimizeButton = document.querySelector('.windowbtn.minimize');
  const homeButton = document.querySelector('.returnBtn');
  let savingHomeAvatar = false;

  // Main validates the PNG and writes PlayerData/Full-Avatar.png into the
  // configured File Path (the page itself has no file access).
  async function saveFullAvatar(dataUrl) {
    const result = await window.launcherAPI.saveFullAvatar(dataUrl);
    if (!result || !result.success) throw new Error((result && result.error) || 'Could not save Full-Avatar.png.');
  }

  homeButton?.addEventListener('click', async event => {
    event.preventDefault();
    if (savingHomeAvatar) return;
    savingHomeAvatar = true;
    homeButton.setAttribute('aria-busy', 'true');
    const editor = document.querySelector('.content-center');
    if (editor) editor.inert = true;
    try {
      const settings = await window.launcherAPI.getSettings();
      if (settings?.autoGenerateAvatarOnLeave === false) return;
      // filePathExplicit is only set when the user picked a real folder;
      // settings.filePath always has a value (the install-folder fallback).
      if (!settings?.filePathExplicit) throw new Error('Choose a storage folder in Settings > File Path first.');
      const deadline = Date.now() + 20000;
      while (!window.avatarRenderer3D) {
        // The 3D renderer's scripts failed to load (see js/load-guard.js):
        // don't freeze the editor for 20s waiting for something that won't come.
        if (window.__scriptLoadFailed) throw new Error('The 3D avatar did not load, so no preview could be captured. Run "npm install" in the launcher folder, then restart.');
        if (Date.now() >= deadline) throw new Error('Avatar preview did not load.');
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      const dataUrl = await window.avatarRenderer3D.capturePreviewPNG();
      await saveFullAvatar(dataUrl);
    } catch (error) {
      console.error('[FullAvatar] Save failed:', error);
      alert('Full-Avatar.png was not saved:\n\n' + (error.message || String(error)));
    } finally {
      window.location.href = homeButton.href;
    }
  });

  closeButton?.addEventListener('click', () => {
    window.launcherAPI?.closeApp();
  });

  minimizeButton?.addEventListener('click', () => {
    window.launcherAPI?.minimizeApp();
  });
})();
