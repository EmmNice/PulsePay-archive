import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const SRC = path.resolve(__dirname, "..");
const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");

function routeBlock(startMarker: string, maxLength = 4000): string {
  const start = routes.indexOf(startMarker);
  expect(start, `route not found: ${startMarker}`).toBeGreaterThan(-1);
  return routes.slice(start, start + maxLength);
}

describe("POST /api/transfers/external", () => {
  const block = routeBlock('app.post("/api/transfers/external"', 8000);

  it("checks our own account mapping before doing anything else with the request body", () => {
    const ownershipCheckIdx = block.indexOf("getVirtualAccountByNumber");
    expect(ownershipCheckIdx, "route does not call getVirtualAccountByNumber at all").toBeGreaterThan(-1);

    for (const laterStep of ["checkPinForDebit", "parseCustomerAmount(amount)", "getOrCreateWallet"]) {
      const stepIdx = block.indexOf(laterStep);
      expect(stepIdx, `${laterStep} not found in the external transfer handler`).toBeGreaterThan(-1);
      expect(
        stepIdx,
        `${laterStep} runs before the internal-account ownership check — a spoofed request could reach it first`,
      ).toBeGreaterThan(ownershipCheckIdx);
    }
  });

  it("looks the account up by number alone, not by trusting the client's bankCode", () => {
    const callSite = block.slice(
      block.indexOf("getVirtualAccountByNumber"),
      block.indexOf("getVirtualAccountByNumber") + 200,
    );
    expect(callSite).toContain("accountNumber");
  });

  it("refuses the request outright when the account is ours — it does not merely warn", () => {
    const ownershipCheckIdx = block.indexOf("getVirtualAccountByNumber");
    const nearby = block.slice(ownershipCheckIdx, ownershipCheckIdx + 800);
    expect(nearby).toMatch(/res\.status\(409\)/);
    expect(nearby).toContain("ACCOUNT_IS_INTERNAL");
    expect(nearby).toMatch(/return;/);
  });

  it("tells the client which flow to use instead, so it is not left guessing", () => {
    const ownershipCheckIdx = block.indexOf("getVirtualAccountByNumber");
    const nearby = block.slice(ownershipCheckIdx, ownershipCheckIdx + 800);
    expect(nearby).toContain("toUserId");
  });

  it("never lets a caller-supplied accountName or bankCode override the ownership decision", () => {
    const ownershipCheckIdx = block.indexOf("getVirtualAccountByNumber");
    const decisionLine = block.slice(
      block.lastIndexOf("\n", ownershipCheckIdx),
      block.indexOf("\n", ownershipCheckIdx),
    );
    expect(decisionLine).not.toMatch(/bankCode/);
    expect(decisionLine).not.toMatch(/accountName/);
  });
});

describe("POST /api/transfers/internal", () => {
  const block = routeBlock('app.post("/api/transfers/internal"');

  it("already resolves the recipient from our own wallet table, never from client-supplied bank details", () => {
    expect(block).not.toContain("bankCode");
    expect(block).toContain("storage.getWallet(toUserId)");
  });
});
