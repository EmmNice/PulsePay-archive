/**
 * The pre-React HTML shell, per application.
 *
 * ## Why this exists
 *
 * `index.html` is shared by both builds, and everything in it paints BEFORE any
 * JavaScript runs. So splitting the bundles removed the customer routes and the
 * customer code from the admin deployment but left the customer *shell* behind: the
 * admin origin still served a warm `#FFF6F5` canvas, a coral `#D86552` spinner and
 * the words "Loading PulsePay…".
 *
 * That is visible, and it is visible at the worst moment. After a successful second
 * factor the console does `window.location.href = "/admin"` — a full page reload — so
 * an administrator who had just authenticated watched a light, coral, customer-branded
 * loading screen before the dark console appeared. Exactly the flash that was reported.
 *
 * The shell is now chosen at build time alongside the application, so the admin
 * deployment paints admin colours from the very first frame and the reload is
 * visually continuous: dark to dark.
 *
 * ## Why the theme script stays external
 *
 * Production CSP is `script-src 'self'` with no `'unsafe-inline'`, so this cannot be
 * inlined into the HTML however convenient that would be. Each build instead EMITS its
 * own `/theme-init.js` through Rollup, which means the file has the same name and the
 * same `<script src>` in both, but only the correct one is ever written. It also means
 * the other application's copy is not shipped, which a shared `public/` file would have
 * been.
 *
 * ## Colours are hardcoded, deliberately
 *
 * This runs before any stylesheet loads, so it cannot read a CSS custom property. The
 * values mirror `--background`, `--primary` and `--muted-foreground` in `src/index.css`
 * for the customer app, and the console's `#0a0a12` surface for the admin app, and must
 * be updated with them.
 */

/** Customer app: PulsePay Mist. Light, warm, coral. */
const customerShellStyle = `
      #pre-loader {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #FFF6F5;
        z-index: 9999;
        flex-direction: column;
        gap: 16px;
        font-family: 'Inter', system-ui, sans-serif;
      }
      #pre-loader .spinner {
        width: 40px;
        height: 40px;
        border: 3px solid #F5DAD6;
        border-top-color: #D86552;
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }
      #pre-loader p {
        color: #5F6872;
        font-size: 14px;
        margin: 0;
      }
      @keyframes spin { to { transform: rotate(360deg); } }
      html.dark #pre-loader { background: #0F1115; }
      html.dark #pre-loader .spinner { border-color: #2A1D1B; border-top-color: #D86552; }
      html.dark #pre-loader p { color: #A5ACB5; }`;

const customerShellBody = `
    <div id="pre-loader">
      <div class="spinner"></div>
      <p>Loading PulsePay…</p>
    </div>`;

/**
 * Admin console: the console's own dark surface.
 *
 * `#0a0a12` matches the background used by `AdminLogin`, `AdminRouteFallback` and the
 * dashboard, so there is no step change when React mounts. No `html.dark` override,
 * because the console shell is dark unconditionally — it must not depend on a stored
 * preference that a first-time visitor does not have.
 *
 * The copy says "Loading console…" rather than naming the product. A loading screen on
 * an internal tool has no reason to advertise which product it belongs to.
 */
const adminShellStyle = `
      /*
       * The document background, not just the loading overlay.
       *
       * \`src/index.css\` is shared by both applications and does
       * \`body { @apply bg-background }\`, where --background in the light theme is the
       * customer's warm canvas. So on the admin origin the document behind the
       * console was the CUSTOMER canvas, and it showed through in every gap: the frame
       * between the loading overlay being removed and React painting, the overscroll
       * rubber-band, and anywhere a screen did not fill the viewport.
       *
       * Every admin screen root is already dark — bg-[#0a0a12], bg-[hsl(222,34%,8%)],
       * bg-sidebar — so matching the document to them removes the last surface that
       * could show a customer colour.
       *
       * \`html body\` rather than \`body\` on purpose: specificity (0,0,2) beats the
       * stylesheet's (0,0,1) regardless of which order the two end up in.
       */
      html body {
        background: #0a0a12;
        color: #E5E7EB;
      }
      #pre-loader {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #0a0a12;
        z-index: 9999;
        flex-direction: column;
        gap: 16px;
        font-family: 'Inter', system-ui, sans-serif;
      }
      #pre-loader .spinner {
        width: 40px;
        height: 40px;
        border: 3px solid #1E1E2A;
        border-top-color: #D86552;
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }
      #pre-loader p {
        color: #6B7280;
        font-size: 14px;
        margin: 0;
      }
      @keyframes spin { to { transform: rotate(360deg); } }`;

const adminShellBody = `
    <div id="pre-loader">
      <div class="spinner"></div>
      <p>Loading console…</p>
    </div>`;

/**
 * Customer theme bootstrap.
 *
 * Runs before the bundle so the app does not flash the wrong appearance. Public
 * marketing and auth pages have no dark styling of their own — they use the same
 * tokens as the authenticated app, and those tokens are redefined under a global
 * `.dark` selector — so dark is scoped to the authenticated app and these routes are
 * forced light WITHOUT overwriting the saved preference.
 *
 * Kept in sync with `LIGHT_ONLY_PATHS` in `src/CustomerApp.tsx`.
 */
const customerThemeInit = `(function() {
  var root = document.documentElement;
  var KEY = 'pulsepay-ui-theme';
  var saved = localStorage.getItem(KEY);

  if (saved !== 'dark' && saved !== 'light' && saved !== 'system') {
    saved = 'light';
    localStorage.setItem(KEY, saved);
  }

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
`;

/**
 * Admin theme bootstrap.
 *
 * Reads the console's OWN key, so the two applications cannot overwrite each other's
 * preference, and knows nothing about the customer app's light-only marketing routes —
 * none of which exist here.
 *
 * Defaults to light like the customer app, because the console's own screens are built
 * against the light token set even though its chrome is dark. The pre-loader above is
 * dark regardless, so a first paint is dark either way.
 */
const adminThemeInit = `(function() {
  var root = document.documentElement;
  var KEY = 'pulsepay-admin-theme';
  var saved = localStorage.getItem(KEY);

  if (saved !== 'dark' && saved !== 'light' && saved !== 'system') {
    saved = 'light';
    localStorage.setItem(KEY, saved);
  }

  var effective = saved;
  if (effective === 'system') {
    effective = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  root.classList.remove('light', 'dark');
  root.classList.add(effective);
})();
`;

export const SHELLS = {
  customer: {
    style: customerShellStyle,
    body: customerShellBody,
    themeInit: customerThemeInit,
  },
  admin: {
    style: adminShellStyle,
    body: adminShellBody,
    themeInit: adminThemeInit,
  },
};
