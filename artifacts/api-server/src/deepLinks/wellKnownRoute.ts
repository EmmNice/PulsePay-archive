import type { Express, Request, Response } from "express";
import { logger } from "../lib/logger";
import {
  buildAppleAppSiteAssociation,
  buildAssetLinks,
  deepLinkConfig,
} from "./config";

/**
 * The two documents that make the mobile app's deep-link claims verify.
 *
 * ## This has to be registered before serveStatic
 *
 * serveStatic() ends with a pathless `app.use` that answers every remaining
 * request with index.html. So before this route existed, both of these URLs
 * returned **200 with an HTML document** rather than 404 — the Android verifier and
 * Apple's CDN received a success status and a body that was not JSON. That is
 * strictly worse than a 404, and it is invisible from a browser, where the URL just
 * looks like the app.
 *
 * `express.static` would not have picked up a checked-in file either: its `dotfiles`
 * option defaults to "ignore", so anything under a `.well-known` directory is
 * skipped and falls through to the same catch-all.
 *
 * ## Why 404 rather than 503 when unconfigured
 *
 * 404 is the accurate answer. It means "this domain declares no association", which
 * is exactly the state of things when the fingerprint or team id is absent. 503
 * would claim a transient fault and invite retries against something that will not
 * change until someone sets a variable.
 *
 * The two platforms are independent on purpose. The Android fingerprint can be read
 * out of the Play Console today; the Apple team id needs a Developer account that
 * may not exist yet. Either can go live without waiting for the other.
 */
export function registerWellKnownRoutes(app: Express): void {
  /*
   * Android Digital Asset Links.
   *
   * Registered unconditionally and branching inside the handler, matching
   * registerInboundEmailRoutes: whether a document exists is a property of the
   * deployment's configuration, not of the build, and skipping registration would
   * hand the request to the SPA catch-all — reintroducing the 200-with-HTML answer
   * this route exists to remove.
   */
  app.get("/.well-known/assetlinks.json", (_req: Request, res: Response) => {
    const problem = deepLinkConfig.androidProblem;
    if (problem) {
      res.status(404).json({ message: "No Android app association is configured." });
      return;
    }
    // Static for the lifetime of a deployment, and re-fetched by the verifier on a
    // schedule we do not control, so a short cache is safe and reduces churn.
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.type("application/json").json(buildAssetLinks());
  });

  /*
   * Apple App Site Association.
   *
   * No .json extension — Apple fetches this exact path — and it must be served as
   * application/json, which res.type() pins regardless of the extension.
   */
  app.get("/.well-known/apple-app-site-association", (_req: Request, res: Response) => {
    const problem = deepLinkConfig.appleProblem;
    if (problem) {
      res.status(404).json({ message: "No Apple app association is configured." });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.type("application/json").json(buildAppleAppSiteAssociation());
  });

  /*
   * State at boot, named rather than implied.
   *
   * A deep link that opens a browser gives no clue whether the cause is a missing
   * variable, a malformed one, or a claim the app never made. Logging the reason
   * once means that question is answered by the logs instead of by experiment.
   */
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
