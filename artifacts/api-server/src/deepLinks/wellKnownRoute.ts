import type { Express, Request, Response } from "express";
import { logger } from "../lib/logger";
import {
  buildAppleAppSiteAssociation,
  buildAssetLinks,
  deepLinkConfig,
} from "./config";

export function registerWellKnownRoutes(app: Express): void {
  app.get("/.well-known/assetlinks.json", (_req: Request, res: Response) => {
    const problem = deepLinkConfig.androidProblem;
    if (problem) {
      res.status(404).json({ message: "No Android app association is configured." });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.type("application/json").json(buildAssetLinks());
  });

  app.get("/.well-known/apple-app-site-association", (_req: Request, res: Response) => {
    const problem = deepLinkConfig.appleProblem;
    if (problem) {
      res.status(404).json({ message: "No Apple app association is configured." });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.type("application/json").json(buildAppleAppSiteAssociation());
  });

  const android = deepLinkConfig.androidProblem;
  const apple = deepLinkConfig.appleProblem;
  logger.info(
    {
      androidAppLinks: android ?? "configured",
      appleUniversalLinks: apple ?? "configured",
    },
    "Deep-link association documents",
  );
}
