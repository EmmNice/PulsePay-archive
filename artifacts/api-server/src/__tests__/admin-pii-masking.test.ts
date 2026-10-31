import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const PII = await import("../piiMask.js");
const {
  MASKED_ADMIN_FIELDS,
  maskAccountNumber,
  maskAdminTransfer,
  maskAdminUser,
  maskEmail,
} = PII;

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("a phone number is NOT masked", () => {
  it("has no phone masker left to reach for", () => {
    expect((PII as any).maskPhone).toBeUndefined();
  });

  it("passes the number through the admin user serialiser untouched", () => {
    const out = maskAdminUser({ id: "u1", email: "a@b.com", phone: "09154800783" });
    expect(out.phone).toBe("09154800783");
  });

  it("still masks the account number on the same payload", () => {
    const out = maskAdminUser({ id: "u1", phone: "09154800783", accountNumber: "1100090640" });
    expect(out.phone).toBe("09154800783");
    expect(out.accountNumber).not.toContain("1100090");
  });
});

describe("masking an account number", () => {
  it("keeps the last four, as the industry does", () => {
    expect(maskAccountNumber("9098115792")).toBe("••••••5792");
  });

  it("masks a short value entirely", () => {
    expect(maskAccountNumber("123")).toBe("•••");
  });

  it("reports nothing when absent", () => {
    expect(maskAccountNumber(null)).toBeNull();
    expect(maskAccountNumber("")).toBeNull();
  });
});

describe("masking an email", () => {
  it("keeps the first character and the domain", () => {
    expect(maskEmail("adaeze@example.com")).toBe("a•••••@example.com");
  });

  it("leaves something that is not an address alone", () => {
    expect(maskEmail("not-an-address")).toBe("not-an-address");
    expect(maskEmail(null)).toBeNull();
  });
});

describe("the admin serialisers", () => {
  it("leaves the phone on a user payload in full, and still flags the payload", () => {
    const out = maskAdminUser({ id: "u1", email: "a@b.com", phone: "09154800783" });
    expect(out.phone).toBe("09154800783");
    expect(out.piiMasked).toBe(true);
    expect(out.email).toBe("a@b.com");
  });

  it("masks the account number when the payload carries one", () => {
    expect(maskAdminUser({ accountNumber: "9098115792" }).accountNumber).toBe("••••••5792");
  });

  it("does not invent fields the payload did not have", () => {
    const out = maskAdminUser({ id: "u1" });
    expect("phone" in out).toBe(false);
    expect("accountNumber" in out).toBe(false);
  });

  it("does not mutate the row it was given", () => {
    const row = { id: "u1", phone: "09154800783" };
    maskAdminUser(row);
    expect(row.phone).toBe("09154800783");
  });

  it("masks a third party's destination account on the pending queues", () => {
    const out = maskAdminTransfer({
      id: 7,
      recipientAccountName: "Bola A.",
      recipientAccountNumber: "0123456789",
    });
    expect(out.recipientAccountNumber).toBe("••••••6789");
    expect(out.recipientAccountName).toBe("Bola A.");
  });

  it("names the fields it masks, so the list is inspectable", () => {
    expect(MASKED_ADMIN_FIELDS).not.toContain("phone");
    expect(MASKED_ADMIN_FIELDS).toContain("accountNumber");
    expect(MASKED_ADMIN_FIELDS).toContain("recipientAccountNumber");
  });
});

describe("the server masks — the client is not trusted to", () => {
  const routes = read("routes/routes.ts");

  it("masks the user list", () => {
    const handler = routes.slice(
      routes.indexOf('app.get("/api/admin/users",'),
      routes.indexOf('app.get("/api/admin/users",') + 900,
    );
    expect(handler).toContain("maskAdminUser");
  });

  it("masks the user detail payload", () => {
    const handler = routes.slice(
      routes.indexOf('app.get("/api/admin/users/:userId/details"'),
      routes.indexOf('app.get("/api/admin/users/:userId/details"') + 1600,
    );
    expect(handler).toContain("maskAdminUser");
  });

  it("masks the destination account on the pending transfer and refund queues", () => {
    for (const route of ['app.get("/api/admin/transfers/pending"', 'app.get("/api/admin/refunds/pending"']) {
      const at = routes.indexOf(route);
      expect(at, route).toBeGreaterThan(-1);
      expect(routes.slice(at, at + 900), route).toContain("maskAdminTransfer");
    }
  });
});

describe("revealing a full value is deliberate, checked and recorded", () => {
  const routes = read("routes/routes.ts");
  const handler = (() => {
    const at = routes.indexOf('app.post("/api/admin/users/:userId/reveal-contact"');
    expect(at).toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("\n  });", at));
  })();

  it("is a POST, not a query flag on the read", () => {
    expect(routes).toContain('app.post("/api/admin/users/:userId/reveal-contact"');
    expect(routes).not.toMatch(/req\.query\.unmask/);
    expect(routes).not.toMatch(/query\.reveal/);
  });

  it("sits behind the full admin gate", () => {
    expect(handler).toContain("isAdminMiddleware");
  });

  it("requires the Staff ID step-up, not a password, and refuses on its own if the gate is missing", () => {
    expect(handler).toContain('req.stepUp?.action !== "pii.reveal"');
    expect(handler).toContain("STEP_UP_REQUIRED");
    expect(handler).not.toContain("bcrypt.compare");
    expect(handler).not.toContain("PASSWORD_REQUIRED");
  });

  it("requires a stated reason and records who revealed it", () => {
    expect(handler).toContain("REASON_REQUIRED");
    expect(handler).toContain('auditLog(req, "REVEAL_CONTACT"');
  });

  it("records a specific unmask event, not just a generic action", () => {
    expect(handler).toContain("admin_pii_unmask");
    expect(handler).toContain("userId");
  });

  it("returns only the two contact fields, not the whole record", () => {
    expect(handler).toContain("phone");
    expect(handler).toContain("accountNumber");
    expect(handler).not.toContain("toSafeUser");
  });

  it("is rate limited, because harvesting is the abuse case", () => {
    expect(handler).toContain("adminAuthLimiter");
  });
});

describe("the console shows the masked value and asks before revealing", () => {
  const WEB = path.resolve(__dirname, "../../../pulsepay-web/src");
  const admin = fs.readFileSync(path.join(WEB, "pages", "Admin.tsx"), "utf8");

  it("does not mask in the browser, which would be theatre", () => {
    expect(admin).not.toMatch(/function maskPhone/);
    expect(admin).not.toMatch(/slice\(-4\)\s*\)\s*}\s*<\/p>/);
  });

  it("offers a reveal that posts to the endpoint", () => {
    expect(admin).toContain("/reveal-contact");
    expect(admin).toContain("data-testid=\"button-reveal-contact\"");
  });

  it("no longer asks for a password in the reveal dialog", () => {
    expect(admin).not.toContain("revealPassword");
    expect(admin).toContain("revealReason");
  });
});
