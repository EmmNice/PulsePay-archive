(function() {
  var root = document.documentElement;
  var saved = localStorage.getItem('pulsepay-ui-theme');
  // Always default to light; only honour an explicit 'dark' choice the user made via the toggle
  if (saved === 'dark') {
    root.classList.remove('light');
    root.classList.add('dark');
  } else {
    // Force light mode — clear any stale system/dark value
    localStorage.setItem('pulsepay-ui-theme', 'light');
    root.classList.remove('dark');
    root.classList.add('light');
  }
})();
