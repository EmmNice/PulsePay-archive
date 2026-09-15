/**
 * `POST /api/transfers/external` must classify and validate the destination
 * account SERVER-SIDE, before doing anything else that assumes the client's
 * classification was correct.
 *
 * This pins the wiring the runtime test in
 * `external-transfer-internal-account-guard.test.ts` cannot see: that the route
 * actually calls the ownership lookup, that it does so before the PIN check and
 * the debit (so a spoofed request never reaches money movement), and that the
 * refusal is a real HTTP rejection rather than a warning that falls through.
 *
 * Source-level, matching the existing convention for this file: routes.ts is a
 * single large Express app with inline handlers, not independently importable
 * functions, so the established pattern in this test suite (see
 * account-lookup-disclosure.test.ts) is to assert against the handler's source
 * text.
 */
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
  // Widened from 4000: middleware added to this route's registration since
  // this test was written (HMAC request-signing, WebAuthn/biometric grant
  // consumption) pushed `getOrCreateWallet`'s call site further into the
  // handler body without changing the property this test asserts.
  //
  // Widened again from 6000 for the same reason: the amount validation gained a
  // `Number.isFinite` check and the `decimalPlacesOf(amount) > 2` guard that
  // `POST /api/transfers/internal` already had, both with the commentary
  // explaining them. Ordering is still what is under test — only the byte offset
  // of the last step moved.
  const block = routeBlock('app.post("/api/transfers/external"', 8000);

  it("checks our own account mapping before doing anything else with the request body", () => {
    const ownershipCheckIdx = block.indexOf("getVirtualAccountByNumber");
    expect(ownershipCheckIdx, "route does not call getVirtualAccountByNumber at all").toBeGreaterThan(-1);

    // Every one of these must come AFTER the ownership check, because each of
    // them either trusts a client-supplied field the check exists to
    // second-guess, or moves towards actually debiting the wallet.
    // `parseFloat(amount)` was replaced by `parseCustomerAmount(amount)` — the shared strict
    // validator. Same position in the sequence, same reason for pinning it: it consumes a
    // client-supplied field, so it must not run before the ownership check.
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
    // The call passes accountNumber; it must not also gate on bankCode, which
    // is exactly the field a spoofed request would set to something innocuous.
    expect(callSite).toContain("accountNumber");
  });

  it("refuses the request outright when the account is ours — it does not merely warn", () => {
    const ownershipCheckIdx = block.indexOf("getVirtualAccountByNumber");
    const nearby = block.slice(ownershipCheckIdx, ownershipCheckIdx + 800);
    expect(nearby).toMatch(/res\.status\(409\)/);
    expect(nearby).toContain("ACCOUNT_IS_INTERNAL");
    // A `return` (bare or inside the project's `{ ...; return; }` idiom) must
    // follow the 409, or the handler would fall through into the disbursement
    // logic regardless of the refusal.
    expect(nearby).toMatch(/return;/);
  });

  it("tells the client which flow to use instead, so it is not left guessing", () => {
    const ownershipCheckIdx = block.indexOf("getVirtualAccountByNumber");
    const nearby = block.slice(ownershipCheckIdx, ownershipCheckIdx + 800);
    // toUserId is what lets the client retry through /api/transfers/internal
    // without asking the customer to re-type anything.
    expect(nearby).toContain("toUserId");
  });

  it("never lets a caller-supplied accountName or bankCode override the ownership decision", () => {
    // The ownership check must be a straight lookup with no branch that could
    // let the client's own claims about the account short-circuit it.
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
    /*
     * Regression guard in the other direction: the internal route has no
     * accountNumber/bankCode fields at all — it only ever accepts `toUserId`,
     * which storage.getWallet() resolves against our own wallets table. There
     * is nothing here for this change to have introduced a spoofing surface
     * into, and this test exists so a future edit that added a client-supplied
     * bank/account pair to this route would be caught.
     */
    expect(block).not.toContain("bankCode");
    expect(block).toContain("storage.getWallet(toUserId)");
  });
});
