import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const source = fs
  .readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

describe("no bill route serialises the pre-vend transaction row", () => {
  it("never spreads the captured transaction into a purchase response", () => {
    expect(source).not.toMatch(/json\(\{\s*\.\.\.transaction\s*,\s*providerStatus/);
  });

  it("routes every purchase response through the re-reading helper", () => {
    const uses = source.match(/billPurchaseResponse\(transaction\.id/g) ?? [];
    expect(uses).toHaveLength(4);
  });

  it("the helper re-reads by primary key and keeps providerStatus separate", () => {
    const helper = source.slice(
      source.indexOf("async function billPurchaseResponse"),
      source.indexOf("// ── QR helpers"),
    );
    expect(helper).toContain(".from(transactions)");
    expect(helper).toContain("eq(transactions.id, transactionId)");
    expect(helper).toMatch(/providerStatus,/);
  });

  it("still refuses a refunded vend with a non-2xx", () => {
    const refunds =
      source.match(/res\.status\(REFUNDED_BILL_STATUS\)\.json\(\{\s*message:\s*delivery\.message/g) ?? [];
    expect(refunds.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps the refunded status a 4xx, and never a 2xx", () => {
    const declared = source.match(/const REFUNDED_BILL_STATUS = (\d{3});/);
    expect(declared).not.toBeNull();
    const code = Number(declared![1]);
    expect(code).toBeGreaterThanOrEqual(400);
    expect(code).toBeLessThan(500);
  });
});
