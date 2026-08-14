(function() {
  var root = document.documentElement;
  var KEY = 'pulsepay-ui-theme';
  var saved = localStorage.getItem(KEY);

  // PulsePay Mist (light) is the DEFAULT appearance. Dark and System stay
  // available in App preferences, and an explicit choice is never overwritten.
  if (saved !== 'dark' && saved !== 'light' && saved !== 'system') {
    saved = 'light';
    localStorage.setItem(KEY, saved);
  }

  // Public marketing/auth pages have no dark-mode styling of their own — they
  // just use the same bg-background/bg-card/text-foreground tokens as the
  // authenticated app, and those tokens are redefined under a global `.dark`
  // selector in index.css. So the app's dark appearance would leak onto the
  // landing page, login and signup before React even mounts. Dark is scoped to
  // the authenticated app; these routes always render light, WITHOUT touching
  // the saved preference.
  var LIGHT_ONLY_PATHS = [
    '/', '/login', '/signup', '/forgot-password', '/reset-password',
    '/privacy', '/terms', '/features', '/how-it-works', '/security',
    '/faq', '/contact', '/demo',
  ];
  var isLightOnly = LIGHT_ONLY_PATHS.indexOf(window.location.pathname) !== -1;

  var effective = saved;
  if (effective === 'system') {
    effective = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  if (isLightOnly) effective = 'light';

  root.classList.remove('light', 'dark');
  root.classList.add(effective);
})();
