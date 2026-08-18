/**
 * The surface manifest, and the console's honesty about what it can show.
 *
 * WHAT CHANGED SINCE THIS FILE WAS FIRST WRITTEN
 *
 * It used to assert that a surface claiming to be available also named an endpoint, because
 * every screen was data-blocked and the flag could otherwise have been flipped without
 * building anything. The endpoints now exist, so the assertions moved to what can still go
 * wrong: a nav item with no route, a screen with no permission, a permission the API does
 * not have, or a role being shown navigation that would 403 when clicked.
 */
import { describe, expect, it } from "vitest";
import { ADMIN_SURFACES, GROUP_TITLES, surfaceByPath, visibleSurfaces } from "./surfaces.js";

/**
 * The staff permissions the API actually defines, copied deliberately rather than imported.
 *
 * The console cannot import from the backend package — they are separate deployables and a
 * dependency between them is exactly what the product separation forbids. So this list is a
 * transcription, and the test below exists to catch a typo in a manifest permission that
 * would otherwise silently hide a screen from every role.
 */
const API_STAFF_PERMISSIONS = new Set([
  "admin:dashboard:read",
  "admin:merchants:read",
  "admin:merchants:write",
  "admin:merchants:verify",
  "admin:transactions:read",
  "admin:payments:read",
  "admin:customers:read",
  "admin:settlements:read",
  "admin:reconciliation:read",
  "admin:reconciliation:write",
  "admin:fees:read",
  "admin:fees:write",
  "admin:webhooks:read",
  "admin:webhooks:retry",
  "admin:provider:read",
  "admin:api:read",
  "admin:config:read",
  "admin:config:write",
  "admin:compliance:read",
  "admin:audit:read",
  "admin:staff:read",
  "admin:staff:write",
]);

/** The seeded matrix for the roles this test reasons about. */
const SUPPORT_PERMISSIONS = new Set([
  "admin:dashboard:read",
  "admin:merchants:read",
  "admin:transactions:read",
  "admin:payments:read",
  "admin:customers:read",
]);

describe("the manifest is internally consistent", () => {
  it("gives every surface a unique path and id", () => {
    const paths = ADMIN_SURFACES.map((surface) => surface.path);
    const ids = ADMIN_SURFACES.map((surface) => surface.id);

    expect(new Set(paths).size, `duplicate path: ${paths.join(", ")}`).toBe(paths.length);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gives every surface a permission the API defines", () => {
    /*
     * A typo here would hide the screen from every role — `visibleSurfaces` filters on an
     * exact string, so `admin:merchant:read` (singular) matches nothing and the nav item
     * simply never appears. That is a silent failure a rendering test would not catch.
     */
    const unknown = ADMIN_SURFACES.filter(
      (surface) => !API_STAFF_PERMISSIONS.has(surface.permission),
    ).map((surface) => `${surface.id} → ${surface.permission}`);

    expect(unknown).toEqual([]);
  });

  it("points every surface at a /v1/admin endpoint", () => {
    for (const surface of ADMIN_SURFACES) {
      expect(surface.endpoint, surface.id).toMatch(/^\/v1\/admin\//);
    }
  });

  it("gives every surface a purpose an operator can read", () => {
    // The purpose is rendered above every screen. A placeholder would be worse than
    // nothing, so a minimum length is asserted rather than mere presence.
    for (const surface of ADMIN_SURFACES) {
      expect(surface.purpose.length, surface.id).toBeGreaterThan(30);
    }
  });

  it("assigns every surface to a group that has a title entry", () => {
    for (const surface of ADMIN_SURFACES) {
      expect(Object.hasOwn(GROUP_TITLES, surface.group), surface.id).toBe(true);
    }
  });

  it("starts with the overview at the root path", () => {
    // The root must resolve to a real surface, or a signed-in operator lands on a 404.
    expect(surfaceByPath("/")?.id).toBe("dashboard");
  });

  it("resolves nothing for an unknown path", () => {
    expect(surfaceByPath("/nope")).toBeUndefined();
  });
});

describe("navigation is filtered by permission", () => {
  it("shows a super admin every surface", () => {
    expect(visibleSurfaces(API_STAFF_PERMISSIONS).length).toBe(ADMIN_SURFACES.length);
  });

  it("shows support only what it can actually load", () => {
    const visible = visibleSurfaces(SUPPORT_PERMISSIONS).map((surface) => surface.id);

    // What support needs to answer "what happened to this payment".
    expect(visible).toContain("dashboard");
    expect(visible).toContain("merchants");
    expect(visible).toContain("transactions");
    expect(visible).toContain("customers");

    /*
     * And nothing it would be refused. This is the assertion that keeps the nav honest:
     * drawing a settlements link for support would send them to a screen that 403s, which
     * reads as a broken console rather than as a permission boundary.
     */
    expect(visible).not.toContain("settlements");
    expect(visible).not.toContain("fees");
    expect(visible).not.toContain("configuration");
    expect(visible).not.toContain("audit");
    expect(visible).not.toContain("staff");
    expect(visible).not.toContain("discrepancies");
  });

  it("shows nothing to a session with no permissions", () => {
    /*
     * A half-authenticated session has an EMPTY permission set by design, so this is the
     * navigation it would be offered. Empty is correct: the console shows the sign-in flow
     * for that state and never reaches the shell.
     */
    expect(visibleSurfaces(new Set())).toEqual([]);
  });

  it("never shows a surface whose permission is a write", () => {
    // Every navigable screen is a READ. Write permissions gate buttons inside a screen, and
    // a nav item requiring one would hide a screen an operator needs in order to look.
    for (const surface of visibleSurfaces(API_STAFF_PERMISSIONS)) {
      expect(surface.permission, surface.id).toMatch(/:read$/);
    }
  });
});
