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

  // Serve hashed static assets (JS, CSS, images) with no-cache
  app.use(express.static(distPath, { index: false }));

  // ── Admin portal — completely separate standalone page ──────────────────────
  // Any /admin* request gets the admin portal HTML (NOT the user app bundle)
  app.get(["/admin-login", "/admin", "/admin/*"], (_req, res) => {
    const adminHtml = path.resolve(__dirname, "admin-portal.html");
    if (fs.existsSync(adminHtml)) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.sendFile(adminHtml);
    } else {
      // Fallback: inline minimal admin portal
      res.setHeader("Cache-Control", "no-store");
      res.send(getInlineAdminPortal());
    }
  });

  // ── Main user app — serve index.html for all other SPA routes ──────────────
  app.use("*", (_req, res) => {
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
  a{color:#818cf8;text-decoration:none}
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
