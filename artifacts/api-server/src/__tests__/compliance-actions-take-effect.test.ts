import fs from "fs";
import path from "path";

import { describe, expect, it, vi } from "vitest";

/*
 * "I did override and lock and nothing happened." These pin that each compliance action now
 * changes what the customer can do, not only a badge in the console.
 */

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");
const ROUTES = read("routes/routes.ts");
const COMPLIANCE = read("compliance.ts");
const handler = (sig: string) => {
  const at = ROUTES.indexOf(sig);
  expect(at, sig).toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n  });", at));
};

describe("compliance override", () => {
  const h = handler('app.patch("/api/admin/compliance/users/:id/override"');

  it("refuses a customer that does not exist instead of reporting success", () => {
    expect(h).toContain('res.status(404).json({ message: "Customer not found." })');
  });

  it("marks the rating manual, so the automatic recalculation stops overwriting it", () => {
    expect(h).toContain("setManualRiskRating");
    expect(COMPLIANCE).toMatch(/if \(await ratingIsManual\(userId\)\) return;/);
    expect(COMPLIANCE).toContain("risk_rating_source = 'manual'");
  });

  it("freezes the customer's cards when blocking, because card spend never touches the money routes", () => {
    expect(h).toMatch(/riskRating === "BLOCKED"[\s\S]{0,200}freezeAllCardsForUser/);
  });

  it("records who did it by name and Staff ID", () => {
    expect(h).toContain("staffName: actor?.name");
    expect(h).toContain('auditLog(req, "COMPLIANCE_RISK_OVERRIDE"');
  });

  it("tells the officer what actually changed", () => {
    expect(h).toContain("effect");
  });
});

describe("the BLOCKED check on money routes", () => {
  it("fails closed when it cannot read the account", async () => {
    vi.resetModules();
    vi.doMock("../db", () => ({
      db: {
        select: () => ({ from: () => ({ where: () => Promise.reject(new Error("db down")) }) }),
      },
    }));
    const { enforceComplianceLimits } = await import("../compliance");
    const res: any = { statusCode: 200, body: null, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
    const next = vi.fn();
    await enforceComplianceLimits({ localUser: { id: "u1" } }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
    vi.doUnmock("../db");
  });

  it("also guards creating a new card", () => {
    expect(ROUTES).toMatch(/app\.post\("\/api\/cards\/create",[^\n]*enforceComplianceLimits/);
  });
});

describe("fraud review actions", () => {
  const h = handler('app.post("/api/admin/fraud/alerts/:id/review"');
  it("RESTRICT applies Post No Debit rather than only changing the rating", () => {
    expect(h).toMatch(/actionTaken === "RESTRICT"[\s\S]{0,900}setPnd\(/);
  });
  it("BLOCK_USER freezes cards", () => {
    expect(h).toMatch(/actionTaken === "BLOCK_USER"[\s\S]{0,400}freezeAllCardsForUser/);
  });
});

describe("the console", () => {
  const WEB = path.resolve(__dirname, "../../../pulsepay-web/src");
  const admin = fs.readFileSync(path.join(WEB, "pages", "Admin.tsx"), "utf8");
  const tabs = fs.readFileSync(path.join(WEB, "components", "admin", "ComplianceTabs.tsx"), "utf8");
  it("opens the compliance page for compliance staff, not only super admins", () => {
    expect(admin).toContain('{tab === "compliance" && (isSuperAdmin || isComplianceAdmin) && (');
    expect(admin).toContain("<ComplianceTab canAct={isSuperAdmin || isComplianceAdmin} />");
  });
  it("has a Lock button that applies Post No Debit", () => {
    expect(tabs).toContain("/pnd`");
    expect(tabs).toContain("button-compliance-lock-");
  });
});
