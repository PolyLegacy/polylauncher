(() => {
  const status = document.getElementById('conversionStatus');
  const spinner = document.getElementById('conversionSpinner');
  const percent = document.querySelector('.conversion-percent');
  const bar = document.getElementById('progressBar');
  const track = document.querySelector('.progress-bar-background');
  const buttons = Array.from(document.querySelectorAll('.cancelBtn, .windowbtn.close'));
  const icon = document.getElementById('clientLaunchIcon');
  const detail = document.getElementById('launchDetail');
  const brands = {
    BT: { name: 'Bloxtopia', icon: 'BT-Conversion.png' },
    PT: { name: 'Polytoria', icon: 'PT-Custom.png' },
    SP: { name: 'Superium', icon: 'SP-Custom.png' }
  };
  const messages = {
    'clothes-read': 'Reading your clothes',
    'clothes-convert': 'Converting your clothes to the old format',
    'clothes-save': 'Saving converted clothes',
    'map-read': 'Reading your map',
    'map-convert': 'Converting your map to the old format.',
    'map-save': 'Saving converted map.',
    ready: 'Map ready! Starting Bloxtopia.'
  };
  const frames = ['|', '/', '-', '\\'];
  let sequence = -1, timer = null, frame = 0;

  function render(state) {
    if (!state || !Number.isInteger(state.sequence) || state.sequence <= sequence) return;
    sequence = state.sequence;
    const brandKey = Object.hasOwn(brands, state.brand) ? state.brand : 'BT';
    const brand = brands[brandKey];
    const launching = state.phase === 'launch';
    document.body?.classList.toggle('launch-feedback', ['error', 'launch-notice'].includes(state.stage));
    document.title = `${state.preview ? 'Preview — ' : ''}${launching ? 'Launching' : 'Preparing'} ${brand.name}`;
    if (icon && icon.dataset.launchBrand !== brandKey) {
      const source = `content/img/${brand.icon}`;
      icon.dataset.launchBrand = brandKey;
      icon.dataset.themeOriginalSrc = source;
      icon.src = source;
      icon.alt = brand.name;
    }
    for (const key of Object.keys(brands)) bar.classList?.toggle(key, key === brandKey);
    const launchMessages = {
      'launch-preparing': `Preparing to launch ${brand.name}…`,
      'launch-starting': `Starting ${brand.name}…`,
      'launch-waiting': 'Waiting for the game window…',
      launched: `${brand.name} window opened.`
    };
    clearInterval(timer); timer = null;
    status.textContent = state.stage === 'error' ? `${launching ? 'Launch' : 'Conversion'} failed: ${state.message}` :
      state.stage === 'launch-notice' ? state.message :
      launchMessages[state.stage] || (state.stage === 'clothes-save' && state.detail
        ? `Saving converted clothes to ${state.detail}` : messages[state.stage] || 'Preparing conversion');
    if (detail) {
      detail.textContent = state.logPath ? `Client log: ${state.logPath}` : '';
      detail.hidden = !state.logPath;
    }
    spinner.textContent = '';
    if (state.working) {
      spinner.textContent = frames[frame++ % frames.length];
      timer = setInterval(() => { spinner.textContent = frames[frame++ % frames.length]; }, 150);
    }
    const measurable = !launching && Number.isInteger(state.percent) && state.percent >= 0 && state.percent <= 100;
    percent.textContent = measurable ? `${state.percent}%` : '';
    bar.style.width = measurable ? `${state.percent}%` : '0%';
    bar.style.animationPlayState = state.working ? 'running' : 'paused';
    track.classList?.toggle('launch-indeterminate', launching && state.working);
    track.setAttribute('aria-label', launching ? 'Game startup' : 'Current conversion stage');
    track.setAttribute('aria-valuetext', measurable ? `${state.percent}%` : status.textContent);
    if (measurable) track.setAttribute('aria-valuenow', String(state.percent));
    else track.removeAttribute('aria-valuenow');
    track.setAttribute('aria-busy', String(Boolean(state.working)));
    const label = state.preview || !state.working ? 'Close' : 'Cancel';
    const hint = state.preview ? 'Close preview' : !state.working ? 'Close' : state.launchStarted ? 'Cancel launch (closes the game)' :
      launching ? 'Cancel launch' : 'Cancel conversion';
    for (const button of buttons) {
      const text = button.querySelector('.cancelLabel');
      if ('tooltip' in button.dataset) button.dataset.tooltip = hint;
      else button.title = hint;
      if (text) text.textContent = label;
      button.setAttribute('aria-label', hint);
    }
    if (state.stage === 'ready') requestAnimationFrame(() => requestAnimationFrame(() => {
      window.conversionAPI.presented(state.sequence).catch(() => {});
    }));
  }

  bar.style.width = '0%';
  function cancel() {
    if (!window.conversionAPI || buttons.some(button => button.disabled)) return;
    for (const button of buttons) button.disabled = true;
    window.conversionAPI.cancel().catch(error => {
      status.textContent = error.message;
      for (const button of buttons) button.disabled = false;
    });
  }
  for (const button of buttons) button.addEventListener('click', cancel);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.repeat) { event.preventDefault(); cancel(); }
  });
  if (!window.conversionAPI) {
    status.textContent = 'This window opens automatically when launching a game.';
    return;
  }
  const unsubscribe = window.conversionAPI.onProgress(render);
  window.conversionAPI.getState().then(render).catch(error => { status.textContent = error.message; });
  window.addEventListener('unload', () => { clearInterval(timer); unsubscribe(); }, { once: true });
})();
