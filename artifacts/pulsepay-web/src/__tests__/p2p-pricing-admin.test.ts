import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const panel = readFileSync(join(__dirname, "..", "components", "admin", "PulsePayPricingPanel.tsx"), "utf8");
const admin = readFileSync(join(__dirname, "..", "pages", "Admin.tsx"), "utf8");
const transfer = readFileSync(join(__dirname, "..", "pages", "Transfer.tsx"), "utf8");

describe("PulsePay-to-PulsePay pricing in the admin panel", () => {
  it("is on the pricing tab, above (and separate from) the bank brackets", () => {
    expect(admin.indexOf("<PulsePayPricingPanel")).toBeGreaterThan(-1);
    expect(admin.indexOf("<PulsePayPricingPanel")).toBeLessThan(admin.indexOf("Transfer Pricing Brackets"));
  });

  it("shows the current rule in words and edits only the p2p_* controls", () => {
    expect(panel).toContain("Currently: {data.status}");
    expect(panel).toContain('"/api/admin/pricing/pulsepay"');
    for (const key of ["p2p_pricing_mode", "p2p_free_daily_allowance", "p2p_fee_after_allowance", "p2p_allowance_reset"]) {
      expect(panel).toContain(key);
    }
    expect(panel).not.toContain("pricing-tiers");
    expect(panel).toContain("Unlimited and free");
  });

  it("the web transfer screen shows the server's PulsePay quote and the fee actually charged", () => {
    expect(transfer).toContain("/api/pricing/fee-preview?type=pulsepay&amount=");
    expect(transfer).toContain('d?.transferType === "pulsepay"');
    expect(transfer).toContain("Number(receipt?.fee) > 0 ? Number(receipt.fee) : 0");
  });
});
