// Applies the colour scheme picked under Settings > Appearance. Loaded as a
// plain blocking script in <head> so the page paints in the right scheme
// first time, rather than flashing the system one until app.js runs.
// The choice is per browser, so it lives in localStorage, not db.json.
try {
  const scheme = localStorage.getItem('gn-color-scheme');
  if (scheme === 'light' || scheme === 'dark') document.documentElement.style.colorScheme = scheme;
} catch {
  // Storage blocked: the system scheme it is.
}
