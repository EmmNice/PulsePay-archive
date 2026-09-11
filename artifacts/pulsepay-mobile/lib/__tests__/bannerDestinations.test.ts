/**
 * A banner destination can never point somewhere that does not exist.
 *
 * ## The three failure modes this closes
 *
 * The old system had ONE field, `cta_url`, opened with `Linking.openURL`. So an operator who typed
 * `/airtime` — the obvious thing to try — published a banner whose button silently did nothing,
 * because `openURL` cannot navigate an expo-router route. Fixing that introduces a two-sided system:
 * the server offers ids, the app maps them to routes. Two sides can disagree in three ways, and each
 * is asserted below:
 *
 *   1. **An id offered with nowhere to go.** An operator picks it, saves successfully, and the banner
 *      is dead in the app. This is the worst one because everything looks like it worked.
 *   2. **A route that does not exist.** A typo in the map, or a screen that was renamed. The banner
 *      navigates to nothing.
 *   3. **A stale id in an old row.** A destination retired after a banner was created. It must fail
 *      SOFT — no tap target — rather than crash the dashboard or silently redirect somewhere else.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  BANNER_DESTINATION_ROUTES,
  knownBannerDestinationIds,
  resolveBannerDestination,
} from "../bannerDestinations";

const MOBILE = path.resolve(__dirname, "../..");
const REPO = path.resolve(MOBILE, "../..");

/** The server's catalogue, read as source so the test needs no running server. */
const serverCatalogue = (): { ids: string[]; raw: string } => {
  const raw = fs.readFileSync(
    path.join(REPO, "artifacts/api-server/src/bannerDestinations.ts"),
    "utf8",
  );
  // `{ id: "airtime", label: … }` — the id of every catalogue entry.
  const ids = [...raw.matchAll(/\{\s*id:\s*"([a-z0-9_]+)"/g)].map((m) => m[1]!);
  return { ids, raw };
};

describe("the two sides of the destination registry agree", () => {
  it("every id the server offers has a route in the app", () => {
    const { ids } = serverCatalogue();
    expect(ids.length, "no ids parsed from the server catalogue").toBeGreaterThan(10);
    const missing = ids.filter((id) => !(id in BANNER_DESTINATION_ROUTES));
    /*
     * The dangerous direction. An id offered in the admin dropdown with no route here saves
     * successfully and produces a banner that does nothing in the app — a failure that looks
     * exactly like success from the operator's side.
     */
    expect(missing, `server offers ids the app cannot navigate to: ${missing.join(", ")}`).toEqual([]);
  });

  it("every route the app knows corresponds to an id the server offers", () => {
    const { ids } = serverCatalogue();
    const orphaned = knownBannerDestinationIds().filter((id) => !ids.includes(id));
    /*
     * The other direction is not merely tidiness: an id here that the server does not offer cannot
     * be selected, so it is dead code that reads as a supported destination. It is also what a
     * half-finished rename looks like.
     */
    expect(orphaned, `the app maps ids the server does not offer: ${orphaned.join(", ")}`).toEqual([]);
  });
});

describe("every destination route is a screen that exists", () => {
  /**
   * Does this expo-router path resolve to a real file under `app/`?
   *
   * Mirrors expo-router's file conventions rather than guessing: `/vault` may be `app/vault.tsx` or
   * `app/vault/index.tsx`, and a group segment like `(tabs)` is a real directory. `/(tabs)` itself is
   * the group's index.
   */
  const routeExists = (route: string): boolean => {
    const rel = route.replace(/^\//, "");
    const candidates = rel === ""
      ? ["app/index.tsx"]
      : [
          `app/${rel}.tsx`,
          `app/${rel}/index.tsx`,
          `app/${rel}.ts`,
        ];
    return candidates.some((c) => fs.existsSync(path.join(MOBILE, c)));
  };

  for (const [id, route] of Object.entries(BANNER_DESTINATION_ROUTES)) {
    it(`${id} → ${route}`, () => {
      expect(routeExists(route), `${route} has no screen under app/`).toBe(true);
    });
  }
});

describe("a destination that no longer exists fails soft", () => {
  it("resolves an unknown id to null rather than throwing", () => {
    expect(resolveBannerDestination("a_destination_that_was_retired")).toBeNull();
  });

  it("resolves absent ids to null", () => {
    expect(resolveBannerDestination(null)).toBeNull();
    expect(resolveBannerDestination(undefined)).toBeNull();
    expect(resolveBannerDestination("")).toBeNull();
  });

  it("never falls back to Home for an unknown id", () => {
    /*
     * Sending the customer to Home would be worse than showing no link: the banner promised one
     * thing and delivered another, and nobody would notice the destination had rotted. The caller
     * hides the CTA on null instead.
     */
    expect(resolveBannerDestination("nope")).not.toBe(BANNER_DESTINATION_ROUTES.home);
  });

  it("resolves the destinations the owner named, to the screens they mean", () => {
    // Spot-checks of the examples given, so a refactor that redirects one of them is caught here.
    expect(resolveBannerDestination("airtime")).toBe("/airtime");
    expect(resolveBannerDestination("cards")).toBe("/(tabs)/cards");
    expect(resolveBannerDestination("vault")).toBe("/vault");
    expect(resolveBannerDestination("data")).toBe("/data-plans");
    expect(resolveBannerDestination("bills_electricity")).toBe("/electricity");
    expect(resolveBannerDestination("send_bank")).toBe("/send-external");
  });
});

describe("the banner navigates through the app's own guards", () => {
  const promo = fs.readFileSync(path.join(MOBILE, "components/PromoBanner.tsx"), "utf8");

  it("uses router.push for a screen, so every guard still applies", () => {
    /*
     * The requirement is that a banner cannot bypass authentication, the Cards PIN gate or a KYC
     * check. It cannot, because it does not participate in guarding: it performs an ordinary
     * navigation and the destination protects itself. Asserting `router.push` is asserting exactly
     * that — a bespoke navigator, or any attempt to pre-clear a gate, would show up here.
     */
    expect(promo).toContain("router.push(");
  });

  it("still opens an external link externally, and only over http(s)", () => {
    // External capability is kept, and kept SEPARATE from internal destinations.
    expect(promo).toContain("Linking.openURL(");
    const server = serverCatalogue().raw;
    expect(server, "the server must refuse non-web schemes").toContain('parsed.protocol !== "https:"');
  });

  it("hides the CTA when there is nowhere to go", () => {
    // `banner.ctaText && target` — not `&& banner.ctaUrl`, which was true for an internal route that
    // could never open.
    expect(promo).toMatch(/banner\.ctaText && target \?/);
  });
});
