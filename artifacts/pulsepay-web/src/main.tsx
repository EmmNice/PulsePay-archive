import { createRoot } from "react-dom/client";
import App from "@app-root";
import { launchTimeline, variantFor } from "@workspace/launch-sequence";
import { installGlobalErrorReporting } from "./lib/globalErrorReporting";
import "./index.css";

installGlobalErrorReporting();

function removePreLoader() {
  const loader = document.getElementById("pre-loader");
  if (loader) loader.remove();
}

function handOffPreLoader() {
  const loader = document.getElementById("pre-loader");
  if (!loader) return;

  if (!loader.querySelector(".pp-lockup")) {
    removePreLoader();
    return;
  }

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
    loader.classList.add("pp-exit");
    window.setTimeout(removePreLoader, timeline.handoff.duration);
  }, wait);
}

function showFatalError(msg: string) {
  removePreLoader();
  const root = document.getElementById("root");
  if (root) {
    root.style.cssText = "";
    root.innerHTML = `<div style="padding:40px;font-family:sans-serif;background:#fff;min-height:100vh;color:#111"><h2 style="color:#dc2626;margin:0 0 12px">App failed to start</h2><pre style="background:#f5f5f5;padding:16px;border-radius:8px;overflow:auto;font-size:12px;white-space:pre-wrap"></pre><button type="button" style="margin-top:16px;padding:10px 20px;background:#2563eb;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:14px">Reload</button></div>`;
    // The message can carry text from outside the app, so it is set as text, never as HTML.
    root.querySelector("pre")!.textContent = msg;
    // An inline onclick is blocked by the CSP (script-src 'self').
    root.querySelector("button")!.addEventListener("click", () => location.reload());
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
  handOffPreLoader();
} catch (e: any) {
  showFatalError(`createRoot failed:\n${e?.stack ?? String(e)}`);
}
