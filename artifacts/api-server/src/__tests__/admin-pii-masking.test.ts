/**
 * Customer PII is masked in the admin console by default.
 *
 * The audit found three places rendering it raw: the customer's phone on the user-detail
 * card, the phone on the support ticket sidebar, and — worst — the full destination NUBAN
 * on the pending-transfer and pending-refund queues, which belongs to a third party who is
 * not a PulsePay customer and never agreed to appear on an operator's screen.
 *
 * These tests are about the two properties that make masking a control rather than a
 * decoration: it happens on the server, and the only way past it is an explicit,
 * password-checked, recorded reveal.
 */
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
  /*
   * Reversed deliberately, and the reversal is the fix rather than a retreat.
   *
   * Masking it made support unable to do the job the screen exists for. A mobile number here is not
   * a credential — it is the thing being transacted WITH. When a customer says an airtime or data
   * top-up reached the wrong line, the agent's entire job is to read back the number it actually
   * went to and confirm it digit for digit. `0803••••783` cannot settle that: every subscriber on
   * the network shares the prefix, and three visible digits do not separate the intended line from
   * a typo one digit out.
   *
   * It is also already printed in full on the customer's own receipt, so masking it in the console
   * protected nothing and cost support the answer.
   */
  it("has no phone masker left to reach for", () => {
    expect((PII as any).maskPhone).toBeUndefined();
  });

  it("passes the number through the admin user serialiser untouched", () => {
    const out = maskAdminUser({ id: "u1", email: "a@b.com", phone: "09154800783" });
    expect(out.phone).toBe("09154800783");
  });

  it("still masks the account number on the same payload", () => {
    /*
     * The asymmetry is the point. An account number is a destination money can be pushed to, so a
     * screen full of them has direct value to somebody who should not have it. A mobile number is
     * how the customer is already reachable.
     */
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
    // Deliberately weaker: an agent needs the domain to answer "the gmail one or the work
    // one?" during a call, and a fully masked address makes the console unusable.
    expect(maskEmail("adaeze@example.com")).toBe("a•••••@example.com");
  });

  it("leaves something that is not an address alone", () => {
    expect(maskEmail("not-an-address")).toBe("not-an-address");
    expect(maskEmail(null)).toBeNull();
  });
});

describe("the admin serialisers", () => {
  it("leaves the phone on a user payload in full, and still flags the payload", () => {
    // `piiMasked` still means "an account number on this payload is masked", which the console
    // branches on to decide whether to offer Reveal.
    const out = maskAdminUser({ id: "u1", email: "a@b.com", phone: "09154800783" });
    expect(out.phone).toBe("09154800783");
    expect(out.piiMasked).toBe(true);
    // The email is not masked here — see the note on maskEmail.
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
    // The same row object is sometimes used for a subsequent database write.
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
    // The name stays: it is what an operator checks a transfer against.
    expect(out.recipientAccountName).toBe("Bola A.");
  });

  it("names the fields it masks, so the list is inspectable", () => {
    // `phone` is deliberately absent — see "a phone number is NOT masked" above.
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
    /*
     * A `?unmask=true` on the detail endpoint would be reachable by a link, a bookmark or
     * a prefetch, and would not carry a body to authenticate. Unmasking is an action.
     */
    expect(routes).toContain('app.post("/api/admin/users/:userId/reveal-contact"');
    // No read path consults a query flag to decide whether to unmask. (Asserted on the
    // code, not the word: the handler's comment explains why a flag was rejected.)
    expect(routes).not.toMatch(/req\.query\.unmask/);
    expect(routes).not.toMatch(/query\.reveal/);
  });

  it("sits behind the full admin gate", () => {
    expect(handler).toContain("isAdminMiddleware");
  });

  it("re-checks the ADMINISTRATOR's own password", () => {
    // Step-up: holding a live console session is not sufficient. An unattended laptop
    // cannot be used to harvest customer contact details.
    expect(handler).toContain("bcrypt.compare");
    expect(handler).toContain("PASSWORD_REQUIRED");
  });

  it("checks the password of the admin, not of the customer being revealed", () => {
    // Reading the target's hash would be a spectacular own goal.
    expect(handler).toContain("adminId");
    expect(handler).toMatch(/passwordHash[\s\S]{0,400}adminId|adminId[\s\S]{0,400}passwordHash/);
  });

  it("records a specific unmask event, not just a generic action", () => {
    expect(handler).toContain("admin_pii_unmask");
    // With the subject, so the trail answers "who looked at whose record".
    expect(handler).toContain("userId");
  });

  it("returns only the two contact fields, not the whole record", () => {
    // A reveal endpoint that returned the full row would be a way to bypass every other
    // field's protection at once.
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
    // If the client had to mask it, the server had already sent the real value.
    expect(admin).not.toMatch(/function maskPhone/);
    expect(admin).not.toMatch(/slice\(-4\)\s*\)\s*}\s*<\/p>/);
  });

  it("offers a reveal that posts to the endpoint", () => {
    expect(admin).toContain("/reveal-contact");
    expect(admin).toContain("data-testid=\"button-reveal-contact\"");
  });

  it("asks for the admin's password in the reveal dialog", () => {
    expect(admin).toContain("revealPassword");
  });
});
