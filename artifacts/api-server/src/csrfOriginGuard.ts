import type { NextFunction, Request, Response } from "express";

/**
 * Cross-site request forgery guard for cookie-authenticated API calls.
 *
 * ## Why this is needed
 *
 * Production session cookies are `SameSite=None; Secure` (the admin console calls the API from
 * another origin), so a browser attaches them to requests that a third-party page starts. CORS
 * only stops that page from READING the response. A plain HTML form, which needs no preflight,
 * still delivers a state-changing POST with the victim's session, and `express.urlencoded` is
 * mounted globally, so its body is parsed. The PIN and step-up gates protect debits, but
 * routes without them, such as freezing a card, editing the profile, or removing a saved
 * funding card, could be triggered from any site the customer visited.
 *
 * ## The rule
 *
 * A POST, PUT, PATCH or DELETE under `/api/` is refused when the browser says it came from an
 * origin we do not trust. The origin is taken from the `Origin` header, or from `Referer` when
 * `Origin` is missing. It is trusted when it passes the CORS allowlist (the same function, so
 * the two can never disagree) or when it is this server's own host.
 *
 * When there is no `Origin` and no `Referer`, the request is let through. Native mobile
 * clients, provider callbacks and mail providers' one-click unsubscribe POSTs send neither, and
 * every browser in use sends `Origin` on a cross-site POST. `Origin: null` (sandboxed frames,
 * some cross-origin redirects) counts as untrusted.
 *
 * Exempt: `/api/webhooks/` (server-to-server, authenticated by signature or Basic auth) and
 * requests carrying an `Authorization` header (a cross-site page cannot set one without a
 * preflight, which CORS already refuses).
 */

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface CsrfRequestFacts {
  method: string;
  path: string;
  origin?: string;
  referer?: string;
  host?: string;
  hasAuthorization: boolean;
}

export type CsrfDecision = { allow: true } | { allow: false; claimedOrigin: string };

function originOfReferer(referer: string): string | null {
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function hostOfOrigin(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

export function decideCsrf(
  facts: CsrfRequestFacts,
  isAllowedOrigin: (origin: string) => boolean,
): CsrfDecision {
  if (!STATE_CHANGING_METHODS.has(facts.method.toUpperCase())) return { allow: true };
  if (!facts.path.startsWith("/api/")) return { allow: true };
  if (facts.path.startsWith("/api/webhooks/")) return { allow: true };
  if (facts.hasAuthorization) return { allow: true };

  const claimed =
    facts.origin !== undefined && facts.origin !== ""
      ? facts.origin
      : facts.referer
        ? originOfReferer(facts.referer) ?? "null"
        : undefined;

  if (claimed === undefined) return { allow: true };
  if (claimed === "null") return { allow: false, claimedOrigin: claimed };
  if (isAllowedOrigin(claimed)) return { allow: true };

  const claimedHost = hostOfOrigin(claimed);
  if (claimedHost && facts.host && claimedHost === facts.host.toLowerCase()) return { allow: true };

  return { allow: false, claimedOrigin: claimed };
}

export function csrfOriginGuard(isAllowedOrigin: (origin: string) => boolean) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const decision = decideCsrf(
      {
        method: req.method,
        path: req.path,
        origin: req.headers.origin,
        referer: req.headers.referer,
        host: req.headers.host,
        hasAuthorization: !!req.headers.authorization,
      },
      isAllowedOrigin,
    );
    if (decision.allow) return next();

    // Only the first two path segments: a populated URL here can carry an account number or a
    // user id. The claimed origin is attacker-supplied, so it is length-capped.
    const area = req.path.split("/").slice(0, 3).join("/");
    console.warn(
      `[CSRF] refused ${req.method} ${area}/… from origin ${JSON.stringify(decision.claimedOrigin.slice(0, 120))}`,
    );
    res.status(403).json({
      code: "CROSS_SITE_REQUEST",
      message: "This request came from a site PulsePay does not trust, so it was refused.",
    });
  };
}
