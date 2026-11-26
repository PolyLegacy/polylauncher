// themeLoader.js
// Applies the user's selected custom theme on top of styles.css, and swaps
// in any matching assets from the theme's content/ folder.
// Include this on every page that should reflect the active theme:
//   <script src="themeLoader.js"></script>
(function () {
  const TAG = '[themeLoader]';
  let lastIndexes = { exact: {}, byBase: {} };

  // --------------------
  // CSS overlay
  // --------------------
  function applyThemeCss(cssText) {
    console.log(TAG, 'applyThemeCss called, length:', cssText ? cssText.length : 0);
    let styleEl = document.getElementById('custom-theme-css');
    if (!cssText) {
      if (styleEl) {
        console.log(TAG, 'No cssText -> removing existing <style>');
        styleEl.remove();
      }
      return;
    }
    if (!styleEl) {
      console.log(TAG, 'Creating new <style id="custom-theme-css">');
      styleEl = document.createElement('style');
      styleEl.id = 'custom-theme-css';
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = cssText;
    console.log(TAG, 'Theme CSS applied (', cssText.length, 'chars )');
  }

  // --------------------
  // content/ folder asset overrides
  // A theme's content/img/Logo/FullLogo.svg replaces any
  // <img src="content/img/Logo/FullLogo.svg"> in the app, matched by the
  // path relative to "content/". Extension-agnostic: a theme can supply
  // FullLogo.png and it will still override a FullLogo.svg reference (and
  // vice versa) as long as the path and filename (minus extension) match.
  // If a theme includes both, the exact same-extension file wins.
  // --------------------
  function normalizeContentKey(src) {
    if (!src) return null;
    const match = String(src).match(/(?:^|\/)content\/(.+)$/);
    return match ? match[1] : null;
  }

  function stripExt(key) {
    return key.replace(/\.[^./]+$/, '');
  }

  function buildIndexes(map) {
    const exact = map || {};
    const byBase = {};
    Object.keys(exact).forEach((key) => {
      const base = stripExt(key);
      if (!(base in byBase)) byBase[base] = exact[key]; // first match wins on ties
    });
    return { exact, byBase };
  }

  function resolveOverride(key, indexes) {
    if (!key) return null;
    if (indexes.exact[key]) return indexes.exact[key];
    return indexes.byBase[stripExt(key)] || null;
  }

  function applyOverrideToImg(img, indexes) {
    if (!img.dataset.themeOriginalSrc) {
      img.dataset.themeOriginalSrc = img.getAttribute('src') || '';
    }
    const original = img.dataset.themeOriginalSrc;
    const key = normalizeContentKey(original);
    const overrideUrl = resolveOverride(key, indexes);
    if (overrideUrl) {
      img.src = overrideUrl;
    } else if (img.getAttribute('src') !== original) {
      img.src = original;
    }
  }

  function applyContentOverrides(map) {
    const count = map ? Object.keys(map).length : 0;
    console.log(TAG, 'applyContentOverrides called with', count, 'override(s)');
    lastIndexes = buildIndexes(map);
    document.querySelectorAll('img[src]').forEach((img) => applyOverrideToImg(img, lastIndexes));
  }

  // Catch images added to the page after the initial pass (e.g. dynamically
  // rendered UI) and apply whatever the current theme's overrides are.
  function watchForNewImages() {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType !== 1) return;
          if (node.tagName === 'IMG') {
            applyOverrideToImg(node, lastIndexes);
          } else if (node.querySelectorAll) {
            node.querySelectorAll('img[src]').forEach((img) => applyOverrideToImg(img, lastIndexes));
          }
        });
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // --------------------
  // Wiring
  // --------------------
  function applyTheme(themeData) {
    console.log(TAG, 'applyTheme() received:', themeData);
    applyThemeCss(themeData && themeData.cssText);
    applyContentOverrides((themeData && themeData.contentOverrides) || {});
  }

  function init() {
    console.log(TAG, 'init() running. window.launcherAPI present?', !!window.launcherAPI);

    if (!window.launcherAPI || !window.launcherAPI.getActiveTheme) {
      console.error(TAG, 'window.launcherAPI.getActiveTheme is missing -- preload not exposing it on this page.');
      return;
    }

    window.launcherAPI.getActiveTheme()
      .then((themeData) => {
        console.log(TAG, 'Initial getActiveTheme() resolved:', themeData);
        applyTheme(themeData);
      })
      .catch((err) => console.error(TAG, 'Failed to load active theme:', err));

    if (window.launcherAPI.onCustomThemeChange) {
      console.log(TAG, 'Registering onCustomThemeChange listener');
      window.launcherAPI.onCustomThemeChange((themeData) => {
        console.log(TAG, 'apply-custom-theme event received!', themeData);
        applyTheme(themeData);
      });
    } else {
      console.error(TAG, 'window.launcherAPI.onCustomThemeChange is missing -- preload not exposing it on this page.');
    }

    watchForNewImages();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();