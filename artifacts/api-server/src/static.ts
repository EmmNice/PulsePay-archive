import express, { type Express } from "express";
import fs from "fs";
import path from "path";

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  // Hashed assets (JS/CSS bundles) — cached forever; content hash changes on each deploy
  app.use("/assets", express.static(path.join(distPath, "assets"), {
    index: false,
    maxAge: "1y",
    immutable: true,
  }));

  // All other static files (favicon, manifest, etc.) — no cache
  app.use(express.static(distPath, { index: false, maxAge: 0 }));

  // ── SPA catch-all — always serve index.html; never cache the HTML shell ────
  // Express 5 changed wildcard handling: app.use("*", ...) no longer works as
  // a universal catch-all. Using app.use with no path matches all unhandled
  // requests, which is the correct SPA fallback pattern.
  app.use((_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}

function getInlineAdminPortal(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>PulsePay Admin</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0a0a12;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .box{text-align:center;padding:2rem}
  h1{font-size:1.4rem;margin-bottom:.5rem}
  p{color:#888;font-size:.9rem}
  /* Coral lightened for this dark panel — EMAIL_BRAND.coralOnDark in src/email.ts.
     Literal rather than imported: a static file server should not pull in the email module
     for a colour. email/__tests__/brand-consistency.test.ts is what catches drift here. */
  a{color:#F0A090;text-decoration:none}
</style>
</head>
<body>
  <div class="box">
    <h1>PulsePay Admin Portal</h1>
    <p>Loading admin portal...</p>
    <script>
      // Try to load admin portal from expected path
      setTimeout(() => { location.reload(); }, 3000);
    </script>
  </div>
</body>
</html>`;
}
