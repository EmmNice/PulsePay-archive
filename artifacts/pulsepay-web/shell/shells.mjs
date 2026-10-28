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
 * customer values now come from `@workspace/launch-sequence`, the same place the mobile
 * launch reveal reads them, so there is one source rather than copies that agree by
 * luck. The admin console's `#0a0a12` surface stays literal — it mirrors `AdminLogin`
 * and `AdminRouteFallback`, and has no mobile counterpart.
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
 * Everything the customer shell's CSS interpolates, derived once.
 *
 * This module is evaluated at BUILD time by `vite.config.ts`, so reading the shared
 * timeline costs the browser nothing — what ships is a plain string of CSS with the
 * numbers already baked in.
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
 * Customer app: the PulsePay launch reveal — "Aperture".
 *
 * ## What this replaced
 *
 * A 40px border-spinner and the words "Loading PulsePay…". It was honest and it was
 * cheap, and it was the very first thing every visitor saw. A spinner communicates one
 * thing — wait — at the exact moment the product should be introducing itself.
 *
 * ## Why the animation lives in the shell rather than in React
 *
 * This CSS is inlined into `<head>` and this markup into `<body>`, so both are parsed
 * and painted BEFORE a single byte of the bundle executes. The reveal therefore starts
 * at first paint, on a cold cache, on a slow connection — the cases where a
 * React-rendered animation would still be waiting for its own JavaScript.
 *
 * It also costs nothing to load: no images, no fonts, no Lottie, no animation library.
 * The mark is inline SVG (the same three paths as `components/brand/PulsePayMark.tsx`)
 * and everything moves via `transform` and `opacity`, which are the only two properties
 * the compositor can animate without touching layout or paint.
 *
 * ## Timings come from the shared package
 *
 * Every duration and delay below is interpolated from `@workspace/launch-sequence`,
 * which is also what the mobile app's Reanimated sequence reads. This file is evaluated
 * at BUILD time, so that import costs the browser nothing and the two platforms cannot
 * drift. Transcribing the numbers is exactly how the logo itself ended up as two
 * different marks — see the comment in `PulsePayMark.tsx`.
 *
 * ## Colours are still hardcoded, deliberately
 *
 * This runs before any stylesheet, so it cannot read a custom property. The values come
 * from `LAUNCH_SURFACE` and `LAUNCH_BRAND` in the shared package, which is the same
 * place the mobile app reads them, so there is now one source rather than three copies
 * agreeing by luck.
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
        /*
         * Never swallow a click. React mounts underneath while this is still fading,
         * and an invisible overlay eating the first press of the login form would be a
         * worse bug than the spinner this replaces.
         */
        pointer-events: none;
      }
      html.dark #pre-loader { background: ${LAUNCH_SURFACE.dark}; }

      /*
       * ── NO REVEAL ON THE MARKETING SITE ──────────────────────────────
       *
       * The reveal is a LAUNCH moment: it belongs to opening the app, which is what it does on
       * mobile and what it does here on /login and every authenticated route. On the public
       * marketing pages it is something else entirely — a full-screen branded interstitial in
       * front of the content somebody clicked a link to read. The owner's instruction was exact:
       * "that ad or marketing intro that shows when you launch the app... that's supposed to be
       * mainly on the app, not landing page".
       *
       * It is also the one place it costs something measurable. A visitor arriving from a search
       * result or an ad is the least patient audience the product has, and they are the audience
       * who were being shown a second of animation before the first word of the page.
       *
       * Hidden with display:none rather than by not rendering the markup: the shell HTML is a
       * single static string shared by every route and inlined at build time, so the route cannot
       * be known when it is written. theme-init.js runs as a blocking classic script in the head,
       * BEFORE the body is parsed, so the class is on the html element before this one would ever
       * paint. Nothing flashes; it is never drawn at all. That script is also the only pre-paint
       * JavaScript available, since production CSP is script-src 'self' with no 'unsafe-inline'.
       *
       * (No backticks in this comment, and that is not a style choice — this whole block is inside
       * a JS template literal, so one would end the string and break the build.)
       */
      html.pp-no-reveal #pre-loader { display: none; }

      /* ── The field: two drifting veils and a soft bloom ──────────────── */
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

      /* ── The lock-up ────────────────────────────────────────────────── */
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
       * Each plane folds from where it actually joins the rest of the mark, not from the
       * centre of its own bounding box — material unfolding rather than shapes popping.
       * transform-box: view-box makes transform-origin resolve in viewBox units, so
       * these are the same coordinates the path data uses.
       */
      #pre-loader .pp-plane {
        transform-box: view-box;
        opacity: 0;
        will-change: transform, opacity;
      }
      #pre-loader .pp-bowl,
      #pre-loader .pp-face { transform-origin: 32px 5.5px; }
      #pre-loader .pp-descender { transform-origin: 32px 27.2px; }

      /*
       * Deepest plane first. Leading with the shadowed face establishes the fold before
       * the lit one arrives, so the mark reads as one object catching light from one
       * direction. Lit face first reads as two flat shapes stacking.
       */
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
       * The specular rake: one narrow highlight crossing the mark, once. Clipped to the
       * mark's box, entering and leaving fully off both edges, with opacity peaking
       * mid-travel so there is never a hard edge at the boundary — that peak-in-the-
       * middle shape is what makes it read as light moving over a surface rather than a
       * white bar sliding past.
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
       * The wordmark. The two halves of the name arrive from opposite sides and meet —
       * the letter-spacing gesture done with transforms, which the compositor can do
       * without re-measuring text on every frame.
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
       * The hand-off, added by main.tsx once React has painted AND the sequence has had
       * its still beat. The lock-up eases toward the size the header logo will be, so
       * the two read as one object being set down rather than a swap.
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
       * Reduced motion: the destination, not the journey.
       *
       * Not "skip the animation" — a customer who asked their OS for less motion still
       * gets a branded launch, just a still one. Everything is placed at its final
       * value with no travel, no fold and no rake; only the cross-fade remains, because
       * an instant cut between two screens is itself a jarring motion.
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
 * The mark, inline, as three separately animatable planes.
 *
 * Path data is byte-identical to `components/brand/PulsePayMark.tsx` and to the mobile
 * `Logo.tsx`. Gradients are not used here: this paints before the stylesheet, so it
 * cannot resolve `hsl(var(--primary))`, and two flat tones from the shared brand
 * constants give the same two-plane read at 56px.
 *
 * `aria-hidden` throughout, with no text alternative: this is a decorative curtain over
 * an app that is about to announce itself properly. A screen reader user gets the login
 * page, not a description of a loading animation.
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

  /*
   * The public marketing pages, which get no launch reveal.
   *
   * A SUBSET of the list above, and the difference is the point. The auth routes are light-only
   * for the same styling reason as the marketing pages, but they are not marketing: /login is
   * where opening the app begins, and the reveal is a launch animation, so it belongs there. What
   * it does not belong in front of is a page somebody followed a link to read.
   *
   * Written as its own literal rather than derived by subtracting the auth paths, because the two
   * lists answer different questions and will drift for different reasons — a new marketing page
   * is light-only AND unrevealed, a new auth screen is light-only and NOT. Deriving one from the
   * other would make adding either one silently change the other.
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
