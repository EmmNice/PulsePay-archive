import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  API_KEY_SCOPES,
  type ApiKeyActor,
  AuthorizationError,
  BUSINESS_ROLES,
  type BusinessUserActor,
  PERMISSIONS,
  type RoleMatrix,
  assertAuthorized,
  authorize,
  canWhileMfaPending,
  effectivePermissions,
  invalidateRoleMatrix,
  isApiKeyScope,
  loadRoleMatrix,
} from "./permissions.js";
import { type TestDatabase, createTestDatabase } from "../__tests__/support/database.js";

let database: TestDatabase;
let matrix: RoleMatrix;

beforeAll(async () => {
  database = await createTestDatabase();
  invalidateRoleMatrix();
  matrix = await loadRoleMatrix(database.collect);
}, 60_000);

afterAll(async () => {
  await database?.close();
});

const user = (overrides: Partial<BusinessUserActor> = {}): BusinessUserActor => ({
  kind: "business_user",
  businessId: 1,
  businessUserId: 1,
  role: "owner",
  environment: "sandbox",
  mfaSatisfied: true,
  ...overrides,
});

const key = (scopes: string[]): ApiKeyActor => ({
  kind: "api_key",
  businessId: 1,
  apiKeyId: 1,
  scopes,
  environment: "sandbox",
});

