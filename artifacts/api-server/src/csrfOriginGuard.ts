import type { NextFunction, Request, Response } from "express";

/**
 * Cross-site request forgery guard for cookie-authenticated API calls.
 *
 * Production session cookies are `SameSite=None; Secure`, so a third-party page's plain HTML form
 * can still deliver a state-changing POST with the customer's session; CORS only blocks reading the
 * response. A POST, PUT, PATCH or DELETE under `/api/` is refused when its `Origin` (or `Referer`
 * when `Origin` is missing) fails the CORS allowlist and is not this server's own host.
 * Requests with neither header pass (native clients, provider callbacks, one-click unsubscribe).
 * `Origin: null` is untrusted. Exempt: `/api/webhooks/` and requests with an `Authorization` header.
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
