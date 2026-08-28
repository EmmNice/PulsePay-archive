/**
 * The transfer screen must actually switch flow when an account resolves as
 * PulsePay's own, rather than merely labelling it and continuing on the
 * external path.
 *
 * ## What was wrong
 *
 * `/resolve-account` already told the client when an account number belonged to
 * another PulsePay customer (`isInternal: true`), and the "Bank Transfer" screen
 * showed a "PulsePay account — instant and free" notice for it — but the
 * customer was still on the external-transfer flow. Confirming sent
 * `bankCode: "pulsepay"` to `POST /api/transfers/external`, a placeholder bank
 * code with no meaning to 9PSB, for what should have been an instant, free,
 * internal wallet movement resolved through `POST /api/transfers/internal`.
 *
 * The server-side fix (external-transfer-routing.test.ts) makes that request
 * fail loudly instead of silently misrouting money. This is the client-side
 * half: resolving to a PulsePay account should switch the flow itself, so the
 * wrong request is never built in the first place, and the failure path exists
 * only as a safety net for the cases that reach it despite that (a stale saved
 * beneficiary, a race against the account being provisioned).
 *
 * Source-level, matching this file's established pattern (see
 * security-messaging.test.ts): Transfer.tsx has no test harness that mounts
 * React Query mutations, so the existing convention here is to assert on the
 * page's own source for wiring that a snapshot or unit test cannot otherwise
 * reach without a large amount of mocking that would test the mocks more than
 * the code.
 */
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
    // The bug this replaces: routing an internal account through the bank-code
    // path at all.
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
    // Re-submitting automatically after a routing change is how a customer
    // ends up authorising a payment they did not see the final form of.
    expect(handler).toMatch(/setStep\("review"\)/);
    expect(handler).toMatch(/toast\(/);
  });
});

describe("the internal transfer flow itself is untouched by this change", () => {
  it("still submits toUserId, resolved from the server, never a bank code", () => {
    /*
     * Renamed from `handlePinVerified` to `submitTransfer` when passkey
     * step-up was added: the function now accepts EITHER a typed PIN or a
     * WebAuthn grant nonce (mirroring mobile's PinStepUp), so a name that
     * said "PIN verified" no longer described what it does. The property
     * this test asserts — toUserId comes from the server's own resolution,
     * never a placeholder bank code — is unchanged.
     */
    const submitTransfer = SOURCE.slice(
      SOURCE.indexOf("function submitTransfer"),
      SOURCE.indexOf("function submitTransfer") + 800,
    );
    expect(submitTransfer).toContain("toUserId: resolvedUser!.userId");
  });
});
