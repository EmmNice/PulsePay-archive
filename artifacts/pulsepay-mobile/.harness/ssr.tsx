import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
// react-native-web's SSR entry point. Aliased from "react-native" by the Vite config.
import { AppRegistry } from "react-native";
import { writeFileSync } from "node:fs";
import { Harness } from "./Harness";

/**
 * Server-render the mobile components to a standalone HTML file.
 *
 * ## Why SSR rather than a browser bundle
 *
 * The browser automation in this environment cannot reach the sandbox: `localhost`
 * is in a different network namespace, `file://` is blocked, and the page-evaluation
 * context has no filesystem access. The only way to get a page in front of the
 * browser is to hand it an HTML *string*, and a client bundle carrying React,
 * react-dom and react-native-web is ~340 kB — too large to pass as an argument.
 *
 * `AppRegistry.getApplication()` is react-native-web's official SSR hook. It runs the
 * REAL components through the REAL StyleSheet-to-CSS compiler and returns the markup
 * plus exactly the CSS rules those components used. The result is a few kB, small
 * enough to pass directly, and it is not a reimplementation — every rule in it was
 * produced by react-native-web from the app's own `StyleSheet.create` calls.
 *
 * ## What this verifies, and what it does not
 *
 * Verifies: the flexbox layout react-native-web computes, whether the PAN fits on
 * one line, whether the four-column bottom row collides, gradient stops and
 * direction, the SVG geometry of the chip and the Mastercard mark, and the colour
 * values.
 *
 * Does NOT verify: Yoga's own layout on a device (react-native-web uses the
 * browser's flexbox, which is very close but not identical), native shadow
 * rendering, or `aspectRatio` rounding on real hardware. This is a strong check, not
 * a substitute for a handset.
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
 * The page background matches the LIGHT theme, because that is the theme these scenes render in.
 *
 * It was #0F1115 — near-black — and that is a trap rather than a style choice. ThemeProvider reads
 * the appearance preference through lib/secureStorage, which this harness shims to an empty Map,
 * so every scene resolves to the light palette: foreground is #151A21. Painted on a near-black
 * page, every piece of primary text rendered invisible while muted text stayed legible — so a
 * screenshot looked like a real contrast bug in the component, twice, and both times the component
 * was fine. Anything with a translucent fill (a tinted banner, an enabled toggle) shows the page
 * through and inherits the problem.
 *
 * Matching the palette the scenes actually use makes a screenshot mean what it appears to mean. A
 * dark-mode scene would need to seed the preference shim instead of repainting this.
 *
 * NOTE: no backticks anywhere in this block. It lives inside a template literal, so one would end
 * the string and the build fails with a parse error pointing at the next identifier.
 */
html,body{margin:0;padding:0;background:#F7F8FA}
/*
 * 390px is one phone. A scene that puts two frames side by side sets HARNESS_WIDTH so the wrapper
 * does not clip the second one — the pin-compare scene is worthless if half of it is off-page.
 */
#root{width:${process.env.HARNESS_WIDTH ?? "390"}px;margin:0 auto}
.harness-label{font-family:'Plus Jakarta Sans',sans-serif;font-size:10px;letter-spacing:.09em;text-transform:uppercase;color:#5F6872;padding:16px 20px 6px}
</style>
</head>
<body><div id="root">${body}</div></body>
</html>`;

writeFileSync(new URL("./render.html", import.meta.url), html, "utf8");
console.log(`wrote render.html — ${html.length} bytes (markup ${body.length}, css ${styles.length})`);
