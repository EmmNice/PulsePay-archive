/**
 * One canonical hostname.
 *
 * ## The defect
 *
 * `www.pulsepay.com.ng` answered Railway's own `{"status":"error","code":404,"message":"Application not
 * found"}` on every path — including `/api/health` — because the DNS record existed and pointed at
 * Railway while the domain was never attached to the service. The platform 404'd before our code was
 * reached, so nothing in the application could report it and nothing in the application could fix it.
 *
 * The `www` form is what a browser autocompletes from an old bookmark and what most people type, so this
 * was a dead front door.
 *
 * ## What this file pins
 *
 * The code half: once the hostname routes here, it must redirect to the apex rather than serve a second
 * copy of the app. Asserted over the source rather than by booting Express, because `app.ts` runs
 * migrations, opens a pool and schedules cron on import — the property worth pinning is the shape of the
 * middleware and its position, and both are readable without paying that cost.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(import.meta.dirname, "..", "app.ts"), "utf8");

/** Comments stripped: prose describing the rule must not satisfy a test looking for the rule. */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("the www host is redirected, not served", () => {
  it("redirects the www form to the apex", () => {
    expect(CODE).toContain("`www.${CANONICAL_HOST}`");
    expect(CODE).toMatch(/res\.redirect\(\s*308\s*,\s*`https:\/\/\$\{CANONICAL_HOST\}\$\{req\.originalUrl\}`\s*\)/);
  });

  it("uses 308, so a stray POST keeps its method and body", () => {
    /*
     * A 301 historically permits a client to turn POST into GET, which would silently convert a payment
     * request into a page load. Almost no API traffic will arrive on www — the clients are built against
     * the apex — but "almost none" is the wrong basis for choosing what happens to the exception.
     */
    expect(CODE).toContain("res.redirect(308,");
    expect(CODE).not.toMatch(/res\.redirect\(\s*30[12]\s*,\s*`https:\/\/\$\{CANONICAL_HOST\}/);
  });

  it("preserves the path and query, so a deep link survives", () => {
    // Landing everybody on the home page would lose whatever they actually clicked.
    expect(CODE).toContain("${req.originalUrl}");
  });

  it("runs before CORS, sessions and the rate limiters", () => {
    /*
     * Position is the point: a redirect should cost no rate-limit quota, must not set a session cookie on
     * a hostname we are about to leave, and nothing downstream should have to know which name it was
     * reached on.
     *
     * Measured on the RAW source, not the comment-stripped copy. The stripper is a regex, and `app.ts`
     * contains `/*` sequences inside string literals (CSP directives, message text), so a non-greedy
     * comment match can run from one of those to a later `*\/` and swallow real code — which reorders
     * indices and made this assertion fail against a correctly ordered file. Comments cannot invent a
     * second `res.redirect(308,`, so they are harmless to an ORDERING check; they are only a hazard to
     * the absence checks above, which keep using the stripped copy.
     */
    const redirect = SRC.indexOf("res.redirect(308,");
    const cors = SRC.indexOf('res.setHeader("Access-Control-Allow-Origin"');
    const session = SRC.indexOf("app.use(legacySessionCookieShim)");
    expect(redirect).toBeGreaterThan(-1);
    expect(cors).toBeGreaterThan(-1);
    expect(session).toBeGreaterThan(-1);
    expect(redirect).toBeLessThan(cors);
    expect(redirect).toBeLessThan(session);
  });

  it("matches on the customer's hostname, case-insensitively", () => {
    // `Host` is not case-normalised by the client, and `WWW.` is a legal spelling.
    expect(CODE).toMatch(/req\.hostname \|\| ""\)\.toLowerCase\(\)/);
  });

  it("does not redirect the apex, or anything else", () => {
    /*
     * An over-broad rule here takes the whole product down. The condition is an exact equality against the
     * single www hostname — not a `startsWith`, not a regex on "www", and not an inverse test that would
     * redirect every host that is NOT the apex (which would catch the Railway internal hostname, the
     * healthcheck and every preview URL).
     */
    expect(CODE).toMatch(/host === `www\.\$\{CANONICAL_HOST\}`/);
    expect(CODE).not.toMatch(/host !== CANONICAL_HOST/);
    expect(CODE).not.toMatch(/host\.startsWith\("www/);
  });

  it("still allows the www origin through CORS", () => {
    /*
     * Deliberately unchanged. The redirect handles a browser NAVIGATING to www; the CORS allowlist covers
     * a page already loaded on www making a credentialed call, which can still happen from a cached
     * document during the cutover. Removing it would turn one problem into two.
     */
    expect(SRC).toContain('"https://www.pulsepay.com.ng"');
  });
});
