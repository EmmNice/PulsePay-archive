import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ADMIN = readFileSync(join(__dirname, "..", "pages", "Admin.tsx"), "utf8");
const code = ADMIN.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the ordering is visible before the decision", () => {
  it("says tier 3 cannot be granted yet, from the row itself", () => {
    expect(code).toContain("t.tier3Allowed === false");
    expect(code).toContain("tier3Blocker");
    expect(ADMIN).toMatch(/Tier 3 cannot be granted yet/);
  });

  it("shows the bank's tier beside ours wherever tier 3 is approved", () => {
    expect(code).toContain("providerTier");
    expect(ADMIN).toMatch(/Tier at the bank/);
  });
});

describe("a refusal is a wait, not a rejection", () => {
  it("has its own state rather than a generic error toast", () => {
    expect(code).toContain('d?.code === "TIER_ORDER_NOT_MET"');
    expect(code).toContain("setOrderBlocked(");
    expect(ADMIN).toMatch(/kyc-order-blocked/);
  });

  it("tells the reviewer nothing was written and the application is still queued", () => {
    expect(ADMIN).toMatch(/Nothing was written/);
    expect(ADMIN).toMatch(/stays in the queue/);
  });

  it("clears when a different applicant is selected", () => {
    const select = code.slice(code.indexOf("const handleSelect"));
    expect(select.slice(0, 400)).toContain("setOrderBlocked(null)");
  });
});

describe("the override is available but never casual", () => {
  it("is offered only from the refusal, not beside Approve", () => {
    const blocked = code.slice(code.indexOf("{orderBlocked && ("));
    expect(blocked.slice(0, 1600)).toContain('handleReview("APPROVE", true)');
    expect(blocked.slice(0, 1600)).toContain("btn-kyc-override-order");
  });

  it("requires a reason client-side as well as server-side", () => {
    expect(code).toContain("overrideOrder && !rejectReason.trim()");
  });

  it("sends the override flag only when it was actually asked for", () => {
    expect(code).toContain("...(overrideOrder ? { overrideTierOrder: true } : {})");
  });

  it("says plainly that it is recorded against the reviewer", () => {
    expect(ADMIN).toMatch(/recorded against you/);
  });
});
