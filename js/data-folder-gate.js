(() => {
  const api = window.launcherAPI;
  if (!api?.getSettings) return;

  const gate = document.createElement('div');
  gate.className = 'DataFolderGate';
  gate.hidden = true;
  gate.innerHTML = `
    <div class="DataFolderGate-box" role="dialog" aria-modal="true" aria-labelledby="dataFolderGateTitle" aria-describedby="dataFolderGateText">
      <img class="DataFolderGate-icon" src="content/img/svg/error.svg" alt="Error" style="width: auto; height: 128px;">
      <h3 id="dataFolderGateTitle">Link your data folder</h3>
      <p id="dataFolderGateText">PolyLauncher needs a folder for your clients, maps, avatar and more. Please choose one to continue.</p>
      <button type="button" class="actionBtn primary">Choose folder</button>
      <span class="DataFolderGate-error" hidden></span>
    </div>`;
  document.body.appendChild(gate);

  const content = document.querySelector('.content-center');
  const button = gate.querySelector('button');
  const error = gate.querySelector('.DataFolderGate-error');

  function update(settings) {
    const linked = !!settings?.filePathExplicit;
    const wasHidden = gate.hidden;
    gate.hidden = linked;
    content?.toggleAttribute('inert', !linked);
    if (!linked && wasHidden) button.focus();
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    error.hidden = true;
    try {
      const folder = await api.browseFolder({ title: 'Select Data Folder' });
      if (folder) update(await api.saveSettings({ filePath: folder }));
    } catch (err) {
      error.textContent = err?.message || 'Could not save the folder.';
      error.hidden = false;
    } finally {
      button.disabled = false;
    }
  });

  api.onSettingsChange?.(update);
  api.getSettings().then(update).catch(() => {});
})();
