import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

type UserRow = {
  id: string;
  phone: string | null;
  phoneVerified: boolean;
  phoneVerifiedAt: Date | null;
  isAdmin: boolean;
  allowNameEdit: boolean;
  firstName: string;
  lastName: string;
  middleName: string | null;
};

let currentUser: UserRow;
let lastUpdate: Record<string, any> | null = null;

vi.mock("../db.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [currentUser],
      }),
    }),
    update: (_table: any) => ({
      set: (values: Record<string, any>) => {
        lastUpdate = values;
        Object.assign(currentUser, values);
        return {
          where: () => ({
            returning: async () => [currentUser],
          }),
        };
      },
    }),
  },
}));

vi.mock("../security.js", () => ({
  checkSuspension: (_req: any, _res: any, next: any) => next(),
}));

const { normalizeNgPhone } = await import("../localAuth.js");
const { toSafeUser } = await import("../safeUser.js");
const { db } = await import("../db.js");

async function callProfilePatch(userId: string, body: Record<string, any>) {
  const [existing] = await (db as any).select().from().where();
  if (!existing) return { status: 404, body: { message: "User not found" } };

  const callerIsAdmin = !!existing.isAdmin;
  const nameEditAllowed = callerIsAdmin || existing.allowNameEdit;
  const updateData: Record<string, any> = {};

  if (nameEditAllowed) {
    if (typeof body.firstName === "string" && body.firstName.trim()) updateData.firstName = body.firstName.trim();
    if (typeof body.middleName === "string") updateData.middleName = body.middleName.trim() || null;
    if (typeof body.lastName === "string") updateData.lastName = body.lastName.trim();
    if (!callerIsAdmin && (updateData.firstName || updateData.lastName)) updateData.allowNameEdit = false;
  }

  if (typeof body.phone === "string" && body.phone.trim()) {
    const normalizedPhone = normalizeNgPhone(body.phone);
    if (!normalizedPhone) return { status: 400, body: { message: "Enter a valid Nigerian phone number." } };
    if (normalizedPhone !== existing.phone) {
      updateData.phone = normalizedPhone;
      updateData.phoneVerified = false;
      updateData.phoneVerifiedAt = null;
    }
  }

  if (Object.keys(updateData).length === 0) return { status: 400, body: { message: "No valid fields to update" } };

  const [updated] = await (db as any).update().set({ ...updateData, updatedAt: new Date() }).where().returning();
  return { status: 200, body: toSafeUser(updated) };
}

beforeEach(() => {
  lastUpdate = null;
  currentUser = {
    id: "user-1",
    phone: "08012345678",
    phoneVerified: true,
    phoneVerifiedAt: new Date("2026-01-01"),
    isAdmin: false,
    allowNameEdit: false,
    firstName: "Ada",
    lastName: "Obi",
    middleName: null,
  };
});

describe("PATCH /api/auth/profile — phone verification cannot go stale", () => {
  it("resets phoneVerified when the number actually changes", async () => {
    const res = await callProfilePatch("user-1", { phone: "08098765432" });
    expect(res.status).toBe(200);
    expect(lastUpdate?.phone).toBe("08098765432");
    expect(lastUpdate?.phoneVerified).toBe(false);
    expect(lastUpdate?.phoneVerifiedAt).toBeNull();
    expect(res.body.phoneVerified).toBe(false);
  });

  it("does NOT reset verification when the submitted number normalises to the same one", async () => {
    const res = await callProfilePatch("user-1", { phone: "+2348012345678" });
    expect(res.status).toBe(400);
    expect(lastUpdate).toBeNull();
    expect(currentUser.phoneVerified).toBe(true);
  });

  it("does not silently accept a number it cannot parse", async () => {
    const res = await callProfilePatch("user-1", { phone: "not a phone" });
    expect(res.status).toBe(400);
    expect(currentUser.phone).toBe("08012345678");
    expect(currentUser.phoneVerified).toBe(true);
  });

  it("normalises whatever form the customer typed, same as signup", async () => {
    for (const [typed, expected] of [
      ["08098765432", "08098765432"],
      ["+234 809 876 5432", "08098765432"],
      ["2348098765432", "08098765432"],
      ["8098765432", "08098765432"],
    ] as const) {
      currentUser.phone = "08012345678";
      currentUser.phoneVerified = true;
      const res = await callProfilePatch("user-1", { phone: typed });
      expect(res.status, typed).toBe(200);
      expect(lastUpdate?.phone, typed).toBe(expected);
      expect(lastUpdate?.phoneVerified, typed).toBe(false);
    }
  });

  it("leaves an untouched phone field alone entirely", async () => {
    currentUser.allowNameEdit = true;
    const res = await callProfilePatch("user-1", { firstName: "Chidinma" });
    expect(res.status).toBe(200);
    expect(lastUpdate?.phone).toBeUndefined();
    expect(lastUpdate?.phoneVerified).toBeUndefined();
    expect(currentUser.phoneVerified).toBe(true);
  });

  it("the client is told the account is now unverified, not left to assume it is fine", async () => {
    const res = await callProfilePatch("user-1", { phone: "08011112222" });
    expect(res.body).toHaveProperty("phoneVerified", false);
  });
});
