import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE = readFileSync(join(import.meta.dirname, "..", "pages", "Transfer.tsx"), "utf8");

describe("resolving a PulsePay account switches the transfer flow itself", () => {
  it("sets transferType to internal when resolve-account reports isInternal", () => {
    const onSuccess = SOURCE.slice(
      SOURCE.indexOf("data?.resolved && data.isInternal"),
      SOURCE.indexOf("data?.resolved && data.isInternal") + 2200,
    );
    expect(onSuccess).toContain('setTransferType("internal")');
  });

  it("populates the internal recipient from the server's own resolution, not from a placeholder bank code", () => {
    const onSuccess = SOURCE.slice(
      SOURCE.indexOf("data?.resolved && data.isInternal"),
      SOURCE.indexOf("data?.resolved && data.isInternal") + 2200,
    );
    expect(onSuccess).toContain("setResolvedUser({");
    expect(onSuccess).toContain("userId: data.userId");
    expect(onSuccess).not.toContain('setSelectedBank("pulsepay")');
  });

  it("clears external-only state so a stale bank pairing cannot survive the switch", () => {
    const onSuccess = SOURCE.slice(
      SOURCE.indexOf("data?.resolved && data.isInternal"),
      SOURCE.indexOf("data?.resolved && data.isInternal") + 2200,
    );
    expect(onSuccess).toContain("setVerifiedAccount(null)");
  });
});

describe("the safety net for a request that still reaches the server as external", () => {
  it("handles ACCOUNT_IS_INTERNAL by switching flow rather than reporting a bare failure", () => {
    const handler = SOURCE.slice(
      SOURCE.indexOf('e.code === "ACCOUNT_IS_INTERNAL"'),
      SOURCE.indexOf('e.code === "ACCOUNT_IS_INTERNAL"') + 1200,
    );
    expect(handler).toContain('setTransferType("internal")');
    expect(handler).toContain("toUserId");
  });

  it("does not silently retry — it tells the customer to confirm again", () => {
    const handler = SOURCE.slice(
      SOURCE.indexOf('e.code === "ACCOUNT_IS_INTERNAL"'),
      SOURCE.indexOf('e.code === "ACCOUNT_IS_INTERNAL"') + 1200,
    );
    expect(handler).toMatch(/setStep\("review"\)/);
    expect(handler).toMatch(/toast\(/);
  });
});

describe("the internal transfer flow itself is untouched by this change", () => {
  it("still submits toUserId, resolved from the server, never a bank code", () => {
    const submitTransfer = SOURCE.slice(
      SOURCE.indexOf("function submitTransfer"),
      SOURCE.indexOf("function submitTransfer") + 800,
    );
    expect(submitTransfer).toContain("toUserId: resolvedUser!.userId");
  });
});
