/**
 * The pre-React HTML shell for each application, chosen at build time.
 *
 * `index.html` is shared and paints before any JavaScript runs, so each build gets its
 * own shell and the admin console is dark from the first frame.
 *
 * Production CSP is `script-src 'self'` with no `'unsafe-inline'`, so each build emits
 * its own `/theme-init.js` through Rollup instead of inlining it.
 *
 * Colours are literal because no stylesheet has loaded yet. Customer values come from
 * `@workspace/launch-sequence`; the admin `#0a0a12` mirrors `AdminLogin`.
 */
import {
  EASE_ENTRANCE,
  EASE_EXIT,
  EASE_GLIDE,
  LAUNCH_BRAND,
  LAUNCH_MARK_SIZE,
  LAUNCH_SURFACE,
  WORDMARK_TRACKING_TO,
  cssBezier,
  handoffScale,
  launchTimeline,
  planeStartMs,
} from '@workspace/launch-sequence';

/*
 * Values the customer shell's CSS interpolates. `vite.config.ts` evaluates this at
 * build time, so only the resulting CSS string ships.
 */
const TIMELINE = launchTimeline('full');
const { field: FIELD, planes: PLANES, wordmark: WORDMARK, handoff: HANDOFF } = TIMELINE;
/** Non-null on the `full` timeline; only the reduced one drops the rake. */
const RAKE = TIMELINE.rake;
const PLANE_DELAYS = [0, 1, 2].map((i) => planeStartMs('full', i));
const ENTRANCE = cssBezier(EASE_ENTRANCE);
const GLIDE = cssBezier(EASE_GLIDE);
const EXIT = cssBezier(EASE_EXIT);
const MARK_PX = LAUNCH_MARK_SIZE;
const TRACKING = WORDMARK_TRACKING_TO;
const HANDOFF_SCALE = handoffScale();

/**
 * Customer app launch reveal ("Aperture").
 *
 * Inlined into `<head>` and `<body>`, so it paints before the bundle runs. Uses inline
 * SVG (same paths as `components/brand/PulsePayMark.tsx`) and animates only `transform`
 * and `opacity`. Timings and colours come from `@workspace/launch-sequence`, which the
 * mobile app also reads, so the two platforms stay in step.
 */