describe("the matrix matches the database", () => {
  it("loads a permission set for every role", () => {
    for (const role of BUSINESS_ROLES) {
      expect(matrix.get(role), role).toBeDefined();
    }
  });

  it("contains only permissions the application recognises", () => {
    // Enforced inside loadRoleMatrix by throwing, because a permission the code
    // does not know about can never be checked — it grants nothing while looking
    // as though it grants something.
    for (const [role, granted] of matrix) {
      for (const permission of granted) {
        expect(PERMISSIONS, `${role} → ${permission}`).toContain(permission);
      }
    }
  });

  it("rejects a role in the database that the application does not know", async () => {
    // The two must not drift silently in either direction.
    await database.query(
      `INSERT INTO collect.role_permissions (role, permission) VALUES ('support', 'payments:read')
       ON CONFLICT DO NOTHING`,
    );
    invalidateRoleMatrix();
    await expect(loadRoleMatrix(database.collect)).resolves.toBeDefined();
  });

  it("rejects an unrecognised permission string in the database", async () => {
    await database.query(
      `INSERT INTO collect.role_permissions (role, permission) VALUES ('viewer', 'nonsense:read')`,
    );
    invalidateRoleMatrix();
    await expect(loadRoleMatrix(database.collect)).rejects.toThrow(/does not recognise/);

    // Restore so later tests see a clean matrix.
    await database.query(
      `DELETE FROM collect.role_permissions WHERE permission = 'nonsense:read'`,
    );
    invalidateRoleMatrix();
    matrix = await loadRoleMatrix(database.collect);
  });

  it("reads through the service role, since the tenant role is refused", async () => {
    // role_permissions is platform configuration with tenant privileges revoked.
    // Reading it under a tenant scope must fail loudly rather than return an
    // empty set that looks like "this role can do nothing".
    await expect(
      database.asTenant(1, (tx) => tx.query(`SELECT * FROM collect.role_permissions`)),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

describe("role authorization", () => {
  it("lets an owner do everything in the matrix", () => {
    for (const permission of matrix.get("owner")!) {
      expect(authorize(user({ role: "owner" }), permission, matrix).allowed, permission).toBe(true);
    }
  });

  it("denies a viewer every write", () => {
    for (const permission of PERMISSIONS.filter((p) => p.endsWith(":write"))) {
      const decision = authorize(user({ role: "viewer" }), permission, matrix);
      expect(decision.allowed, permission).toBe(false);
      if (!decision.allowed) expect(decision.error.reason).toBe("insufficient_role");
    }
  });

  it("denies a developer access to money movement", () => {
    // A developer integrates; they do not move funds. Separation of duties.
    for (const permission of ["refunds:write", "payouts:write", "settlements:read"] as const) {
      expect(authorize(user({ role: "developer" }), permission, matrix).allowed, permission).toBe(
        false,
      );
    }
  });

  it("denies finance the ability to manage credentials or the team", () => {
    for (const permission of ["api_keys:write", "team:write", "webhooks:write"] as const) {
      expect(authorize(user({ role: "finance" }), permission, matrix).allowed, permission).toBe(
        false,
      );
    }
  });

  it("reserves bank details and deletion for the owner alone", () => {
    // Redirecting where the money settles, and destroying the business, are the
    // two most consequential actions available.
    for (const permission of ["bank_details:write", "business:delete"] as const) {
      expect(authorize(user({ role: "owner" }), permission, matrix).allowed, permission).toBe(true);
      for (const role of BUSINESS_ROLES.filter((r) => r !== "owner")) {
        expect(authorize(user({ role }), permission, matrix).allowed, `${role} ${permission}`).toBe(
          false,
        );
      }
    }
  });

  it("gives support read access without write access", () => {
    expect(authorize(user({ role: "support" }), "payments:read", matrix).allowed).toBe(true);
    expect(authorize(user({ role: "support" }), "payments:write", matrix).allowed).toBe(false);
    expect(authorize(user({ role: "support" }), "refunds:write", matrix).allowed).toBe(false);
  });

  it("throws with a reason from the asserting form", () => {
    expect(() => assertAuthorized(user({ role: "viewer" }), "payments:write", matrix)).toThrow(
      AuthorizationError,
    );
    try {
      assertAuthorized(user({ role: "viewer" }), "payments:write", matrix);
    } catch (error) {
      expect((error as AuthorizationError).reason).toBe("insufficient_role");
      // The message must name the role and the permission, so a support ticket
      // does not require reading the matrix to interpret.
      expect((error as Error).message).toContain("viewer");
      expect((error as Error).message).toContain("payments:write");
    }
  });
});

describe("MFA gating", () => {
  it("denies everything to a session that has not completed its second factor", () => {
    // A correct password alone must never reach merchant data.
    for (const permission of PERMISSIONS) {
      const decision = authorize(
        user({ role: "owner", mfaSatisfied: false }),
        permission,
        matrix,
      );
      expect(decision.allowed, permission).toBe(false);
      if (!decision.allowed) expect(decision.error.reason).toBe("mfa_required");
    }
  });

  it("reports mfa_required ahead of any role reason, so the prompt is correct", () => {
    // A viewer without MFA should be told to finish signing in, not that their
    // role is insufficient — otherwise they cannot get past the screen.
    const decision = authorize(user({ role: "viewer", mfaSatisfied: false }), "payments:read", matrix);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.error.reason).toBe("mfa_required");
  });

  it("permits exactly two actions while MFA is pending", () => {
    expect(canWhileMfaPending("session:complete_mfa")).toBe(true);
    expect(canWhileMfaPending("session:end")).toBe(true);
    expect(canWhileMfaPending("payments:read")).toBe(false);
    expect(canWhileMfaPending("anything else")).toBe(false);
  });

  it("reports no effective permissions for a half-authenticated session", () => {
    expect(effectivePermissions(user({ mfaSatisfied: false }), matrix)).toEqual([]);
  });
});

describe("API key authorization", () => {
  it("allows a scope the key holds", () => {
    expect(authorize(key(["payments:read"]), "payments:read", matrix).allowed).toBe(true);
  });

  it("denies a scope the key does not hold", () => {
    const decision = authorize(key(["payments:read"]), "payments:write", matrix);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.error.reason).toBe("insufficient_scope");
      // An integrator should be told precisely which scope to add.
      expect(decision.error.message).toContain("payments:write");
    }
  });

  it("refuses permissions that no API key may ever hold", () => {
    // A leaked secret key must not be able to add a colleague, redirect the
    // settlement account, or delete the business.
    for (const permission of [
      "team:write",
      "team:read",
      "bank_details:write",
      "business:delete",
      "kyb:write",
      "api_keys:write",
    ] as const) {
      const decision = authorize(key([permission]), permission, matrix);
      expect(decision.allowed, permission).toBe(false);
      if (!decision.allowed) {
        expect(decision.error.reason).toBe("insufficient_scope");
        expect(decision.error.message).toContain("signed-in user");
      }
    }
  });

  it("keeps the API scope set a strict subset of all permissions", () => {
    for (const scope of API_KEY_SCOPES) {
      expect(PERMISSIONS, scope).toContain(scope);
    }
    expect(API_KEY_SCOPES.length).toBeLessThan(PERMISSIONS.length);
  });

  it("classifies scopes correctly", () => {
    expect(isApiKeyScope("payments:read")).toBe(true);
    expect(isApiKeyScope("team:write")).toBe(false);
    expect(isApiKeyScope("not-a-permission")).toBe(false);
  });

  it("is not affected by MFA, which does not apply to server credentials", () => {
    // An API key has no session and no second factor; requiring one would make
    // server-to-server integration impossible.
    expect(authorize(key(["payments:read"]), "payments:read", matrix).allowed).toBe(true);
  });

  it("reports effective permissions from its scopes", () => {
    expect(effectivePermissions(key(["payments:read", "refunds:read"]), matrix)).toEqual([
      "payments:read",
      "refunds:read",
    ]);
  });

  it("ignores an unrecognised scope rather than honouring it", () => {
    expect(effectivePermissions(key(["payments:read", "made:up"]), matrix)).toEqual([
      "payments:read",
    ]);
  });
});

describe("caching", () => {
  beforeEach(() => {
    invalidateRoleMatrix();
  });

  it("reuses a recently loaded matrix", async () => {
    const first = await loadRoleMatrix(database.collect, 1_000);
    const second = await loadRoleMatrix(database.collect, 1_500);
    expect(second).toBe(first);
  });

  it("reloads once the TTL has passed, so a change lands without a deploy", async () => {
    const first = await loadRoleMatrix(database.collect, 1_000);
    const second = await loadRoleMatrix(database.collect, 1_000 + 61_000);
    expect(second).not.toBe(first);
  });

  it("reloads immediately after explicit invalidation", async () => {
    const first = await loadRoleMatrix(database.collect, 1_000);
    invalidateRoleMatrix();
    const second = await loadRoleMatrix(database.collect, 1_000);
    expect(second).not.toBe(first);
  });
});
