// Light or dark (issue 45). A plain script in <head>, so the right colours are there before the page draws.
// Light is the default; the choice is kept in this browser and shared by every tab and both pages.
(() => {
  const KEY = 'ideagen.theme';
  const root = document.documentElement;
  const saved = () => { try { return localStorage.getItem(KEY) === 'dark' ? 'dark' : 'light'; } catch { return 'light'; } };
  const show = (theme) => {
    root.dataset.theme = theme;
    for (const b of document.querySelectorAll('[data-theme-set]')) b.setAttribute('aria-pressed', String(b.dataset.themeSet === theme));
    window.dispatchEvent(new CustomEvent('themechange', { detail: theme }));
  };
  show(saved());
  document.addEventListener('DOMContentLoaded', () => show(saved()));
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-theme-set]');
    if (!b) return;
    try { localStorage.setItem(KEY, b.dataset.themeSet); } catch { /* private window: lasts until reload */ }
    show(b.dataset.themeSet);
  });
  window.addEventListener('storage', (e) => { if (e.key === KEY) show(saved()); });
  // Dark pages waste ink, so printing is always light.
  window.addEventListener('beforeprint', () => show('light'));
  window.addEventListener('afterprint', () => show(saved()));
})();
