/**
 * The web launch reveal, which lives in the pre-React shell.
 *
 * ## Why the shell, and why that makes these tests worth having
 *
 * The reveal's CSS is inlined into `<head>` and its markup into `<body>` by
 * `shellPlugin` in `vite.config.ts`, so both are parsed and painted before a single byte
 * of the bundle executes. That is the whole reason it is there — it starts at first
 * paint on a cold cache, where a React-rendered animation would still be waiting for its
 * own JavaScript.
 *
 * It also means nothing about it is covered by a component test. The failure modes are:
 * the timings silently drifting from the mobile app's, the animation being cut off
 * because `main.tsx` deletes the overlay too early, the overlay swallowing the first
 * click, or the admin console accidentally inheriting a customer-branded launch. Each
 * one gets an assertion below.
 *
 * The shell is generated from `@workspace/launch-sequence` at build time, so the tests
 * compare the emitted CSS against that module rather than against copied numbers.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  EASE_ENTRANCE,
  EASE_EXIT,
  EASE_GLIDE,
  LAUNCH_BRAND,
  LAUNCH_MARK_SIZE,
  LAUNCH_SURFACE,
  cssBezier,
  handoffScale,
  launchTimeline,
  planeStartMs,
} from "@workspace/launch-sequence";

import { SHELLS } from "../../shell/shells.mjs";

const WEB = resolve(import.meta.dirname, "../..");
const customer = SHELLS.customer;
const admin = SHELLS.admin;
const timeline = launchTimeline("full");

/**
 * Every `@keyframes` block, with braces balanced.
 *
 * A regex cannot do this: keyframe bodies contain nested `{ }` for each stop, so a
 * non-greedy match stops at the first inner brace and a greedy one runs on into the
 * following rules. The first version of this test did the latter and "passed" a
 * `transition` declaration that was never inside a keyframes block at all.
 */
function keyframeBlocks(css: string): Array<{ name: string; body: string }> {
  const blocks: Array<{ name: string; body: string }> = [];
  const re = /@keyframes\s+([\w-]+)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
      i++;
    }
    blocks.push({ name: match[1], body: css.slice(re.lastIndex, i - 1) });
  }
  return blocks;
}

