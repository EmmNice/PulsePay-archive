(function() {
  var root = document.documentElement;
  var saved = localStorage.getItem('pulsepay-ui-theme');

  // Public marketing/auth pages have no dark-mode styling of their own — they
  // just use the same bg-background/bg-card/text-foreground tokens as the
  // authenticated app, and those tokens are redefined under a global `.dark`
  // selector in index.css. So a customer who toggled dark mode inside the app
  // would see it leak onto the landing page, login and signup on their next
  // full page load, before React (and any in-app theme logic) even mounts.
  // Dark mode is scoped to the authenticated app; these routes always render
  // light regardless of what is saved.
  var LIGHT_ONLY_PATHS = [
    '/', '/login', '/signup', '/forgot-password', '/reset-password',
    '/privacy', '/terms', '/features', '/how-it-works', '/security',
    '/faq', '/contact', '/demo',
  ];
  var isLightOnly = LIGHT_ONLY_PATHS.indexOf(window.location.pathname) !== -1;

  if (saved === 'dark' && !isLightOnly) {
    root.classList.remove('light');
    root.classList.add('dark');
  } else {
    // Force light mode. Only overwrite the saved preference when the user has
    // no explicit choice yet — a light-only route must not silently erase a
    // dark preference the customer set for the app.
    if (saved !== 'dark') {
      localStorage.setItem('pulsepay-ui-theme', 'light');
    }
    root.classList.remove('dark');
    root.classList.add('light');
  }
})();
