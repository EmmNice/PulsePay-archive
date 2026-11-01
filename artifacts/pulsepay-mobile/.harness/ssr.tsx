import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
// react-native-web's SSR entry point. Aliased from "react-native" by the Vite config.
import { AppRegistry } from "react-native";
import { writeFileSync } from "node:fs";
import { Harness } from "./Harness";

/**
 * Server-render the mobile components to a standalone HTML file.
 *
 * The browser automation here cannot load localhost or file:// URLs, and a client
 * bundle (~340 kB) is too large to pass as a string, so this uses react-native-web's
 * `AppRegistry.getApplication()` SSR hook to emit the real markup and generated CSS.
 * It checks web flexbox layout, SVG geometry and colours, not Yoga layout, native
 * shadows or on-device `aspectRatio` rounding.
 */
AppRegistry.registerComponent("Harness", () => Harness);

const { element, getStyleElement } = (AppRegistry as any).getApplication("Harness", {});

const body = renderToStaticMarkup(element);
const styles = renderToStaticMarkup(getStyleElement());

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>PulsePay mobile card render</title>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet"/>
${styles}
<style>
/* expo-font registers families as e.g. Outfit_700Bold; map those to the real ones. */
@font-face{font-family:'Outfit_400Regular';src:local('Outfit');font-weight:400}
@font-face{font-family:'Outfit_500Medium';src:local('Outfit');font-weight:500}
@font-face{font-family:'Outfit_600SemiBold';src:local('Outfit');font-weight:600}
@font-face{font-family:'Outfit_700Bold';src:local('Outfit');font-weight:700}
@font-face{font-family:'PlusJakartaSans_400Regular';src:local('Plus Jakarta Sans');font-weight:400}
@font-face{font-family:'PlusJakartaSans_500Medium';src:local('Plus Jakarta Sans');font-weight:500}
@font-face{font-family:'PlusJakartaSans_600SemiBold';src:local('Plus Jakarta Sans');font-weight:600}
@font-face{font-family:'PlusJakartaSans_700Bold';src:local('Plus Jakarta Sans');font-weight:700}
/*
 * Light page background: the secureStorage shim is an empty Map, so every scene renders in the
 * light theme. A dark page makes primary text invisible and looks like a contrast bug. For a dark
 * scene, seed the preference shim instead.
 * No backticks in this block: it is inside a template literal.
 */
html,body{margin:0;padding:0;background:#F7F8FA}
/* 390px is one phone. Side-by-side scenes set HARNESS_WIDTH so the second frame is not clipped. */
#root{width:${process.env.HARNESS_WIDTH ?? "390"}px;margin:0 auto}
.harness-label{font-family:'Plus Jakarta Sans',sans-serif;font-size:10px;letter-spacing:.09em;text-transform:uppercase;color:#5F6872;padding:16px 20px 6px}
</style>
</head>
<body><div id="root">${body}</div></body>
</html>`;

writeFileSync(new URL("./render.html", import.meta.url), html, "utf8");
console.log(`wrote render.html — ${html.length} bytes (markup ${body.length}, css ${styles.length})`);
