// load-guard.js -- notices when a page script (e.g. three.js from
// node_modules) fails to load, instead of the page silently doing nothing.
// Must be the first <script> on the page so it sees every load error.
// Sets window.__scriptLoadFailed and shows a red WarningFrame with the fix.
(function () {
  'use strict';
  const failures = [];
  window.__scriptLoadFailed = false;

  // A module whose import (e.g. 'three') can't be found reports the error on
  // the module's own <script>, so check directly whether three.js is there.
  async function threeIsMissing() {
    try {
      const response = await fetch(new URL('vendor/three/package.json', document.baseURI));
      return !response.ok;
    } catch {
      return true;
    }
  }

  async function showBanner() {
    if (!document.body || document.getElementById('scriptLoadBanner')) return;
    const missingThree = failures.some(url => /vendor\/three\//.test(url)) || await threeIsMissing();
    if (document.getElementById('scriptLoadBanner')) return;
    const message = missingThree
      ? 'The 3D avatar could not load: three.js is missing. Run "npm install" then "npm run vendor" in the launcher folder, then restart.'
      : 'Part of this page failed to load (' + failures[0].split('/').pop() + '). Open DevTools > Console for details.';

    // Same markup as the launcher's own WarningFrame (see settings.html), so it
    // picks up styles.css and theme colors: <div class="WarningFrame red"><p><i>svg</i>text</p></div>
    const SVG = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(SVG, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'currentColor');
    icon.setAttribute('class', 'size-6 icon-hero');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('clip-rule', 'evenodd');
    path.setAttribute('d', 'M9.401 3.003c1.155-2 4.043-2 5.197 0l7.355 12.748c1.154 2-.29 4.5-2.599 4.5H4.645c-2.309 0-3.752-2.5-2.598-4.5L9.4 3.003ZM12 8.25a.75.75 0 0 1 .75.75v3.75a.75.75 0 0 1-1.5 0V9a.75.75 0 0 1 .75-.75Zm0 8.25a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z');
    icon.appendChild(path);
    const i = document.createElement('i');
    i.appendChild(icon);
    const p = document.createElement('p');
    p.append(i, document.createTextNode(' ' + message));

    const banner = document.createElement('div');
    banner.id = 'scriptLoadBanner';
    banner.className = 'WarningFrame red';
    banner.setAttribute('role', 'alert');
    banner.appendChild(p);

    // Right under the top bar, before .content-center, like the WarningFrame in index.html.
    const topbar = document.querySelector('.topbar');
    // body already has padding-top for the top bar, so skip the extra 70px from
    // '.topbar + .WarningFrame' and sit right under the bar (outside .content-center).
    banner.style.marginTop = '12px';
    if (topbar) topbar.after(banner);
    else document.body.prepend(banner);
  }

  // Load errors on <script>/<link> elements don't bubble, so listen in the
  // capture phase. This also catches failed module imports (the import map
  // pointing at a file that isn't there).
  document.addEventListener('error', event => {
    const el = event.target;
    if (!el || el.tagName !== 'SCRIPT') return;
    failures.push(el.src || '(inline module)');
    window.__scriptLoadFailed = true;
    console.error('[load-guard] Script failed to load:', el.src || el);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showBanner, { once: true });
    else showBanner();
  }, true);
})();
