import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
/*
 * The design system, in cascade order: tokens define the variables, base resets the document
 * and styles elements from them, components style the primitives, then this app's own rules.
 * The same three imports the merchant dashboard makes — one design language, three bundles.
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
