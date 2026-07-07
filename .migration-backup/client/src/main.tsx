import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

function removePreLoader() {
  const loader = document.getElementById("pre-loader");
  if (loader) loader.remove();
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
  removePreLoader();
} catch (e: any) {
  showFatalError(`createRoot failed:\n${e?.stack ?? String(e)}`);
}
