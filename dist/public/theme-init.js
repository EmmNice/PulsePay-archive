(function() {
  var root = document.documentElement;
  var saved = localStorage.getItem('pulsepay-ui-theme');
  if (saved === 'dark') {
    root.classList.remove('light');
    root.classList.add('dark');
  } else if (saved === 'system') {
    if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      root.classList.remove('light');
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
    }
  } else if (saved === 'light') {
    root.classList.remove('dark');
    root.classList.add('light');
  } else {
    if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      root.classList.remove('light');
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
    }
  }
})();