const customerShellStyle = `
      /*
       * The launch surface. Identical to --background and to the mobile native splash
       * backgroundColor, so the hand-off between them is invisible.
       */
      #pre-loader {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: ${LAUNCH_SURFACE.light};
        z-index: 9999;
        overflow: hidden;
        /* React mounts underneath while this fades, so the overlay must not swallow a click. */
        pointer-events: none;
      }
      html.dark #pre-loader { background: ${LAUNCH_SURFACE.dark}; }

      /*
       * The launch reveal belongs to the app (/login and authenticated routes), not the public
       * marketing pages. The shell is one static string for every route, so it is hidden with CSS.
       * theme-init.js is a blocking script in the head and sets the class before the body paints.
       * It is the only pre-paint JavaScript allowed under the production CSP (script-src 'self').
       * No backticks in these comments: this block is inside a JS template literal.
       */
      html.pp-no-reveal #pre-loader { display: none; }

      /* The background: two drifting veils and a soft bloom. */
      #pre-loader .pp-veil {
        position: absolute;
        inset: -10%;
        opacity: 0;
        will-change: transform, opacity;
      }
      #pre-loader .pp-veil-far {
        background: linear-gradient(155deg, transparent 20%, ${LAUNCH_BRAND.primary}14 50%, transparent 80%);
        animation: pp-veil-far ${FIELD.duration}ms ${ENTRANCE} ${FIELD.start}ms both;
      }
      #pre-loader .pp-veil-near {
        background: linear-gradient(-160deg, transparent 25%, ${LAUNCH_BRAND.deepLight}12 50%, transparent 75%);
        animation: pp-veil-near ${FIELD.duration}ms ${ENTRANCE} ${FIELD.start}ms both;
      }
      #pre-loader .pp-bloom {
        position: absolute;
        width: 120vmax;
        height: 120vmax;
        border-radius: 50%;
        background: radial-gradient(circle, ${LAUNCH_BRAND.primary}26 0%, ${LAUNCH_BRAND.primary}0D 42%, transparent 68%);
        opacity: 0;
        will-change: transform, opacity;
        animation: pp-bloom ${FIELD.duration}ms ${ENTRANCE} ${FIELD.start}ms both;
      }
      @keyframes pp-veil-far {
        from { opacity: 0; transform: translateY(26px); }
        to   { opacity: 0.55; transform: translateY(0); }
      }
      @keyframes pp-veil-near {
        from { opacity: 0; transform: translateY(-34px); }
        to   { opacity: 0.4; transform: translateY(0); }
      }
      @keyframes pp-bloom {
        from { opacity: 0; transform: scale(0.7); }
        to   { opacity: 1; transform: scale(1); }
      }

      #pre-loader .pp-lockup {
        position: relative;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 18px;
        will-change: transform;
      }
      #pre-loader .pp-mark-box {
        position: relative;
        width: ${MARK_PX}px;
        height: ${MARK_PX}px;
      }
      #pre-loader .pp-mark { display: block; width: 100%; height: 100%; }

      /*
       * Each plane folds from where it joins the rest of the mark. transform-box: view-box makes
       * transform-origin use viewBox units, the same coordinates as the path data.
       */
      #pre-loader .pp-plane {
        transform-box: view-box;
        opacity: 0;
        will-change: transform, opacity;
      }
      #pre-loader .pp-bowl,
      #pre-loader .pp-face { transform-origin: 32px 5.5px; }
      #pre-loader .pp-descender { transform-origin: 32px 27.2px; }

      /* Deepest plane first, so the mark reads as one folded object rather than stacked shapes. */
      #pre-loader .pp-bowl {
        animation: pp-fold-deep ${PLANES.duration}ms ${ENTRANCE} ${PLANE_DELAYS[0]}ms both;
      }
      #pre-loader .pp-face {
        animation: pp-fold ${PLANES.duration}ms ${ENTRANCE} ${PLANE_DELAYS[1]}ms both;
      }
      #pre-loader .pp-descender {
        animation: pp-fold ${PLANES.duration}ms ${ENTRANCE} ${PLANE_DELAYS[2]}ms both;
      }
      @keyframes pp-fold {
        from { opacity: 0; transform: perspective(600px) rotateY(-14deg) rotate(-2.5deg) scale(0.86); }
        45%  { opacity: 0.9; }
        to   { opacity: 1; transform: perspective(600px) rotateY(0deg) rotate(0deg) scale(1); }
      }
      @keyframes pp-fold-deep {
        from { opacity: 0; transform: perspective(600px) rotateY(-14deg) rotate(2.5deg) scale(0.86); }
        45%  { opacity: 0.9; }
        to   { opacity: 1; transform: perspective(600px) rotateY(0deg) rotate(0deg) scale(1); }
      }

      /*
       * One highlight crossing the mark once, clipped to its box. It starts and ends off both
       * edges and peaks in opacity mid-travel, so there is no hard edge.
       */
      #pre-loader .pp-rake-clip {
        position: absolute;
        inset: 0;
        overflow: hidden;
        pointer-events: none;
      }
      #pre-loader .pp-rake {
        position: absolute;
        top: ${-MARK_PX * 0.5}px;
        width: ${MARK_PX * 0.42}px;
        height: ${MARK_PX * 2}px;
        background: linear-gradient(90deg, transparent, rgba(255,255,255,0.69), transparent);
        opacity: 0;
        will-change: transform, opacity;
        animation: pp-rake ${RAKE.duration}ms ${GLIDE} ${RAKE.start}ms both;
      }
      @keyframes pp-rake {
        from { opacity: 0; transform: translateX(${-MARK_PX * 1.6}px) rotate(18deg); }
        25%  { opacity: 0.5; }
        50%  { opacity: 0.72; }
        75%  { opacity: 0.5; }
        to   { opacity: 0; transform: translateX(${MARK_PX * 1.6}px) rotate(18deg); }
      }

      /*
       * The two halves of the wordmark meet from opposite sides. Transforms rather than
       * letter-spacing, so text is not re-measured every frame.
       */
      #pre-loader .pp-word {
        display: flex;
        opacity: 0;
        font-family: 'Plus Jakarta Sans', system-ui, sans-serif;
        font-weight: 700;
        font-size: 30px;
        letter-spacing: ${TRACKING}px;
        line-height: 1;
        will-change: transform, opacity;
        animation: pp-word ${WORDMARK.duration}ms ${ENTRANCE} ${WORDMARK.start}ms both;
      }
      #pre-loader .pp-word span { will-change: transform; }
      #pre-loader .pp-word .pp-pulse {
        color: #151A21;
        animation: pp-join-left ${WORDMARK.duration}ms ${ENTRANCE} ${WORDMARK.start}ms both;
      }
      #pre-loader .pp-word .pp-pay {
        color: ${LAUNCH_BRAND.primary};
        animation: pp-join-right ${WORDMARK.duration}ms ${ENTRANCE} ${WORDMARK.start}ms both;
      }
      html.dark #pre-loader .pp-word .pp-pulse { color: #F4F5F6; }
      @keyframes pp-word {
        from { opacity: 0; transform: translateY(10px); }
        to   { opacity: 1; transform: translateY(0); }
      }
      @keyframes pp-join-left  { from { transform: translateX(-7px); } to { transform: translateX(0); } }
      @keyframes pp-join-right { from { transform: translateX(7px); }  to { transform: translateX(0); } }

      /*
       * Added by main.tsx once React has painted and the sequence has finished. The lock-up
       * eases toward the header logo's size.
       */
      #pre-loader.pp-exit {
        opacity: 0;
        transition: opacity ${HANDOFF.duration}ms ${EXIT};
      }
      #pre-loader.pp-exit .pp-lockup {
        transform: scale(${HANDOFF_SCALE}) translateY(-18px);
        transition: transform ${HANDOFF.duration}ms ${EXIT};
      }

      /*
       * Reduced motion: everything sits at its final value. Only the cross-fade remains, since an
       * instant cut is itself jarring.
       */
      @media (prefers-reduced-motion: reduce) {
        #pre-loader .pp-veil,
        #pre-loader .pp-bloom,
        #pre-loader .pp-plane,
        #pre-loader .pp-word,
        #pre-loader .pp-word span {
          animation: none;
          opacity: 1;
          transform: none;
        }
        #pre-loader .pp-veil-far { opacity: 0.55; }
        #pre-loader .pp-veil-near { opacity: 0.4; }
        #pre-loader .pp-rake { display: none; }
        #pre-loader.pp-exit .pp-lockup { transform: none; }
      }`;

