import { type Express } from "express";
import { createServer as createViteServer, createLogger, type UserConfig } from "vite";
import { type Server } from "http";
import viteConfig from "../vite.config";
import fs from "fs";
import path from "path";

const viteLogger = createLogger();

export async function setupVite(server: Server, app: Express) {
  // vite.config.ts exports an async function via defineConfig(async () => {...}).
  // Spreading a function gives {}, so we must call it to get the real config object.
  const resolvedConfig: UserConfig =
    typeof viteConfig === "function"
      ? await (viteConfig as (env: any) => Promise<UserConfig>)({ command: "serve", mode: "development" })
      : (viteConfig as UserConfig);

  const hmrOptions = process.env.REPLIT_DEV_DOMAIN
    ? {
        server,
        path: "/vite-hmr",
        clientPort: 443,
        host: process.env.REPLIT_DEV_DOMAIN,
      }
    : { server, path: "/vite-hmr" };

  const vite = await createViteServer({
    ...resolvedConfig,
    configFile: false,
    customLogger: {
      ...viteLogger,
      error: (msg, options) => {
        // Pre-transform errors are stale HMR noise from the browser — non-fatal.
        if (msg.includes("Pre-transform error") || msg.includes("pre-transform")) {
          viteLogger.warn(`[vite] non-fatal pre-transform error (ignored): ${msg.slice(0, 200)}`);
          return;
        }
        viteLogger.error(msg, options);
        process.exit(1);
      },
    },
    server: {
      middlewareMode: true,
      hmr: hmrOptions,
      allowedHosts: true as const,
    },
    appType: "custom",
  });

  app.use(vite.middlewares);

  app.use("*", async (req, res, next) => {
    const url = req.originalUrl;

    try {
      const clientTemplate = path.resolve(
        import.meta.dirname,
        "..",
        "client",
        "index.html",
      );

      // Always reload index.html from disk so changes are reflected immediately.
      const template = await fs.promises.readFile(clientTemplate, "utf-8");
      const page = await vite.transformIndexHtml(url, template);
      res.status(200).set({
        "Content-Type": "text/html",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
      }).end(page);
    } catch (e) {
      vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });
}
