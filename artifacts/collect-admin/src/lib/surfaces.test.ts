import { describe, expect, it } from "vitest";
import {
  ADMIN_SURFACES,
  availableSurfaces,
  blockedSurfaces,
  readinessSummary,
  surfaceById,
  surfaceByPath,
} from "./surfaces.js";

describe("the surface manifest is internally consistent", () => {
  it("gives every surface a unique id and a unique path", () => {
    const ids = ADMIN_SURFACES.map((surface) => surface.id);
    const paths = ADMIN_SURFACES.map((surface) => surface.path);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("gives every surface a purpose an operator can read", () => {
    for (const surface of ADMIN_SURFACES) {
      expect(surface.label.length, surface.id).toBeGreaterThan(2);
      expect(surface.purpose.length, surface.id).toBeGreaterThan(40);
    }
  });

  it("routes every path from the app root", () => {
    for (const surface of ADMIN_SURFACES) {
      expect(surface.path.startsWith("/"), surface.id).toBe(true);
    }
  });
});

describe("the availability flag cannot lie", () => {
  it("requires an endpoint whenever a surface claims to be available", () => {
    /*
     * THE GUARD THAT MATTERS.
     *
     * Flipping a surface to "available" without wiring an endpoint would make the console
     * render an empty screen as though it were real platform data — a zero platform balance
     * that had never been read from anything. This makes that combination impossible to ship.
     */
    for (const surface of availableSurfaces()) {
      expect(surface.endpoint, `${surface.id} claims availability but names no endpoint`).not.toBeNull();
      expect(surface.endpoint!.length, surface.id).toBeGreaterThan(3);
    }
  });

  it("requires a blocked surface to say what it is waiting for", () => {
    // A surface parked without naming the work is a surface nobody will ever unblock.
    for (const surface of blockedSurfaces()) {
      expect(surface.requires.length, surface.id).toBeGreaterThan(0);
      for (const requirement of surface.requires) {
        expect(requirement.length, `${surface.id}: "${requirement}"`).toBeGreaterThan(20);
      }
    }
  });

  it("does not let a blocked surface point at an endpoint it cannot use", () => {
    // A named endpoint on a blocked surface would invite someone to wire it up and get a 404.
    for (const surface of blockedSurfaces()) {
      expect(surface.endpoint, surface.id).toBeNull();
    }
  });

  it("accounts for every surface as exactly one of available or blocked", () => {
    expect(availableSurfaces().length + blockedSurfaces().length).toBe(ADMIN_SURFACES.length);
  });
});

describe("the manifest records the actual state of the backend", () => {
  it("has every surface awaiting backend work, because no platform-admin API exists", () => {
    /*
     * Verified against the API, not assumed: the pipeline's Actor union is
     * `business_user | api_key`, `platform_staff` appears only in the audit actor_type enum,
     * and every route is public or scoped to one merchant. There is no cross-tenant read.
     *
     * When that changes, this test changes with it — deliberately, so the console's honesty
     * about itself is a decision somebody makes rather than something that drifts.
     */
    expect(availableSurfaces()).toEqual([]);
    expect(blockedSurfaces().length).toBe(ADMIN_SURFACES.length);
  });

  it("names the platform-staff actor gap on every surface that needs it", () => {
    // It is the shared root cause; if it is missing from a surface, that surface's plan is wrong.
    for (const surface of ADMIN_SURFACES) {
      const mentionsActor = surface.requires.some((requirement) =>
        /platform-staff actor/i.test(requirement),
      );
      expect(mentionsActor, `${surface.id} does not name the platform-staff actor requirement`).toBe(
        true,
      );
    }
  });

  it("keeps the provider blockers attributed upstream, not to this console", () => {
    // Settlement and capability work is gated by Flutterwave, and the console must not imply
    // that building an endpoint would resolve a provider confirmation.
    const settlements = surfaceById("settlements");
    expect(settlements?.requires.some((r) => r.includes("FLW-SETTLEMENT-APPROVAL"))).toBe(true);
    const currencies = surfaceById("currencies");
    expect(currencies?.requires.some((r) => r.includes("FLW-METHODS"))).toBe(true);
  });
});

describe("lookups", () => {
  it("finds a surface by id and by path", () => {
    expect(surfaceById("discrepancies")?.label).toBe("Discrepancy queue");
    expect(surfaceByPath("/")?.id).toBe("overview");
  });

  it("returns undefined for something that is not a surface", () => {
    expect(surfaceById("nope")).toBeUndefined();
    expect(surfaceByPath("/nope")).toBeUndefined();
  });
});

describe("readinessSummary", () => {
  it("states the blocked count and that nothing is invented", () => {
    const summary = readinessSummary();
    expect(summary).toContain(`${blockedSurfaces().length} of ${ADMIN_SURFACES.length}`);
    expect(summary).toMatch(/invented data/i);
  });
});
