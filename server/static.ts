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

  // Hashed assets (JS, CSS, images) — cache aggressively; filename changes on every build
  app.use(
    express.static(distPath, {
      maxAge: "1y",
      immutable: true,
      index: false,          // don't auto-serve index.html here — we handle it below with no-cache
    }),
  );

  // index.html and all SPA routes — NEVER cache
  // Forces browsers to always fetch fresh HTML so they pick up the latest hashed bundle filenames
  app.use("*", (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
