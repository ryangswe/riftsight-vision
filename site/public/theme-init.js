// SPDX-License-Identifier: Apache-2.0
// Synchronous pre-paint color-scheme sync (keeps strict `script-src 'self'` CSP with zero FOUC).
(() => {
  try {
    const stored = localStorage.getItem("color-scheme");
    if (stored === "dark" || stored === "light") {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", stored);
      document.documentElement.dataset.theme = stored;
    }
  } catch {
    // Storage unavailable (e.g. strict privacy mode); fall back cleanly to CSS system preference.
  }
})();
