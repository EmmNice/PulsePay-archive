/**
 * The staff permission model, and the guards that keep it honest.
 *
 * Two classes of test here. The first checks the decision function, which is pure
 * and therefore cheap to check exhaustively. The second checks that the seeded
 * database matrix and the TypeScript vocabulary agree — because a permission the
 * database grants and the code has never heard of is a permission nobody reviewed,
 * and a permission the code declares and no role holds is an endpoint nobody can
 * reach.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase } from "../__tests__/support/database.js";
import { PERMISSIONS, authorize } from "./permissions.js";
import {
  STAFF_PERMISSIONS,
  STAFF_ROLES,
  type StaffPermission,
  type StaffRole,
  authorizeStaff,
  invalidateStaffMatrix,
  loadStaffMatrix,
  staffPermissionsFor,
} from "./staffPermissions.js";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  invalidateStaffMatrix();
}, 90_000);

afterAll(async () => {
  await database?.close();
});

function actor(role: StaffRole, permissions: StaffPermission[], mfaSatisfied = true) {
  return { role, permissions: new Set(permissions), mfaSatisfied };
}

describe("the staff decision function", () => {
  it("allows a permission the role holds", () => {
    const decision = authorizeStaff(actor("support", ["admin:merchants:read"]), "admin:merchants:read");
    expect(decision.allowed).toBe(true);
  });

  it("denies a permission the role does not hold", () => {
    const decision = authorizeStaff(actor("support", ["admin:merchants:read"]), "admin:fees:write");
    expect(decision).toMatchObject({ allowed: false, reason: "insufficient_role" });
  });

  it("denies everything to a session that has not completed its second factor", () => {
    /*
     * Checked BEFORE the permission set, so the most privileged role in the system
     * holds nothing until its second factor is satisfied. A super_admin who has
     * typed a correct password and nothing else can do precisely as much as a
     * stranger.
     */
    const decision = authorizeStaff(
      actor("super_admin", [...STAFF_PERMISSIONS], false),
      "admin:merchants:read",
    );
    expect(decision).toMatchObject({ allowed: false, reason: "mfa_required" });
  });
});

describe("the seeded matrix and the code agree", () => {
  it("grants only permissions the application knows about", async () => {
    // `loadStaffMatrix` throws on an unknown role or permission. Reaching here at all
    // is the assertion; the count is a sanity check that it read something.
    const matrix = await loadStaffMatrix(database.collect);
    expect(matrix.size).toBe(STAFF_ROLES.length);
  });

  it("gives every declared permission to at least one role", async () => {
    /*
     * A permission no role holds is an endpoint that cannot be reached by anybody —
     * which looks exactly like a broken feature and gets debugged as one, usually by
     * someone who then adds the permission to whichever role they happen to be
     * testing with.
     */
    const matrix = await loadStaffMatrix(database.collect);
    const granted = new Set<string>();
    for (const role of STAFF_ROLES) {
      for (const permission of matrix.get(role) ?? []) granted.add(permission);
    }

    const orphaned = STAFF_PERMISSIONS.filter((permission) => !granted.has(permission));
    expect(orphaned).toEqual([]);
  });

  it("gives super_admin every permission", async () => {
    const held = await staffPermissionsFor(database.collect, "super_admin");
    expect([...held].sort()).toEqual([...STAFF_PERMISSIONS].sort());
  });

  it("keeps support read-only", async () => {
    /*
     * The requirement is explicit that support must not receive unrestricted
     * financial or configuration privileges. Asserted here as well as in migration
     * 0006, because the two catch different mistakes: the migration catches a bad
     * INSERT, this catches a role that has been widened in a later migration.
     */
    const held = await staffPermissionsFor(database.collect, "support");

    for (const permission of held) {
      expect(permission.endsWith(":write"), `support holds ${permission}`).toBe(false);
      expect(permission.endsWith(":retry"), `support holds ${permission}`).toBe(false);
      expect(permission.endsWith(":verify"), `support holds ${permission}`).toBe(false);
    }

    // And it holds no money-configuration read either — a support agent investigating
    // a payment has no reason to see the platform's fee rules.
    expect(held).not.toContain("admin:fees:read");
    expect(held).not.toContain("admin:config:read");
  });

  it("keeps finance out of staff administration", async () => {
    const held = await staffPermissionsFor(database.collect, "finance");
    expect(held).not.toContain("admin:staff:write");
    expect(held).not.toContain("admin:config:write");
  });

  it("keeps technical out of merchant money operations", async () => {
    const held = await staffPermissionsFor(database.collect, "technical");
    expect(held).not.toContain("admin:merchants:write");
    expect(held).not.toContain("admin:fees:write");
  });
});

describe("the two permission vocabularies do not intersect", () => {
  it("shares no string between merchant and staff permissions", () => {
    /*
     * THE STRUCTURAL GUARANTEE THE WHOLE SEPARATION RESTS ON.
     *
     * If one string could belong to both sets, a request checked against the wrong
     * matrix could be allowed by the right answer to the wrong question — and each
     * half of that bug reads as correct in review.
     */
    const merchant = new Set<string>(PERMISSIONS);
    const overlap = STAFF_PERMISSIONS.filter((permission) => merchant.has(permission));
    expect(overlap).toEqual([]);
  });

  it("namespaces every staff permission under admin:", () => {
    const unnamespaced = STAFF_PERMISSIONS.filter((p) => !p.startsWith("admin:"));
    expect(unnamespaced).toEqual([]);
  });

  it("refuses every merchant permission to a staff actor", () => {
    /*
     * Staff must not be able to act AS a merchant. Checked against EVERY merchant
     * permission rather than a sample, because a single one that slipped through
     * would be a complete bypass of the boundary.
     */
    const staffActor = {
      kind: "platform_staff" as const,
      staffId: 1,
      staffPublicId: "stf_test",
      email: "staff@pulsepay.test",
      role: "super_admin" as StaffRole,
      permissions: new Set<StaffPermission>(STAFF_PERMISSIONS),
      mfaSatisfied: true,
    };

    for (const permission of PERMISSIONS) {
      const decision = authorize(staffActor, permission, new Map());
      expect(decision.allowed, `staff was allowed ${permission}`).toBe(false);
    }
  });
});
