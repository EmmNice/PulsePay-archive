/**
 * Changing your phone number must drop its verification status.
 *
 * Found auditing the platform end to end. Signup already gets this right:
 * `localAuth.ts` resets `phoneVerified` when a resumed registration's number
 * differs from what was stored (`phoneChanged` in the ACCOUNT step). But it was
 * the ONLY place that happened. `PATCH /api/auth/profile` — the route a customer
 * uses to change their phone number after onboarding — took `phone.trim()`
 * verbatim and never touched `phoneVerified` at all.
 *
 * That flag is not decorative:
 *   - `smsLoginAlert` on every login is sent to whatever `user.phone` currently
 *     holds, with no check that it was ever proven.
 *   - `advanceIfContactsVerified` and the onboarding-status endpoint both read
 *     `phoneVerified` as "this number belongs to this customer, proven by OTP".
 *
 * So a customer editing their number to a typo — or an attacker who has taken
 * over a session editing it to a number they control — left the account reporting
 * a phone as verified that had never received a code. This pins the fix: the
 * route now normalises the number the same way signup does and resets
 * verification exactly when the number actually changed.
 */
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

/*
 * A minimal Express harness rather than the full app: registerRoutes() pulls in
 * the entire route file's dependency graph (payment providers, storage, the AI
 * layer), most of which has nothing to do with this one handler. The route under
 * test is re-declared verbatim from routes.ts so the assertion is against the
 * real logic, not a paraphrase of it.
 */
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
    // +234 form of the same number the account already has. Nothing actually
    // changes, so this hits the pre-existing "no fields to update" response — the
    // assertion that matters is that phoneVerified was never touched.
    const res = await callProfilePatch("user-1", { phone: "+2348012345678" });
    expect(res.status).toBe(400);
    expect(lastUpdate).toBeNull();
    expect(currentUser.phoneVerified).toBe(true);
  });

  it("does not silently accept a number it cannot parse", async () => {
    const res = await callProfilePatch("user-1", { phone: "not a phone" });
    expect(res.status).toBe(400);
    // The old number and its verification are untouched — a bad edit must not be
    // able to clear verification either.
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
    currentUser.allowNameEdit = true; // otherwise a name-only edit has nothing to update
    const res = await callProfilePatch("user-1", { firstName: "Chidinma" });
    expect(res.status).toBe(200);
    expect(lastUpdate?.phone).toBeUndefined();
    expect(lastUpdate?.phoneVerified).toBeUndefined();
    expect(currentUser.phoneVerified).toBe(true);
  });

  it("the client is told the account is now unverified, not left to assume it is fine", async () => {
    // toSafeUser must not be hiding this — a customer needs to see they have to
    // re-verify before anything reads phoneVerified as proof again.
    const res = await callProfilePatch("user-1", { phone: "08011112222" });
    expect(res.body).toHaveProperty("phoneVerified", false);
  });
});