/**
 * The mark as three separately animated planes.
 *
 * Path data matches `components/brand/PulsePayMark.tsx` and the mobile `Logo.tsx`.
 * Flat tones replace gradients because `hsl(var(--primary))` is not available yet.
 * `aria-hidden` because it is decorative.
 */
const customerShellBody = `
    <div id="pre-loader" aria-hidden="true">
      <div class="pp-veil pp-veil-far"></div>
      <div class="pp-veil pp-veil-near"></div>
      <div class="pp-bloom"></div>
      <div class="pp-lockup">
        <div class="pp-mark-box">
          <svg class="pp-mark" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" focusable="false">
            <path class="pp-plane pp-bowl" d="M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z" fill="${LAUNCH_BRAND.deepLight}"/>
            <path class="pp-plane pp-face" d="M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z" fill="${LAUNCH_BRAND.primary}"/>
            <path class="pp-plane pp-descender" d="M12 47.2 L32 27.2 V43.8 L12 63.8 Z" fill="${LAUNCH_BRAND.primary}"/>
          </svg>
          <div class="pp-rake-clip"><div class="pp-rake"></div></div>
        </div>
        <div class="pp-word"><span class="pp-pulse">Pulse</span><span class="pp-pay">Pay</span></div>
      </div>
    </div>`;

/**
 * Admin console shell. `#0a0a12` matches `AdminLogin`, `AdminRouteFallback` and the
 * dashboard. Always dark, since a first-time visitor has no stored preference.
 */
const adminShellStyle = `
      /*
       * The shared \`src/index.css\` gives body the customer's light canvas, which otherwise
       * shows through gaps and overscroll on the admin origin. \`html body\` so specificity
       * (0,0,2) wins whatever the stylesheet order.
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
        font-family: 'Plus Jakarta Sans', system-ui, sans-serif;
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
 * Customer theme bootstrap, run before the bundle to avoid a wrong-theme flash.
 * Public and auth pages have no dark styling, so they are forced light without
 * changing the saved preference.
 *
 * Keep in sync with `LIGHT_ONLY_PATHS` in `src/CustomerApp.tsx`.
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

  /*
   * The public marketing pages, which get no launch reveal. A subset of the list above without
   * the auth routes, since /login is where the app launch begins. Kept as its own list: a new
   * marketing page goes in both, a new auth screen only in the first.
   */
  var NO_REVEAL_PATHS = [
    '/', '/privacy', '/terms', '/features', '/how-it-works', '/security',
    '/faq', '/contact', '/demo',
  ];
  if (NO_REVEAL_PATHS.indexOf(window.location.pathname) !== -1) {
    root.classList.add('pp-no-reveal');
  }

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
 * Admin theme bootstrap. Uses its own storage key so the two apps do not overwrite
 * each other's preference. Defaults to light; the pre-loader is dark either way.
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