describe("the reveal paints before any JavaScript", () => {
  it("ships the mark as inline SVG in the shell body", () => {
    // Not an <img>, not a background-image, not a Lottie file: nothing to fetch, so it
    // cannot be late.
    expect(customer.body).toContain("<svg");
    expect(customer.body).toContain('viewBox="0 0 64 64"');
  });

  it("ships three separately animatable planes", () => {
    for (const plane of ["pp-bowl", "pp-face", "pp-descender"]) {
      expect(customer.body).toContain(plane);
    }
  });

  it("loads no image, font file or animation library", () => {
    expect(customer.body).not.toMatch(/<img|url\(/);
    expect(customer.style).not.toMatch(/@font-face|url\(/);
  });

  it("replaced the spinner entirely", () => {
    // The old shell was a 40px border-spinner and the words "Loading PulsePay…" — the
    // first thing every visitor saw, communicating only "wait".
    expect(customer.body).not.toContain("Loading PulsePay");
    expect(customer.body).not.toContain("spinner");
    expect(customer.style).not.toContain("@keyframes spin ");
  });
});

describe("the timings are generated from the shared module, not transcribed", () => {
  it("folds the deepest plane first, at the shared stagger", () => {
    /*
     * Deep plane first is the whole depth read — the shadowed face has to establish the
     * fold before the lit one arrives. If these delays were ever reordered the mark would
     * read as two flat shapes stacking.
     */
    expect(customer.style).toContain(
      `pp-fold-deep ${timeline.planes.duration}ms ${cssBezier(EASE_ENTRANCE)} ${planeStartMs("full", 0)}ms`,
    );
    expect(customer.style).toContain(
      `pp-fold ${timeline.planes.duration}ms ${cssBezier(EASE_ENTRANCE)} ${planeStartMs("full", 1)}ms`,
    );
    expect(customer.style).toContain(
      `pp-fold ${timeline.planes.duration}ms ${cssBezier(EASE_ENTRANCE)} ${planeStartMs("full", 2)}ms`,
    );
  });

  it("rakes the light once, on the glide curve", () => {
    expect(timeline.rake).not.toBeNull();
    expect(customer.style).toContain(
      `pp-rake ${timeline.rake!.duration}ms ${cssBezier(EASE_GLIDE)} ${timeline.rake!.start}ms`,
    );
    // One pass, not a loop. A repeating shimmer is what makes a splash look cheap.
    expect(customer.style).not.toMatch(/pp-rake[^;]*infinite/);
  });

  it("brings the wordmark in on the shared timing", () => {
    expect(customer.style).toContain(
      `pp-word ${timeline.wordmark.duration}ms ${cssBezier(EASE_ENTRANCE)} ${timeline.wordmark.start}ms`,
    );
  });

  it("hands off over the shared duration, on the exit curve", () => {
    expect(customer.style).toContain(
      `transition: opacity ${timeline.handoff.duration}ms ${cssBezier(EASE_EXIT)}`,
    );
  });

  it("scales the lock-up to the shared hand-off scale", () => {
    expect(customer.style).toContain(`scale(${handoffScale()})`);
  });

  it("sizes the mark from the shared constant", () => {
    expect(customer.style).toContain(`width: ${LAUNCH_MARK_SIZE}px`);
  });
});

describe("only the compositor is asked to do work", () => {
  it("animates nothing but transform and opacity", () => {
    /*
     * Anything else — width, top, filter, letter-spacing — forces layout or paint on
     * every frame, which is where jank comes from on a mid-range device. Every keyframe
     * block is checked rather than spot-sampled.
     */
    const blocks = keyframeBlocks(customer.style);
    expect(blocks.length).toBeGreaterThan(4);
    for (const { name, body } of blocks) {
      const props = (body.match(/[a-z-]+(?=\s*:)/g) ?? []).map((p) => p.trim());
      expect(props.length, `${name} declares nothing`).toBeGreaterThan(0);
      for (const prop of props) {
        expect(["transform", "opacity"], `@keyframes ${name} animates ${prop}`).toContain(prop);
      }
    }
  });

  it("declares will-change on the moving layers", () => {
    expect(customer.style).toMatch(/will-change:\s*transform,\s*opacity/);
  });

  it("does not animate letter-spacing, which would re-measure text every frame", () => {
    expect(customer.style).not.toMatch(/@keyframes[^}]*letter-spacing/);
    // The replacement gesture: the two halves of the name translate toward each other.
    expect(customer.style).toContain("pp-join-left");
    expect(customer.style).toContain("pp-join-right");
  });
});

describe("the reveal cannot get in the way", () => {
  it("never swallows a click", () => {
    // React mounts underneath while this fades. An invisible fixed overlay eating the
    // first press of the login form would be worse than the spinner it replaces.
    expect(customer.style).toMatch(/#pre-loader\s*\{[^}]*pointer-events:\s*none/);
  });

  it("is hidden from assistive technology", () => {
    expect(customer.body).toContain('aria-hidden="true"');
    expect(customer.body).toContain('focusable="false"');
  });

  it("is removed from the DOM rather than left as an invisible layer", () => {
    const main = readFileSync(join(WEB, "src/main.tsx"), "utf8");
    expect(main).toContain("loader.remove()");
  });
});

describe("respecting reduced motion", () => {
  it("has a prefers-reduced-motion block", () => {
    expect(customer.style).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("shows the final state instead of cutting the brand entirely", () => {
    /*
     * Someone who asked their OS for less motion has not asked to see less of the
     * product. The planes and wordmark are placed at their final values — `animation:
     * none` with `opacity: 1` and `transform: none` — rather than hidden.
     */
    const block = customer.style.slice(
      customer.style.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(block).toContain("animation: none");
    expect(block).toContain("opacity: 1");
    expect(block).toContain("transform: none");
    // The travelling highlight is the one thing dropped outright.
    expect(block).toMatch(/\.pp-rake\s*\{\s*display:\s*none/);
  });

  it("main.tsx picks the reduced timeline too, so the fade is not mistimed", () => {
    const main = readFileSync(join(WEB, "src/main.tsx"), "utf8");
    expect(main).toContain("prefers-reduced-motion: reduce");
    expect(main).toContain("variantFor");
  });
});

describe("the hand-off never makes a slow load slower", () => {
  const main = readFileSync(join(WEB, "src/main.tsx"), "utf8");

  it("waits out only the REMAINDER of the sequence", () => {
    /*
     * `performance.now()` is time since navigation start, within a frame or two of when
     * the inline CSS began animating. Subtracting it and clamping at zero means a bundle
     * that arrived late dissolves the reveal immediately, so this can only ever consume
     * time the customer was already spending.
     */
    expect(main).toContain("performance.now()");
    expect(main).toMatch(/Math\.max\(0,\s*timeline\.handoff\.start\s*-\s*elapsed\)/);
  });

  it("no longer deletes the overlay the instant React renders", () => {
    // With a spinner that was correct. With a sequence it cut the reveal off mid-fold —
    // the better the connection, the less of the brand anyone saw.
    expect(main).toContain("handOffPreLoader()");
    expect(main).not.toMatch(/root\.render\(<App \/>\);\s*\n\s*removePreLoader\(\);/);
  });

  it("still removes it immediately when the app failed to start", () => {
    // An error has to be visible at once; there is no brand moment left to finish.
    expect(main).toMatch(/function showFatalError[\s\S]{0,120}removePreLoader\(\)/);
  });

  it("takes its timings from the shared module rather than a magic number", () => {
    expect(main).toContain("@workspace/launch-sequence");
    expect(main).toContain("timeline.handoff.duration");
  });
});

describe("the launch surface matches everywhere it appears", () => {
  it("uses the shared surface colours", () => {
    // If the shell background drifts from --background, the first paint shows a step
    // change into the app — the exact flash this feature removes.
    expect(customer.style).toContain(`background: ${LAUNCH_SURFACE.light}`);
    expect(customer.style).toContain(`background: ${LAUNCH_SURFACE.dark}`);
  });

  it("agrees with --background in index.css", () => {
    const css = readFileSync(join(WEB, "src/index.css"), "utf8");
    expect(css).toContain(LAUNCH_SURFACE.light);
    expect(css).toContain(LAUNCH_SURFACE.dark);
  });

  it("paints the mark in the shared brand coral", () => {
    expect(customer.body).toContain(LAUNCH_BRAND.primary);
    expect(customer.body).toContain(LAUNCH_BRAND.deepLight);
  });

  it("supports dark mode, since the shell paints before the app can", () => {
    expect(customer.style).toContain("html.dark #pre-loader");
  });
});

describe("the reveal is a launch moment, so the marketing pages do not get one", () => {
  /*
   * Reported as: "remove that ad or marketing intro, the one that shows when you launch the app —
   * that's supposed to be mainly on the app, not landing page."
   *
   * The reveal belongs to opening the app. In front of a page somebody followed a link to read it
   * is an interstitial, shown to the least patient audience the product has.
   *
   * The whole mechanism is pre-paint, which is what these assertions are really protecting: a
   * decision made in React would let the reveal paint first and then vanish, which is a flash —
   * strictly worse than the animation it was meant to remove.
   */
  const MARKETING = [
    "'/'",
    "'/privacy'",
    "'/terms'",
    "'/features'",
    "'/how-it-works'",
    "'/security'",
    "'/faq'",
    "'/contact'",
    "'/demo'",
  ];

  function noRevealList(): string {
    const at = customer.themeInit.indexOf("NO_REVEAL_PATHS");
    expect(at, "NO_REVEAL_PATHS is gone from the theme bootstrap").toBeGreaterThan(-1);
    return customer.themeInit.slice(at, customer.themeInit.indexOf("]", at));
  }

  it("decides in theme-init.js, the only script that runs before first paint", () => {
    /*
     * Production CSP is `script-src 'self'` with no `'unsafe-inline'`, so an inline script is not
     * available; and `main.tsx` is a module, which defers. This file is a blocking classic script
     * in <head>, so the class lands on <html> before the body is parsed.
     */
    expect(customer.themeInit).toContain("classList.add('pp-no-reveal')");
  });

  it("hides the overlay in the shell CSS, so it is never drawn rather than removed", () => {
    expect(customer.style).toMatch(/html\.pp-no-reveal #pre-loader\s*\{\s*display:\s*none/);
  });

  it("covers every public marketing route", () => {
    const list = noRevealList();
    for (const path of MARKETING) expect(list, path).toContain(path);
  });

  it("does NOT suppress it on the auth routes, where opening the app begins", () => {
    /*
     * The distinction that makes this a fix rather than a deletion. These are light-only for the
     * same styling reason as the marketing pages, so a change that conflated the two lists would
     * silently take the brand moment off the sign-in screen as well.
     */
    const list = noRevealList();
    for (const path of ["'/login'", "'/signup'", "'/forgot-password'", "'/reset-password'"]) {
      expect(list, path).not.toContain(path);
    }
  });

  it("is a strict subset of the light-only paths", () => {
    // Every marketing page is also light-only. If one were listed here and not there it would be
    // unrevealed AND dark-capable, which no public page is.
    const lightOnly = customer.themeInit.slice(
      customer.themeInit.indexOf("LIGHT_ONLY_PATHS = ["),
      customer.themeInit.indexOf("]", customer.themeInit.indexOf("LIGHT_ONLY_PATHS = [")),
    );
    for (const path of MARKETING) expect(lightOnly, path).toContain(path);
  });

  /**
   * RUN the bootstrap, rather than reading it.
   *
   * Every other assertion in this file matches strings, which is the right tool for generated CSS
   * but a weak one here: the decision is a branch, and a branch can be present and wrong. A typo in
   * one path, or the class added before something clears it, passes a `toContain` and ships a
   * landing page that still flashes.
   *
   * So the script is executed against a minimal stand-in for the two globals it touches, once per
   * route, and the resulting class list is asserted. `remove` deletes only what it is given, as the
   * real `classList` does — which is what proves `pp-no-reveal` survives the `remove('light',
   * 'dark')` call that follows it.
   */
  function classesFor(pathname: string): string[] {
    const classes = new Set<string>();
    const root = {
      classList: {
        add: (c: string) => classes.add(c),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        contains: (c: string) => classes.has(c),
      },
    };
    const store: Record<string, string> = {};
    const fn = new Function("document", "localStorage", "window", customer.themeInit);
    fn(
      { documentElement: root },
      { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => void (store[k] = v) },
      { location: { pathname }, matchMedia: () => ({ matches: false }) },
    );
    return [...classes];
  }

  it.each(["/", "/features", "/how-it-works", "/security", "/faq", "/contact", "/demo", "/privacy", "/terms"])(
    "actually suppresses the reveal on %s when the script runs",
    (path) => {
      expect(classesFor(path)).toContain("pp-no-reveal");
    },
  );

  it.each(["/login", "/signup", "/forgot-password", "/reset-password", "/dashboard", "/transfer"])(
    "actually keeps the reveal on %s when the script runs",
    (path) => {
      expect(classesFor(path)).not.toContain("pp-no-reveal");
    },
  );

  it("still sets the theme class alongside it", () => {
    // The suppression is added in the middle of the theme bootstrap, before it clears and re-adds
    // light/dark. If it were added after, or if the clear were widened, one of the two would be
    // lost — and losing the theme class would repaint the whole marketing site.
    expect(classesFor("/").sort()).toEqual(["light", "pp-no-reveal"]);
  });

  it("main.tsx dismisses it at once instead of waiting out a sequence that never played", () => {
    /*
     * Otherwise an invisible `position: fixed` layer sits over the page for the length of the
     * timeline. It is `pointer-events: none`, so nothing breaks — but leaving it is the kind of
     * detail that turns into "why is the landing page slow".
     */
    const main = readFileSync(join(WEB, "src/main.tsx"), "utf8");
    const at = main.indexOf('classList.contains("pp-no-reveal")');
    expect(at, "main.tsx no longer checks for the suppressed case").toBeGreaterThan(-1);
    expect(main.slice(at, at + 120)).toContain("removePreLoader()");
  });

  it("reads the class rather than repeating the path list", () => {
    /*
     * One source for which routes are affected. A second copy in the bundle is a second thing to
     * forget when a marketing page is added.
     *
     * The absence checked is a path LITERAL, not the words "NO_REVEAL_PATHS" — `main.tsx` names
     * that list in a comment, on purpose, to say where the routes are decided. Pointing at the
     * single source is the opposite of duplicating it.
     */
    const main = readFileSync(join(WEB, "src/main.tsx"), "utf8");
    expect(main).not.toContain("NO_REVEAL_PATHS = [");
    expect(main).not.toContain("/how-it-works");
  });
});

describe("the admin console keeps its own, unbranded loader", () => {
  /*
   * Deliberate, and already documented in `shells.mjs`: a loading screen on an internal
   * tool has no reason to advertise the product. The console also reloads mid-login
   * (`window.location.href = "/admin"`), so its shell must stay dark and instant.
   */
  it("has no reveal markup", () => {
    expect(admin.body).not.toContain("pp-lockup");
    expect(admin.body).not.toContain("<svg");
    expect(admin.body).toContain("Loading console");
  });

  it("stays on its own dark surface", () => {
    expect(admin.style).toContain("#0a0a12");
    expect(admin.style).not.toContain(LAUNCH_SURFACE.light);
  });

  it("is dismissed immediately, not waited out", () => {
    /*
     * `main.tsx` is shared by both builds. Without this branch the console would have sat
     * behind a sequence that is not there for over a second on every load. Detected from
     * the markup rather than a build flag, so the two cannot disagree.
     */
    const main = readFileSync(join(WEB, "src/main.tsx"), "utf8");
    expect(main).toContain('loader.querySelector(".pp-lockup")');
    const guard = main.slice(main.indexOf('querySelector(".pp-lockup")'));
    expect(guard.slice(0, 160)).toContain("removePreLoader()");
  });
});
