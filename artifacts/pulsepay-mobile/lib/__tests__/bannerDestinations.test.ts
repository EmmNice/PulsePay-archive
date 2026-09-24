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

const serverCatalogue = (): { ids: string[]; raw: string } => {
  const raw = fs.readFileSync(
    path.join(REPO, "artifacts/api-server/src/bannerDestinations.ts"),
    "utf8",
  );
  const ids = [...raw.matchAll(/\{\s*id:\s*"([a-z0-9_]+)"/g)].map((m) => m[1]!);
  return { ids, raw };
};

describe("the two sides of the destination registry agree", () => {
  it("every id the server offers has a route in the app", () => {
    const { ids } = serverCatalogue();
    expect(ids.length, "no ids parsed from the server catalogue").toBeGreaterThan(10);
    const missing = ids.filter((id) => !(id in BANNER_DESTINATION_ROUTES));
    expect(missing, `server offers ids the app cannot navigate to: ${missing.join(", ")}`).toEqual([]);
  });

  it("every route the app knows corresponds to an id the server offers", () => {
    const { ids } = serverCatalogue();
    const orphaned = knownBannerDestinationIds().filter((id) => !ids.includes(id));
    expect(orphaned, `the app maps ids the server does not offer: ${orphaned.join(", ")}`).toEqual([]);
  });
});

describe("every destination route is a screen that exists", () => {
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
    expect(resolveBannerDestination("nope")).not.toBe(BANNER_DESTINATION_ROUTES.home);
  });

  it("resolves the destinations the owner named, to the screens they mean", () => {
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
    expect(promo).toContain("router.push(");
  });

  it("still opens an external link externally, and only over http(s)", () => {
    expect(promo).toContain("Linking.openURL(");
    const server = serverCatalogue().raw;
    expect(server, "the server must refuse non-web schemes").toContain('parsed.protocol !== "https:"');
  });

  it("hides the CTA when there is nowhere to go", () => {
    expect(promo).toMatch(/banner\.ctaText && target \?/);
  });
});
