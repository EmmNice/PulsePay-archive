import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
/*
 * The design system, in cascade order — the same three imports the merchant dashboard and the
 * checkout make. One design language, three independently built bundles.
 */
import "@workspace/collect-ui/tokens.css";
import "@workspace/collect-ui/base.css";
import "@workspace/collect-ui/components.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("The #root element is missing from index.html.");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
