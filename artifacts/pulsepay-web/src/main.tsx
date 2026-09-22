import { createRoot } from "react-dom/client";
/*
 * The application to mount, chosen at BUILD time.
 *
 * `@app-root` is a Vite alias resolved from `APP_TARGET` (see vite.config.ts):
 * `customer` resolves it to `./CustomerApp`, `admin` to `./AdminApp`. Because the
 * alias names exactly one module, the other application never enters the import
 * graph and Rollup cannot include it.
 *
 * This replaced a runtime branch — one flag deciding which product `/` rendered —
 * that shipped both applications in every bundle and, when set on the wrong
 * deployment, published the internal admin console on the public customer domain.
 * A build cannot be "the wrong product" if it never contained the other one.
 */
import App from "@app-root";
import { launchTimeline, variantFor } from "@workspace/launch-sequence";
import { installGlobalErrorReporting } from "./lib/globalErrorReporting";
import "./index.css";

/*
 * Installed before the app mounts, so a failure during the very first render — the most
 * damaging kind, because it leaves the customer with no app at all — is still reported.
 */
installGlobalErrorReporting();

function removePreLoader() {
  const loader = document.getElementById("pre-loader");
  if (loader) loader.remove();
}

/**
 * Hand the launch reveal over to React.
 *
 * ## Why this is not just `remove()`
 *
 * The shell paints the brand reveal before any JavaScript runs (see `shell/shells.mjs`),
 * and `removePreLoader()` used to delete it the instant `root.render()` returned. With a
 * spinner that was fine. With a sequence it meant the reveal was cut off mid-fold on a
 * fast connection — the better the network, the less of the brand anyone saw.
 *
 * ## Why it still never delays the app
 *
 * The wait is calculated, not fixed. `performance.now()` is milliseconds since
 * navigation start, which is within a frame or two of when the inline shell CSS began
 * animating, so it is a good measure of how much of the sequence has already played.
 *
 *   - bundle arrives early  → wait out the remainder, so the reveal completes
 *   - bundle arrives late   → `wait` clamps to 0 and it dissolves immediately
 *
 * So this can only ever consume time the customer was going to spend waiting anyway. It
 * cannot make a slow load slower, which is the one thing a launch animation must never
 * do. The overlay is also `pointer-events: none`, so the app underneath is fully
 * interactive throughout the fade.
 *
 * Timings come from the same shared module the CSS was generated from and the mobile app
 * animates against, so the fade cannot start before the sequence's still beat.
 */
function handOffPreLoader() {
  const loader = document.getElementById("pre-loader");
  if (!loader) return;

  /*
   * This file is shared by BOTH builds, and only the customer shell has a reveal to
   * finish. The admin console still ships a spinner, deliberately — a loading screen on
   * an internal tool has no reason to advertise the product — so it must keep the old
   * behaviour of disappearing the moment React is ready. Waiting out a sequence that is
   * not there would have added over a second to every console load.
   *
   * Detected from the markup rather than from a build flag, so the two cannot disagree.
   */
  if (!loader.querySelector(".pp-lockup")) {
    removePreLoader();
    return;
  }

  /*
   * The marketing pages have the reveal markup but never showed it: `theme-init.js` puts
   * `pp-no-reveal` on <html> for those routes and the shell CSS hides `#pre-loader` outright, so
   * there is no animation in progress and nothing to hand over. Waiting out the timeline here
   * would leave an invisible fixed layer in the tree for over a second on exactly the pages that
   * are measured on how fast they appear.
   *
   * Read from the class rather than from a path list, so the routes are decided in ONE place —
   * `NO_REVEAL_PATHS` in `shell/shells.mjs` — and this cannot fall out of step with it.
   */
  if (document.documentElement.classList.contains("pp-no-reveal")) {
    removePreLoader();
    return;
  }

  const reduceMotion =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const timeline = launchTimeline(variantFor({ reduceMotion }));

  const elapsed = typeof performance !== "undefined" ? performance.now() : 0;
  const wait = Math.max(0, timeline.handoff.start - elapsed);

  window.setTimeout(() => {
    // Triggers the CSS transition in the shell; see the `.pp-exit` rules there.
    loader.classList.add("pp-exit");
    // Remove rather than leave a transparent fixed layer in the tree forever.
    window.setTimeout(removePreLoader, timeline.handoff.duration);
  }, wait);
}

function showFatalError(msg: string) {
  removePreLoader();
  const root = document.getElementById("root");
  if (root) {
    root.style.cssText = "";
    root.innerHTML = `<div style="padding:40px;font-family:sans-serif;background:#fff;min-height:100vh;color:#111"><h2 style="color:#dc2626;margin:0 0 12px">App failed to start</h2><pre style="background:#f5f5f5;padding:16px;border-radius:8px;overflow:auto;font-size:12px;white-space:pre-wrap">${msg}</pre><button onclick="location.reload()" style="margin-top:16px;padding:10px 20px;background:#2563eb;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:14px">Reload</button></div>`;
  }
}

window.addEventListener("error", (e) => {
  const hasReactRoot = document.getElementById("root")?.childElementCount ?? 0;
  if (!hasReactRoot) {
    showFatalError(`${e.message}\n\n${e.error?.stack ?? ""}`);
  }
});

window.addEventListener("unhandledrejection", (e) => {
  const hasReactRoot = document.getElementById("root")?.childElementCount ?? 0;
  if (!hasReactRoot) {
    showFatalError(`Unhandled promise rejection:\n${String(e.reason?.stack ?? e.reason ?? e)}`);
  }
});

try {
  const root = createRoot(document.getElementById("root")!);
  root.render(<App />);
  /*
   * Hand over rather than delete. The fatal-error paths above still call
   * `removePreLoader()` directly — if the app failed to start there is no brand moment
   * to finish, and the error has to be visible immediately.
   */
  handOffPreLoader();
} catch (e: any) {
  showFatalError(`createRoot failed:\n${e?.stack ?? String(e)}`);
}
